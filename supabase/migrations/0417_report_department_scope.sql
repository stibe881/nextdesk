begin;
set local search_path = pg_catalog, public;

-- Berichte: ausgewertet werden nur die Abteilungen, in denen die Person ein
-- Team hat (aktives Team, aktive Abteilungsmitgliedschaft) – auf Wunsch nur
-- eine Auswahl davon (z. B. «ICT», «Infrastruktur» oder beide). Hier für die
-- Spam-Auswertung und die Statistik der zusammengeführten Tickets; die
-- übrigen Berichte filtern in den Edge Functions.

create or replace function public.report_department_ids(p_tenant_id uuid, p_user_id uuid)
returns uuid[]
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(array_agg(distinct team.department_id), '{}'::uuid[])
  from public.team_memberships membership
  join public.teams team
    on team.id = membership.team_id
   and team.tenant_id = membership.tenant_id
   and team.active
  join public.department_memberships department_membership
    on department_membership.tenant_id = membership.tenant_id
   and department_membership.user_id = membership.user_id
   and department_membership.department_id = team.department_id
   and department_membership.status = 'active'
  where membership.tenant_id = p_tenant_id
    and membership.user_id = p_user_id;
$$;
revoke all on function public.report_department_ids(uuid, uuid) from public, anon, authenticated;

-- Ausgewertete Abteilungen: Auswahl ∩ eigene (ohne Auswahl alle eigenen).
create or replace function public.report_department_scope(
  p_tenant_id uuid,
  p_user_id uuid,
  p_department_ids uuid[]
)
returns uuid[]
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(array_agg(id), '{}'::uuid[])
  from unnest(public.report_department_ids(p_tenant_id, p_user_id)) id
  where p_department_ids is null or id = any(p_department_ids);
$$;
revoke all on function public.report_department_scope(uuid, uuid, uuid[]) from public, anon, authenticated;

