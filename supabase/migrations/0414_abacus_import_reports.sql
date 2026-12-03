begin;
set local search_path = pg_catalog, public;

-- Ein-/Austritte: täglicher Adaxes-Report der Schnittstelle Abacus → Adaxes
-- («Adaxes Abacus Import report»). Der Report wird nicht zum Ticket, sondern
-- als Importlauf gespeichert:
--   neu importiert → Badge «In Abacus erfasst» beim Eintritt
--   angepasst      → Karte «Mutation aus Abacus» bis zur Bestätigung
--   import errors  → Badge «Importfehler» (mit «seit X Tagen»)
-- Personen ohne passenden Eintrag erscheinen unter «Nicht in nextDesk
-- gefunden». Recht onboarding.abacus.review (Standard: Rollen mit
-- onboarding.manage, unter Einstellungen → Rollen anpassbar).

insert into public.permissions (code, description, is_sensitive)
values ('onboarding.abacus.review', 'Abacus-Importe prüfen und Mutationen bestätigen', false)
on conflict (code) do update
set description = excluded.description,
    is_sensitive = excluded.is_sensitive;

insert into public.role_permissions (role_id, permission_code)
select distinct permission.role_id, 'onboarding.abacus.review'
from public.role_permissions permission
join public.roles role on role.id = permission.role_id
where permission.permission_code = 'onboarding.manage'
  and role.active
on conflict (role_id, permission_code) do nothing;

-- Neue Systemrollen mit onboarding.manage erhalten das Recht ebenfalls.
create or replace function public.grant_default_abacus_review()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.permission_code = 'onboarding.manage' and exists (
    select 1 from public.roles role
    where role.id = new.role_id and role.is_system and role.active
  ) then
    insert into public.role_permissions (role_id, permission_code)
    values (new.role_id, 'onboarding.abacus.review')
    on conflict (role_id, permission_code) do nothing;
  end if;
  return new;
end;
$$;
revoke all on function public.grant_default_abacus_review()
  from public, anon, authenticated;
drop trigger if exists role_permissions_grant_default_abacus_review
  on public.role_permissions;
create trigger role_permissions_grant_default_abacus_review
after insert on public.role_permissions
for each row
when (new.permission_code = 'onboarding.manage')
execute function public.grant_default_abacus_review();

-- Namen vergleichen: Reihenfolge, Gross-/Kleinschreibung, Umlaute und
-- Satzzeichen spielen keine Rolle («Primorac Jelena» = «Jelena Primorac»).
create or replace function public.abacus_name_key(p_name text)
returns text
language sql
immutable
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(string_agg(part, ' ' order by part), '')
  from unnest(regexp_split_to_array(
    trim(regexp_replace(
      translate(
        replace(replace(replace(replace(lower(coalesce(p_name, '')),
          'ä', 'ae'), 'ö', 'oe'), 'ü', 'ue'), 'ß', 'ss'),
        'àáâãåèéêëìíîïòóôõùúûýÿçñčćšžđ',
        'aaaaaeeeeiiiiooooouuuyycnccszd'
      ),
      '[^a-z0-9]+', ' ', 'g'
    )),
    ' '
  )) as part
  where part <> '';
$$;

create table if not exists public.abacus_import_runs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  message_id text not null,
  received_at timestamptz not null,
  imported_count integer not null default 0,
  changed_count integer not null default 0,
  error_count integer not null default 0,
  created_at timestamptz not null default timezone('utc', now()),
  unique (tenant_id, message_id)
);
create index if not exists abacus_import_runs_tenant_received_idx
  on public.abacus_import_runs (tenant_id, received_at desc);

