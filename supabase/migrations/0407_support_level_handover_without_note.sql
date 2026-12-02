begin;
set local search_path = pg_catalog, public;

-- «An nächste Stufe übergeben» ohne Übergabenotiz für Personen mit dem neuen
-- Recht ticket.support_level.skip_note. Standardmässig erhalten es die
-- Systemrollen mit tenant.settings.manage (Administratoren); eigene Rollen
-- (z. B. «Dispatcher») bekommen es unter Einstellungen → Rollen. «Zurück an
-- Stufe …» braucht weiterhin eine Notiz.

insert into public.permissions (code, description, is_sensitive)
values ('ticket.support_level.skip_note', 'Ohne Übergabenotiz an die nächste Supportstufe übergeben', false)
on conflict (code) do update
set description = excluded.description,
    is_sensitive = excluded.is_sensitive;

insert into public.role_permissions (role_id, permission_code)
select distinct permission.role_id, 'ticket.support_level.skip_note'
from public.role_permissions permission
join public.roles role on role.id = permission.role_id
where permission.permission_code = 'tenant.settings.manage'
  and role.is_system
  and role.active
on conflict (role_id, permission_code) do nothing;

create or replace function public.grant_default_support_level_skip_note()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.permission_code = 'tenant.settings.manage' and exists (
    select 1 from public.roles role
    where role.id = new.role_id and role.is_system and role.active
  ) then
    insert into public.role_permissions (role_id, permission_code)
    values (new.role_id, 'ticket.support_level.skip_note')
    on conflict (role_id, permission_code) do nothing;
  end if;
  return new;
end;
$$;
revoke all on function public.grant_default_support_level_skip_note()
  from public, anon, authenticated;

drop trigger if exists role_permissions_grant_default_support_level_skip_note
  on public.role_permissions;
create trigger role_permissions_grant_default_support_level_skip_note
after insert on public.role_permissions
for each row
when (new.permission_code = 'tenant.settings.manage')
execute function public.grant_default_support_level_skip_note();

create or replace function public.ticket_support_level_handover(
  p_tenant_id uuid,
  p_ticket_id uuid,
  p_actor_id uuid,
  p_target_team_id uuid,
  p_target_agent_id uuid,
  p_note text,
  p_expected_level smallint
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_ticket public.tickets%rowtype;
  v_closed boolean;
  v_current_level smallint;
  v_target public.teams%rowtype;
  v_note text := btrim(coalesce(p_note, ''));
  v_direction text;
  v_comment_id uuid;
  v_change_id uuid;
  v_level_label text;
begin
  -- Leere Notiz nur bei einer Übergabe an die nächste Stufe; ob die Person
  -- das darf (ticket.support_level.skip_note), prüft die Edge Function.
  if p_actor_id is null or p_target_team_id is null
    or char_length(v_note) > 4000
    or (char_length(v_note) between 1 and 9) then
    raise exception 'support_level_handover_invalid'
      using errcode = '22023', hint = 'support_level_handover_invalid';
  end if;

  select * into v_ticket
  from public.tickets
  where id = p_ticket_id and tenant_id = p_tenant_id
  for update;
  if not found then
    raise exception 'ticket_not_found' using errcode = 'P0002', hint = 'ticket_not_found';
  end if;
  select is_closed into v_closed from public.ticket_statuses where id = v_ticket.status_id;
  if coalesce(v_closed, false) or v_ticket.merged_into_ticket_id is not null then
    raise exception 'support_level_ticket_closed'
      using errcode = '22023', hint = 'support_level_ticket_closed';
  end if;

  v_current_level := public.team_support_level(v_ticket.assigned_team_id);
  if v_current_level is null then
    raise exception 'support_level_current_missing'
      using errcode = '22023', hint = 'support_level_current_missing';
  end if;
  if p_expected_level is not null and p_expected_level is distinct from v_current_level then
    raise exception 'support_level_changed'
      using errcode = '40001', hint = 'support_level_changed';
  end if;

  select * into v_target
  from public.teams
  where id = p_target_team_id
    and tenant_id = p_tenant_id
    and department_id = v_ticket.department_id
    and active
  for share;
  if not found or v_target.support_level is null then
    raise exception 'support_level_target_invalid'
      using errcode = '22023', hint = 'support_level_target_invalid';
  end if;
  if v_target.support_level = v_current_level + 1 then
    v_direction := 'escalated';
  elsif v_target.support_level < v_current_level then
    v_direction := 'returned';
  else
    raise exception 'support_level_target_invalid'
      using errcode = '22023', hint = 'support_level_target_invalid';
  end if;
  if v_note = '' and v_direction <> 'escalated' then
    raise exception 'support_level_handover_invalid'
      using errcode = '22023', hint = 'support_level_handover_invalid';
  end if;

  v_level_label := case v_target.support_level
    when 1 then '1st Level' when 2 then '2nd Level' else '3rd Level' end;
  insert into public.ticket_comments (ticket_id, author_id, visibility, body)
  values (
    v_ticket.id,
    p_actor_id,
    'internal',
    case when v_direction = 'escalated'
      then 'Übergabe an ' || v_level_label || ' (' || v_target.name || ')'
      else 'Zurück an ' || v_level_label || ' (' || v_target.name || ')'
    end || case when v_note = '' then '' else E'\n\n' || v_note end
  )
  returning id into v_comment_id;

  perform set_config(
    'nextdesk.support_level_handover',
    jsonb_build_object(
      'ticketId', v_ticket.id,
      'actorId', p_actor_id,
      'note', v_note,
      'commentId', v_comment_id
    )::text,
    true
  );
  update public.tickets
  set assigned_team_id = v_target.id,
      assigned_agent_id = p_target_agent_id
  where id = v_ticket.id;
  perform set_config('nextdesk.support_level_handover', '', true);

  select change.id into v_change_id
  from public.ticket_support_level_changes change
  where change.ticket_id = v_ticket.id and change.comment_id = v_comment_id
  order by change.seq desc
  limit 1;

  insert into public.ticket_events (ticket_id, actor_id, event_type, payload)
  values (
    v_ticket.id,
    p_actor_id,
    'ticket.support_level_changed',
    jsonb_build_object(
      'direction', v_direction,
      'fromLevel', v_current_level,
      'toLevel', v_target.support_level,
      'fromTeamId', v_ticket.assigned_team_id,
      'toTeamId', v_target.id,
      'toTeamName', v_target.name,
      'toAgentId', p_target_agent_id,
      'commentId', v_comment_id,
      'changeId', v_change_id
    )
  );

  return jsonb_build_object(
    'direction', v_direction,
    'fromLevel', v_current_level,
    'toLevel', v_target.support_level,
    'teamId', v_target.id,
    'commentId', v_comment_id,
    'changeId', v_change_id
  );
end;
$$;

revoke all on function public.ticket_support_level_handover(uuid, uuid, uuid, uuid, uuid, text, smallint)
  from public, anon, authenticated;
grant execute on function public.ticket_support_level_handover(uuid, uuid, uuid, uuid, uuid, text, smallint)
  to service_role;

commit;
