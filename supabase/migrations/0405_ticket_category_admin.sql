begin;
set local search_path = pg_catalog, public;

-- Kategorien und Unterkategorien in den Einstellungen verwalten und pro
-- Kategorie die Tickets eines Zeitraums ansehen. Berechtigt ist, wer
-- Abteilungen des Mandanten verwalten darf (department.manage), wie bei den
-- bestehenden Richtlinien auf ticket_categories. Gelöschte Tickets und Spam
-- werden nicht gezählt.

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
    'uncategorizedInPeriod', (
      select count(*)::integer
      from public.tickets as ticket
      where ticket.tenant_id = p_tenant_id
        and ticket.deleted_at is null
        and ticket.spam_at is null
        and ticket.category_id is null
        and ticket.created_at >= p_from
        and ticket.created_at < p_to
    )
  ) into v_result;

  return v_result;
end;
$$;

-- Neu anlegen (p_id null) oder umbenennen bzw. (de)aktivieren. Die Ebene
-- (Kategorie/Unterkategorie) wird beim Anlegen festgelegt und danach nicht
-- mehr verändert; die bestehenden Trigger prüfen die Hierarchie zusätzlich.
create or replace function public.admin_save_ticket_category(
  p_tenant_id uuid,
  p_id uuid,
  p_department_id uuid,
  p_parent_id uuid,
  p_name text,
  p_active boolean
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_name text := btrim(coalesce(p_name, ''));
  v_id uuid;
begin
  if not public.has_tenant_permission(p_tenant_id, 'department.manage') then
    raise exception 'department_manage_required' using errcode = '42501';
  end if;
  if char_length(v_name) < 2 or char_length(v_name) > 120
    or v_name ~ '[[:cntrl:]]' then
    raise exception 'invalid_category_name' using errcode = '22023';
  end if;

  if p_id is null then
    if not exists (
      select 1 from public.departments
      where id = p_department_id and tenant_id = p_tenant_id and active
    ) then
      raise exception 'department_not_found' using errcode = '22023';
    end if;
    if p_parent_id is not null and not exists (
      select 1 from public.ticket_categories
      where id = p_parent_id
        and tenant_id = p_tenant_id
        and department_id = p_department_id
        and parent_id is null
    ) then
      raise exception 'invalid_category_parent' using errcode = '22023';
    end if;
    insert into public.ticket_categories (
      tenant_id, department_id, parent_id, name, active
    ) values (
      p_tenant_id, p_department_id, p_parent_id, v_name, coalesce(p_active, true)
    )
    returning id into v_id;
    return v_id;
  end if;

  update public.ticket_categories
  set name = v_name,
      active = coalesce(p_active, active),
      updated_at = timezone('utc', now())
  where id = p_id and tenant_id = p_tenant_id
  returning id into v_id;
  if v_id is null then
    raise exception 'category_not_found' using errcode = '22023';
  end if;
  return v_id;
exception
  when unique_violation then
    raise exception 'category_name_taken' using errcode = '23505';
end;
$$;

-- Löschen nur, solange weder Tickets noch Unterkategorien daran hängen.
-- Sonst bleibt nur das Deaktivieren, damit Auswertungen erhalten bleiben.
create or replace function public.admin_delete_ticket_category(
  p_tenant_id uuid,
  p_id uuid
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not public.has_tenant_permission(p_tenant_id, 'department.manage') then
    raise exception 'department_manage_required' using errcode = '42501';
  end if;
  if exists (
    select 1 from public.ticket_categories
    where parent_id = p_id and tenant_id = p_tenant_id
  ) then
    raise exception 'category_has_subcategories' using errcode = '23503';
  end if;
  if exists (
    select 1 from public.tickets
    where tenant_id = p_tenant_id
      and (category_id = p_id or subcategory_id = p_id)
  ) then
    raise exception 'category_in_use' using errcode = '23503';
  end if;
  delete from public.ticket_categories
  where id = p_id and tenant_id = p_tenant_id;
  if not found then
    raise exception 'category_not_found' using errcode = '22023';
  end if;
end;
$$;

-- Tickets einer Kategorie (inkl. ihrer Unterkategorien) oder einer
-- Unterkategorie im Zeitraum, neueste zuerst.
create or replace function public.admin_ticket_category_tickets(
  p_tenant_id uuid,
  p_category_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_limit integer default 500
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
  select parent_id into v_parent
  from public.ticket_categories
  where id = p_category_id and tenant_id = p_tenant_id;
  if not found then
    raise exception 'category_not_found' using errcode = '22023';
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
        (v_parent is null and ticket.category_id = p_category_id)
        or (v_parent is not null and ticket.subcategory_id = p_category_id)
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

revoke all on function public.admin_ticket_category_overview(uuid, timestamptz, timestamptz) from public, anon;
grant execute on function public.admin_ticket_category_overview(uuid, timestamptz, timestamptz) to authenticated;
revoke all on function public.admin_save_ticket_category(uuid, uuid, uuid, uuid, text, boolean) from public, anon;
grant execute on function public.admin_save_ticket_category(uuid, uuid, uuid, uuid, text, boolean) to authenticated;
revoke all on function public.admin_delete_ticket_category(uuid, uuid) from public, anon;
grant execute on function public.admin_delete_ticket_category(uuid, uuid) to authenticated;
revoke all on function public.admin_ticket_category_tickets(uuid, uuid, timestamptz, timestamptz, integer) from public, anon;
grant execute on function public.admin_ticket_category_tickets(uuid, uuid, timestamptz, timestamptz, integer) to authenticated;

commit;
