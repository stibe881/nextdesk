begin;
set local search_path = pg_catalog, public;

-- Ein-/Austritte: neue Checkliste für Eintritte; enthalten sind nur noch
--   * Badge bereitstellen (bei Meldungen per PDF nur, wenn ein Badge bestellt
--     ist; Badge-ID und Unterpunkt kommen aus der Badge-Mail, Migration 0415)
--   * ICT-Ausstattung bereitstellen mit je einem Unterpunkt für Notebook,
--     iPhone, iPad und Surface, sofern im PDF unter «ICT-Ausstattung» bestellt
--   * Konto und Zugriffe einrichten mit dem Unterpunkt «Team in MS Teams
--     zuweisen»
--   * Telefonnummer in MS Teams zuweisen (wenn ein iPhone bzw. Telefon
--     bestellt ist)
-- Alles andere aus Vorlage und PDF entfällt. Abteilungsaufgaben (Einstellung
-- «Abteilungsaufgaben») bleiben bestehen. Austritte und Mutationen sind nicht
-- betroffen. Offene Eintritte werden umgestellt; erledigte Aufgaben bleiben.

-- Niedrigste freie Position (Reihenfolge der Checkliste in der App).
create or replace function public.onboarding_lowest_free_task_position(p_entry_id uuid)
returns integer
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select min(slot)
  from generate_series(1, 100) slot
  where not exists (
    select 1 from public.onboarding_tasks task
    where task.entry_id = p_entry_id and task.position = slot
  );
$$;
revoke all on function public.onboarding_lowest_free_task_position(uuid)
  from public, anon, authenticated;

/**
 * Legt eine Aufgabe (oder einen Unterpunkt) an, falls es sie noch nicht gibt.
 * Gesucht wird über das Titelmuster (z. B. «ICT-Ausstattung bereitstellen%»,
 * auch frühere Titel mit Zusatz). Gibt die ID zurück.
 */
