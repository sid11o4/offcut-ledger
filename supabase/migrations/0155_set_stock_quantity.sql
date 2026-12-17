-- Correct the quantity held of an item at a location (company pool or a project): records the difference as an
-- adjustment at the current average cost, with the reason, so stock, value and every report move together.
create or replace function public.set_stock_quantity(p_item uuid, p_location uuid, p_new_quantity numeric, p_reason text)
returns numeric language plpgsql security definer set search_path = public as $$
declare v_cur numeric := 0; v_cost numeric := 0; v_diff numeric; v_reason text := btrim(coalesce(p_reason, ''));
begin
  if not public.has_permission('inventory_operate') then raise exception 'You do not have permission to change stock quantities.'; end if;
  if v_reason = '' then raise exception 'Give a reason.'; end if;
  if p_new_quantity is null or p_new_quantity < 0 then raise exception 'Enter a quantity of zero or more.'; end if;
  if not exists (select 1 from public.inventory_locations where id = p_location) then raise exception 'Location not found.'; end if;
  select coalesce(quantity, 0), coalesce(avg_unit_cost, 0) into v_cur, v_cost from public.inventory_stock where location_id = p_location and item_id = p_item;
  if v_cost = 0 then select coalesce(default_rate, 0) into v_cost from public.inventory_items where id = p_item; end if;
  v_diff := p_new_quantity - coalesce(v_cur, 0);
  if v_diff = 0 then return 0; end if;
  perform public.record_inventory_transaction('adjustment', p_item, p_location, v_diff, v_cost, current_date, 'adjustment', null, 'Quantity corrected: ' || v_reason);
  return v_diff;
end $$;
revoke all on function public.set_stock_quantity(uuid, uuid, numeric, text) from public, anon;
grant execute on function public.set_stock_quantity(uuid, uuid, numeric, text) to authenticated;
