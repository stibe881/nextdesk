begin;
set local search_path = pg_catalog, public;

-- Phishing-/Junk-Fälle: Die Massnahme «Absender in Microsoft Defender …
-- sperren» führt nextDesk selbst aus (Graph-Bedrohungsmeldung mit
-- Sperreintrag in der Tenant Allow/Block List). Jeder Versuch steht im
-- Verlauf der Massnahmen.
alter table public.security_case_measures
  drop constraint if exists security_case_measures_measure_check;
alter table public.security_case_measures
  add constraint security_case_measures_measure_check check (measure in (
    'intune_sync', 'intune_defender_scan', 'entra_revoke_sessions',
    'entra_force_password_change', 'replacement_order', 'defender_block_sender'
  ));

commit;
