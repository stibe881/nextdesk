begin;
set local search_path = pg_catalog, public;

-- Ein-/Austritte: feste Reihenfolge der Checkliste eines Eintritts –
-- Badge, ICT-Ausstattung, Konto und Zugriffe, Telefonnummer, danach
-- Abteilungsaufgaben und Übriges; Unterpunkte direkt unter ihrer Aufgabe.
-- Bisher bekamen neue Aufgaben die vordersten freien Plätze, sodass z. B.
-- «Konto und Zugriffe einrichten» vor dem Badge stand.

-- Zum Umnummerieren werden die Positionen kurz über 100 geschoben (die
-- Eindeutigkeit pro Eintritt wird sofort geprüft). Danach liegen wieder alle
-- zwischen 1 und 100.
alter table public.onboarding_tasks drop constraint onboarding_tasks_position_check;
alter table public.onboarding_tasks add constraint onboarding_tasks_position_check
  check (position between 1 and 200);

create or replace function public.onboarding_order_checklist(p_entry_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if (select count(*) from public.onboarding_tasks where entry_id = p_entry_id) > 100 then
    return;
  end if;
  update public.onboarding_tasks
  set position = position + 100
  where entry_id = p_entry_id;

  with ordered as (
    select task.id,
           row_number() over (
             order by
               case
                 when root.department_id is not null then 5
                 when root.title ilike 'badge%' then 1
                 when root.title ilike 'ICT-Ausstattung bereitstellen%' then 2
                 when root.title ilike 'Konto und Zugriffe einrichten%' then 3
                 when root.title ilike 'Telefonnummer%' then 4
                 else 5
               end,
               root.position,
               (task.parent_task_id is not null),
               case task.title
                 when 'Notebook' then 1 when 'iPhone' then 2
                 when 'iPad' then 3 when 'Surface' then 4 else 5
               end,
               task.position
           ) as slot
    from public.onboarding_tasks task
    join public.onboarding_tasks root
      on root.id = coalesce(task.parent_task_id, task.id)
    where task.entry_id = p_entry_id
  )
  update public.onboarding_tasks task
  set position = ordered.slot
  from ordered
  where ordered.id = task.id;
end;
$$;
revoke all on function public.onboarding_order_checklist(uuid)
  from public, anon, authenticated;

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
  perform public.onboarding_order_checklist(v_entry.id);
  return v_removed;
end;
$$;
revoke all on function public.onboarding_apply_checklist(uuid)
  from public, anon, authenticated;

-- Bestehende Eintritte mit offenen Aufgaben neu ordnen.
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
    perform public.onboarding_order_checklist(v_entry);
  end loop;
end
$existing$;

commit;
