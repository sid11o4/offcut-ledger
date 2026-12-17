-- Edit a Design Build project's name and details; the linked factory project's name and code follow.
create or replace function public.update_design_project(p_id uuid, p_code text, p_name text, p_client uuid, p_status text, p_start date, p_expected date, p_budget numeric, p_notes text)
returns void language plpgsql security definer set search_path = public as $$
declare d public.design_projects; v_name text := btrim(coalesce(p_name, '')); v_code text := btrim(coalesce(p_code, ''));
begin
  if not public.has_permission('design_build_manage') then raise exception 'You do not have permission to edit projects.'; end if;
  select * into d from public.design_projects where id = p_id for update;
  if d.id is null then raise exception 'Project not found.'; end if;
  if v_name = '' then raise exception 'Enter a project name.'; end if;
  if v_code = '' then v_code := v_name; end if;
  begin
    update public.design_projects set code = v_code, name = v_name, client_id = p_client, status = coalesce(nullif(p_status, ''), status),
      start_date = coalesce(p_start, start_date), expected_completion_date = p_expected, budget = p_budget, notes = nullif(btrim(coalesce(p_notes, '')), ''),
      updated_by = auth.uid(), updated_at = now()
    where id = p_id;
    if d.factory_project_id is not null then
      update public.projects set name = v_name, code = v_code where id = d.factory_project_id;
    end if;
  exception when unique_violation then
    raise exception 'Another project already uses that code or name.';
  end;
end $$;
revoke all on function public.update_design_project(uuid, text, text, uuid, text, date, date, numeric, text) from public, anon;
grant execute on function public.update_design_project(uuid, text, text, uuid, text, date, date, numeric, text) to authenticated;