drop function if exists public.spam_report(uuid, uuid, timestamptz, timestamptz);
create or replace function public.spam_report(
  p_actor_id uuid,
  p_tenant_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_department_ids uuid[] default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_result jsonb;
  v_scope uuid[];
begin
  perform public.ticket_trash_require_member(p_actor_id, p_tenant_id);
  if not (
    public.spam_manage_allowed(p_actor_id, p_tenant_id)
    or exists (
      select 1
        from public.user_role_assignments assignment
        join public.roles role on role.id = assignment.role_id and role.tenant_id = assignment.tenant_id and role.active
        join public.role_permissions role_permission on role_permission.role_id = role.id
       where assignment.user_id = p_actor_id
         and assignment.tenant_id = p_tenant_id
         and role_permission.permission_code = 'report.read'
         and assignment.starts_at <= timezone('utc', now())
         and (assignment.expires_at is null or assignment.expires_at > timezone('utc', now()))
    )
  ) then
    raise exception 'Report permission required' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to <= p_from or p_to - p_from > interval '400 days' then
    raise exception 'Invalid report period' using errcode = '22023';
  end if;
  v_scope := public.report_department_scope(p_tenant_id, p_actor_id, p_department_ids);

  with events as (
    select e.*
    from public.spam_events e
    where e.tenant_id = p_tenant_id
      and e.occurred_at >= p_from and e.occurred_at < p_to
      and e.department_id = any(v_scope)
  )
  select jsonb_build_object(
    'total', (select count(*) from events),
    'auto', (select count(*) from events e where e.source = 'auto'),
    'manual', (select count(*) from events e where e.source = 'manual'),
    'blockedSenders', (select count(*) from public.spam_senders s where s.tenant_id = p_tenant_id),
    'perDay', coalesce((
      select jsonb_agg(jsonb_build_object('day', d.day, 'auto', d.auto, 'manual', d.manual) order by d.day)
        from (
          select (timezone('Europe/Zurich', e.occurred_at))::date as day,
                 count(*) filter (where e.source = 'auto') as auto,
                 count(*) filter (where e.source = 'manual') as manual
            from events e
           group by 1
        ) d
    ), '[]'::jsonb),
    'topSenders', coalesce((
      select jsonb_agg(jsonb_build_object('sender', t.sender_email, 'count', t.cnt, 'lastAt', t.last_at) order by t.cnt desc, t.last_at desc)
        from (
          select e.sender_email, count(*) as cnt, max(e.occurred_at) as last_at
            from events e
           where e.sender_email is not null
           group by e.sender_email
           order by count(*) desc, max(e.occurred_at) desc
           limit 15
        ) t
    ), '[]'::jsonb),
    'byDepartment', coalesce((
      select jsonb_agg(jsonb_build_object('departmentId', x.department_id, 'name', x.name, 'count', x.cnt) order by x.cnt desc)
        from (
          select e.department_id, coalesce(dep.name, 'Ohne Abteilung') as name, count(*) as cnt
            from events e
            left join public.departments dep on dep.id = e.department_id
           group by e.department_id, dep.name
        ) x
    ), '[]'::jsonb)
  ) into v_result;
  return v_result;
end;
$$;
revoke all on function public.spam_report(uuid, uuid, timestamptz, timestamptz, uuid[]) from public, anon, authenticated;
grant execute on function public.spam_report(uuid, uuid, timestamptz, timestamptz, uuid[]) to service_role;

drop function if exists public.ticket_merge_stats(uuid, integer);
create or replace function public.ticket_merge_stats(
  p_tenant_id uuid,
  p_days integer default 90,
  p_department_ids uuid[] default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_days integer := greatest(1, least(coalesce(p_days, 90), 730));
  v_since timestamptz := timezone('utc', now()) - make_interval(days => greatest(1, least(coalesce(p_days, 90), 730)));
  v_scope uuid[];
begin
  if not public.is_tenant_ticket_agent(p_tenant_id) then
    raise exception 'Ticket agent required' using errcode = '42501';
  end if;
  v_scope := public.report_department_scope(p_tenant_id, auth.uid(), p_department_ids);
  return (
    with merges as (
      select m.*, ticket.source as ticket_source, ticket.requester_contact_id
      from public.ticket_merges m
      join public.tickets ticket on ticket.id = m.ticket_id
      where m.tenant_id = p_tenant_id
        and m.merged_at >= v_since
        and ticket.department_id = any(v_scope)
    )
    select jsonb_build_object(
      'days', v_days,
      'total', (select count(*) from merges where unmerged_at is null),
      'unmerged', (select count(*) from merges where unmerged_at is not null),
      'bySource', coalesce((
        select jsonb_agg(jsonb_build_object('source', source, 'count', total) order by total desc)
        from (
          select coalesce(ticket_source, 'unbekannt') as source, count(*) as total
            from merges where unmerged_at is null
           group by 1) s), '[]'::jsonb),
      'byMethod', coalesce((
        select jsonb_agg(jsonb_build_object('method', source, 'count', total) order by total desc)
        from (
          select source, count(*) as total from merges
           where unmerged_at is null
           group by 1) s), '[]'::jsonb),
      'topRequesters', coalesce((
        select jsonb_agg(jsonb_build_object('name', name, 'email', email, 'count', total) order by total desc)
        from (
          select coalesce(nullif(btrim(requester.display_name), ''), requester.email) as name,
                 lower(requester.email) as email, count(*) as total
            from merges m
            join public.ticket_requesters requester on requester.id = m.requester_contact_id
           where m.unmerged_at is null
           group by 1, 2 order by count(*) desc limit 8) s), '[]'::jsonb)
    )
  );
end;
$$;
revoke all on function public.ticket_merge_stats(uuid, integer, uuid[]) from public, anon;
grant execute on function public.ticket_merge_stats(uuid, integer, uuid[]) to authenticated, service_role;

commit;
