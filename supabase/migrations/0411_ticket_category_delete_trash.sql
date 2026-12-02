begin;
set local search_path = pg_catalog, public;

-- Einstellungen → Kategorien: Die Übersicht zählt gelöschte Tickets
-- (Papierkorb) nicht mit und bietet das Löschen an, die Löschfunktion hat sie
-- aber mitgezählt und abgelehnt. Jetzt blockieren nur noch aktive Tickets;
-- Tickets im Papierkorb verlieren beim Löschen die Kategorie bzw.
-- Unterkategorie.
create or replace function public.admin_delete_ticket_category(
  p_tenant_id uuid,
  p_id uuid
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_parent uuid;
begin
  if not public.has_tenant_permission(p_tenant_id, 'department.manage') then
    raise exception 'department_manage_required' using errcode = '42501';
  end if;
  select parent_id into v_parent
  from public.ticket_categories
  where id = p_id and tenant_id = p_tenant_id;
  if not found then
    raise exception 'category_not_found' using errcode = '22023';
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
      and deleted_at is null
      and (category_id = p_id or subcategory_id = p_id)
  ) then
    raise exception 'category_in_use' using errcode = '23503';
  end if;

  -- Tickets im Papierkorb: Bezug lösen (bei einer Kategorie auch die
  -- Unterkategorie, die zu ihr gehört).
  if v_parent is null then
    update public.tickets
    set category_id = null, subcategory_id = null
    where tenant_id = p_tenant_id
      and deleted_at is not null
      and category_id = p_id;
  else
    update public.tickets
    set subcategory_id = null
    where tenant_id = p_tenant_id
      and deleted_at is not null
      and subcategory_id = p_id;
  end if;

  delete from public.ticket_categories
  where id = p_id and tenant_id = p_tenant_id;
end;
$$;
revoke all on function public.admin_delete_ticket_category(uuid, uuid) from public, anon;
grant execute on function public.admin_delete_ticket_category(uuid, uuid) to authenticated;

commit;
