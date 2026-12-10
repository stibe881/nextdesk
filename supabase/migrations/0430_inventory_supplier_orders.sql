begin;
set local search_path = pg_catalog, public;

-- Bestellungen beim Lieferanten pro Lagerartikel: wer hat wann wie viel
-- bestellt. Nur die Edge Function inventory liest und schreibt (Service-Rolle).
create table public.inventory_supplier_orders (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  item_id uuid not null,
  quantity numeric(14, 3) not null check (quantity > 0 and quantity <= 1000000),
  ordered_on date not null,
  supplier text check (
    supplier is null
    or (char_length(supplier) between 1 and 160 and supplier = btrim(supplier)
        and supplier !~ '[[:cntrl:]]')
  ),
  reference text check (
    reference is null
    or (char_length(reference) between 1 and 160 and reference = btrim(reference)
        and reference !~ '[[:cntrl:]]')
  ),
  expected_on date,
  note text check (note is null or char_length(note) <= 1000),
  ordered_by uuid references public.user_profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint inventory_supplier_orders_item_fk
    foreign key (item_id, tenant_id)
    references public.inventory_items(id, tenant_id) on delete cascade
);

create index inventory_supplier_orders_item_idx
  on public.inventory_supplier_orders (tenant_id, item_id, ordered_on desc, created_at desc);

alter table public.inventory_supplier_orders enable row level security;
revoke all on public.inventory_supplier_orders from public, anon, authenticated;
grant select, insert, delete on public.inventory_supplier_orders to service_role;

commit;
