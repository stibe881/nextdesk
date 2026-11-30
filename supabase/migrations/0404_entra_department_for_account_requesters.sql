begin;
set local search_path = pg_catalog, public;

-- Wer sich anmeldet und im Portal ein Ticket erfasst, erhält einen eigenen,
-- ans Konto gebundenen Kontakt (ticket_requesters.user_id, ohne E-Mail). Der
-- Verzeichnisabgleich hat die Entra-Abteilung bisher nur auf den Kontakt mit
-- derselben E-Mail-Adresse geschrieben. Portal-Tickets erschienen deshalb im
-- Bericht «Anfragende Abteilungen» unter «Ohne Abteilung», obwohl Entra eine
-- Abteilung kennt. Der Abgleich initialisiert nun zusätzlich den Kontakt der
-- verknüpften lokalen Person (local_user_id). Manuell gepflegte Werte bleiben
-- weiterhin unangetastet.
create or replace function public.sync_entra_directory_requesters(
  p_tenant_id uuid
)
returns table (
  requester_contacts_created integer,
  requester_profiles_initialized integer
)
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_contacts_created integer := 0;
  v_profiles_initialized integer := 0;
  v_account_profiles_initialized integer := 0;
begin
  if p_tenant_id is null then
    raise exception 'Invalid Entra directory tenant' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('nextdesk:entra-requesters:' || p_tenant_id::text, 0)
  );

  with candidates as (
    select
      directory.tenant_id,
      lower(btrim(directory.email)) as email,
      directory.display_name
    from public.tenant_entra_directory_people as directory
    where directory.tenant_id = p_tenant_id
      and directory.account_enabled = true
      and directory.inactive_at is null
  ), inserted as (
    insert into public.ticket_requesters (
      tenant_id, email, display_name, source
    )
    select tenant_id, email, display_name, 'entra'
    from candidates
    on conflict (tenant_id, email) where email is not null do nothing
    returning id
  )
  select count(*)::integer into v_contacts_created from inserted;

  with candidates as (
    select
      directory.tenant_id,
      lower(btrim(directory.email)) as email,
      nullif(btrim(directory.source_department_name), '') as department
    from public.tenant_entra_directory_people as directory
    where directory.tenant_id = p_tenant_id
      and directory.account_enabled = true
      and directory.inactive_at is null
  ), initialized as (
    insert into public.ticket_requester_profiles (
      requester_id, tenant_id, department
    )
    select requester.id, candidates.tenant_id, candidates.department
    from candidates
    join public.ticket_requesters as requester
      on requester.tenant_id = candidates.tenant_id
      and requester.email = candidates.email
    where candidates.department is not null
      and char_length(candidates.department) <= 120
      and candidates.department !~ '[[:cntrl:]]'
    on conflict (requester_id) do update
      set department = excluded.department
      where public.ticket_requester_profiles.department is null
        or btrim(public.ticket_requester_profiles.department) = ''
    returning requester_id
  )
  select count(*)::integer into v_profiles_initialized from initialized;

  -- Ans Konto gebundene Kontakte (Portal, Mobile-App, manuell) der verknüpften
  -- lokalen Person.
  with candidates as (
    select distinct on (directory.local_user_id)
      directory.tenant_id,
      directory.local_user_id,
      nullif(btrim(directory.source_department_name), '') as department
    from public.tenant_entra_directory_people as directory
    where directory.tenant_id = p_tenant_id
      and directory.account_enabled = true
      and directory.inactive_at is null
      and directory.local_user_id is not null
    order by directory.local_user_id, directory.last_synced_at desc
  ), initialized as (
    insert into public.ticket_requester_profiles (
      requester_id, tenant_id, department
    )
    select requester.id, candidates.tenant_id, candidates.department
    from candidates
    join public.ticket_requesters as requester
      on requester.tenant_id = candidates.tenant_id
      and requester.user_id = candidates.local_user_id
    where candidates.department is not null
      and char_length(candidates.department) <= 120
      and candidates.department !~ '[[:cntrl:]]'
    on conflict (requester_id) do update
      set department = excluded.department
      where public.ticket_requester_profiles.department is null
        or btrim(public.ticket_requester_profiles.department) = ''
    returning requester_id
  )
  select count(*)::integer into v_account_profiles_initialized from initialized;

  return query select
    v_contacts_created,
    v_profiles_initialized + v_account_profiles_initialized;
end;
$$;

revoke all on function public.sync_entra_directory_requesters(uuid)
  from public, anon, authenticated;
grant execute on function public.sync_entra_directory_requesters(uuid)
  to service_role;

comment on function public.sync_entra_directory_requesters(uuid) is
  'Materializes active Entra directory people as requester contacts and initializes only empty requester department profiles, including the account-bound contact of the linked local user.';

-- Bestehende Portal-Kontakte einmalig nachführen.
do $$
declare
  v_tenant record;
begin
  for v_tenant in
    select distinct tenant_id
    from public.tenant_entra_directory_people
  loop
    perform public.sync_entra_directory_requesters(v_tenant.tenant_id);
  end loop;
end;
$$;

commit;
