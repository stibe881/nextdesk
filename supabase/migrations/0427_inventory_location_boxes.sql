begin;
set local search_path = pg_catalog, public;

-- Boxen auf Lagerplätzen: Eine Box ist selbst ein Lagerort mit eigenem Code
-- und eigenem Etikett, steht aber auf einem Lagerplatz. Bestand, Buchungen,
-- Inventuren und Etiketten funktionieren damit wie bei jedem Lagerplatz.
-- Ein Lagerplatz kann mehrere Boxen haben; Boxen enthalten keine weiteren
-- Boxen. Die Box gehört immer zum Lager ihres Lagerplatzes.

alter table public.inventory_locations
  add column if not exists parent_location_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'inventory_locations_parent_tenant_fk'
  ) then
    alter table public.inventory_locations
      add constraint inventory_locations_parent_tenant_fk
      foreign key (parent_location_id, tenant_id)
      references public.inventory_locations (id, tenant_id)
      on delete restrict;
  end if;
end;
$$;

alter table public.inventory_locations
  drop constraint if exists inventory_locations_parent_not_self;
alter table public.inventory_locations
  add constraint inventory_locations_parent_not_self
  check (parent_location_id is null or parent_location_id <> id);

create index if not exists inventory_locations_parent_idx
  on public.inventory_locations (tenant_id, parent_location_id)
  where parent_location_id is not null;

-- Box: Lagerplatz prüfen und dessen Lager übernehmen.
create or replace function public.inventory_location_box_guard()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_parent public.inventory_locations%rowtype;
begin
  if new.parent_location_id is null then
    return new;
  end if;
  select * into v_parent
  from public.inventory_locations
  where id = new.parent_location_id and tenant_id = new.tenant_id;
  if not found then
    raise exception 'inventory_box_parent_not_found' using errcode = '23503';
  end if;
  if v_parent.parent_location_id is not null then
    raise exception 'inventory_box_parent_is_box' using errcode = '22023';
  end if;
  if exists (
    select 1 from public.inventory_locations box
    where box.parent_location_id = new.id and box.tenant_id = new.tenant_id
  ) then
    raise exception 'inventory_location_has_boxes' using errcode = '22023';
  end if;
  new.warehouse_id := v_parent.warehouse_id;
  return new;
end;
$$;

drop trigger if exists inventory_locations_box_guard on public.inventory_locations;
create trigger inventory_locations_box_guard
  before insert or update of parent_location_id, warehouse_id
  on public.inventory_locations
  for each row execute function public.inventory_location_box_guard();

-- Lagerplatz: Lagerwechsel und Archivieren gelten auch für seine Boxen.
create or replace function public.inventory_location_boxes_follow()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.parent_location_id is not null then
    return null;
  end if;
  if new.warehouse_id is distinct from old.warehouse_id then
    update public.inventory_locations
    set warehouse_id = new.warehouse_id
    where parent_location_id = new.id and tenant_id = new.tenant_id;
  end if;
  if old.active and not new.active then
    update public.inventory_locations
    set active = false
    where parent_location_id = new.id and tenant_id = new.tenant_id and active;
  end if;
  return null;
end;
$$;

drop trigger if exists inventory_locations_boxes_follow on public.inventory_locations;
create trigger inventory_locations_boxes_follow
  after update of warehouse_id, active
  on public.inventory_locations
  for each row execute function public.inventory_location_boxes_follow();

-- Endgültig löschen: ein Lagerplatz mit Boxen erst, wenn die Boxen gelöscht
-- sind; beim Lager werden die Boxen vor ihren Lagerplätzen gelöscht.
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
    '  if exists (
    select 1 from public.inventory_locations box
    where box.parent_location_id = p_location_id and box.tenant_id = p_tenant_id
  ) then
    raise exception ''inventory_location_has_boxes'' using errcode = ''23503'';
  end if;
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
    '    where warehouse_id = p_warehouse_id and tenant_id = p_tenant_id
    for update',
    '    where warehouse_id = p_warehouse_id and tenant_id = p_tenant_id
    order by parent_location_id is null
    for update'
  );
  if v_new = v_def then
    raise exception 'purge_inventory_warehouse: Stelle nicht gefunden';
  end if;
  execute v_new;
end;
$$;

commit;
