begin;
set local search_path = pg_catalog, public;

-- Ein-/Austritte: Mail «Ein neuer Badge wurde hinzugefügt» (Infrastruktur)
-- wird nicht mehr zum Ticket. Beim passenden Eintritt wird «Badge
-- bereitstellen» abgehakt, die Badge-ID steht an der Aufgabe, und es entsteht
-- der Unterpunkt «Badge-ID im Printserver eingetragen», den man selbst abhakt.
-- Personen ohne passenden Eintritt erscheinen unter «In nextDesk nicht
-- gefunden» (Abacus-Import) und lassen sich zuordnen oder ausblenden.

alter table public.onboarding_tasks
  add column if not exists parent_task_id uuid,
  add column if not exists detail text;

do $constraints$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'onboarding_tasks_parent_fkey'
      and conrelid = 'public.onboarding_tasks'::regclass
  ) then
    alter table public.onboarding_tasks
      add constraint onboarding_tasks_parent_fkey
      foreign key (parent_task_id, entry_id, tenant_id)
      references public.onboarding_tasks (id, entry_id, tenant_id)
      on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'onboarding_tasks_detail_check'
      and conrelid = 'public.onboarding_tasks'::regclass
  ) then
    alter table public.onboarding_tasks
      add constraint onboarding_tasks_detail_check
      check (detail is null or char_length(detail) <= 300);
  end if;
end
$constraints$;

create index if not exists onboarding_tasks_parent_idx
  on public.onboarding_tasks (parent_task_id)
  where parent_task_id is not null;

create table if not exists public.onboarding_badge_events (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  message_id text not null,
  received_at timestamptz not null,
  person_name text not null check (char_length(person_name) between 1 and 200),
  name_key text not null,
  badge_number text not null check (char_length(badge_number) between 4 and 64),
  onboarding_entry_id uuid references public.onboarding_entries(id) on delete set null,
  task_id uuid references public.onboarding_tasks(id) on delete set null,
  matched_by text check (matched_by in ('auto', 'manual')),
  status text not null default 'open'
    check (status in ('open', 'applied', 'dismissed')),
  handled_by uuid references auth.users(id) on delete set null,
  handled_at timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  unique (tenant_id, name_key, badge_number)
);
create index if not exists onboarding_badge_events_open_idx
  on public.onboarding_badge_events (tenant_id, name_key)
  where status = 'open';

alter table public.onboarding_badge_events enable row level security;
revoke all on public.onboarding_badge_events from anon, authenticated;

-- Freie Position in einem Eintritt (von hinten, damit spätere Aufgaben mit
-- fortlaufender Position nicht kollidieren).
create or replace function public.onboarding_free_task_position(p_entry_id uuid)
returns integer
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select max(slot)
  from generate_series(1, 100) slot
  where not exists (
    select 1 from public.onboarding_tasks task
    where task.entry_id = p_entry_id and task.position = slot
  );
$$;
revoke all on function public.onboarding_free_task_position(uuid)
  from public, anon, authenticated;

/**
 * Überträgt eine Badge-Meldung auf einen Eintritt: «Badge bereitstellen»
 * abhaken (fehlt die Aufgabe, wird sie angelegt), Badge-ID an die Aufgabe
 * schreiben und den Unterpunkt «Badge-ID im Printserver eingetragen» anlegen.
 */
