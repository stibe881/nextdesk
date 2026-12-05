begin;
set local search_path = pg_catalog, public;

-- Ein-/Austritte: Mutationsmeldungen der Personal-App (PDF «Zusammenfassung
-- Personal Mutation») werden wie Ein- und Austrittsmeldungen nicht mehr zum
-- Ticket, sondern legen eine Mutation an (kind «change»). Mutationsarten und
-- Angaben kommen aus dem PDF (Edge Function exchange-mail-worker), die
-- Aufgaben wie bei einer von Hand erfassten Mutation aus den Vorlagen pro
-- Mutationsart. Eine reine Befristung (Standort/Pensum ohne neuen Standort)
-- bekommt nur die Aufgaben zur Befristung, nicht die zum Standort.

create or replace function public.create_onboarding_change_from_email(
  p_tenant_id uuid,
  p_fingerprint text,
  p_employee_name text,
  p_starts_on date,
  p_organisation_unit text,
  p_change_types text[],
  p_details jsonb,
  p_source_ticket_number text
)
returns table (created boolean, entry_id uuid)
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_existing uuid;
  v_responsible uuid;
  v_manager uuid;
  v_entry uuid;
begin
  if p_tenant_id is null or p_fingerprint is null or char_length(p_fingerprint) <> 64
    or p_starts_on is null or nullif(btrim(p_employee_name), '') is null
    or jsonb_typeof(p_details) <> 'object' then
    raise exception 'Invalid change intake' using errcode = '22023';
  end if;

  select entry.id into v_existing
  from public.onboarding_entries entry
  where entry.tenant_id = p_tenant_id and entry.fingerprint = p_fingerprint;
  if v_existing is not null then
    return query select false, v_existing;
    return;
  end if;

  v_responsible := public.onboarding_default_responsible(p_tenant_id);
  if v_responsible is null then
    raise exception 'No onboarding responsible person available' using errcode = 'P0002';
  end if;

  if (p_details ->> 'reporterUserId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    select membership.user_id into v_manager
    from public.tenant_memberships membership
    where membership.tenant_id = p_tenant_id
      and membership.status = 'active'
      and membership.user_id = (p_details ->> 'reporterUserId')::uuid;
  end if;
  v_manager := coalesce(v_manager, v_responsible);

  v_entry := public.create_onboarding_change(
    p_tenant_id, p_employee_name, p_starts_on,
    coalesce(nullif(btrim(p_organisation_unit), ''), 'Nicht angegeben'),
    'Nicht angegeben',
    v_manager, null, v_responsible, p_change_types, p_details
  );

  -- Reine Befristung: Standort-Aufgaben entfallen.
  if 'location_workload' = any(p_change_types)
     and nullif(btrim(p_details ->> 'newLocation'), '') is null then
    delete from public.onboarding_tasks task
    using public.onboarding_change_tasks template
    where task.entry_id = v_entry
      and task.tenant_id = p_tenant_id
      and template.tenant_id = p_tenant_id
      and template.change_type = 'location_workload'
      and template.title = task.title
      and template.title not ilike '%befrist%';
  end if;

  update public.onboarding_entries
  set source = 'email',
      fingerprint = p_fingerprint,
      source_ticket_number = p_source_ticket_number
  where id = v_entry and tenant_id = p_tenant_id;

  return query select true, v_entry;
end;
$$;

revoke all on function public.create_onboarding_change_from_email(
  uuid, text, text, date, text, text[], jsonb, text
) from public, anon, authenticated;
grant execute on function public.create_onboarding_change_from_email(
  uuid, text, text, date, text, text[], jsonb, text
) to service_role;

commit;
