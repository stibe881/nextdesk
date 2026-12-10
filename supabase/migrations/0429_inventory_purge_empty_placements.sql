begin;
set local search_path = pg_catalog, public;

-- Endgültig löschen scheiterte, wenn am Lagerplatz noch ein leerer Bereich
-- hing: Wird Bestand eines Bereichs (z. B. «G08.06.03–04») weggebucht, bleibt
-- die Zuordnung des Bereichs bestehen, obwohl dort nichts mehr liegt. Sie
-- zählte als «Buchung» und blockierte das Löschen. Leere Bereiche (kein
-- Bestand und keine Reservation am ersten Platz) werden jetzt vor dem
-- endgültigen Löschen entfernt.

create or replace function public.inventory_drop_empty_placements(
  p_tenant_id uuid,
  p_location_ids uuid[]
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_count integer;
begin
  delete from public.inventory_placements placement
  where placement.tenant_id = p_tenant_id
    and (
      placement.anchor_location_id = any(p_location_ids)
      or exists (
        select 1 from public.inventory_placement_slots slot
        where slot.placement_id = placement.id
          and slot.location_id = any(p_location_ids)
      )
    )
    and not exists (
      select 1 from public.inventory_stock_balances balance
      where balance.tenant_id = placement.tenant_id
        and balance.location_id = placement.anchor_location_id
        and balance.item_id = placement.item_id
        and (balance.physical_quantity <> 0 or balance.reserved_quantity <> 0)
    );
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.inventory_drop_empty_placements(uuid, uuid[]) from public, anon, authenticated;

do $$
declare
  v_def text;
  v_new text;
begin
  select pg_get_functiondef('public.purge_inventory_location(uuid,uuid)'::regprocedure)
    into v_def;
  v_new := replace(
    v_def,
    '  if public.inventory_location_has_history(p_location_id) then',
    '  perform public.inventory_drop_empty_placements(p_tenant_id, array[p_location_id]);
  if public.inventory_location_has_history(p_location_id) then'
  );
  if v_new = v_def then
    raise exception 'purge_inventory_location: Stelle nicht gefunden';
  end if;
  execute v_new;

  select pg_get_functiondef('public.purge_inventory_warehouse(uuid,uuid)'::regprocedure)
    into v_def;
  v_new := replace(
    v_def,
    '  select count(*)::integer into v_blocked',
    '  perform public.inventory_drop_empty_placements(
    p_tenant_id,
    array(
      select location.id from public.inventory_locations location
      where location.warehouse_id = p_warehouse_id and location.tenant_id = p_tenant_id
    )
  );
  select count(*)::integer into v_blocked'
  );
  if v_new = v_def then
    raise exception 'purge_inventory_warehouse: Stelle nicht gefunden';
  end if;
  execute v_new;
end;
$$;

commit;