create table if not exists public.abacus_import_items (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  run_id uuid not null references public.abacus_import_runs(id) on delete cascade,
  section text not null check (section in ('imported', 'changed', 'error')),
  person_name text not null check (char_length(person_name) between 1 and 200),
  name_key text not null,
  onboarding_entry_id uuid references public.onboarding_entries(id) on delete set null,
  directory_object_id uuid,
  directory_display_name text,
  directory_email text,
  directory_job_title text,
  directory_department text,
  matched_by text check (matched_by in ('auto', 'manual')),
  -- angepasst: offen → bestätigt; nicht gefunden: kann ausgeblendet werden
  status text not null default 'open'
    check (status in ('open', 'confirmed', 'dismissed')),
  confirmed_by uuid references auth.users(id) on delete set null,
  confirmed_at timestamptz,
  created_at timestamptz not null default timezone('utc', now())
);
create index if not exists abacus_import_items_run_idx
  on public.abacus_import_items (run_id);
create index if not exists abacus_import_items_tenant_key_idx
  on public.abacus_import_items (tenant_id, name_key);
create index if not exists abacus_import_items_entry_idx
  on public.abacus_import_items (onboarding_entry_id)
  where onboarding_entry_id is not null;

-- Warnung «Report fehlt» höchstens einmal pro Tag und Mandant.
create table if not exists public.abacus_import_alerts (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  alert_date date not null,
  kind text not null check (kind in ('report_missing')),
  created_at timestamptz not null default timezone('utc', now()),
  primary key (tenant_id, alert_date, kind)
);

alter table public.abacus_import_runs enable row level security;
alter table public.abacus_import_items enable row level security;
alter table public.abacus_import_alerts enable row level security;
revoke all on public.abacus_import_runs from anon, authenticated;
revoke all on public.abacus_import_items from anon, authenticated;
revoke all on public.abacus_import_alerts from anon, authenticated;

