begin;
set local search_path = pg_catalog, public;

-- Eine Bestellung beim Lieferanten ist offen, bis sie als geliefert markiert
-- wird. Offene Bestellungen erscheinen in der Artikelliste unter «Bestellt».
alter table public.inventory_supplier_orders
  add column received_at timestamptz,
  add column received_by uuid references public.user_profiles(id) on delete set null;

create index inventory_supplier_orders_open_idx
  on public.inventory_supplier_orders (tenant_id, item_id)
  where received_at is null;

grant update (received_at, received_by) on public.inventory_supplier_orders to service_role;

commit;