create or replace function public.apply_onboarding_badge(
  p_event_id uuid,
  p_entry_id uuid,
  p_matched_by text
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_event public.onboarding_badge_events%rowtype;
  v_entry public.onboarding_entries%rowtype;
  v_task public.onboarding_tasks%rowtype;
  v_position integer;
  v_detail text;
begin
  select * into v_event from public.onboarding_badge_events
  where id = p_event_id for update;
  select * into v_entry from public.onboarding_entries
  where id = p_entry_id and tenant_id = v_event.tenant_id;
  if v_event.id is null or v_entry.id is null then
    raise exception 'onboarding_badge_not_found' using errcode = 'P0002';
  end if;
  v_detail := 'Badge-ID: ' || v_event.badge_number;

  select * into v_task from public.onboarding_tasks task
  where task.entry_id = v_entry.id
    and task.parent_task_id is null
    and task.title ilike 'badge%'
  order by task.position
  limit 1
  for update;

  if v_task.id is null then
    v_position := public.onboarding_free_task_position(v_entry.id);
    if v_position is null then
      raise exception 'onboarding_task_limit' using errcode = '54000';
    end if;
    insert into public.onboarding_tasks (
      tenant_id, entry_id, title, due_on, position, status, completed_at, detail
    ) values (
      v_entry.tenant_id, v_entry.id, 'Badge bereitstellen', v_entry.starts_on,
      v_position, 'completed', timezone('utc', now()), v_detail
    )
    returning * into v_task;
  else
    update public.onboarding_tasks
    set status = 'completed',
        completed_at = coalesce(completed_at, timezone('utc', now())),
        detail = v_detail,
        updated_at = timezone('utc', now())
    where id = v_task.id
    returning * into v_task;
  end if;

  if not exists (
    select 1 from public.onboarding_tasks child
    where child.parent_task_id = v_task.id
  ) then
    v_position := public.onboarding_free_task_position(v_entry.id);
    if v_position is not null then
      insert into public.onboarding_tasks (
        tenant_id, entry_id, parent_task_id, title, due_on, position, status,
        responsible_user_id, department_id
      ) values (
        v_entry.tenant_id, v_entry.id, v_task.id,
        'Badge-ID im Printserver eingetragen', greatest(v_task.due_on, current_date),
        v_position, 'open', v_task.responsible_user_id, v_task.department_id
      );
    end if;
  end if;

  update public.onboarding_badge_events
  set onboarding_entry_id = v_entry.id,
      task_id = v_task.id,
      matched_by = p_matched_by,
      status = 'applied',
      handled_by = case when p_matched_by = 'manual' then auth.uid() end,
      handled_at = timezone('utc', now())
  where id = v_event.id;

  insert into public.audit_logs (
    tenant_id, actor_id, action, entity_type, entity_id, severity, metadata
  ) values (
    v_entry.tenant_id, auth.uid(), 'onboarding.badge_recorded', 'onboarding_entry',
    v_entry.id, 'info',
    jsonb_build_object('badgeNumber', v_event.badge_number, 'taskId', v_task.id,
                       'matchedBy', p_matched_by)
  );
  return v_task.id;
end;
$$;
revoke all on function public.apply_onboarding_badge(uuid, uuid, text)
  from public, anon, authenticated;

-- Passender Eintritt (nur Eintritte, Stichtag nahe heute).
create or replace function public.onboarding_badge_match_entry(
  p_tenant_id uuid,
  p_name_key text
)
returns uuid
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select entry.id
  from public.onboarding_entries entry
  where entry.tenant_id = p_tenant_id
    and entry.kind = 'onboarding'
    and p_name_key <> ''
    and public.abacus_name_key(entry.employee_name) = p_name_key
  order by abs(entry.starts_on - current_date), entry.created_at desc
  limit 1;
$$;
revoke all on function public.onboarding_badge_match_entry(uuid, text)
  from public, anon, authenticated;

-- Vom E-Mail-Dienst (Service Role). Gleiche Person mit gleicher Badge-ID
-- (z. B. Kopie oder Weiterleitung) wird nur einmal übernommen.
create or replace function public.record_onboarding_badge(
  p_tenant_id uuid,
  p_message_id text,
  p_received_at timestamptz,
  p_person_name text,
  p_badge_number text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_name text := left(trim(coalesce(p_person_name, '')), 200);
  v_badge text := upper(regexp_replace(coalesce(p_badge_number, ''), '\s', '', 'g'));
  v_key text;
  v_event uuid;
  v_entry uuid;
  v_task uuid;
begin
  if p_tenant_id is null or v_name = '' or v_badge !~ '^[0-9A-Z]{4,64}$' then
    raise exception 'invalid_request' using errcode = '22023';
  end if;
  v_key := public.abacus_name_key(v_name);
  insert into public.onboarding_badge_events (
    tenant_id, message_id, received_at, person_name, name_key, badge_number
  ) values (
    p_tenant_id, left(coalesce(nullif(trim(p_message_id), ''), 'unknown'), 500),
    coalesce(p_received_at, timezone('utc', now())), v_name, v_key, v_badge
  )
  on conflict (tenant_id, name_key, badge_number) do nothing
  returning id into v_event;
  if v_event is null then
    return jsonb_build_object('duplicate', true);
  end if;
  v_entry := public.onboarding_badge_match_entry(p_tenant_id, v_key);
  if v_entry is not null then
    v_task := public.apply_onboarding_badge(v_event, v_entry, 'auto');
  end if;
  return jsonb_build_object(
    'duplicate', false, 'eventId', v_event, 'entryId', v_entry, 'taskId', v_task
  );
end;
$$;
revoke all on function public.record_onboarding_badge(uuid, text, timestamptz, text, text)
  from public, anon, authenticated;
grant execute on function public.record_onboarding_badge(uuid, text, timestamptz, text, text)
  to service_role;

-- Badge-Meldungen ohne passenden Eintritt (für den Bereich «Abacus-Import»).
create or replace function public.onboarding_badge_unmatched(p_tenant_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', event.id,
    'personName', event.person_name,
    'badgeNumber', event.badge_number,
    'receivedAt', event.received_at
  ) order by event.received_at desc), '[]'::jsonb)
  from public.onboarding_badge_events event
  where event.tenant_id = p_tenant_id
    and event.status = 'open'
    and event.received_at > now() - interval '90 days';
