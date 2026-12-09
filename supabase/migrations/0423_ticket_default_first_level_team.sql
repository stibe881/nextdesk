-- Neue Tickets ohne Team (Portal, App, Agentenerfassung, Schnittstellen)
-- erhalten das einzige aktive Team der Supportstufe 1 ihrer Abteilung, wie
-- E-Mail-Tickets über das Standardteam des Postfachs. Ticketregeln
-- (tickets_000_apply_rules) laufen vorher und haben Vorrang.
begin;

create or replace function public.ticket_assign_default_first_level_team()
returns trigger
language plpgsql
security definer
set search_path to 'pg_catalog', 'public', 'pg_temp'
as $$
declare
  v_team_ids uuid[];
begin
  if new.assigned_team_id is not null
    or new.department_id is null
    or new.spam_at is not null then
    return new;
  end if;
  select array_agg(team.id) into v_team_ids
  from public.teams team
  where team.tenant_id = new.tenant_id
    and team.department_id = new.department_id
    and team.active
    and team.support_level = 1;
  if coalesce(array_length(v_team_ids, 1), 0) <> 1 then
    return new;
  end if;
  -- Ein bereits zugewiesener Agent muss zum Team gehören, sonst bleibt das
  -- Ticket ohne Team (die Integritätsprüfung würde es sonst ablehnen).
  if new.assigned_agent_id is not null and not exists (
    select 1 from public.team_memberships membership
    where membership.team_id = v_team_ids[1]
      and membership.user_id = new.assigned_agent_id
  ) then
    return new;
  end if;
  new.assigned_team_id := v_team_ids[1];
  return new;
exception when others then
  return new;
end;
$$;

revoke all on function public.ticket_assign_default_first_level_team() from public, anon, authenticated;

drop trigger if exists tickets_001_default_team on public.tickets;
create trigger tickets_001_default_team
  before insert on public.tickets
  for each row execute function public.ticket_assign_default_first_level_team();

-- Offene Tickets, die bisher ohne Team erstellt wurden, nachträglich zuordnen.
with first_level as (
  select team.department_id, (array_agg(team.id))[1] as team_id
  from public.teams team
  where team.active and team.support_level = 1
  group by team.department_id
  having count(*) = 1
)
update public.tickets ticket
set assigned_team_id = first_level.team_id
from first_level, public.ticket_statuses status
where first_level.department_id = ticket.department_id
  and status.id = ticket.status_id
  and not status.is_closed
  and ticket.assigned_team_id is null
  and ticket.deleted_at is null
  and ticket.spam_at is null
  and (ticket.assigned_agent_id is null or exists (
    select 1 from public.team_memberships membership
    where membership.team_id = first_level.team_id
      and membership.user_id = ticket.assigned_agent_id
  ));

commit;
