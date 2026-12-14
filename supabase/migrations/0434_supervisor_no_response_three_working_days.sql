begin;
set local search_path = pg_catalog, public;

-- Teamleitungs-Hinweis «Team: Ticket ohne Antwort» erst nach 3 Arbeitstagen.
-- Bisher kam er, sobald die Reaktionszeit der SLA (oder 24 Stunden
-- Servicezeit) abgelaufen war, bei kurzen Reaktionszeiten also schon nach
-- wenigen Stunden. Neu zählt nur noch: 3 Arbeitstage ohne erste Antwort.
--
-- Arbeitstage sind die Wochentage der Servicezeit des SLA-Profils der
-- Abteilung (wie bei sla_department_due_at), sonst Montag bis Freitag.
-- Gezählt wird in der Zeitzone des Profils (Standard Europe/Zurich): Ein
-- Ticket vom Freitag 10:00 löst den Hinweis am Mittwoch 10:00 aus. Geht ein
-- Ticket an einem freien Tag ein, beginnt die Zählung am nächsten
-- Arbeitstag um 00:00 (Samstag → Donnerstag 00:00).
-- «Team: SLA in Gefahr» bleibt unverändert.

create or replace function public.add_working_days(
  p_start timestamptz,
  p_days integer,
  p_weekdays integer[],
  p_timezone text
)
returns timestamptz
language plpgsql
stable
set search_path = pg_catalog, pg_temp
as $$
declare
  v_timezone text := coalesce(nullif(p_timezone, ''), 'Europe/Zurich');
  v_weekdays integer[] := coalesce(p_weekdays, '{}'::integer[]);
  v_local timestamp;
  v_remaining integer := greatest(coalesce(p_days, 0), 0);
  v_guard integer := 0;
begin
  if p_start is null then
    return null;
  end if;
  if cardinality(v_weekdays) = 0 then
    v_weekdays := array[1, 2, 3, 4, 5];
  end if;
  begin
    v_local := p_start at time zone v_timezone;
  exception when others then
    v_timezone := 'Europe/Zurich';
    v_local := p_start at time zone v_timezone;
  end;

  -- Start on a day off: count from the next working day at midnight.
  while not (extract(isodow from v_local)::integer = any (v_weekdays)) and v_guard < 14 loop
    v_local := (v_local::date + 1)::timestamp;
    v_guard := v_guard + 1;
  end loop;

  v_guard := 0;
  while v_remaining > 0 and v_guard < 1000 loop
    v_local := v_local + interval '1 day';
    if extract(isodow from v_local)::integer = any (v_weekdays) then
      v_remaining := v_remaining - 1;
    end if;
    v_guard := v_guard + 1;
  end loop;

  return v_local at time zone v_timezone;
end;
$$;
revoke all on function public.add_working_days(timestamptz, integer, integer[], text) from public, anon;
grant execute on function public.add_working_days(timestamptz, integer, integer[], text) to authenticated, service_role;

-- Working days after p_start, using the department's SLA profile weekdays.
create or replace function public.department_working_days_due_at(
  p_tenant_id uuid,
  p_department_id uuid,
  p_start timestamptz,
  p_days integer
)
returns timestamptz
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select public.add_working_days(
    p_start,
    p_days,
    (
      select array(
        select value::integer
          from jsonb_array_elements_text(
                 case when jsonb_typeof(profile.service_hours -> 'weekdays') = 'array'
                      then profile.service_hours -> 'weekdays' else '[]'::jsonb end
               ) as value
         where value ~ '^[1-7]$'
      )
        from public.ticket_sla_profiles profile
       where profile.tenant_id = p_tenant_id
         and profile.active
         and coalesce(profile.service_hours ->> 'mode', 'always') in ('business', 'extended')
         and (
           profile.service_hours ->> 'department_id' is null
           or profile.service_hours ->> 'department_id' = p_department_id::text
         )
       order by (profile.service_hours ->> 'department_id' is null), profile.created_at
       limit 1
    ),
    (
      select profile.timezone
        from public.ticket_sla_profiles profile
       where profile.tenant_id = p_tenant_id
         and profile.active
         and coalesce(profile.service_hours ->> 'mode', 'always') in ('business', 'extended')
         and (
           profile.service_hours ->> 'department_id' is null
           or profile.service_hours ->> 'department_id' = p_department_id::text
         )
       order by (profile.service_hours ->> 'department_id' is null), profile.created_at
       limit 1
    )
  );
$$;
revoke all on function public.department_working_days_due_at(uuid, uuid, timestamptz, integer) from public, anon;
grant execute on function public.department_working_days_due_at(uuid, uuid, timestamptz, integer) to authenticated, service_role;

create or replace function public.supervisor_send_ticket_alerts()
returns integer
language plpgsql
security definer
set search_path to 'pg_catalog', 'public', 'pg_temp'
as $function$
declare
  v_ticket record;
  v_supervisor uuid;
  v_sent integer := 0;
  v_agent_name text;
begin
  for v_ticket in
    select ticket.id, ticket.tenant_id, ticket.department_id, ticket.ticket_number,
      ticket.subject, ticket.assigned_agent_id, ticket.resolution_due_at,
      case
        when ticket.resolution_due_at is not null
          and ticket.resolution_due_at > timezone('utc', now())
          and ticket.resolution_due_at <= timezone('utc', now()) + interval '1 hour'
          then 'sla_risk'
        else 'no_first_response'
      end as alert_kind
    from public.tickets ticket
    join public.ticket_statuses status on status.id = ticket.status_id
    where ticket.deleted_at is null
      and not status.is_closed
      and ticket.merged_into_ticket_id is null
      and ticket.sla_paused_at is null
      and (
        (
          ticket.resolution_due_at is not null
          and ticket.resolution_due_at > timezone('utc', now())
          and ticket.resolution_due_at <= timezone('utc', now()) + interval '1 hour'
        )
        or (
          ticket.first_responded_at is null
          and ticket.created_at > timezone('utc', now()) - interval '14 days'
          and public.department_working_days_due_at(
                ticket.tenant_id, ticket.department_id, ticket.created_at, 3
              ) <= timezone('utc', now())
        )
      )
  loop
    insert into public.supervisor_ticket_alerts (tenant_id, ticket_id, kind)
    values (v_ticket.tenant_id, v_ticket.id, v_ticket.alert_kind)
    on conflict do nothing;
    if not found then
      continue;
    end if;
    v_agent_name := null;
    if v_ticket.assigned_agent_id is not null then
      select nullif(btrim(display_name), '') into v_agent_name
      from public.user_profiles where id = v_ticket.assigned_agent_id;
    end if;
    foreach v_supervisor in array public.department_supervisor_ids(v_ticket.tenant_id, v_ticket.department_id)
    loop
      insert into public.ticket_notifications (tenant_id, user_id, ticket_id, kind, payload)
      values (
        v_ticket.tenant_id, v_supervisor, v_ticket.id,
        case v_ticket.alert_kind
          when 'sla_risk' then 'ticket.sla.supervisor_risk'
          else 'ticket.sla.supervisor_no_response'
        end,
        jsonb_build_object(
          'ticketNumber', v_ticket.ticket_number,
          'subject', v_ticket.subject,
          'agentName', v_agent_name,
          'resolutionDueAt', v_ticket.resolution_due_at,
          'supervisorAlert', true
        )
      );
      v_sent := v_sent + 1;
    end loop;
  end loop;
  return v_sent;
end;
$function$;

commit;
