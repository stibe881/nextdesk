begin;
set local search_path = pg_catalog, public;

-- Einstellungen → Kategorien: Tickets gesammelt in eine andere Kategorie bzw.
-- Unterkategorie verschieben und Tickets ohne Kategorie pro Abteilung
-- anzeigen. Berechtigung wie bei 0405 (department.manage).

-- Übersicht: zusätzlich «Ohne Kategorie» je Abteilung.
create or replace function public.admin_ticket_category_overview(
  p_tenant_id uuid,
  p_from timestamptz,
  p_to timestamptz
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_result jsonb;
begin
  if not public.has_tenant_permission(p_tenant_id, 'department.manage') then
    raise exception 'department_manage_required' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to <= p_from then
    raise exception 'invalid_period' using errcode = '22023';
  end if;

  with counted as (
    select
      category.id,
      count(ticket.id) filter (
        where ticket.created_at >= p_from and ticket.created_at < p_to
      )::integer as in_period,
      count(ticket.id) filter (
        where ticket.created_at >= p_from and ticket.created_at < p_to
          and status.is_closed is not true
      )::integer as open_in_period,
      count(ticket.id)::integer as total
    from public.ticket_categories as category
    left join public.tickets as ticket
      on ticket.tenant_id = category.tenant_id
      and ticket.deleted_at is null
      and ticket.spam_at is null
      and (
        (category.parent_id is null and ticket.category_id = category.id)
        or (category.parent_id is not null and ticket.subcategory_id = category.id)
      )
    left join public.ticket_statuses as status on status.id = ticket.status_id
    where category.tenant_id = p_tenant_id
    group by category.id
  ), uncategorized as (
    select
      ticket.department_id,
      count(*)::integer as in_period,
      count(*) filter (where status.is_closed is not true)::integer as open_in_period
    from public.tickets as ticket
    left join public.ticket_statuses as status on status.id = ticket.status_id
    where ticket.tenant_id = p_tenant_id
      and ticket.deleted_at is null
      and ticket.spam_at is null
      and ticket.category_id is null
      and ticket.created_at >= p_from
      and ticket.created_at < p_to
    group by ticket.department_id
  )
  select jsonb_build_object(
    'departments', coalesce((
      select jsonb_agg(
        jsonb_build_object('id', department.id, 'name', department.name)
        order by department.name
      )
      from public.departments as department
      where department.tenant_id = p_tenant_id
        and department.active
    ), '[]'::jsonb),
    'categories', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', category.id,
          'departmentId', category.department_id,
          'parentId', category.parent_id,
          'name', category.name,
          'active', category.active,
          'ticketsInPeriod', counted.in_period,
          'openInPeriod', counted.open_in_period,
          'ticketsTotal', counted.total
        )
        order by category.name
      )
      from public.ticket_categories as category
      join counted on counted.id = category.id
      join public.departments as department
        on department.id = category.department_id
        and department.active
      where category.tenant_id = p_tenant_id
    ), '[]'::jsonb),
    'uncategorizedInPeriod', coalesce((select sum(in_period)::integer from uncategorized), 0),
    'uncategorized', coalesce((
      select jsonb_agg(jsonb_build_object(
        'departmentId', department_id,
        'ticketsInPeriod', in_period,
        'openInPeriod', open_in_period
      ))
      from uncategorized
    ), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;

-- Ticketliste: p_category_id null mit p_department_id = Tickets ohne Kategorie
-- dieser Abteilung. Zusätzlich die aktuelle Kategorie/Unterkategorie je Ticket.
drop function if exists public.admin_ticket_category_tickets(uuid, uuid, timestamptz, timestamptz, integer);

create or replace function public.admin_ticket_category_tickets(
  p_tenant_id uuid,
  p_category_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_limit integer default 500,
  p_department_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_parent uuid;
  v_limit integer := least(greatest(coalesce(p_limit, 500), 1), 500);
  v_result jsonb;
begin
  if not public.has_tenant_permission(p_tenant_id, 'department.manage') then
    raise exception 'department_manage_required' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to <= p_from then
    raise exception 'invalid_period' using errcode = '22023';
  end if;
  if p_category_id is null then
    if p_department_id is null then
      raise exception 'category_not_found' using errcode = '22023';
    end if;
  else
    select parent_id into v_parent
    from public.ticket_categories
    where id = p_category_id and tenant_id = p_tenant_id;
    if not found then
      raise exception 'category_not_found' using errcode = '22023';
    end if;
  end if;

  with matching as (
    select ticket.*
    from public.tickets as ticket
    where ticket.tenant_id = p_tenant_id
      and ticket.deleted_at is null
      and ticket.spam_at is null
      and ticket.created_at >= p_from
      and ticket.created_at < p_to
      and (
        (p_category_id is null
          and ticket.category_id is null
          and ticket.department_id = p_department_id)
        or (p_category_id is not null and v_parent is null
          and ticket.category_id = p_category_id)
        or (p_category_id is not null and v_parent is not null
          and ticket.subcategory_id = p_category_id)
      )
  )
  select jsonb_build_object(
    'total', (select count(*)::integer from matching),
    'tickets', coalesce((
      select jsonb_agg(item order by item ->> 'createdAt' desc)
      from (
        select jsonb_build_object(
          'id', ticket.id,
          'ticketNumber', ticket.ticket_number,
          'subject', ticket.subject,
          'createdAt', ticket.created_at,
          'resolvedAt', ticket.resolved_at,
          'statusLabel', status.label,
          'statusClosed', coalesce(status.is_closed, false),
          'categoryId', ticket.category_id,
          'subcategoryId', ticket.subcategory_id,
          'subcategoryName', subcategory.name,
          'requesterName', requester.display_name
        ) as item
        from matching as ticket
        left join public.ticket_statuses as status on status.id = ticket.status_id
        left join public.ticket_categories as subcategory
          on subcategory.id = ticket.subcategory_id
        left join public.ticket_requesters as requester
          on requester.id = ticket.requester_contact_id
        order by ticket.created_at desc
        limit v_limit
      ) as rows
    ), '[]'::jsonb)
  ) into v_result;
  return v_result;
end;
$$;

-- Tickets gesammelt verschieben. Ziel ist eine aktive Kategorie (und optional
-- eine aktive Unterkategorie davon) derselben Abteilung wie das Ticket.
-- Tickets anderer Abteilungen werden übersprungen. Jede Änderung erscheint im
-- Ticketverlauf wie eine Änderung im Ticket selbst.
create or replace function public.admin_move_ticket_categories(
  p_tenant_id uuid,
  p_ticket_ids uuid[],
  p_category_id uuid,
  p_subcategory_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_category public.ticket_categories%rowtype;
  v_subcategory_name text;
  v_ticket record;
  v_moved integer := 0;
  v_unchanged integer := 0;
  v_skipped integer := 0;
begin
  if not public.has_tenant_permission(p_tenant_id, 'department.manage') then
    raise exception 'department_manage_required' using errcode = '42501';
  end if;
  if p_ticket_ids is null or cardinality(p_ticket_ids) = 0
    or cardinality(p_ticket_ids) > 500 then
    raise exception 'invalid_ticket_selection' using errcode = '22023';
  end if;

  select * into v_category
  from public.ticket_categories
  where id = p_category_id
    and tenant_id = p_tenant_id
    and parent_id is null
    and active;
  if not found then
    raise exception 'invalid_ticket_category' using errcode = '22023';
  end if;

  if p_subcategory_id is not null then
    select name into v_subcategory_name
    from public.ticket_categories
    where id = p_subcategory_id
      and tenant_id = p_tenant_id
      and parent_id = p_category_id
      and active;
    if not found then
      raise exception 'invalid_ticket_category' using errcode = '22023';
    end if;
  end if;

  for v_ticket in
    select ticket.id, ticket.department_id, ticket.category_id, ticket.subcategory_id
    from public.tickets as ticket
    where ticket.tenant_id = p_tenant_id
      and ticket.id = any(p_ticket_ids)
      and ticket.deleted_at is null
    order by ticket.id
    for update
  loop
    if v_ticket.department_id <> v_category.department_id then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    if v_ticket.category_id is not distinct from p_category_id
      and v_ticket.subcategory_id is not distinct from p_subcategory_id then
      v_unchanged := v_unchanged + 1;
      continue;
    end if;

    update public.tickets
    set category_id = p_category_id,
        subcategory_id = p_subcategory_id,
        updated_at = timezone('utc', now())
    where id = v_ticket.id;

    insert into public.ticket_events (ticket_id, actor_id, event_type, payload)
    values (
      v_ticket.id,
      v_actor,
      'ticket.category_changed',
      jsonb_build_object(
        'previous_category_id', v_ticket.category_id,
        'previous_subcategory_id', v_ticket.subcategory_id,
        'category_id', p_category_id,
        'category_name', v_category.name,
        'subcategory_id', p_subcategory_id,
        'subcategory_name', v_subcategory_name,
        'source', 'category_settings'
      )
    );
    v_moved := v_moved + 1;
  end loop;

  -- Übersprungen: andere Abteilung, gelöscht oder nicht gefunden.
  v_skipped := (select count(distinct id)::integer from unnest(p_ticket_ids) as id)
    - v_moved - v_unchanged;

  return jsonb_build_object(
    'moved', v_moved,
    'unchanged', v_unchanged,
    'skipped', v_skipped
  );
end;
$$;

revoke all on function public.admin_ticket_category_tickets(uuid, uuid, timestamptz, timestamptz, integer, uuid) from public, anon;
grant execute on function public.admin_ticket_category_tickets(uuid, uuid, timestamptz, timestamptz, integer, uuid) to authenticated;
revoke all on function public.admin_move_ticket_categories(uuid, uuid[], uuid, uuid) from public, anon;
grant execute on function public.admin_move_ticket_categories(uuid, uuid[], uuid, uuid) to authenticated;

commit;
