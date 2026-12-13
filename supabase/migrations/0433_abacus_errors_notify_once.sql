begin;
set local search_path = pg_catalog, public;

-- Abacus-Import: Fehler nur einmal melden. Wer im vorherigen Report schon
-- unter den Fehlern stand, löst keine neue Mitteilung (Glocke, Push, Mail) aus.
create or replace function public.record_abacus_import_report(p_tenant_id uuid, p_message_id text, p_received_at timestamp with time zone, p_imported text[], p_changed text[], p_errors text[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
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
      -- Mitteilung nur für neue Fehler: Stand die Person schon im letzten
      -- Report mit Inhalt unter den Fehlern, wurde sie bereits gemeldet.
      if v_section = 'error' and not (
        v_key <> '' and exists (
          select 1 from public.abacus_import_items earlier
          where earlier.tenant_id = p_tenant_id
            and earlier.section = 'error'
            and earlier.name_key = v_key
            and earlier.run_id = (
              -- Letzter vorheriger Report mit Inhalt (leere Mails zählen nicht).
              select run.id from public.abacus_import_runs run
              where run.tenant_id = p_tenant_id
                and run.id <> v_run
                and run.received_at <= coalesce(p_received_at, timezone('utc', now()))
                and run.imported_count + run.changed_count + run.error_count > 0
              order by run.received_at desc
              limit 1
            )
        )
      ) then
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
$function$;

commit;
