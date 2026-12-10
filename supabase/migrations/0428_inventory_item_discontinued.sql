begin;
set local search_path = pg_catalog, public;

-- Auslaufartikel: Ein Artikel kann als «nicht mehr bestellen» markiert werden,
-- optional mit einem Nachfolgeartikel. Für Auslaufartikel gibt es keine
-- Meldung bei tiefem Bestand und keine automatische Nachbestellung mehr; der
-- Restbestand bleibt buchbar.

alter table public.inventory_items
  add column if not exists discontinued boolean not null default false,
  add column if not exists successor_item_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'inventory_items_successor_tenant_fk'
  ) then
    alter table public.inventory_items
      add constraint inventory_items_successor_tenant_fk
      foreign key (successor_item_id, tenant_id)
      references public.inventory_items (id, tenant_id)
      on delete set null (successor_item_id);
  end if;
end;
$$;

alter table public.inventory_items
  drop constraint if exists inventory_items_successor_not_self;
alter table public.inventory_items
  add constraint inventory_items_successor_not_self
  check (successor_item_id is null or successor_item_id <> id);

create index if not exists inventory_items_successor_idx
  on public.inventory_items (tenant_id, successor_item_id)
  where successor_item_id is not null;

-- Wird ein Artikel zum Auslaufartikel, endet eine offene Phase mit tiefem
-- Bestand; es folgt keine Nachbestellung mehr.
create or replace function public.inventory_item_discontinued_closes_low_stock()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.discontinued and not old.discontinued then
    update public.inventory_low_stock_episodes
    set recovered_at = timezone('utc', now())
    where tenant_id = new.tenant_id
      and item_id = new.id
      and recovered_at is null;
  end if;
  return null;
end;
$$;

drop trigger if exists inventory_items_discontinued_low_stock on public.inventory_items;
create trigger inventory_items_discontinued_low_stock
  after update of discontinued on public.inventory_items
  for each row execute function public.inventory_item_discontinued_closes_low_stock();

-- Tiefer Bestand und Nachbestellung: Auslaufartikel zählen wie Artikel ohne
-- Mindestbestand.
do $$
declare
  v_def text;
  v_new text;
begin
  select pg_get_functiondef('public.inventory_evaluate_low_stock_after_event_lines()'::regprocedure)
    into v_def;
  v_new := replace(
    replace(
      v_def,
      'select item.minimum_quantity, coalesce(sum(balance.physical_quantity - balance.reserved_quantity), 0) into v_minimum, v_available',
      'select case when item.discontinued then 0 else item.minimum_quantity end, coalesce(sum(balance.physical_quantity - balance.reserved_quantity), 0) into v_minimum, v_available'
    ),
    'group by item.minimum_quantity;',
    'group by item.minimum_quantity, item.discontinued;'
  );
  if v_new = v_def or position('group by item.minimum_quantity, item.discontinued;' in v_new) = 0 then
    raise exception 'inventory_evaluate_low_stock_after_event_lines: Stelle nicht gefunden';
  end if;
  execute v_new;

  select pg_get_functiondef('public.inventory_process_reorders()'::regprocedure)
    into v_def;
  v_new := replace(
    v_def,
    '      and item.active
      and item.minimum_quantity > 0',
    '      and item.active
      and not item.discontinued
      and item.minimum_quantity > 0'
  );
  if v_new = v_def then
    raise exception 'inventory_process_reorders: Stelle nicht gefunden';
  end if;
  execute v_new;
end;
$$;

commit;