$$;
revoke all on function public.onboarding_badge_unmatched(uuid)
  from public, anon, authenticated;

create or replace function public.assign_onboarding_badge(
  p_tenant_id uuid,
  p_event_id uuid,
  p_entry_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not public.can_review_abacus_import(p_tenant_id) then
    raise exception 'abacus_review_denied' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.onboarding_badge_events
    where id = p_event_id and tenant_id = p_tenant_id and status = 'open'
  ) then
    raise exception 'onboarding_badge_not_found' using errcode = 'P0002';
  end if;
  return jsonb_build_object(
    'taskId', public.apply_onboarding_badge(p_event_id, p_entry_id, 'manual')
  );
end;
$$;
revoke all on function public.assign_onboarding_badge(uuid, uuid, uuid) from public, anon;
grant execute on function public.assign_onboarding_badge(uuid, uuid, uuid) to authenticated;

create or replace function public.dismiss_onboarding_badge(p_tenant_id uuid, p_event_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not public.can_review_abacus_import(p_tenant_id) then
    raise exception 'abacus_review_denied' using errcode = '42501';
  end if;
  update public.onboarding_badge_events
  set status = 'dismissed', handled_by = auth.uid(), handled_at = timezone('utc', now())
  where id = p_event_id and tenant_id = p_tenant_id and status = 'open';
  if not found then
    raise exception 'onboarding_badge_not_found' using errcode = 'P0002';
  end if;
  return jsonb_build_object('dismissed', true);
end;
$$;
revoke all on function public.dismiss_onboarding_badge(uuid, uuid) from public, anon;
grant execute on function public.dismiss_onboarding_badge(uuid, uuid) to authenticated;

-- Eintritt erst nach der Badge-Meldung erfasst: sobald seine Badge-Aufgabe
-- angelegt ist, die offene Meldung übernehmen.
create or replace function public.onboarding_badge_link_new_task()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_event uuid;
begin
  -- Eigene Einfügungen von apply_onboarding_badge (mit Badge-ID) übergehen.
  if new.parent_task_id is not null or new.detail is not null
     or new.title not ilike 'badge%' then
    return null;
  end if;
  select event.id into v_event
  from public.onboarding_badge_events event
  join public.onboarding_entries entry on entry.id = new.entry_id
  where event.tenant_id = new.tenant_id
    and event.status = 'open'
    and entry.kind = 'onboarding'
    and event.name_key <> ''
    and event.name_key = public.abacus_name_key(entry.employee_name)
  order by event.received_at desc
  limit 1;
  if v_event is not null then
    perform public.apply_onboarding_badge(v_event, new.entry_id, 'auto');
  end if;
  return null;
end;
$$;
revoke all on function public.onboarding_badge_link_new_task() from public, anon, authenticated;
drop trigger if exists onboarding_tasks_badge_link on public.onboarding_tasks;
create trigger onboarding_tasks_badge_link
after insert on public.onboarding_tasks
for each row execute function public.onboarding_badge_link_new_task();

commit;
