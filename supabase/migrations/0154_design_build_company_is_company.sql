-- "Design Build Company" is the company inventory, not a project. It is flagged (is_company), hidden from project
-- lists and pickers, anything assigned to it is stored as company level (triggers), and what it held moved to
-- the company pool. See the live migration of the same name for the data move.
alter table public.design_projects add column if not exists is_company boolean not null default false;
update public.design_projects set is_company = true where factory_project_id = public.design_build_company_project();

create or replace function public.design_company_project_is_company_level()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.design_project_id is not null and exists (select 1 from public.design_projects where id = new.design_project_id and is_company) then
    new.design_project_id := null;
    if tg_table_name = 'supplier_bill_items' then new.company_level := true; end if;
  end if;
  return new;
end $$;
drop trigger if exists trg_bill_company_level on public.supplier_bills;
create trigger trg_bill_company_level before insert or update of design_project_id on public.supplier_bills
  for each row execute function public.design_company_project_is_company_level();
drop trigger if exists trg_bill_item_company_level on public.supplier_bill_items;
create trigger trg_bill_item_company_level before insert or update of design_project_id on public.supplier_bill_items
  for each row execute function public.design_company_project_is_company_level();
-- (one-off data move: bills, lines, expenses to company level; its stock, history and lots into the company pool)
