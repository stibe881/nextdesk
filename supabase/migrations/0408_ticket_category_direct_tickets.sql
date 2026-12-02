begin;
set local search_path = pg_catalog, public;

-- Einstellungen → Kategorien: Ist eine Kategorie aufgeklappt, zählt und
-- listet sie nur ihre eigenen Tickets (ohne Unterkategorie); die Tickets der
-- Unterkategorien stehen bei diesen. Dafür bekommt die Ticketliste den
-- Filter p_direct_only.

drop function if exists public.admin_ticket_category_tickets(uuid, uuid, timestamptz, timestamptz, integer, uuid);

create or replace function public.admin_ticket_category_tickets(
  p_tenant_id uuid,
  p_category_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_limit integer default 500,
  p_department_id uuid default null,
  p_direct_only boolean default false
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
          and ticket.category_id = p_category_id
          and (not coalesce(p_direct_only, false) or ticket.subcategory_id is null))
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

revoke all on function public.admin_ticket_category_tickets(uuid, uuid, timestamptz, timestamptz, integer, uuid, boolean) from public, anon;
grant execute on function public.admin_ticket_category_tickets(uuid, uuid, timestamptz, timestamptz, integer, uuid, boolean) to authenticated;

commit;
