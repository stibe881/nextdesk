begin;
set local search_path = pg_catalog, public;

-- Abacus-Import: Meldung an HR statt Bestätigung in nextDesk
--
-- * Einstellungen pro Mandant (abacus_import_settings): Adresse der
--   Personalabteilung (HR) und Personen, die nie erscheinen sollen.
-- * «HR melden» (send_abacus_hr_notice): speichert die Meldung und stellt eine
--   Mail an die HR-Adresse in die Warteschlange des Exchange-Postfachs
--   (mail_messages.kind = 'abacus_hr_notice'). Die Mail enthält den Button
--   «Anpassung bestätigen» (Link /#hr-bestaetigung=<token>); bestätigt HR,
--   verschwindet die Karte (abacus_hr_notice_confirm, über die öffentliche
--   Edge Function abacus-hr-confirm).
-- * Eine Person, die im vorherigen Report schon unter «angepasst» stand oder
--   noch eine offene Karte hat, erhält keine zweite Karte (status
--   'repeated').

create table if not exists public.abacus_import_settings (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  hr_email text check (
    hr_email is null
    or (char_length(hr_email) <= 254 and hr_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$')
  ),
  ignored_names text[] not null default '{}'::text[]
    check (cardinality(ignored_names) <= 200),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default timezone('utc', now())
);
alter table public.abacus_import_settings enable row level security;
revoke all on public.abacus_import_settings from anon, authenticated;

-- Sonnenberg: Personalabteilung und Geschäftsführung (erscheint nie).
insert into public.abacus_import_settings (tenant_id, hr_email, ignored_names)
select distinct run.tenant_id, 'personal-zd@sonnenberg-baar.ch', array['Della Rossa Roman']
from public.abacus_import_runs run
join public.tenants tenant on tenant.id = run.tenant_id
where tenant.name ilike '%sonnenberg%'
on conflict (tenant_id) do nothing;

alter table public.abacus_import_items drop constraint if exists abacus_import_items_status_check;
alter table public.abacus_import_items add constraint abacus_import_items_status_check
  check (status in ('open', 'confirmed', 'dismissed', 'repeated'));

-- Bisherige Doppel: pro Person nur die jüngste bestätigte Karte behalten,
-- ältere bestätigte und offene Doppel werden zu Wiederholungen.
update public.abacus_import_items item
set status = 'repeated'
where item.section = 'changed'
  and item.status in ('confirmed', 'open')
  and exists (
    select 1
    from public.abacus_import_items later
    join public.abacus_import_runs later_run on later_run.id = later.run_id
    join public.abacus_import_runs run on run.id = item.run_id
    where later.tenant_id = item.tenant_id
      and later.section = 'changed'
      and later.name_key = item.name_key
      and later.id <> item.id
      and later.status in ('confirmed', 'open')
      and (later.status = 'open') >= (item.status = 'open')
      and later_run.received_at > run.received_at
  );

create table if not exists public.abacus_hr_notices (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  item_id uuid not null references public.abacus_import_items(id) on delete cascade,
  person_name text not null,
  message text not null check (char_length(message) between 1 and 4000),
  recipient text not null,
  token text not null unique default encode(extensions.gen_random_bytes(32), 'hex'),
  sent_by uuid references auth.users(id) on delete set null,
  sent_at timestamptz not null default timezone('utc', now()),
  confirmed_at timestamptz
);
create index if not exists abacus_hr_notices_item_idx
  on public.abacus_hr_notices (item_id, sent_at desc);
alter table public.abacus_hr_notices enable row level security;
revoke all on public.abacus_hr_notices from anon, authenticated;

alter table public.mail_messages
  add column if not exists abacus_hr_notice_id uuid
    references public.abacus_hr_notices(id) on delete cascade;
alter table public.mail_messages drop constraint if exists mail_messages_kind_check;
alter table public.mail_messages add constraint mail_messages_kind_check
  check (kind in (
    'new_ticket', 'reply', 'acknowledgement', 'agent_reply', 'resolution', 'test',
    'department_question', 'department_answer', 'ticket_copy', 'notification',
    'security_notice', 'status_confirmation', 'status_change', 'rating_reminder',
    'merge_notice', 'ticket_forward', 'split_notice', 'abacus_hr_notice'
  ));

-- Person steht auf der Liste «nie anzeigen».
create or replace function public.abacus_name_ignored(p_tenant_id uuid, p_name_key text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
    select 1
    from public.abacus_import_settings setting,
         unnest(setting.ignored_names) as ignored(name)
    where setting.tenant_id = p_tenant_id
      and p_name_key <> ''
      and public.abacus_name_key(ignored.name) = p_name_key
  );
$$;
revoke all on function public.abacus_name_ignored(uuid, text) from public, anon, authenticated;

-- Letzte HR-Meldung zu einer Karte bzw. zu einer Person (nicht gefunden).
create or replace function public.abacus_hr_notice_info(p_item_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object(
    'sentAt', notice.sent_at,
    'sentByName', (
      select profile.display_name from public.user_profiles profile
      where profile.id = notice.sent_by
    ),
    'recipient', notice.recipient,
    'message', notice.message,
    'confirmedAt', notice.confirmed_at
  )
  from public.abacus_hr_notices notice
  where notice.item_id = p_item_id
  order by notice.sent_at desc
  limit 1;
$$;
revoke all on function public.abacus_hr_notice_info(uuid) from public, anon, authenticated;

create or replace function public.abacus_hr_notice_info_by_name(
  p_tenant_id uuid,
  p_name_key text,
  p_section text
)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select public.abacus_hr_notice_info(notice.item_id)
  from public.abacus_hr_notices notice
  join public.abacus_import_items item on item.id = notice.item_id
  where notice.tenant_id = p_tenant_id
    and item.name_key = p_name_key
    and item.section = p_section
  order by notice.sent_at desc
  limit 1;
$$;
revoke all on function public.abacus_hr_notice_info_by_name(uuid, text, text) from public, anon, authenticated;

-- Einstellungen lesen und speichern (Recht onboarding.abacus.review).
create or replace function public.abacus_import_settings_get(p_tenant_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not public.can_review_abacus_import(p_tenant_id) then
    raise exception 'abacus_review_denied' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_build_object(
      'hrEmail', setting.hr_email,
      'ignoredNames', to_jsonb(setting.ignored_names)
    )
    from public.abacus_import_settings setting
    where setting.tenant_id = p_tenant_id
  ), jsonb_build_object('hrEmail', null, 'ignoredNames', '[]'::jsonb));
end;
$$;
revoke all on function public.abacus_import_settings_get(uuid) from public, anon;
grant execute on function public.abacus_import_settings_get(uuid) to authenticated;

create or replace function public.abacus_import_settings_save(
  p_tenant_id uuid,
  p_hr_email text,
  p_ignored_names text[]
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_email text := nullif(lower(trim(coalesce(p_hr_email, ''))), '');
  v_names text[];
begin
  if not public.can_review_abacus_import(p_tenant_id) then
    raise exception 'abacus_review_denied' using errcode = '42501';
  end if;
  if v_email is not null
     and (char_length(v_email) > 254 or v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$') then
    raise exception 'abacus_hr_email_invalid' using errcode = '22023';
  end if;
  select coalesce(array_agg(distinct left(trim(name), 200)), '{}')
    into v_names
  from unnest(coalesce(p_ignored_names, '{}')) as name
  where trim(name) <> '';
  if cardinality(v_names) > 200 then
    raise exception 'abacus_ignored_names_too_many' using errcode = '22023';
  end if;
  insert into public.abacus_import_settings (tenant_id, hr_email, ignored_names, updated_by, updated_at)
  values (p_tenant_id, v_email, v_names, auth.uid(), timezone('utc', now()))
  on conflict (tenant_id) do update
  set hr_email = excluded.hr_email,
      ignored_names = excluded.ignored_names,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at;
  return jsonb_build_object('hrEmail', v_email, 'ignoredNames', to_jsonb(v_names));
end;
$$;
revoke all on function public.abacus_import_settings_save(uuid, text, text[]) from public, anon;
grant execute on function public.abacus_import_settings_save(uuid, text, text[]) to authenticated;

-- «HR melden»: Meldung speichern und Mail an die HR-Adresse senden.
create or replace function public.send_abacus_hr_notice(
  p_tenant_id uuid,
  p_item_id uuid,
  p_message text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_item public.abacus_import_items%rowtype;
  v_email text;
  v_channel record;
  v_notice uuid;
  v_message text := trim(coalesce(p_message, ''));
  v_name text;
begin
  if not public.can_review_abacus_import(p_tenant_id) then
    raise exception 'abacus_review_denied' using errcode = '42501';
  end if;
  if v_message = '' or char_length(v_message) > 4000 then
    raise exception 'abacus_hr_message_invalid' using errcode = '22023';
  end if;
  select * into v_item
  from public.abacus_import_items
  where id = p_item_id and tenant_id = p_tenant_id and status = 'open';
  if not found then
    raise exception 'abacus_item_not_found' using errcode = 'P0002';
  end if;
  select setting.hr_email into v_email
  from public.abacus_import_settings setting
  where setting.tenant_id = p_tenant_id;
  if v_email is null then
    raise exception 'abacus_hr_email_missing' using errcode = '22023';
  end if;
  select channel.id, channel.mailbox_address, channel.configuration_version
    into v_channel
  from public.exchange_mail_channels channel
  where channel.tenant_id = p_tenant_id
    and channel.status = 'active'
    and channel.deleted_at is null
    and channel.access_mode = 'delegated'
  order by channel.created_at
  limit 1;
  if not found or not public.exchange_mail_feature_enabled(p_tenant_id) then
    raise exception 'abacus_mail_channel_missing' using errcode = '22023';
  end if;
  v_name := coalesce(v_item.directory_display_name, v_item.person_name);

  insert into public.abacus_hr_notices (tenant_id, item_id, person_name, message, recipient, sent_by)
  values (p_tenant_id, v_item.id, v_name, v_message, v_email, auth.uid())
  returning id into v_notice;

  insert into public.mail_messages (
    tenant_id, channel_id, exchange_configuration_version, direction, kind,
    abacus_hr_notice_id, from_address, to_addresses, subject
  ) values (
    p_tenant_id, v_channel.id, v_channel.configuration_version, 'outbound',
    'abacus_hr_notice', v_notice, v_channel.mailbox_address, array[v_email],
    left('Anpassungen bei ' || v_name, 250)
  );

  insert into public.audit_logs (tenant_id, actor_id, action, entity_type, entity_id, severity, metadata)
  values (p_tenant_id, auth.uid(), 'onboarding.abacus_hr_notice_sent', 'abacus_import_item',
          v_item.id, 'info', jsonb_build_object('personName', v_name, 'recipient', v_email));
  return jsonb_build_object('sent', true, 'recipient', v_email);
end;
$$;
revoke all on function public.send_abacus_hr_notice(uuid, uuid, text) from public, anon;
grant execute on function public.send_abacus_hr_notice(uuid, uuid, text) to authenticated;

-- Öffentlicher Link aus der Mail (nur über die Edge Function abacus-hr-confirm).
create or replace function public.abacus_hr_notice_preview(p_token text)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce((
    select jsonb_build_object(
      'state', case
        when notice.confirmed_at is not null then 'done'
        when item.status <> 'open' then 'closed'
        else 'open' end,
      'personName', notice.person_name,
      'message', notice.message,
      'sentAt', notice.sent_at
    )
    from public.abacus_hr_notices notice
    join public.abacus_import_items item on item.id = notice.item_id
    where p_token ~ '^[0-9a-f]{64}$'
      and notice.token = p_token
  ), jsonb_build_object('state', 'invalid'));
$$;
revoke all on function public.abacus_hr_notice_preview(text) from public, anon, authenticated;
grant execute on function public.abacus_hr_notice_preview(text) to service_role;

create or replace function public.abacus_hr_notice_confirm(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_notice public.abacus_hr_notices%rowtype;
  v_item public.abacus_import_items%rowtype;
  v_now timestamptz := timezone('utc', now());
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('state', 'invalid');
  end if;
  select * into v_notice from public.abacus_hr_notices
  where token = p_token
  for update;
  if not found then
    return jsonb_build_object('state', 'invalid');
  end if;
  if v_notice.confirmed_at is not null then
    return jsonb_build_object('state', 'done', 'personName', v_notice.person_name);
  end if;
  update public.abacus_hr_notices set confirmed_at = v_now where id = v_notice.id;
  select * into v_item from public.abacus_import_items where id = v_notice.item_id;
  if v_item.section = 'changed' then
    update public.abacus_import_items
    set status = 'confirmed', confirmed_by = null, confirmed_at = v_now
    where id = v_item.id and status = 'open';
  else
    -- Nicht gefunden: die Person verschwindet aus der Liste.
    update public.abacus_import_items
    set status = 'dismissed', confirmed_by = null, confirmed_at = v_now
    where tenant_id = v_item.tenant_id
      and name_key = v_item.name_key
      and section = v_item.section
      and status = 'open';
  end if;
  insert into public.audit_logs (tenant_id, actor_id, action, entity_type, entity_id, severity, metadata)
  values (v_notice.tenant_id, null, 'onboarding.abacus_hr_notice_confirmed', 'abacus_import_item',
          v_item.id, 'info', jsonb_build_object('personName', v_notice.person_name, 'recipient', v_notice.recipient));
  return jsonb_build_object('state', 'done', 'personName', v_notice.person_name, 'confirmed', true);
end;
$$;
revoke all on function public.abacus_hr_notice_confirm(text) from public, anon, authenticated;
grant execute on function public.abacus_hr_notice_confirm(text) to service_role;

-- Report speichern: Wiederholungen ohne neue Karte.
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
  v_prev_run uuid;
  v_status text;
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

  -- Vorheriger Report: wer dort schon unter «angepasst» stand, ist dieselbe
  -- Anpassung (keine zweite Karte).
  select run.id into v_prev_run
  from public.abacus_import_runs run
  where run.tenant_id = p_tenant_id
    and run.id <> v_run
    and run.received_at <= coalesce(p_received_at, timezone('utc', now()))
  order by run.received_at desc
  limit 1;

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
      v_status := 'open';
      if v_section = 'changed' and v_key <> '' and exists (
        select 1 from public.abacus_import_items earlier
        where earlier.tenant_id = p_tenant_id
          and earlier.section = 'changed'
          and earlier.name_key = v_key
          and earlier.run_id <> v_run
          and (earlier.run_id = v_prev_run or earlier.status = 'open')
      ) then
        v_status := 'repeated';
      end if;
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
        v_status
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

-- Übersicht: ohne Wiederholungen und ausgeschlossene Personen, mit HR-Meldung.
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
    'hrEmail', (
      select setting.hr_email from public.abacus_import_settings setting
      where setting.tenant_id = p_tenant_id
    ),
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
          ),
          'hrNotice', public.abacus_hr_notice_info(item.id)
        ) as card
        from public.abacus_import_items item
        join public.abacus_import_runs run on run.id = item.run_id
        where item.tenant_id = p_tenant_id
          and item.section = 'changed'
          and not public.abacus_name_ignored(p_tenant_id, item.name_key)
          and (item.status = 'open'
               or (item.status = 'confirmed'
                   and item.confirmed_at > now() - interval '60 days'))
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
          'receivedAt', run.received_at,
          'hrNotice', public.abacus_hr_notice_info_by_name(p_tenant_id, item.name_key, item.section)
        ) as row_data
        from public.abacus_import_items item
        join public.abacus_import_runs run on run.id = item.run_id
        where item.tenant_id = p_tenant_id
          and item.section in ('imported', 'error')
          and item.onboarding_entry_id is null
          and item.status = 'open'
          and run.received_at > now() - interval '30 days'
          and not public.abacus_name_ignored(p_tenant_id, item.name_key)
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

commit;
