-- Composite material production becomes an editable, deletable record, and a billed job-work entry can be
-- taken back cleanly (stock put back, bill reduced). Deleting means "as if it never happened": every linked
-- stock movement and job-work entry is reversed together; editing reverses the old run and records the new
-- one in the same step, so totals everywhere read as if it had always been that way.

create table if not exists public.composite_runs (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.inventory_items(id),
  quantity numeric not null check (quantity > 0),
  run_date date not null,
  txn_ids uuid[] not null default '{}',
  job_entry_ids uuid[] not null default '{}',
  status text not null default 'active' check (status in ('active', 'deleted')),
  replaces_run_id uuid references public.composite_runs(id),
  delete_reason text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  deleted_by uuid,
  deleted_at timestamptz
);
alter table public.composite_runs enable row level security;
drop policy if exists composite_runs_read on public.composite_runs;
create policy composite_runs_read on public.composite_runs for select to authenticated using (public.is_active_user());

-- Takes a job-work entry back: its stock use is put back, its bill line removed, the bill reduced
-- (a bill left with no lines is cancelled), and the entry cancelled.
create or replace function public._cancel_job_entry_core(p_entry uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare
  e public.job_work_entries; bi public.bill_items; b public.bills; t record;
  c_note constant text := 'Design Build Order: billed and paid automatically';
begin
  select * into e from public.job_work_entries where id = p_entry for update;
  if e.id is null then raise exception 'Job-work entry not found.'; end if;
  if e.status <> 'active' then return; end if;
  if e.billed and e.bill_item_id is not null then
    select * into bi from public.bill_items where id = e.bill_item_id;
    select * into b from public.bills where id = bi.bill_id for update;
    if b.status <> 'cancelled' and coalesce(b.notes, '') <> c_note and b.status <> 'draft' then
      raise exception 'This entry is on issued bill %. Cancel that bill first.', coalesce(b.bill_number, b.id::text);
    end if;
    for t in
      select tx.item_id, tx.location_id, -tx.quantity as qty, tx.unit_cost
      from public.inventory_transactions tx
      where tx.reference_type = 'internal_order' and tx.reference_id = bi.id and tx.txn_type = 'consumption'
        and not exists (select 1 from public.inventory_transactions rv
          where rv.reference_type = 'internal_order' and rv.txn_type = 'adjustment' and rv.reference_id = tx.reference_id
            and rv.item_id = tx.item_id and rv.location_id = tx.location_id)
    loop
      perform public.record_inventory_transaction('adjustment', t.item_id, t.location_id, t.qty, t.unit_cost, current_date,
        'internal_order', bi.id, 'Reversed: entry deleted - ' || p_reason);
    end loop;
    update public.job_work_entries set billed = false, bill_item_id = null where id = e.id;
    delete from public.bill_items where id = bi.id;
    if b.status <> 'cancelled' then
      update public.bills set subtotal = greatest(0, subtotal - coalesce(bi.amount, 0)), grand_total = greatest(0, grand_total - coalesce(bi.amount, 0)) where id = b.id;
      if not exists (select 1 from public.bill_items where bill_id = b.id) then
        update public.bills set status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid(), cancel_reason = 'Its only entry was deleted: ' || p_reason where id = b.id;
      end if;
    end if;
  end if;
  update public.job_work_entries set status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid(), cancel_reason = p_reason where id = e.id;
end $$;
revoke all on function public._cancel_job_entry_core(uuid, text) from public, anon, authenticated;

-- Public: delete a job-work entry (billed Design Build Order entries included).
create or replace function public.delete_job_work_entry(p_entry uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not (public.has_permission('historical_edit') or public.has_permission('inventory_operate')) then
    raise exception 'You do not have permission to delete job-work entries.';
  end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception 'Give a reason.'; end if;
  perform public._cancel_job_entry_core(p_entry, btrim(p_reason));
end $$;
revoke all on function public.delete_job_work_entry(uuid, text) from public, anon;
grant execute on function public.delete_job_work_entry(uuid, text) to authenticated;

-- The composite's pasting job work now reports which entries it created, so a run can take them back.
drop function if exists public.bill_composite_job_work(uuid, numeric, date, text);
create or replace function public.bill_composite_job_work(p_item_id uuid, p_quantity numeric, p_date date, p_remarks text)
returns uuid[] language plpgsql security definer set search_path = public as $$
declare
  v_skins int; v_project uuid; v_service uuid; v_ids uuid[] := '{}';
begin
  select count(*) into v_skins from public.inventory_composite_parts where item_id = p_item_id and role in ('skin1', 'skin2');
  if v_skins = 0 or p_quantity <= 0 then return v_ids; end if;
  v_project := public.design_build_company_project();
  for v_service in select id from public.job_work_services where name in ('Pasting', 'FEVICOL') and active loop
    v_ids := v_ids || public.record_job_work_entry(p_date, v_project, v_service, p_quantity * v_skins, p_remarks);
  end loop;
  return v_ids;
end $$;
revoke all on function public.bill_composite_job_work(uuid, numeric, date, text) from public, anon, authenticated;

create or replace function public.make_composite(p_item_id uuid, p_quantity numeric, p_date date default current_date)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_loc uuid; v_part record; v_unit_cost numeric := 0; v_stock record; v_name text; v_skins int;
  v_txns uuid[] := '{}'; v_txn uuid; v_jobs uuid[]; v_run uuid;
begin
  if not public.has_permission('inventory_operate') then
    raise exception 'You do not have permission to make composite materials.';
  end if;
  if p_quantity is null or p_quantity <= 0 then raise exception 'Enter how many to make.'; end if;
  select name into v_name from public.inventory_items where id = p_item_id and is_composite;
  if v_name is null then raise exception 'That is not a composite material.'; end if;
  select id into v_loc from public.inventory_locations where kind = 'company' limit 1;

  for v_part in select * from public.inventory_composite_parts
    where item_id = p_item_id and role in ('raw', 'skin1', 'skin2') order by sort_order loop
    select quantity, avg_unit_cost into v_stock from public.inventory_stock
      where location_id = v_loc and item_id = v_part.component_item_id;
    if not found or v_stock.quantity < p_quantity then
      raise exception 'Not enough % in company stock: % available, % needed.',
        (select name from public.inventory_items where id = v_part.component_item_id),
        coalesce(v_stock.quantity, 0), p_quantity;
    end if;
  end loop;

  for v_part in select * from public.inventory_composite_parts
    where item_id = p_item_id and role in ('raw', 'skin1', 'skin2') order by sort_order loop
    select avg_unit_cost into v_stock from public.inventory_stock
      where location_id = v_loc and item_id = v_part.component_item_id;
    v_unit_cost := v_unit_cost + coalesce(v_stock.avg_unit_cost, 0);
    v_txns := v_txns || public.record_inventory_transaction('consumption', v_part.component_item_id, v_loc, -p_quantity, 0,
      p_date, 'adjustment', p_item_id, 'Used to make ' || v_name);
  end loop;

  select count(*) into v_skins from public.inventory_composite_parts where item_id = p_item_id and role in ('skin1', 'skin2');
  select v_unit_cost + coalesce(sum(unit_cost), 0) + v_skins * public.composite_pasting_rate() into v_unit_cost
    from public.inventory_composite_parts where item_id = p_item_id and role = 'jobwork';

  v_txn := public.record_inventory_transaction('purchase', p_item_id, v_loc, p_quantity, v_unit_cost,
    p_date, 'adjustment', p_item_id, 'Made from its materials');
  v_txns := v_txns || v_txn;

  v_jobs := public.bill_composite_job_work(p_item_id, p_quantity, p_date, 'Pasting w/ fevicol for composite: ' || v_name);
  insert into public.composite_runs (item_id, quantity, run_date, txn_ids, job_entry_ids)
    values (p_item_id, p_quantity, p_date, v_txns, v_jobs) returning id into v_run;
  return v_run;
end $$;

-- Delete a run as if it was never made: the composite leaves stock, the boards and skins come back, the
-- pasting job work and its billing are taken back.
create or replace function public.delete_composite_run(p_run uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare
  r public.composite_runs; v_loc uuid; v_have numeric; v_id uuid; v_reason text := btrim(coalesce(p_reason, ''));
begin
  if not public.has_permission('inventory_operate') then raise exception 'You do not have permission to change composite production.'; end if;
  if v_reason = '' then raise exception 'Give a reason.'; end if;
  select * into r from public.composite_runs where id = p_run for update;
  if r.id is null then raise exception 'Composite run not found.'; end if;
  if r.status <> 'active' then raise exception 'This composite run was already deleted.'; end if;
  select id into v_loc from public.inventory_locations where kind = 'company' limit 1;
  select coalesce(quantity, 0) into v_have from public.inventory_stock where location_id = v_loc and item_id = r.item_id;
  if coalesce(v_have, 0) < r.quantity then
    raise exception 'Only % of this composite is left in company stock, but this run made %. Some was already used or moved: reverse that first.', coalesce(v_have, 0), r.quantity;
  end if;
  foreach v_id in array r.txn_ids loop
    if exists (select 1 from public.inventory_transactions where id = v_id and reversed_by is null) then
      perform public.reverse_inventory_transaction(v_id, 'Composite run deleted: ' || v_reason);
    end if;
  end loop;
  foreach v_id in array r.job_entry_ids loop
    perform public._cancel_job_entry_core(v_id, 'Composite run deleted: ' || v_reason);
  end loop;
  update public.composite_runs set status = 'deleted', delete_reason = v_reason, deleted_by = auth.uid(), deleted_at = now() where id = r.id;
end $$;

-- Edit a run (what, how many, which day): the old run is taken back and the corrected one made in the same step.
create or replace function public.edit_composite_run(p_run uuid, p_item uuid, p_quantity numeric, p_date date, p_reason text)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_new uuid;
begin
  perform public.delete_composite_run(p_run, 'Edited: ' || coalesce(nullif(btrim(p_reason), ''), 'corrected'));
  v_new := public.make_composite(p_item, p_quantity, p_date);
  update public.composite_runs set replaces_run_id = p_run where id = v_new;
  return v_new;
end $$;

-- Delete a composite material definition that was set up by mistake. It must have no active production,
-- no stock and no job work on it; anything else is reversed first (the reason is asked for).
create or replace function public.delete_composite_item(p_item uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare v_name text; v_reason text := btrim(coalesce(p_reason, ''));
begin
  if not public.has_permission('inventory_operate') then raise exception 'You do not have permission to delete composite materials.'; end if;
  if v_reason = '' then raise exception 'Give a reason.'; end if;
  select name into v_name from public.inventory_items where id = p_item and is_composite;
  if v_name is null then raise exception 'That is not a composite material.'; end if;
  if exists (select 1 from public.composite_runs where item_id = p_item and status = 'active') then
    raise exception '% has composite runs recorded. Delete those runs first.', v_name; end if;
  if exists (select 1 from public.inventory_stock where item_id = p_item and quantity <> 0) then
    raise exception '% still has stock. Reverse or use it first.', v_name; end if;
  if exists (select 1 from public.job_work_entries where composite_item_id = p_item and status = 'active') then
    raise exception '% is used on active job-work entries. Delete those entries first.', v_name; end if;
  if exists (select 1 from public.supplier_bill_items i join public.supplier_bills b on b.id = i.bill_id where i.inventory_item_id = p_item and b.status = 'approved') then
    raise exception '% is on approved bills, so it cannot be deleted.', v_name; end if;
  update public.supplier_bill_items set inventory_item_id = null where inventory_item_id = p_item;
  update public.job_work_entries set composite_item_id = null where composite_item_id = p_item;
  delete from public.composite_runs where item_id = p_item and status = 'deleted';
  delete from public.inventory_composite_parts where item_id = p_item;
  delete from public.inventory_stock where item_id = p_item;
  delete from public.inventory_transactions where item_id = p_item;
  delete from public.inventory_lots where item_id = p_item;
  delete from public.inventory_items where id = p_item;
end $$;

revoke all on function public.make_composite(uuid, numeric, date), public.delete_composite_run(uuid, text),
  public.edit_composite_run(uuid, uuid, numeric, date, text), public.delete_composite_item(uuid, text) from public, anon;
grant execute on function public.make_composite(uuid, numeric, date), public.delete_composite_run(uuid, text),
  public.edit_composite_run(uuid, uuid, numeric, date, text), public.delete_composite_item(uuid, text) to authenticated;
