-- Deleting a composite material splits it back into its parts: every active run is taken back (the boards and
-- skins return to company stock and the pasting / fevicol job work and its billing are reversed), and any
-- composite stock left that no run accounts for is broken down into its parts at their current average cost.
-- Composite already sitting in a project's stock must be returned to the company first.
create or replace function public.delete_composite_item(p_item uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_name text; v_reason text := btrim(coalesce(p_reason, '')); v_loc uuid; v_run record; v_left numeric; v_part record; v_cost numeric;
begin
  if not public.has_permission('inventory_operate') then raise exception 'You do not have permission to delete composite materials.'; end if;
  if v_reason = '' then raise exception 'Give a reason.'; end if;
  select name into v_name from public.inventory_items where id = p_item and is_composite;
  if v_name is null then raise exception 'That is not a composite material.'; end if;
  select id into v_loc from public.inventory_locations where kind = 'company' limit 1;

  if exists (select 1 from public.inventory_stock s join public.inventory_locations l on l.id = s.location_id
             where s.item_id = p_item and s.quantity <> 0 and l.kind = 'project') then
    raise exception '% is in a project''s stock. Return it to the company stock first.', v_name; end if;
  if exists (select 1 from public.job_work_entries where composite_item_id = p_item and status = 'active') then
    raise exception '% is used on active job-work entries. Delete those entries first.', v_name; end if;
  if exists (select 1 from public.supplier_bill_items i join public.supplier_bills b on b.id = i.bill_id where i.inventory_item_id = p_item and b.status = 'approved') then
    raise exception '% is on approved bills, so it cannot be deleted.', v_name; end if;

  -- 1. Take back every production run (boards and skins return, pasting job work and billing reversed).
  for v_run in select id from public.composite_runs where item_id = p_item and status = 'active' order by run_date desc, created_at desc loop
    perform public.delete_composite_run(v_run.id, 'Composite material deleted: ' || v_reason);
  end loop;

  -- 2. Composite left in company stock that no run accounts for is split into its parts.
  select coalesce(quantity, 0) into v_left from public.inventory_stock where location_id = v_loc and item_id = p_item;
  if coalesce(v_left, 0) > 0 then
    perform public.record_inventory_transaction('consumption', p_item, v_loc, -v_left, 0, current_date, 'adjustment', p_item, 'Split into its parts: ' || v_reason);
    for v_part in select component_item_id from public.inventory_composite_parts where item_id = p_item and role in ('raw', 'skin1', 'skin2') loop
      select coalesce(avg_unit_cost, 0) into v_cost from public.inventory_stock where location_id = v_loc and item_id = v_part.component_item_id;
      if coalesce(v_cost, 0) = 0 then select coalesce(default_rate, 0) into v_cost from public.inventory_items where id = v_part.component_item_id; end if;
      perform public.record_inventory_transaction('purchase', v_part.component_item_id, v_loc, v_left, v_cost, current_date, 'adjustment', p_item, 'Back from split composite ' || v_name);
    end loop;
  elsif coalesce(v_left, 0) < 0 then
    raise exception '% has negative stock. Fix that first.', v_name;
  end if;

  -- 3. The composite item itself goes, as if it had never been set up.
  update public.supplier_bill_items set inventory_item_id = null where inventory_item_id = p_item;
  update public.job_work_entries set composite_item_id = null where composite_item_id = p_item;
  delete from public.composite_runs where item_id = p_item;
  delete from public.inventory_composite_parts where item_id = p_item;
  delete from public.inventory_lot_draws where lot_id in (select id from public.inventory_lots where item_id = p_item);
  delete from public.inventory_lots where item_id = p_item;
  delete from public.inventory_stock where item_id = p_item;
  delete from public.inventory_transactions where item_id = p_item;
  delete from public.inventory_items where id = p_item;
end $$;

-- When a project uses a composite, the pasting and fevicol share of its cost moves from the Design Build company
-- project (which carries it when the composite is made) to the project that used it. Applied live by patching
-- design_build_cost_breakdown: a negative Factory Job Work row on the company project mirrors the project's share.
create or replace function public.design_build_company_design_project()
returns uuid language sql stable security definer set search_path = public as $$
  select id from public.design_projects where factory_project_id = public.design_build_company_project() limit 1
$$;
revoke all on function public.design_build_company_design_project() from public, anon;
grant execute on function public.design_build_company_design_project() to authenticated;

do $$
declare d text; m text; add_sql text;
begin
  d := pg_get_functiondef('public.design_build_cost_breakdown(uuid,date,date)'::regprocedure);
  m := E'where t.txn_type = ''consumption'' and t.reversed_by is null and ps.pasting_value > 0\n  )';
  if position(m in d) = 0 then raise exception 'marker not found (already patched?)'; end if;
  add_sql := E'where t.txn_type = ''consumption'' and t.reversed_by is null and ps.pasting_value > 0\n    union all\n    select cdp.id, ''Factory Job Work'', null,\n      -abs(t.total_cost) * ps.pasting_value / nullif(ps.total_value, 0), t.txn_date\n    from public.inventory_transactions t\n    join public.inventory_locations loc on loc.id = t.location_id and loc.design_project_id is not null\n    join (select distinct item_id, total_value, pasting_value from part_share) ps on ps.item_id = t.item_id\n    join public.design_projects cdp on cdp.id = public.design_build_company_design_project() and cdp.id <> loc.design_project_id\n    where t.txn_type = ''consumption'' and t.reversed_by is null and ps.pasting_value > 0\n  )';
  execute replace(d, m, add_sql);
end $$;
