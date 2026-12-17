-- Proper edit and delete for inventory, each with a reason.
--  * update_inventory_item: rename / change unit / category / default rate. Items are linked by id, so the
--    change shows everywhere at once (bills, stock, reports, composites).
--  * delete_inventory_item: removes an item that was created by mistake, with its stock and history, as if it
--    had never been recorded. Refused when it is on an approved bill or part of a composite.
--  * edit_inventory_transaction: corrects a manual stock entry (quantity, rate, date): the old entry is
--    reversed and the corrected one recorded in the same step, so stock and value read as if it was always so.

create or replace function public.update_inventory_item(p_item uuid, p_name text, p_unit_id uuid, p_category text, p_default_rate numeric, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare it public.inventory_items; v_name text := btrim(coalesce(p_name, ''));
begin
  if not public.has_permission('inventory_operate') then raise exception 'You do not have permission to edit inventory items.'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception 'Give a reason.'; end if;
  select * into it from public.inventory_items where id = p_item for update;
  if it.id is null then raise exception 'Item not found.'; end if;
  if v_name = '' then raise exception 'Enter a name.'; end if;
  if p_category is not null and p_category <> '' and p_category not in ('Edgeband', 'Hardware', 'Others', 'Raw Boards', 'Skins') then
    raise exception 'Unknown category.'; end if;
  begin
    update public.inventory_items set name = v_name, unit_id = coalesce(p_unit_id, unit_id),
      category = case when it.is_composite then category else nullif(p_category, '') end,
      default_rate = p_default_rate, updated_by = auth.uid(), updated_at = now()
    where id = p_item;
  exception when unique_violation then
    raise exception 'Another item is already called "%". If they are the same material, merge them instead.', v_name;
  end;
end $$;

create or replace function public.delete_inventory_item(p_item uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare it public.inventory_items; v_why text[] := '{}';
begin
  if not public.has_permission('inventory_operate') then raise exception 'You do not have permission to delete inventory items.'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception 'Give a reason.'; end if;
  select * into it from public.inventory_items where id = p_item for update;
  if it.id is null then raise exception 'Item not found.'; end if;
  if it.is_composite then raise exception 'Use Delete on the composite material itself.'; end if;
  if exists (select 1 from public.supplier_bill_items i join public.supplier_bills b on b.id = i.bill_id where i.inventory_item_id = p_item and b.status = 'approved') then v_why := array_append(v_why, 'approved bills'); end if;
  if exists (select 1 from public.inventory_composite_parts where component_item_id = p_item) then v_why := array_append(v_why, 'a composite material'); end if;
  if exists (select 1 from public.job_work_entries where status = 'active' and p_item in (raw_material_item_id, skin1_item_id, skin2_item_id)) then v_why := array_append(v_why, 'job-work entries'); end if;
  if exists (select 1 from public.inventory_transactions where item_id = p_item and reference_type = 'supplier_bill') then v_why := array_append(v_why, 'stock from supplier bills'); end if;
  if array_length(v_why, 1) > 0 then
    raise exception '% is used by %. Merge it into the right item instead, or remove those first.', it.name, array_to_string(v_why, ', ');
  end if;
  begin
    update public.supplier_bill_items set inventory_item_id = null where inventory_item_id = p_item;
    delete from public.inventory_lot_draws where lot_id in (select id from public.inventory_lots where item_id = p_item);
    delete from public.inventory_lots where item_id = p_item;
    delete from public.inventory_stock where item_id = p_item;
    delete from public.inventory_item_aliases where item_id = p_item;
    delete from public.inventory_transactions where item_id = p_item;
    delete from public.inventory_items where id = p_item;
  exception when foreign_key_violation then
    raise exception '% is still referenced by other records (returns, orders or similar). Merge it into the right item instead.', it.name;
  end;
end $$;

create or replace function public.edit_inventory_transaction(p_txn uuid, p_quantity numeric, p_unit_cost numeric, p_date date, p_reason text)
returns uuid language plpgsql security definer set search_path = public as $$
declare t public.inventory_transactions; v_reason text := btrim(coalesce(p_reason, '')); v_new uuid; v_qty numeric;
begin
  if not public.has_permission('inventory_operate') then raise exception 'You do not have permission to edit inventory entries.'; end if;
  if v_reason = '' then raise exception 'Give a reason.'; end if;
  if p_quantity is null or p_quantity <= 0 then raise exception 'Enter a quantity above zero.'; end if;
  select * into t from public.inventory_transactions where id = p_txn for update;
  if t.id is null then raise exception 'Entry not found.'; end if;
  if t.reversed_by is not null then raise exception 'This entry was already reversed.'; end if;
  if t.txn_type in ('transfer_in', 'transfer_out') then raise exception 'Cancel the transfer and record it again.'; end if;
  if exists (select 1 from public.composite_runs where status = 'active' and p_txn = any(txn_ids)) then
    raise exception 'This entry belongs to a composite run. Edit the run instead.'; end if;
  v_qty := case when t.quantity < 0 then -abs(p_quantity) else abs(p_quantity) end;
  perform public.reverse_inventory_transaction(p_txn, 'Corrected: ' || v_reason);
  v_new := public.record_inventory_transaction(t.txn_type, t.item_id, t.location_id, v_qty, coalesce(p_unit_cost, t.unit_cost),
    coalesce(p_date, t.txn_date), t.reference_type, t.reference_id, 'Corrected (' || v_reason || ')' || coalesce(' - ' || nullif(t.notes, ''), ''));
  return v_new;
end $$;

revoke all on function public.update_inventory_item(uuid, text, uuid, text, numeric, text), public.delete_inventory_item(uuid, text),
  public.edit_inventory_transaction(uuid, numeric, numeric, date, text) from public, anon;
grant execute on function public.update_inventory_item(uuid, text, uuid, text, numeric, text), public.delete_inventory_item(uuid, text),
  public.edit_inventory_transaction(uuid, numeric, numeric, date, text) to authenticated;
