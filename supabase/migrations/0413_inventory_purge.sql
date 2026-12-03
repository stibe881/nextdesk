begin;
set local search_path = pg_catalog, public;

-- Lager: archivierte Lager und Lagerplätze endgültig löschen (auch aus dem
-- Archiv). Erlaubt nur ohne Verlauf: Hat ein Lagerplatz Buchungen,
-- Reservationen, Inventuren, Regeln oder Bereichsbuchungen, bleibt er
-- archiviert, damit die Nachvollziehbarkeit erhalten bleibt. Verweise in
-- Shop-Bestellungen, Rücknahmen und Automatik-Einstellungen werden geleert.
-- Recht: inventory.manage.

create or replace function public.inventory_location_has_history(p_location_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select exists (select 1 from public.inventory_event_lines where location_id = p_location_id)
      or exists (select 1 from public.inventory_stock_balances
                 where location_id = p_location_id
                   and (physical_quantity <> 0 or reserved_quantity <> 0))
      or exists (select 1 from public.inventory_reservations where location_id = p_location_id)
      or exists (select 1 from public.inventory_counts where location_id = p_location_id)
      or exists (select 1 from public.inventory_source_reservation_rules where location_id = p_location_id)
      or exists (select 1 from public.inventory_source_reservations where location_id = p_location_id)
      or exists (select 1 from public.inventory_placements where anchor_location_id = p_location_id)
      or exists (select 1 from public.inventory_placement_slots where location_id = p_location_id);
$$;
revoke all on function public.inventory_location_has_history(uuid)
  from public, anon, authenticated;

-- Löscht einen Lagerplatz ohne Verlauf (ohne Berechtigungsprüfung, intern).
create or replace function public.inventory_purge_location_row(
  p_tenant_id uuid,
  p_location_id uuid
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  delete from public.inventory_stock_balances
  where location_id = p_location_id
    and physical_quantity = 0
    and reserved_quantity = 0;
  delete from public.inventory_locations
  where id = p_location_id and tenant_id = p_tenant_id;
end;
$$;
revoke all on function public.inventory_purge_location_row(uuid, uuid)
  from public, anon, authenticated;

create or replace function public.purge_inventory_location(
  p_tenant_id uuid,
  p_location_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_location public.inventory_locations%rowtype;
  v_warehouse_active boolean;
begin
  if not public.has_tenant_permission(p_tenant_id, 'inventory.manage') then
    raise exception 'inventory_manage_required' using errcode = '42501';
  end if;
  select * into v_location
  from public.inventory_locations
  where id = p_location_id and tenant_id = p_tenant_id
  for update;
  if not found then
    raise exception 'inventory_location_not_found' using errcode = 'P0002';
  end if;
  select warehouse.active into v_warehouse_active
  from public.inventory_warehouses warehouse
  where warehouse.id = v_location.warehouse_id;
  -- Nur aus dem Archiv: der Platz selbst oder sein Lager ist archiviert.
  if v_location.active and coalesce(v_warehouse_active, true) then
    raise exception 'inventory_location_not_archived' using errcode = '22023';
  end if;
  if public.inventory_location_has_history(p_location_id) then
    raise exception 'inventory_location_has_history' using errcode = '23503';
  end if;
  perform public.inventory_purge_location_row(p_tenant_id, p_location_id);
  insert into public.audit_logs (
    tenant_id, actor_id, action, entity_type, entity_id, severity, metadata
  ) values (
    p_tenant_id, auth.uid(), 'inventory.location_purged',
    'inventory_location', p_location_id, 'warning',
    jsonb_build_object('name', v_location.name, 'warehouseId', v_location.warehouse_id)
  );
  return jsonb_build_object('purged', 1);
end;
$$;
revoke all on function public.purge_inventory_location(uuid, uuid) from public, anon;
grant execute on function public.purge_inventory_location(uuid, uuid) to authenticated;

create or replace function public.purge_inventory_warehouse(
  p_tenant_id uuid,
  p_warehouse_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_warehouse public.inventory_warehouses%rowtype;
  v_blocked integer;
  v_location record;
  v_purged integer := 0;
begin
  if not public.has_tenant_permission(p_tenant_id, 'inventory.manage') then
    raise exception 'inventory_manage_required' using errcode = '42501';
  end if;
  select * into v_warehouse
  from public.inventory_warehouses
  where id = p_warehouse_id and tenant_id = p_tenant_id
  for update;
  if not found then
    raise exception 'inventory_warehouse_not_found' using errcode = 'P0002';
  end if;
  if v_warehouse.active then
    raise exception 'inventory_warehouse_not_archived' using errcode = '22023';
  end if;
  select count(*)::integer into v_blocked
  from public.inventory_locations location
  where location.warehouse_id = p_warehouse_id
    and public.inventory_location_has_history(location.id);
  if v_blocked > 0 then
    raise exception 'inventory_warehouse_has_history'
      using errcode = '23503', detail = v_blocked::text;
  end if;
  for v_location in
    select id from public.inventory_locations
    where warehouse_id = p_warehouse_id and tenant_id = p_tenant_id
    for update
  loop
    perform public.inventory_purge_location_row(p_tenant_id, v_location.id);
    v_purged := v_purged + 1;
  end loop;
  delete from public.inventory_warehouses
  where id = p_warehouse_id and tenant_id = p_tenant_id;
  insert into public.audit_logs (
    tenant_id, actor_id, action, entity_type, entity_id, severity, metadata
  ) values (
    p_tenant_id, auth.uid(), 'inventory.warehouse_purged',
    'inventory_warehouse', p_warehouse_id, 'warning',
    jsonb_build_object('name', v_warehouse.name, 'locations', v_purged)
  );
  return jsonb_build_object('purged', v_purged);
end;
$$;
revoke all on function public.purge_inventory_warehouse(uuid, uuid) from public, anon;
grant execute on function public.purge_inventory_warehouse(uuid, uuid) to authenticated;

commit;
