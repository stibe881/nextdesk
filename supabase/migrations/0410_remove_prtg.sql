begin;
set local search_path = pg_catalog, public;

-- PRTG wird nicht mehr genutzt; überwacht wird mit der nextDesk-Sonde.
-- Der PRTG-Webhook nimmt keine Meldungen mehr an (Edge Function
-- monitoring-webhook antwortet mit 410), die Einstellungen dazu sind
-- entfernt. Bestehende Störungen und ihr Verlauf bleiben erhalten.

-- Webhook-Token ungültig machen und den PRTG-Empfang abschalten. Die übrigen
-- Einstellungen der Zeile (Alarmteam, Aufbewahrung …) nutzt die Sonde weiter.
update public.monitoring_integrations
set enabled = false,
    token_hash = null;

-- Täglicher Abgleich der IP-Verwaltung nur noch mit Intune.
create or replace function public.ipam_sync_daily()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_tenant uuid;
  v_count integer := 0;
begin
  for v_tenant in
    select tenant.id from public.tenants tenant
    where public.ipam_feature_enabled(tenant.id)
      and exists (select 1 from public.ipam_addresses address where address.tenant_id = tenant.id)
  loop
    perform public.ipam_reconcile_intune(v_tenant, null, 'cron');
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;
revoke all on function public.ipam_sync_daily() from public, anon, authenticated;
grant execute on function public.ipam_sync_daily() to service_role;

-- PRTG-Zuordnungen der IP-Adressen werden nicht mehr gepflegt.
update public.ipam_addresses
set prtg_device_id = null
where prtg_device_id is not null;

commit;