create or replace function public.can_review_abacus_import(p_tenant_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select public.has_tenant_permission(p_tenant_id, 'onboarding.abacus.review');
$$;
revoke all on function public.can_review_abacus_import(uuid)
  from public, anon, authenticated;

-- Personen mit dem Recht (für Mitteilungen in der Glocke).
create or replace function public.abacus_import_recipients(p_tenant_id uuid)
returns setof uuid
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select distinct assignment.user_id
  from public.user_role_assignments assignment
  join public.roles role
    on role.id = assignment.role_id
   and role.tenant_id = assignment.tenant_id
   and role.active
  join public.role_permissions permission
    on permission.role_id = role.id
   and permission.permission_code = 'onboarding.abacus.review'
  join public.tenant_memberships membership
    on membership.tenant_id = assignment.tenant_id
   and membership.user_id = assignment.user_id
   and membership.status = 'active'
  where assignment.tenant_id = p_tenant_id
    and assignment.starts_at <= timezone('utc', now())
    and (assignment.expires_at is null or assignment.expires_at > timezone('utc', now()));
$$;
revoke all on function public.abacus_import_recipients(uuid)
  from public, anon, authenticated;

-- Passender Ein-/Austritt bzw. Mutation zu einem Namen: bevorzugt Eintritte,
-- dann die zeitlich nächsten (Stichtag nahe heute).
create or replace function public.abacus_match_entry(p_tenant_id uuid, p_name_key text)
returns uuid
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select entry.id
  from public.onboarding_entries entry
  where entry.tenant_id = p_tenant_id
    and p_name_key <> ''
    and public.abacus_name_key(entry.employee_name) = p_name_key
  order by (entry.kind = 'onboarding') desc,
           abs(entry.starts_on - current_date),
           entry.created_at desc
  limit 1;
$$;
revoke all on function public.abacus_match_entry(uuid, text)
  from public, anon, authenticated;

/**
 * Speichert einen Report (vom E-Mail-Dienst, Service Role). Doppelt
 * zugestellte Reports (gleiche Message-ID) werden nur einmal gespeichert.
 * Bei Importfehlern erhalten die Personen mit dem Recht eine Mitteilung.
 */
create or replace function public.record_abacus_import_report(
  p_tenant_id uuid,
  p_message_id text,
  p_received_at timestamptz,
  p_imported text[],
  p_changed text[],
  p_errors text[]
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_run uuid;
  v_section text;
  v_names text[];
  v_name text;
  v_key text;
  v_entry uuid;
  v_person public.tenant_entra_directory_people%rowtype;
  v_recipient uuid;
  v_error_names text[];
  v_first_error_entry uuid;
begin
  if p_tenant_id is null or coalesce(trim(p_message_id), '') = '' then
    raise exception 'invalid_request' using errcode = '22023';
  end if;
  insert into public.abacus_import_runs (
    tenant_id, message_id, received_at, imported_count, changed_count, error_count
  ) values (
    p_tenant_id, left(trim(p_message_id), 500), coalesce(p_received_at, timezone('utc', now())),
    coalesce(cardinality(p_imported), 0), coalesce(cardinality(p_changed), 0),
    coalesce(cardinality(p_errors), 0)
  )
  on conflict (tenant_id, message_id) do nothing
  returning id into v_run;
  if v_run is null then
    return jsonb_build_object('duplicate', true);
  end if;

  foreach v_section in array array['imported', 'changed', 'error'] loop
    v_names := case v_section
      when 'imported' then coalesce(p_imported, '{}')
      when 'changed' then coalesce(p_changed, '{}')
      else coalesce(p_errors, '{}') end;
    foreach v_name in array v_names loop
      v_name := left(trim(v_name), 200);
      continue when v_name = '';
      v_key := public.abacus_name_key(v_name);
      v_entry := public.abacus_match_entry(p_tenant_id, v_key);
      select * into v_person
      from public.tenant_entra_directory_people person
      where person.tenant_id = p_tenant_id
        and person.inactive_at is null
        and v_key <> ''
        and public.abacus_name_key(person.display_name) = v_key
      order by person.account_enabled desc nulls last, person.updated_at desc
      limit 1;
      insert into public.abacus_import_items (
        tenant_id, run_id, section, person_name, name_key, onboarding_entry_id,
        directory_object_id, directory_display_name, directory_email,
        directory_job_title, directory_department, matched_by, status
      ) values (
        p_tenant_id, v_run, v_section, v_name, v_key, v_entry,
        v_person.entra_object_id, v_person.display_name, v_person.email,
        v_person.job_title, v_person.source_department_name,
        case when v_entry is not null then 'auto' end,
        'open'
      );
      if v_section = 'error' then
        v_error_names := array_append(v_error_names, v_name);
        v_first_error_entry := coalesce(v_first_error_entry, v_entry);
      end if;
      v_person := null;
    end loop;
  end loop;

  if coalesce(cardinality(v_error_names), 0) > 0 then
    for v_recipient in select public.abacus_import_recipients(p_tenant_id) loop
      insert into public.ticket_notifications (tenant_id, user_id, ticket_id, kind, payload)
      values (
        p_tenant_id, v_recipient, null, 'onboarding.abacus_errors',
        jsonb_build_object(
          'runId', v_run,
          'count', cardinality(v_error_names),
          'names', to_jsonb(v_error_names[1:5]),
          'entryId', v_first_error_entry
        )
      );
    end loop;
  end if;

  return jsonb_build_object('runId', v_run, 'duplicate', false);
end;
$$;
revoke all on function public.record_abacus_import_report(uuid, text, timestamptz, text[], text[], text[])
  from public, anon, authenticated;
grant execute on function public.record_abacus_import_report(uuid, text, timestamptz, text[], text[], text[])
  to service_role;

-- Übersicht für Ein-/Austritte (Web).
create or replace function public.abacus_import_overview(p_tenant_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_last public.abacus_import_runs%rowtype;
  v_today date := (timezone('Europe/Zurich', now()))::date;
  v_local_hour integer := extract(hour from timezone('Europe/Zurich', now()))::integer;
  v_used boolean;
begin
  if not (
    public.has_tenant_permission(p_tenant_id, 'onboarding.manage')
    or public.can_review_abacus_import(p_tenant_id)
  ) then
    raise exception 'onboarding_access_denied' using errcode = '42501';
  end if;

  select * into v_last
  from public.abacus_import_runs run
  where run.tenant_id = p_tenant_id
  order by run.received_at desc
  limit 1;
  v_used := v_last.id is not null and v_last.received_at > now() - interval '14 days';

  return jsonb_build_object(
    'canReview', public.can_review_abacus_import(p_tenant_id),
    'lastRun', case when v_last.id is null then null else jsonb_build_object(
      'receivedAt', v_last.received_at,
      'imported', v_last.imported_count,
      'changed', v_last.changed_count,
      'errors', v_last.error_count
    ) end,
    -- Ab 08:00 Uhr ohne Report von heute.
    'reportMissing', v_used
      and v_local_hour >= 8
      and (timezone('Europe/Zurich', v_last.received_at))::date < v_today,
    -- Badges pro Ein-/Austritt: jüngster Import bzw. Fehler, Fehler-Serie.
    'badges', coalesce((
      select jsonb_agg(badge)
      from (
        select jsonb_build_object(
          'entryId', item.onboarding_entry_id,
          'importedAt', max(run.received_at) filter (where item.section = 'imported'),
          'errorAt', max(run.received_at) filter (where item.section = 'error'),
          'errorStreak', (
            -- Anzahl der jüngsten Reports in Folge mit Fehler für diesen Eintrag
            select count(*)::integer
            from (
              select runs.has_error,
                     sum(case when runs.has_error then 0 else 1 end)
                       over (order by runs.received_at desc rows unbounded preceding) as breaks
              from (
                select r.received_at,
                       exists (
                         select 1 from public.abacus_import_items i
                         where i.run_id = r.id and i.section = 'error'
                           and i.onboarding_entry_id = item.onboarding_entry_id
                       ) as has_error
                from public.abacus_import_runs r
                where r.tenant_id = p_tenant_id
                order by r.received_at desc
                limit 60
              ) runs
            ) streak
            where streak.breaks = 0
          ),
          'errorOpen', bool_or(item.section = 'error' and run.id = v_last.id)
        ) as badge
        from public.abacus_import_items item
        join public.abacus_import_runs run on run.id = item.run_id
        where item.tenant_id = p_tenant_id
          and item.onboarding_entry_id is not null
          and item.section in ('imported', 'error')
        group by item.onboarding_entry_id
      ) badges
    ), '[]'::jsonb),
    -- Karten «Mutation aus Abacus»: offene zuerst, erledigte der letzten 60 Tage.
    'changes', coalesce((
      select jsonb_agg(card order by (card->>'status') = 'confirmed', card->>'receivedAt' desc)
      from (
        select jsonb_build_object(
          'id', item.id,
          'personName', item.person_name,
          'displayName', item.directory_display_name,
          'email', item.directory_email,
          'jobTitle', item.directory_job_title,
          'department', item.directory_department,
          'inDirectory', item.directory_object_id is not null,
          'entryId', item.onboarding_entry_id,
          'receivedAt', run.received_at,
          'status', item.status,
          'confirmedAt', item.confirmed_at,
          'confirmedByName', (
            select profile.display_name from public.user_profiles profile
            where profile.id = item.confirmed_by
          )
        ) as card
        from public.abacus_import_items item
        join public.abacus_import_runs run on run.id = item.run_id
        where item.tenant_id = p_tenant_id
          and item.section = 'changed'
          and (item.status = 'open'
               or item.confirmed_at > now() - interval '60 days')
      ) cards
    ), '[]'::jsonb),
    -- Neu importiert bzw. Fehler ohne passenden Eintrag (jüngster Stand pro Name).
    'unmatched', coalesce((
      select jsonb_agg(row_data order by row_data->>'receivedAt' desc)
      from (
        select distinct on (item.name_key, item.section) jsonb_build_object(
          'id', item.id,
          'section', item.section,
          'personName', item.person_name,
          'inDirectory', item.directory_object_id is not null,
          'receivedAt', run.received_at
        ) as row_data
        from public.abacus_import_items item
        join public.abacus_import_runs run on run.id = item.run_id
        where item.tenant_id = p_tenant_id
          and item.section in ('imported', 'error')
          and item.onboarding_entry_id is null
          and item.status = 'open'
          and run.received_at > now() - interval '30 days'
          and not exists (
            select 1 from public.abacus_import_items handled
            where handled.tenant_id = p_tenant_id
              and handled.name_key = item.name_key
              and handled.section = item.section
              and (handled.status = 'dismissed' or handled.onboarding_entry_id is not null)
          )
        order by item.name_key, item.section, run.received_at desc
      ) unmatched
    ), '[]'::jsonb),
    -- Badge-Meldungen ohne passenden Eintritt (Migration 0415).
    'unmatchedBadges', public.onboarding_badge_unmatched(p_tenant_id),
    -- Eintritte in den nächsten 14 Tagen ohne «In Abacus erfasst».
    'upcomingWithoutImport', coalesce((
      select jsonb_agg(entry.id)
      from public.onboarding_entries entry
      where entry.tenant_id = p_tenant_id
        and entry.kind = 'onboarding'
        and v_used
        and entry.starts_on between v_today and v_today + 14
        and not exists (
          select 1 from public.abacus_import_items item
          where item.onboarding_entry_id = entry.id
            and item.section = 'imported'
        )
    ), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.abacus_import_overview(uuid) from public, anon;
grant execute on function public.abacus_import_overview(uuid) to authenticated;

-- «Anpassung bestätigen» (Karte bleibt als erledigt sichtbar).
create or replace function public.confirm_abacus_change(p_tenant_id uuid, p_item_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_item public.abacus_import_items%rowtype;
begin
  if not public.can_review_abacus_import(p_tenant_id) then
    raise exception 'abacus_review_denied' using errcode = '42501';
  end if;
  update public.abacus_import_items
  set status = 'confirmed', confirmed_by = auth.uid(), confirmed_at = timezone('utc', now())
  where id = p_item_id and tenant_id = p_tenant_id and section = 'changed' and status = 'open'
  returning * into v_item;
  if not found then
    raise exception 'abacus_item_not_found' using errcode = 'P0002';
  end if;
  insert into public.audit_logs (tenant_id, actor_id, action, entity_type, entity_id, severity, metadata)
  values (p_tenant_id, auth.uid(), 'onboarding.abacus_change_confirmed', 'abacus_import_item',
          v_item.id, 'info', jsonb_build_object('personName', v_item.person_name));
  return jsonb_build_object('confirmed', true);
end;
$$;
revoke all on function public.confirm_abacus_change(uuid, uuid) from public, anon;
grant execute on function public.confirm_abacus_change(uuid, uuid) to authenticated;

-- Nicht gefundene Person von Hand einem Ein-/Austritt zuordnen. Gilt auch für
-- frühere und künftige Reports derselben Person, solange der Name gleich ist.
create or replace function public.assign_abacus_item(
  p_tenant_id uuid,
  p_item_id uuid,
  p_entry_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_item public.abacus_import_items%rowtype;
  v_count integer;
begin
  if not public.can_review_abacus_import(p_tenant_id) then
    raise exception 'abacus_review_denied' using errcode = '42501';
  end if;
  select * into v_item from public.abacus_import_items
  where id = p_item_id and tenant_id = p_tenant_id;
  if not found then
    raise exception 'abacus_item_not_found' using errcode = 'P0002';
  end if;
  if not exists (
    select 1 from public.onboarding_entries
    where id = p_entry_id and tenant_id = p_tenant_id
  ) then
    raise exception 'onboarding_entry_not_found' using errcode = 'P0002';
  end if;
  update public.abacus_import_items
  set onboarding_entry_id = p_entry_id, matched_by = 'manual'
  where tenant_id = p_tenant_id
    and name_key = v_item.name_key
    and section in ('imported', 'error')
    and onboarding_entry_id is null;
  get diagnostics v_count = row_count;
  return jsonb_build_object('assigned', v_count);
end;
$$;
revoke all on function public.assign_abacus_item(uuid, uuid, uuid) from public, anon;
grant execute on function public.assign_abacus_item(uuid, uuid, uuid) to authenticated;

-- Nicht gefundene Person ausblenden (z. B. Person ohne IT-Konto).
create or replace function public.dismiss_abacus_item(p_tenant_id uuid, p_item_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not public.can_review_abacus_import(p_tenant_id) then
    raise exception 'abacus_review_denied' using errcode = '42501';
  end if;
  update public.abacus_import_items
  set status = 'dismissed', confirmed_by = auth.uid(), confirmed_at = timezone('utc', now())
  where id = p_item_id and tenant_id = p_tenant_id and section in ('imported', 'error');
  if not found then
    raise exception 'abacus_item_not_found' using errcode = 'P0002';
  end if;
  return jsonb_build_object('dismissed', true);
end;
$$;
revoke all on function public.dismiss_abacus_item(uuid, uuid) from public, anon;
grant execute on function public.dismiss_abacus_item(uuid, uuid) to authenticated;

-- Neue Ein-/Austritte: frühere Reports mit demselben Namen nachträglich
-- zuordnen (z. B. Person zuerst in Abacus, Eintritt erst später geplant).
create or replace function public.abacus_link_new_entry()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  update public.abacus_import_items item
  set onboarding_entry_id = new.id, matched_by = 'auto'
  where item.tenant_id = new.tenant_id
    and item.onboarding_entry_id is null
    and item.status = 'open'
    and item.section in ('imported', 'error')
    and item.name_key = public.abacus_name_key(new.employee_name)
    and item.name_key <> '';
  return new;
end;
$$;
revoke all on function public.abacus_link_new_entry() from public, anon, authenticated;
drop trigger if exists onboarding_entries_abacus_link on public.onboarding_entries;
create trigger onboarding_entries_abacus_link
after insert on public.onboarding_entries
for each row execute function public.abacus_link_new_entry();

-- Ab 08:00 Uhr (Schweiz): kam heute noch kein Report, eine Mitteilung an die
-- Personen mit dem Recht – nur bei Mandanten, die den Report nutzen (Report
-- in den letzten 14 Tagen), und höchstens einmal pro Tag.
create or replace function public.abacus_import_check_missing()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_today date := (timezone('Europe/Zurich', now()))::date;
  v_tenant uuid;
  v_recipient uuid;
  v_count integer := 0;
begin
  if extract(hour from timezone('Europe/Zurich', now())) < 8 then
    return 0;
  end if;
  for v_tenant in
    select run.tenant_id
    from public.abacus_import_runs run
    group by run.tenant_id
    having max(run.received_at) > now() - interval '14 days'
       and (timezone('Europe/Zurich', max(run.received_at)))::date < v_today
  loop
    insert into public.abacus_import_alerts (tenant_id, alert_date, kind)
    values (v_tenant, v_today, 'report_missing')
    on conflict do nothing;
    continue when not found;
    for v_recipient in select public.abacus_import_recipients(v_tenant) loop
      insert into public.ticket_notifications (tenant_id, user_id, ticket_id, kind, payload)
      values (v_tenant, v_recipient, null, 'onboarding.abacus_report_missing',
              jsonb_build_object('date', v_today));
      v_count := v_count + 1;
    end loop;
  end loop;
  return v_count;
end;
$$;
revoke all on function public.abacus_import_check_missing() from public, anon, authenticated;

do $cron$
begin
  if exists (select 1 from cron.job where jobname = 'nextdesk-abacus-import-missing') then
    perform cron.unschedule('nextdesk-abacus-import-missing');
  end if;
  perform cron.schedule(
    'nextdesk-abacus-import-missing',
    '21 * * * *',
    'select public.abacus_import_check_missing();'
  );
end
$cron$;

commit;
