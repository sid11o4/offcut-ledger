-- Merge a mistaken project into the right one (everything moves, nothing is lost), and delete a project that
-- has no recorded money or stock. Both keep a log with the reason.
create table if not exists public.design_project_changes (
  id uuid primary key default gen_random_uuid(),
  action text not null check (action in ('merge', 'delete')),
  project_id uuid not null,
  project_name text not null,
  project_code text,
  into_project_id uuid,
  into_project_name text,
  reason text not null,
  moved jsonb not null default '{}'::jsonb,
  done_by uuid default auth.uid(),
  done_at timestamptz not null default now()
);
alter table public.design_project_changes enable row level security;
drop policy if exists design_project_changes_read on public.design_project_changes;
create policy design_project_changes_read on public.design_project_changes for select to authenticated using (public.is_active_user());

create or replace function public.merge_design_projects(p_from uuid, p_into uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  f public.design_projects; t public.design_projects;
  v_moved jsonb := '{}'::jsonb; n int; v_from_loc uuid; v_into_loc uuid; r record;
begin
  if not public.has_permission('design_build_manage') then raise exception 'You do not have permission to merge projects.'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception 'Give a reason for the merge.'; end if;
  if p_from = p_into then raise exception 'Pick two different projects.'; end if;
  select * into f from public.design_projects where id = p_from for update;
  select * into t from public.design_projects where id = p_into for update;
  if f.id is null or t.id is null then raise exception 'Project not found.'; end if;

  update public.supplier_bills set design_project_id = p_into where design_project_id = p_from; get diagnostics n = row_count; v_moved := v_moved || jsonb_build_object('supplier_bills', n);
  update public.supplier_bill_items set design_project_id = p_into where design_project_id = p_from; get diagnostics n = row_count; v_moved := v_moved || jsonb_build_object('supplier_bill_items', n);
  update public.design_build_expenses set design_project_id = p_into where design_project_id = p_from; get diagnostics n = row_count; v_moved := v_moved || jsonb_build_object('expenses', n);
  update public.design_build_recurring_expenses set design_project_id = p_into where design_project_id = p_from; get diagnostics n = row_count; v_moved := v_moved || jsonb_build_object('recurring_expenses', n);
  update public.past_material_consumption set design_project_id = p_into where design_project_id = p_from; get diagnostics n = row_count; v_moved := v_moved || jsonb_build_object('past_material_costs', n);
  update public.labour_entries set design_project_id = p_into where design_project_id = p_from; get diagnostics n = row_count; v_moved := v_moved || jsonb_build_object('labour_entries', n);
  update public.inventory_slips set design_project_id = p_into where design_project_id = p_from; get diagnostics n = row_count; v_moved := v_moved || jsonb_build_object('inventory_slips', n);
  update public.project_collections set design_project_id = p_into where design_project_id = p_from; get diagnostics n = row_count; v_moved := v_moved || jsonb_build_object('collections', n);
  update public.project_quotations set design_project_id = p_into where design_project_id = p_from; get diagnostics n = row_count; v_moved := v_moved || jsonb_build_object('quotations', n);
  update public.project_scope_items set design_project_id = p_into where design_project_id = p_from; get diagnostics n = row_count; v_moved := v_moved || jsonb_build_object('scope_items', n);
  -- A Track project linked to the old project follows, unless the target already has one.
  if not exists (select 1 from public.track_projects where design_project_id = p_into) then
    update public.track_projects set design_project_id = p_into where design_project_id = p_from;
  else
    update public.track_projects set design_project_id = null where design_project_id = p_from;
  end if;

  -- Stock: the old project's own stock, lots, history and returns join the target's location.
  select id into v_from_loc from public.inventory_locations where kind = 'project' and design_project_id = p_from;
  select id into v_into_loc from public.inventory_locations where kind = 'project' and design_project_id = p_into;
  if v_from_loc is not null then
    if v_into_loc is null then
      update public.inventory_locations set design_project_id = p_into where id = v_from_loc;
    else
      for r in select item_id, quantity, avg_unit_cost from public.inventory_stock where location_id = v_from_loc loop
        insert into public.inventory_stock (location_id, item_id, quantity, avg_unit_cost)
        values (v_into_loc, r.item_id, r.quantity, r.avg_unit_cost)
        on conflict (location_id, item_id) do update set
          avg_unit_cost = case when public.inventory_stock.quantity + excluded.quantity = 0 then public.inventory_stock.avg_unit_cost
            else (public.inventory_stock.quantity * public.inventory_stock.avg_unit_cost + excluded.quantity * excluded.avg_unit_cost) / (public.inventory_stock.quantity + excluded.quantity) end,
          quantity = public.inventory_stock.quantity + excluded.quantity, updated_at = now();
      end loop;
      delete from public.inventory_stock where location_id = v_from_loc;
      update public.inventory_transactions set location_id = v_into_loc where location_id = v_from_loc;
      update public.inventory_lots set location_id = v_into_loc where location_id = v_from_loc;
      update public.inventory_slip_items set from_location_id = v_into_loc where from_location_id = v_from_loc;
      update public.inventory_slip_items set to_location_id = v_into_loc where to_location_id = v_from_loc;
      update public.supplier_return_slips set location_id = v_into_loc where location_id = v_from_loc;
      delete from public.inventory_locations where id = v_from_loc;
    end if;
    v_moved := v_moved || jsonb_build_object('stock_moved', true);
  end if;

  insert into public.design_project_changes (action, project_id, project_name, project_code, into_project_id, into_project_name, reason, moved)
  values ('merge', f.id, f.name, f.code, t.id, t.name, btrim(p_reason), v_moved);
  delete from public.design_projects where id = p_from;
  return v_moved;
end $$;

create or replace function public.delete_design_project(p_id uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  f public.design_projects; v_loc uuid; v_why text[] := '{}';
begin
  if not public.has_permission('design_build_manage') then raise exception 'You do not have permission to delete projects.'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception 'Give a reason for deleting the project.'; end if;
  select * into f from public.design_projects where id = p_id for update;
  if f.id is null then raise exception 'Project not found.'; end if;

  if exists (select 1 from public.supplier_bills where design_project_id = p_id and status = 'approved') then v_why := array_append(v_why, 'approved bills'::text); end if;
  if exists (select 1 from public.supplier_bill_items i join public.supplier_bills b on b.id = i.bill_id where i.design_project_id = p_id and b.status = 'approved') then v_why := array_append(v_why, 'approved bill lines'::text); end if;
  if exists (select 1 from public.design_build_expenses where design_project_id = p_id and coalesce(status, 'active') = 'active') then v_why := array_append(v_why, 'expenses'::text); end if;
  if exists (select 1 from public.design_build_recurring_expenses where design_project_id = p_id) then v_why := array_append(v_why, 'recurring expenses'::text); end if;
  if exists (select 1 from public.past_material_consumption where design_project_id = p_id and not coalesce(voided, false)) then v_why := array_append(v_why, 'past material costs'::text); end if;
  if exists (select 1 from public.labour_entries where design_project_id = p_id) then v_why := array_append(v_why, 'labour entries'::text); end if;
  if exists (select 1 from public.inventory_slips where design_project_id = p_id) then v_why := array_append(v_why, 'inventory slips'::text); end if;
  select id into v_loc from public.inventory_locations where kind = 'project' and design_project_id = p_id;
  if v_loc is not null and (exists (select 1 from public.inventory_transactions where location_id = v_loc)
      or exists (select 1 from public.inventory_stock where location_id = v_loc and quantity <> 0)) then v_why := array_append(v_why, 'stock or stock history'::text); end if;
  if array_length(v_why, 1) > 0 then
    raise exception 'This project has recorded %, so it cannot be deleted. Merge it into the right project instead.', array_to_string(v_why, ', ');
  end if;

  -- Only unapproved scans still point at it: they go back to company level, nothing else is lost.
  update public.supplier_bill_items set design_project_id = null where design_project_id = p_id;
  update public.supplier_bills set design_project_id = null where design_project_id = p_id;
  if v_loc is not null then delete from public.inventory_stock where location_id = v_loc; delete from public.inventory_locations where id = v_loc; end if;
  insert into public.design_project_changes (action, project_id, project_name, project_code, reason)
  values ('delete', f.id, f.name, f.code, btrim(p_reason));
  delete from public.design_projects where id = p_id;
  return jsonb_build_object('deleted', f.name);
end $$;

revoke all on function public.merge_design_projects(uuid, uuid, text) from public, anon;
revoke all on function public.delete_design_project(uuid, text) from public, anon;
grant execute on function public.merge_design_projects(uuid, uuid, text) to authenticated;
grant execute on function public.delete_design_project(uuid, text) to authenticated;