create or replace function public.onboarding_ensure_task(
  p_entry public.onboarding_entries,
  p_parent_id uuid,
  p_pattern text,
  p_title text,
  p_due_offset_days integer
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_id uuid;
  v_position integer;
begin
  select task.id into v_id
  from public.onboarding_tasks task
  where task.entry_id = p_entry.id
    and task.department_id is null
    and task.parent_task_id is not distinct from p_parent_id
    and task.title ilike p_pattern
  order by task.position
  limit 1;
  if v_id is not null then
    return v_id;
  end if;
  v_position := public.onboarding_lowest_free_task_position(p_entry.id);
  if v_position is null then
    return null;
  end if;
  insert into public.onboarding_tasks (
    tenant_id, entry_id, parent_task_id, title, due_on, responsible_user_id, position
  ) values (
    p_entry.tenant_id, p_entry.id, p_parent_id, p_title,
    p_entry.starts_on + p_due_offset_days, p_entry.ict_responsible_user_id, v_position
  )
  returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.onboarding_ensure_task(public.onboarding_entries, uuid, text, text, integer)
  from public, anon, authenticated;

/**
 * Bringt einen Eintritt auf die Checkliste. Entfernt offene Aufgaben, die
 * nicht (mehr) dazugehören – ausser Abteilungsaufgaben, erledigten Aufgaben
 * und Aufgaben mit Reservation oder Ausnahmeticket – und ergänzt fehlende.
 */
create or replace function public.onboarding_apply_checklist(p_entry_id uuid)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_entry public.onboarding_entries%rowtype;
  v_equipment text;
  v_from_pdf boolean;
  v_badge boolean;
  v_phone boolean;
  v_location text;
  v_ict uuid;
  v_account uuid;
  v_removed integer;
begin
  select * into v_entry from public.onboarding_entries where id = p_entry_id;
  if v_entry.id is null or v_entry.kind <> 'onboarding' then
    return 0;
  end if;
  v_equipment := lower(coalesce(v_entry.details ->> 'ictEquipment', ''));
  v_from_pdf := v_entry.details ? 'needsBadge';
  v_badge := not v_from_pdf or coalesce((v_entry.details ->> 'needsBadge')::boolean, false);
  v_phone := v_equipment ~ '(iphone|telefon|natel|handy|smartphone)';
  v_location := nullif(btrim(coalesce(v_entry.details ->> 'location', '')), '');

  delete from public.onboarding_tasks task
  where task.entry_id = v_entry.id
    and task.department_id is null
    and task.parent_task_id is null
    and task.status <> 'completed'
    and not (
      (v_badge and task.title ilike 'badge%')
      or task.title ilike 'ICT-Ausstattung bereitstellen%'
      or task.title ilike 'Konto und Zugriffe einrichten%'
      or (v_phone and task.title ilike 'Telefonnummer%')
    )
    -- Erledigte Unterpunkte halten ihre Aufgabe (z. B. Badge-ID).
    and not exists (
      select 1 from public.onboarding_tasks child
      where child.parent_task_id = task.id and child.status = 'completed'
    )
    and not exists (
      select 1 from public.inventory_source_reservations reservation
      where reservation.onboarding_task_id = task.id
    )
    and not exists (
      select 1 from public.onboarding_exception_tickets exception
      where exception.task_id = task.id
    );
  get diagnostics v_removed = row_count;

  if v_badge then
    perform public.onboarding_ensure_task(
      v_entry, null, 'badge%',
      case when v_location is null then 'Badge bereitstellen'
           else left('Badge bereitstellen: ' || v_location, 240) end,
      -3
    );
  end if;

  v_ict := public.onboarding_ensure_task(
    v_entry, null, 'ICT-Ausstattung bereitstellen%', 'ICT-Ausstattung bereitstellen', -7
  );
  if v_ict is not null then
    -- Die Geräte stehen jetzt als Unterpunkte («… bereitstellen: Notebook»).
    update public.onboarding_tasks
    set title = 'ICT-Ausstattung bereitstellen', updated_at = timezone('utc', now())
    where id = v_ict and status <> 'completed' and title <> 'ICT-Ausstattung bereitstellen';
    if v_equipment ~ '(notebook|laptop)' then
      perform public.onboarding_ensure_task(v_entry, v_ict, 'Notebook%', 'Notebook', -7);
    end if;
    if v_equipment ~ 'iphone' then
      perform public.onboarding_ensure_task(v_entry, v_ict, 'iPhone%', 'iPhone', -7);
    end if;
    if v_equipment ~ 'ipad' then
      perform public.onboarding_ensure_task(v_entry, v_ict, 'iPad%', 'iPad', -7);
    end if;
    if v_equipment ~ 'surface' then
      perform public.onboarding_ensure_task(v_entry, v_ict, 'Surface%', 'Surface', -7);
    end if;
  end if;

  v_account := public.onboarding_ensure_task(
    v_entry, null, 'Konto und Zugriffe einrichten%', 'Konto und Zugriffe einrichten', -5
  );
  if v_account is not null then
    perform public.onboarding_ensure_task(
      v_entry, v_account, 'Team in MS Teams zuweisen%', 'Team in MS Teams zuweisen', -5
    );
  end if;

  if v_phone then
    perform public.onboarding_ensure_task(
      v_entry, null, 'Telefonnummer%', 'Telefonnummer in MS Teams zuweisen', -2
    );
  end if;
  return v_removed;
end;
$$;
revoke all on function public.onboarding_apply_checklist(uuid)
  from public, anon, authenticated;

-- Neue Eintritte: am Ende der Transaktion, wenn Vorlage, PDF-Angaben und
-- Abteilungsaufgaben gespeichert sind (Trigger-Reihenfolge nach Name: nach
-- «onboarding_add_department_tasks»).
create or replace function public.onboarding_apply_checklist_trigger()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform public.onboarding_apply_checklist(new.id);
  return null;
end;
$$;
revoke all on function public.onboarding_apply_checklist_trigger() from public, anon, authenticated;

drop trigger if exists onboarding_apply_checklist on public.onboarding_entries;
create constraint trigger onboarding_apply_checklist
after insert on public.onboarding_entries
deferrable initially deferred
for each row execute function public.onboarding_apply_checklist_trigger();

-- Offene Eintritte umstellen (mindestens eine offene Aufgabe).
do $existing$
declare
  v_entry uuid;
begin
  for v_entry in
    select entry.id
    from public.onboarding_entries entry
    where entry.kind = 'onboarding'
      and exists (
        select 1 from public.onboarding_tasks task
        where task.entry_id = entry.id and task.status <> 'completed'
      )
  loop
    perform public.onboarding_apply_checklist(v_entry);
  end loop;
end
$existing$;

commit;
