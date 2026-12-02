begin;
set local search_path = pg_catalog, public;

-- Überwachungslücken in der IP-Verwaltung: Statt PRTG zählt jetzt die
-- nextDesk-Sonde. Ein wichtiges Gerät (Server, Switch, Firewall, Router) gilt
-- als überwacht, sobald ein Sensor mit zugewiesener Sonde auf dem verknüpften
-- Asset liegt oder als Ziel die IP-Adresse bzw. den Hostnamen des Geräts hat.
-- Der Funktionsname bleibt für bestehende Aufrufer (ipam-sync, Funde).
create or replace function public.ipam_prtg_coverage(p_tenant_id uuid)
returns table (
  address_id uuid,
  address inet,
  hostname text,
  device_type text,
  prefix_id uuid,
  asset_id uuid
)
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select address.id, address.address, address.hostname, address.device_type,
         address.prefix_id, address.asset_id
  from public.ipam_addresses address
  where address.tenant_id = p_tenant_id
    and address.device_type in ('server', 'switch', 'firewall', 'router')
    and address.status in ('active', 'reserved')
    and not exists (
      select 1
      from public.monitoring_sensors sensor
      where sensor.tenant_id = p_tenant_id
        and sensor.agent_id is not null
        and (
          sensor.asset_id = address.asset_id
          or lower(btrim(sensor.target)) in (
            host(address.address),
            lower(coalesce(address.hostname, '')),
            lower(split_part(coalesce(address.hostname, ''), '.', 1))
          )
        )
    )
  order by address.address;
$$;
revoke all on function public.ipam_prtg_coverage(uuid) from public, anon, authenticated;
grant execute on function public.ipam_prtg_coverage(uuid) to service_role;

comment on function public.ipam_prtg_coverage(uuid) is
  'Wichtige Geräte ohne Überwachung durch die nextDesk-Sonde (früher PRTG; Name aus Kompatibilität).';

-- Benachrichtigungstext ohne PRTG.
create or replace function public.ipam_findings_notify(p_tenant_id uuid, p_finding_ids uuid[])
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $function$
declare
  v_finding record;
  v_count integer := 0;
  v_critical integer := 0;
  v_warning_ids uuid[] := '{}';
  v_payload jsonb;
  v_label text;
begin
  for v_finding in
    select finding.*, address.team_id, address.owner_user_id,
           prefix.prefix::text as prefix_text
    from public.ipam_findings finding
    left join public.ipam_addresses address on address.id = finding.address_id
    left join public.ipam_prefixes prefix on prefix.id = finding.prefix_id
    where finding.tenant_id = p_tenant_id
      and finding.id = any(p_finding_ids)
      and finding.status = 'open'
      and finding.severity in ('critical', 'warning')
    order by case finding.severity when 'critical' then 0 else 1 end, finding.address
  loop
    -- Full subnets and DHCP scopes are always announced on their own.
    if v_finding.kind <> 'utilization' then
      if v_finding.severity = 'warning' then
        v_warning_ids := v_warning_ids || v_finding.id;
        continue;
      end if;
      v_critical := v_critical + 1;
      if v_critical > 10 then
        v_warning_ids := v_warning_ids || v_finding.id;
        continue;
      end if;
    end if;
    v_label := case v_finding.kind
      when 'conflict' then 'IP-Konflikt: zwei MAC-Adressen'
      when 'foreign_mac' then 'Fremde MAC auf reservierter IP'
      when 'ghost' then 'Ghost-IP: aktiv, aber nicht dokumentiert'
      when 'dns_mismatch' then 'DNS stimmt nicht'
      when 'outside_prefix' then 'Adresse ausserhalb aller Subnetze'
      when 'stale' then 'Seit 90 Tagen nicht gesehen'
      when 'coverage' then 'Gerät ohne Überwachung durch die Sonde'
      when 'utilization' then case
        when v_finding.details ? 'dhcpPercent' and not (v_finding.details ? 'percent')
          then 'DHCP-Bereich zu ' || (v_finding.details ->> 'dhcpPercent') || ' % belegt'
        else 'Subnetz zu ' || coalesce(v_finding.details ->> 'percent', v_finding.details ->> 'dhcpPercent', '?')
             || ' % belegt' end
      else 'IPAM-Fund' end;
    v_payload := jsonb_build_object(
      'findingId', v_finding.id,
      'kind', v_finding.kind,
      'address', host(v_finding.address),
      'number', case when v_finding.kind = 'utilization'
                  then coalesce(v_finding.details ->> 'prefix', v_finding.prefix_text, host(v_finding.address))
                  else host(v_finding.address) end,
      'title', v_label,
      'severity', v_finding.severity,
      'reason', 'opened'
    ) || case when v_finding.prefix_id is null then '{}'::jsonb
              else jsonb_build_object('prefixId', v_finding.prefix_id) end;
    v_count := v_count + public.ipam_notify(
      p_tenant_id, 'ipam.finding', v_payload, v_finding.team_id, null
    );
  end loop;

  -- Warnings (ghost IPs, DNS …) bundled in one notification per report.
  if coalesce(array_length(v_warning_ids, 1), 0) > 0 then
    v_payload := jsonb_build_object(
      'findingIds', to_jsonb(v_warning_ids[1:50]),
      'count', array_length(v_warning_ids, 1),
      'number', 'IP-Adressen',
      'title', case when array_length(v_warning_ids, 1) = 1
        then '1 neuer Fund aus der Netzwerk-Discovery'
        else array_length(v_warning_ids, 1)::text || ' neue Funde aus der Netzwerk-Discovery' end,
      'severity', 'warning',
      'reason', 'opened'
    );
    v_count := v_count + public.ipam_notify(p_tenant_id, 'ipam.finding', v_payload, null, null);
  end if;
  return v_count;
end;
$function$;
revoke all on function public.ipam_findings_notify(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.ipam_findings_notify(uuid, uuid[]) to service_role;

-- Bestehende Funde sofort neu bewerten: von der Sonde überwachte Geräte
-- werden gelöst, Lücken bleiben offen.
do $$
declare
  v_tenant uuid;
begin
  for v_tenant in
    select distinct tenant_id from public.ipam_addresses
  loop
    perform public.ipam_coverage_findings(v_tenant);
  end loop;
end;
$$;

commit;
