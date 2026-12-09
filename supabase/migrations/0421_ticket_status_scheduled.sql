-- Status «Terminiert» (scheduled)
--
-- A ticket that is planned for a fixed date (appointment, installation,
-- maintenance window) gets the status «Terminiert». Setting it requires the
-- date: tickets.scheduled_for. ticket-operations stores it and adds a
-- reminder (experience_follow_ups) for the person who sets the status, due at
-- that time. Like the waiting statuses it pauses the SLA by default (admins
-- can switch that per status in the SLA settings).
--
-- Leaving the status clears tickets.scheduled_for (trigger
-- tickets_scheduled_for_clear). The reminder stays as an ordinary reminder.

begin;
set local search_path = pg_catalog, public;

alter table public.tickets
  add column if not exists scheduled_for timestamptz;

insert into public.ticket_statuses (tenant_id, key, label, is_closed, sort_order, pauses_sla)
select tenant.id, 'scheduled', 'Terminiert', false, 33, true
from public.tenants tenant
on conflict (tenant_id, key) do nothing;

create or replace function public.initialize_tenant_ticket_reference_data()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.ticket_statuses (tenant_id, key, label, is_closed, sort_order, pauses_sla)
  values
    (new.id, 'new', 'Neu', false, 10, false),
    (new.id, 'in_progress', 'In Bearbeitung', false, 20, false),
    (new.id, 'waiting', 'Wartend', false, 30, true),
    (new.id, 'waiting_customer', 'Wartend auf Kunde', false, 31, true),
    (new.id, 'waiting_vendor', 'Wartend auf Drittanbieter', false, 32, true),
    (new.id, 'scheduled', 'Terminiert', false, 33, true),
    (new.id, 'resolved', 'Gelöst', true, 40, false),
    (new.id, 'closed', 'Geschlossen', true, 50, false)
  on conflict (tenant_id, key) do nothing;

  insert into public.ticket_priorities (tenant_id, key, label, sort_order)
  values
    (new.id, 'low', 'Niedrig', 10),
    (new.id, 'normal', 'Normal', 20),
    (new.id, 'high', 'Hoch', 30),
    (new.id, 'urgent', 'Dringend', 40)
  on conflict (tenant_id, key) do nothing;
  return new;
end;
$$;

-- Leaving «Terminiert»: the date no longer applies.
create or replace function public.tickets_scheduled_for_clear()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if new.scheduled_for is not null
     and new.status_id is distinct from old.status_id
     and not exists (
       select 1 from public.ticket_statuses status
        where status.id = new.status_id and status.key = 'scheduled'
     ) then
    new.scheduled_for := null;
  end if;
  return new;
end;
$$;

drop trigger if exists tickets_scheduled_for_clear on public.tickets;
create trigger tickets_scheduled_for_clear
  before update of status_id on public.tickets
  for each row execute function public.tickets_scheduled_for_clear();

commit;
