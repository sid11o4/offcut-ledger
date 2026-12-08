alter table public.supplier_bills add column if not exists project_text text;

-- Projects that already carry an expense (a bill, a bill line, a Design Build expense or a past material cost).
-- Used by the bill project pickers so only real, active projects are offered; a new one is added on the spot.
create or replace function public.design_projects_with_expenses()
returns setof uuid language sql stable security definer set search_path = public as $$
  select design_project_id from public.supplier_bills where design_project_id is not null and status <> 'void'
  union
  select i.design_project_id from public.supplier_bill_items i join public.supplier_bills b on b.id = i.bill_id
    where i.design_project_id is not null and b.status <> 'void'
  union
  select design_project_id from public.design_build_expenses where design_project_id is not null and coalesce(status, 'active') = 'active'
  union
  select design_project_id from public.past_material_consumption where design_project_id is not null and not coalesce(voided, false)
$$;
revoke all on function public.design_projects_with_expenses() from public, anon;
grant execute on function public.design_projects_with_expenses() to authenticated;
