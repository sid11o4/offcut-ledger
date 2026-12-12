-- Track: item-specific custom tasks, and a project snag list.

-- ---------------------------------------------------------------- custom tasks per BOQ item
-- [{id, name, points}] added on top of the category's tasks. Progress order is now:
-- category tasks, then these, then polish (when on), so toggling polish never moves them.
alter table public.track_boq_items add column extra_tasks jsonb not null default '[]';

-- Same maths as before, with the item's own tasks counted. Polish stays base/9 of the category tasks.
create or replace function public.track_item_progress(p_project uuid)
returns table (item_id uuid, room_id uuid, weight numeric, pct numeric)
language sql stable security definer set search_path = public as $$
  with it as (
    select b.id item_id, b.room_id, b.sqft, b.polish, c.weight cw, c.has_polish,
           c.tasks || coalesce(b.extra_tasks, '[]'::jsonb) tasks,
           jsonb_array_length(c.tasks) base_n,
           coalesce(p.progress, '[]'::jsonb) prog
    from public.track_boq_items b
    join public.track_categories c on c.id = b.category_id
    left join public.track_boq_progress p on p.boq_item_id = b.id
    where b.project_id = p_project and public.track_can_read()
  ), tk as (
    select it.item_id, (x.ord - 1)::int idx, coalesce((x.e ->> 'points')::numeric, 0) pts
    from it cross join lateral jsonb_array_elements(it.tasks) with ordinality x(e, ord)
    union all
    select it.item_id, jsonb_array_length(it.tasks),
           (select coalesce(sum((e ->> 'points')::numeric), 0)
              from jsonb_array_elements(it.tasks) with ordinality y(e, ord) where y.ord <= it.base_n) / 9
    from it where it.has_polish and it.polish = 'Yes'
  ), agg as (
    select it.item_id,
           sum(tk.pts) total,
           sum(tk.pts * coalesce((it.prog ->> tk.idx)::numeric, 0) / 100) done
    from it join tk on tk.item_id = it.item_id group by it.item_id
  )
  select it.item_id, it.room_id, it.sqft * it.cw,
         case when coalesce(a.total, 0) > 0 then a.done / a.total else 0 end
  from it left join agg a on a.item_id = it.item_id;
$$;
revoke all on function public.track_item_progress(uuid) from public, anon;
grant execute on function public.track_item_progress(uuid) to authenticated;

-- ---------------------------------------------------------------- snags
create table public.track_snags (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.track_projects(id) on delete cascade,
  room_id uuid references public.track_rooms(id) on delete set null,
  boq_item_id uuid references public.track_boq_items(id) on delete set null,
  title text not null check (trim(title) <> ''),
  deadline date,
  done_at timestamptz,
  done_by uuid references auth.users(id),
  created_by uuid not null default auth.uid() references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index track_snags_project_idx on public.track_snags(project_id);
alter table public.track_snags enable row level security;

create policy track_snags_read on public.track_snags for select to authenticated using (public.track_can_read());
create policy track_snags_insert on public.track_snags for insert to authenticated
  with check (public.track_is_member() and created_by = auth.uid());
create policy track_snags_update on public.track_snags for update to authenticated
  using (public.track_is_member()) with check (public.track_is_member());
create policy track_snags_delete on public.track_snags for delete to authenticated
  using (public.track_is_admin() or created_by = auth.uid());
