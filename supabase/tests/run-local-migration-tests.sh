#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PG_BIN="$(pg_config --bindir)"
TEST_DIR="$(mktemp -d /tmp/nextdesk-pg.XXXXXX)"
PG_DATA="$TEST_DIR/data"
PG_SOCKET="$TEST_DIR/socket"
PG_PORT="$((54000 + RANDOM % 1000))"
PG_USER="nextdesk_test"

cleanup() {
  if [[ -f "$PG_DATA/postmaster.pid" ]]; then
    "$PG_BIN/pg_ctl" -D "$PG_DATA" -m immediate stop >/dev/null 2>&1 || true
  fi
  rm -rf "$TEST_DIR"
}
trap cleanup EXIT

mkdir -p "$PG_SOCKET"
"$PG_BIN/initdb" -D "$PG_DATA" --auth=trust --username="$PG_USER" --no-instructions >/dev/null
"$PG_BIN/pg_ctl" -D "$PG_DATA" -o "-k $PG_SOCKET -p $PG_PORT" -w start >/dev/null

export PGHOST="$PG_SOCKET"
export PGPORT="$PG_PORT"
export PGUSER="$PG_USER"
export PGDATABASE="postgres"

psql -v ON_ERROR_STOP=1 <<'SQL'
create schema auth;
create table auth.users (
  id uuid primary key,
  email text,
  raw_user_meta_data jsonb not null default '{}'::jsonb
);
create function auth.uid()
returns uuid
language sql
stable
as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;
create publication supabase_realtime;
SQL

for migration in "$ROOT_DIR"/supabase/migrations/*.sql; do
  if [[ "$(basename "$migration")" == "0083_asset_intune_local_preflight_control.sql" ]]; then
    # Seed the historical representation immediately before 0083. The old
    # worker stored external device IDs in browser-readable JSON metadata and
    # allowed case-different duplicate IDs. The upgrade must stay available,
    # preserve both private lookup links and remove every public JSON copy.
    psql -v ON_ERROR_STOP=1 <<'SQL'
insert into public.tenants (id, slug, name) values
  ('f0000000-0000-4000-8000-000000000001', 'legacy-intune-upgrade', 'Legacy Intune Upgrade');
insert into public.assets (
  id, tenant_id, name, kind, status, metadata
) values
  (
    'f1000000-0000-4000-8000-000000000001',
    'f0000000-0000-4000-8000-000000000001',
    'Legacy Intune Asset A',
    'computer',
    'active',
    jsonb_build_object(
      'source', 'intune',
      'external_device_id', 'Legacy-Meta-Device',
      'keep', 'A',
      'provider', jsonb_build_object(
        'external_device_id', 'nested-legacy-device',
        'user_display_name', 'Private Legacy Person',
        'keep', 'nested-A'
      ),
      'array', jsonb_build_array(
        jsonb_build_object('managed_device_id', 'nested-array-device', 'keep', 'array-A')
      )
    )
  ),
  (
    'f1000000-0000-4000-8000-000000000002',
    'f0000000-0000-4000-8000-000000000001',
    'Legacy Intune Asset B',
    'computer',
    'active',
    jsonb_build_object('source', 'intune', 'external_device_id', 'legacy-meta-device', 'keep', 'B')
  );
SQL
  fi
  if [[ "$(basename "$migration")" == "0088_knowledge_collection_hierarchy.sql" ]]; then
    # Reproduce the completed import's category and assignment shape immediately
    # before the hierarchy migration. The versioned fixture contains no article
    # contents or personal data.
    psql -v ON_ERROR_STOP=1 <<'SQL'
insert into public.tenants (id, slug, name) values
  ('f9010000-0000-4000-8000-000000000001', 'legacy-knowledge-import', 'Legacy Knowledge Import');
SQL
    psql -v ON_ERROR_STOP=1 -f "$ROOT_DIR/supabase/tests/fixtures/knowledge-legacy-import-sanitised.sql"
  fi
  if [[ "$(basename "$migration")" == "0109_personal_saved_ticket_views.sql" ]]; then
    # Reproduce a legacy shared view immediately before the owner-only upgrade.
    psql -v ON_ERROR_STOP=1 <<'SQL'
insert into public.tenants (id, slug, name) values
  ('f9090000-0000-4000-8000-000000000001', 'legacy-saved-view-upgrade', 'Legacy Saved View Upgrade');
insert into auth.users (id) values
  ('f9090000-0000-4000-8000-000000000001');
insert into public.user_profiles (id, display_name) values
  ('f9090000-0000-4000-8000-000000000001', 'Legacy Saved View Owner');
insert into public.saved_ticket_views (tenant_id, owner_id, name, visibility, filters) values
  (
    'f9090000-0000-4000-8000-000000000001',
    'f9090000-0000-4000-8000-000000000001',
    'Frühere Mandantenansicht',
    'tenant',
    '{"query":"legacy","queue":"alle","ticketScope":"open"}'
  );
SQL
  fi
  if [[ "$(basename "$migration")" == "0145_event_space_assignment_and_details.sql" ]]; then
    # Preserve the exact pre-0145 shape: older E-mail intake releases stored
    # their internal agent in responsible_user_id, while manual requests used
    # the same field for the person who made the request. The migration must
    # move only the former to assigned_agent_id.
    psql -v ON_ERROR_STOP=1 <<'SQL'
insert into public.tenants (id, slug, name) values
  ('f1460000-0000-4000-8000-000000000001', 'legacy-room-assignment', 'Legacy Room Assignment');
insert into auth.users (id) values
  ('f1460000-0000-4000-8000-000000000002'),
  ('f1460000-0000-4000-8000-000000000003');
insert into public.user_profiles (id, display_name) values
  ('f1460000-0000-4000-8000-000000000002', 'Legacy Anfragende'),
  ('f1460000-0000-4000-8000-000000000003', 'Legacy Agent');
insert into public.tenant_memberships (tenant_id, user_id, status, joined_at) values
  ('f1460000-0000-4000-8000-000000000001', 'f1460000-0000-4000-8000-000000000002', 'active', timezone('utc', now())),
  ('f1460000-0000-4000-8000-000000000001', 'f1460000-0000-4000-8000-000000000003', 'active', timezone('utc', now()));
insert into public.event_spaces (id, tenant_id, name, kind, created_by) values
  ('f1460000-0000-4000-8000-000000000010', 'f1460000-0000-4000-8000-000000000001', 'Legacy Raum', 'meeting_room', 'f1460000-0000-4000-8000-000000000002');
insert into public.event_space_requests (
  id, tenant_id, space_id, title, organizer, starts_at, ends_at,
  responsible_user_id, status, intake_source, created_by
) values (
  'f1460000-0000-4000-8000-000000000020',
  'f1460000-0000-4000-8000-000000000001',
  'f1460000-0000-4000-8000-000000000010',
  'Legacy E-Mail Auftrag', 'Erstellt von Legacy',
  timezone('utc', now()) + interval '7 days',
  timezone('utc', now()) + interval '7 days 30 minutes',
  'f1460000-0000-4000-8000-000000000003', 'planned', 'email_ticket', null
), (
  'f1460000-0000-4000-8000-000000000021',
  'f1460000-0000-4000-8000-000000000001',
  'f1460000-0000-4000-8000-000000000010',
  'Legacy Manuelle Anfrage', null,
  timezone('utc', now()) + interval '8 days',
  timezone('utc', now()) + interval '8 days 1 hour',
  'f1460000-0000-4000-8000-000000000002', 'planned', 'manual',
  'f1460000-0000-4000-8000-000000000002'
);
SQL
  fi
  if [[ "$(basename "$migration")" == "0188_followup_fixes.sql" ]]; then
    # Requester comments sent before 0186 still contain the internal image
    # references. 0188 must rewrite only the sent comments that still need it.
    psql -v ON_ERROR_STOP=1 <<'SQL'
do $$
declare
  v_owner constant uuid := 'f1880000-0000-4000-8000-000000000001';
  v_tenant uuid;
  v_status uuid;
  v_priority uuid;
  v_department uuid;
  v_article constant uuid := 'f1880000-0000-4000-8000-000000000101';
  v_ticket constant uuid := 'f1880000-0000-4000-8000-000000000201';
begin
  insert into auth.users (id) values (v_owner);
  v_tenant := public.provision_personal_workspace(v_owner, 'altkommentar@example.ch', 'Altkommentare');
  select id into v_department from public.departments where tenant_id = v_tenant limit 1;
  select id into v_status from public.ticket_statuses where tenant_id = v_tenant and not is_closed order by sort_order limit 1;
  select id into v_priority from public.ticket_priorities where tenant_id = v_tenant limit 1;
  insert into public.knowledge_articles (id, tenant_id, title, slug, visibility, status, current_revision)
  values (v_article, v_tenant, 'Drucker verbinden', 'drucker-verbinden', 'external', 'published', 1);
  insert into public.tickets (id, tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
  values (v_ticket, v_tenant, v_department, 'A-2026-000001', 'Drucker', 'Drucker offline', v_status, v_priority, v_owner);
  insert into public.ticket_comments (id, ticket_id, author_id, visibility, body, created_at, updated_at) values
    -- Sent before 0186: rewritten.
    ('f1880000-0000-4000-8000-000000000301', v_ticket, v_owner, 'external',
     E'Schritt 1\n\n![Menü](kb-image:0a1b2c3d-1111-4222-8333-444455556666)\n',
     '2026-01-01 08:00:00+00', '2026-01-01 08:00:00+00'),
    -- Not sent from the knowledge base: unchanged.
    ('f1880000-0000-4000-8000-000000000302', v_ticket, v_owner, 'external',
     'Eigener Text ![Bild](kb-image:0a1b2c3d-1111-4222-8333-444455556666)',
     '2026-01-01 08:00:00+00', '2026-01-01 08:00:00+00'),
    -- Sent with the portal note already appended: unchanged.
    ('f1880000-0000-4000-8000-000000000303', v_ticket, v_owner, 'external',
     public.knowledge_article_requester_comment('Drucker verbinden', 'Ohne Bild')
       || ' kb-image:0a1b2c3d-1111-4222-8333-444455556666',
     '2026-01-01 08:00:00+00', '2026-01-01 08:00:00+00');
  insert into public.ticket_events (ticket_id, actor_id, event_type, payload) values
    (v_ticket, v_owner, 'ticket.knowledge.sent', jsonb_build_object(
      'article_id', v_article, 'revision', 1,
      'comment_id', 'f1880000-0000-4000-8000-000000000301', 'visibility', 'external')),
    (v_ticket, v_owner, 'ticket.knowledge.sent', jsonb_build_object(
      'article_id', v_article, 'revision', 1,
      'comment_id', 'f1880000-0000-4000-8000-000000000303', 'visibility', 'external'));
end;
$$;
SQL
  fi
  psql -v ON_ERROR_STOP=1 -f "$migration" >/dev/null
done

legacy_room_assignment_upgrade="$(psql -At -c "
  select string_agg(
    id::text || ':' || coalesce(responsible_user_id::text, 'null') || ':' ||
    coalesce(assigned_agent_id::text, 'null') || ':' || coalesce(organizer, 'null'),
    ',' order by id
  )
  from public.event_space_requests
  where tenant_id = 'f1460000-0000-4000-8000-000000000001'
" | tr -d '[:space:]')"
[[ "$legacy_room_assignment_upgrade" == "f1460000-0000-4000-8000-000000000020:null:f1460000-0000-4000-8000-000000000003:ErstelltvonLegacy,f1460000-0000-4000-8000-000000000021:f1460000-0000-4000-8000-000000000002:null:null" ]]

realtime_ticket_tables="$(psql -At -c "
  select string_agg(tablename, ',' order by tablename)
  from pg_publication_tables
  where pubname = 'supabase_realtime'
    and schemaname = 'public'
    and tablename in ('tickets', 'ticket_comments')
" | tr -d '\n')"
[[ "$realtime_ticket_tables" == "ticket_comments,tickets" ]]

legacy_saved_view_visibility="$(psql -At -c "
  select visibility
  from public.saved_ticket_views
  where tenant_id = 'f9090000-0000-4000-8000-000000000001'
    and owner_id = 'f9090000-0000-4000-8000-000000000001'
    and name = 'Frühere Mandantenansicht'
" | tr -d '\n')"
[[ "$legacy_saved_view_visibility" == "private" ]]

# A completed hierarchy migration must not touch legacy category timestamps or
# create a second migration audit record if it is accidentally replayed.
legacy_hierarchy_before="$(psql -At -c "
  select string_agg(id::text || ':' || updated_at::text, ',' order by id)
  from public.knowledge_collections
  where tenant_id = 'f9010000-0000-4000-8000-000000000001'
" | tr -d '\n')"
legacy_hierarchy_audits_before="$(psql -At -c "
  select count(*)
  from public.audit_logs
  where tenant_id = 'f9010000-0000-4000-8000-000000000001'
    and action = 'knowledge.legacy_import.category_hierarchy'
" | tr -d '\n')"
psql -v ON_ERROR_STOP=1 -f "$ROOT_DIR/supabase/migrations/0088_knowledge_collection_hierarchy.sql" >/dev/null
legacy_hierarchy_after="$(psql -At -c "
  select string_agg(id::text || ':' || updated_at::text, ',' order by id)
  from public.knowledge_collections
  where tenant_id = 'f9010000-0000-4000-8000-000000000001'
" | tr -d '\n')"
legacy_hierarchy_audits_after="$(psql -At -c "
  select count(*)
  from public.audit_logs
  where tenant_id = 'f9010000-0000-4000-8000-000000000001'
    and action = 'knowledge.legacy_import.category_hierarchy'
" | tr -d '\n')"
[[ "$legacy_hierarchy_before" == "$legacy_hierarchy_after" ]]
[[ "$legacy_hierarchy_audits_before" == "$legacy_hierarchy_audits_after" ]]

psql -v ON_ERROR_STOP=1 <<'SQL'
-- The test grants only emulate Supabase API read privileges; the migrations still provide RLS.
grant usage on schema public, auth to authenticated;
grant execute on function auth.uid() to authenticated;
grant select on public.tickets, public.ticket_comments, public.ticket_statuses, public.ticket_priorities, public.ticket_categories to authenticated;

-- Migration 0088 must transform the full synthetic legacy import without
-- changing article-to-category links.
do $$
declare
  v_root_count integer;
  v_subcategory_count integer;
  v_linked_article_count integer;
  v_article_assignment_count integer;
begin
  select count(*) into v_root_count
  from public.knowledge_collections
  where tenant_id = 'f9010000-0000-4000-8000-000000000001'
    and slug in ('legacy-root-ict-intern', 'legacy-root-ict-oeffentlich')
    and parent_id is null;
  select count(*) into v_subcategory_count
  from public.knowledge_collections as collection
  where collection.tenant_id = 'f9010000-0000-4000-8000-000000000001'
    and collection.slug like 'legacy-folder-%'
    and collection.parent_id is not null;
  select count(distinct assignment.article_id) into v_linked_article_count
  from public.knowledge_article_collections as assignment
  join public.knowledge_collections as collection
    on collection.id = assignment.collection_id
   and collection.tenant_id = assignment.tenant_id
  where assignment.tenant_id = 'f9010000-0000-4000-8000-000000000001'
    and collection.slug like 'legacy-folder-%';
  select count(*) into v_article_assignment_count
  from public.knowledge_article_collections as assignment
  join public.knowledge_collections as collection
    on collection.id = assignment.collection_id
   and collection.tenant_id = assignment.tenant_id
  where assignment.tenant_id = 'f9010000-0000-4000-8000-000000000001'
    and collection.slug like 'legacy-folder-%';
  if v_root_count <> 2
    or v_subcategory_count <> 27
    or v_linked_article_count <> 64
    or v_article_assignment_count <> 64 then
    raise exception 'Legacy knowledge hierarchy migration did not preserve the expected import shape';
  end if;
end;
$$;

-- Knowledge collections support exactly one tenant-local subcategory level.
insert into public.tenants (id, slug, name) values
  ('f9000000-0000-4000-8000-000000000001', 'knowledge-hierarchy-test', 'Knowledge hierarchy test'),
  ('f9000000-0000-4000-8000-000000000002', 'knowledge-hierarchy-foreign', 'Knowledge hierarchy foreign');
insert into public.knowledge_collections (id, tenant_id, name, slug) values
  ('f9000000-0000-4000-8000-000000000010', 'f9000000-0000-4000-8000-000000000001', 'Hauptkategorie', 'main-category'),
  ('f9000000-0000-4000-8000-000000000011', 'f9000000-0000-4000-8000-000000000001', 'Unterkategorie', 'sub-category'),
  ('f9000000-0000-4000-8000-000000000012', 'f9000000-0000-4000-8000-000000000002', 'Fremde Hauptkategorie', 'foreign-main-category');
update public.knowledge_collections
   set parent_id = 'f9000000-0000-4000-8000-000000000010'
 where id = 'f9000000-0000-4000-8000-000000000011';
do $$
begin
  begin
    insert into public.knowledge_collections (tenant_id, name, slug, parent_id)
    values (
      'f9000000-0000-4000-8000-000000000001',
      'Dritte Ebene',
      'third-level',
      'f9000000-0000-4000-8000-000000000011'
    );
    raise exception 'A third knowledge category level was accepted';
  exception when check_violation then
    null;
  end;

  begin
    update public.knowledge_collections
       set parent_id = 'f9000000-0000-4000-8000-000000000011'
     where id = 'f9000000-0000-4000-8000-000000000010';
    raise exception 'A root category with a child was allowed to become a subcategory';
  exception when check_violation then
    null;
  end;

  begin
    update public.knowledge_collections
       set parent_id = 'f9000000-0000-4000-8000-000000000012'
     where id = 'f9000000-0000-4000-8000-000000000011';
    raise exception 'A category accepted a parent from another tenant';
  exception when foreign_key_violation then
    null;
  end;
end;
$$;

-- Migration 0083 must safely migrate old browser-visible metadata identifiers.
-- A case-different collision represents an ambiguous scan, never a migration
-- failure and never an arbitrary device-to-asset association.
do $$
begin
  if exists (
    select 1
    from public.assets asset
    where asset.tenant_id = 'f0000000-0000-4000-8000-000000000001'
      and (
        asset.metadata ? 'external_device_id'
        or asset.metadata #> '{provider,external_device_id}' is not null
        or asset.metadata #> '{provider,user_display_name}' is not null
        or asset.metadata #> '{array,0,managed_device_id}' is not null
      )
  ) then
    raise exception 'Legacy Intune external device ID remained in public asset metadata';
  end if;
  if (
    select count(*)
    from public.asset_intune_asset_links link
    where link.tenant_id = 'f0000000-0000-4000-8000-000000000001'
      and link.canonical_external_device_id = 'legacy-meta-device'
  ) <> 2 then
    raise exception 'Legacy case-different Intune device IDs were not preserved as ambiguous private links';
  end if;
  if not exists (
    select 1
    from public.assets asset
    where asset.id = 'f1000000-0000-4000-8000-000000000001'
      and asset.metadata->>'source' = 'intune'
      and asset.metadata->>'keep' = 'A'
      and asset.metadata #>> '{provider,keep}' = 'nested-A'
      and asset.metadata #>> '{array,0,keep}' = 'array-A'
  ) then
    raise exception 'Unrelated legacy asset metadata was not retained during provider metadata cleanup';
  end if;
end;
$$;

insert into auth.users (id) values
  ('00000000-0000-4000-8000-000000000001'),
  ('00000000-0000-4000-8000-000000000002'),
  ('00000000-0000-4000-8000-000000000003'),
  ('00000000-0000-4000-8000-000000000004'),
  ('00000000-0000-4000-8000-000000000005'),
  ('00000000-0000-4000-8000-000000000006');

insert into public.user_profiles (id, display_name) values
  ('00000000-0000-4000-8000-000000000001', 'Requester A'),
  ('00000000-0000-4000-8000-000000000002', 'ICT Agent A'),
  ('00000000-0000-4000-8000-000000000003', 'Requester B'),
  ('00000000-0000-4000-8000-000000000004', 'Member B');

insert into public.tenants (id, slug, name) values
  ('10000000-0000-4000-8000-000000000001', 'tenant-a', 'Tenant A'),
  ('20000000-0000-4000-8000-000000000002', 'tenant-b', 'Tenant B');

insert into public.departments (id, tenant_id, key, name, kind) values
  ('11000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'ict', 'ICT', 'ict'),
  ('12000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'infrastructure', 'Infrastructure', 'infrastructure'),
  ('21000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000002', 'ict', 'ICT B', 'ict');

insert into public.tenant_memberships (tenant_id, user_id, status, joined_at) values
  ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', 'active', now()),
  ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', 'active', now()),
  ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000003', 'active', now()),
  ('20000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000004', 'active', now());

-- An enabled SSO company domain is a single-tenant routing key. It must be
-- normalized, materialized privately and never be claimable by tenant B.
update public.tenant_sso_configurations
set provider = 'azure_ad',
    enabled = true,
    issuer_url = 'https://login.microsoftonline.com/11111111-1111-1111-1111-111111111111/v2.0',
    allowed_email_domains = array['  Tenant-A.Example  ']
where tenant_id = '10000000-0000-4000-8000-000000000001';

do $$
begin
  if not exists (
    select 1 from public.tenant_sso_allowed_domains
    where tenant_id = '10000000-0000-4000-8000-000000000001'
      and domain = 'tenant-a.example'
  ) then
    raise exception 'Enabled tenant SSO domain was not materialized';
  end if;

  begin
    update public.tenant_sso_configurations
    set provider = 'azure_ad',
        enabled = true,
        issuer_url = 'https://login.microsoftonline.com/22222222-2222-2222-2222-222222222222/v2.0',
        allowed_email_domains = array['tenant-a.example']
    where tenant_id = '20000000-0000-4000-8000-000000000002';
    raise exception 'Duplicate tenant SSO domain was accepted';
  exception when unique_violation then
    null;
  end;
end;
$$;

update public.tenant_sso_configurations
set enabled = false
where tenant_id = '10000000-0000-4000-8000-000000000001';

do $$
begin
  if exists (
    select 1 from public.tenant_sso_allowed_domains
    where tenant_id = '10000000-0000-4000-8000-000000000001'
  ) then
    raise exception 'Disabled tenant SSO still retained a routing domain';
  end if;
end;
$$;

insert into public.department_memberships (department_id, tenant_id, user_id, status) values
  ('11000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', 'active');

insert into public.ticket_statuses (id, tenant_id, key, label, sort_order) values
  ('13000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'open', 'Open', 1),
  ('23000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', 'open', 'Open', 1);
insert into public.ticket_priorities (id, tenant_id, key, label, sort_order) values
  ('14000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'test_normal', 'Test Normal', 90),
  ('24000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', 'test_normal', 'Test Normal', 90);
insert into public.ticket_categories (id, tenant_id, department_id, name) values
  ('13500000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000001', 'Hardware'),
  ('23500000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', '21000000-0000-4000-8000-000000000003', 'Hardware B');
insert into public.ticket_categories (id, tenant_id, department_id, parent_id, name) values
  ('13600000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000001', '13500000-0000-4000-8000-000000000001', 'Drucker');

insert into public.roles (id, tenant_id, name, scope) values
  ('15000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'Requester', 'tenant'),
  ('16000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'ICT agent', 'department'),
  ('16500000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'Tenant admin', 'tenant');
insert into public.role_permissions (role_id, permission_code) values
  ('15000000-0000-4000-8000-000000000001', 'ticket.read.own'),
  ('15000000-0000-4000-8000-000000000001', 'ticket.manage'),
  ('16000000-0000-4000-8000-000000000002', 'ticket.read.department'),
  ('16000000-0000-4000-8000-000000000002', 'ticket.internal_notes.read'),
  ('16000000-0000-4000-8000-000000000002', 'ticket.update'),
  ('16000000-0000-4000-8000-000000000002', 'ticket.close'),
  ('16500000-0000-4000-8000-000000000002', 'tenant.settings.manage');
insert into public.user_role_assignments (tenant_id, user_id, role_id) values
  ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', '15000000-0000-4000-8000-000000000001');
insert into public.user_role_assignments (tenant_id, user_id, role_id, department_id) values
  ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '16000000-0000-4000-8000-000000000002', '11000000-0000-4000-8000-000000000001');
insert into public.user_role_assignments (tenant_id, user_id, role_id) values
  ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '16500000-0000-4000-8000-000000000002');

insert into public.tickets (id, tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id) values
  ('17000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000001', 'ICT-2026-000001', 'ICT test', 'Visible for ICT', '13000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001'),
  ('18000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', '12000000-0000-4000-8000-000000000002', 'INF-2026-000001', 'Infrastructure test', 'Hidden from ICT', '13000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000003');
insert into public.ticket_tags (id, tenant_id, name, created_by) values
  ('17500000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'Dringend', '00000000-0000-4000-8000-000000000002'),
  ('27500000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', 'Extern', '00000000-0000-4000-8000-000000000004');
insert into public.ticket_tag_assignments (ticket_id, tag_id, tenant_id, added_by) values
  ('17000000-0000-4000-8000-000000000001', '17500000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002');

-- The category procedure only permits a matching root category and direct child
-- from the ticket's own tenant and department. It also supports clearing the
-- category selection atomically.
begin;
set local role service_role;
do $$
declare
  selection jsonb;
begin
  select public.apply_ticket_category_selection(
    '00000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000001',
    '17000000-0000-4000-8000-000000000001',
    '13500000-0000-4000-8000-000000000001',
    '13600000-0000-4000-8000-000000000001'
  ) into selection;
  if selection->>'categoryId' <> '13500000-0000-4000-8000-000000000001'
    or selection->>'subcategoryId' <> '13600000-0000-4000-8000-000000000001'
    or not coalesce((selection->>'changed')::boolean, false) then
    raise exception 'Category selection procedure did not assign the selected hierarchy';
  end if;
  begin
    perform public.apply_ticket_category_selection(
      '00000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000001',
      '17000000-0000-4000-8000-000000000001',
      '23500000-0000-4000-8000-000000000002',
      null
    );
    raise exception 'Cross-tenant category selection was accepted';
  exception when invalid_parameter_value then
    null;
  end;
  perform public.apply_ticket_category_selection(
    '00000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000001',
    '17000000-0000-4000-8000-000000000001',
    null,
    null
  );
end;
$$;
reset role;
do $$
begin
  if exists (
    select 1 from public.tickets
    where id = '17000000-0000-4000-8000-000000000001'
      and (category_id is not null or subcategory_id is not null)
  ) then
    raise exception 'Category selection procedure did not clear the hierarchy';
  end if;
end;
$$;
rollback;
insert into public.ticket_comments (ticket_id, author_id, body) values
  ('17000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', 'Internal ICT note');

-- Custom field definitions and values are only changeable by privileged service
-- commands. The command binds both definition and ticket to Tenant A and the
-- ticket's own department before accepting a typed value.
begin;
set local role service_role;
do $$
declare
  v_definition jsonb;
  v_changed integer;
  v_version bigint;
begin
  select (public.list_ticket_custom_field_layout(
    '00000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000001'
  )->>'version')::bigint into v_version;
  select public.upsert_ticket_custom_field_definition(
    '00000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000001',
    null,
    'asset_location',
    'Gerätestandort',
    'select',
    false,
    '["Büro", "Homeoffice"]'::jsonb,
    v_version
  ) into v_definition;
  if v_definition->>'fieldKey' <> 'asset_location' then
    raise exception 'Custom field definition was not created';
  end if;

  select public.apply_ticket_custom_field_values(
    '00000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000001',
    '17000000-0000-4000-8000-000000000001',
    jsonb_build_array(jsonb_build_object('definitionId', v_definition->>'id', 'value', 'Homeoffice'))
  ) into v_changed;
  if v_changed <> 1 then
    raise exception 'Custom field value was not applied';
  end if;

  begin
    perform public.apply_ticket_custom_field_values(
      '00000000-0000-4000-8000-000000000002',
      '20000000-0000-4000-8000-000000000002',
      '17000000-0000-4000-8000-000000000001',
      jsonb_build_array(jsonb_build_object('definitionId', v_definition->>'id', 'value', 'Büro'))
    );
    raise exception 'Cross-tenant custom field update was accepted';
  exception when no_data_found then
    null;
  end;
end;
$$;
reset role;
do $$
begin
  if has_table_privilege('authenticated', 'public.ticket_custom_field_definitions', 'select')
    or has_table_privilege('authenticated', 'public.ticket_custom_field_values', 'insert') then
    raise exception 'Authenticated users must not directly access custom field tables';
  end if;
end;
$$;
rollback;

-- Every visible canvas mutation is versioned. Active positions remain
-- contiguous, retired fields follow them, and palette creation is atomic.
begin;
set local role service_role;
do $$
declare
  v_actor_id uuid := '00000000-0000-4000-8000-000000000002';
  v_tenant_id uuid := '10000000-0000-4000-8000-000000000001';
  v_source_section uuid;
  v_target_section uuid;
  v_alpha uuid;
  v_beta uuid;
  v_gamma uuid;
  v_version bigint;
  v_stale_version bigint;
  v_result jsonb;
  v_keys text[];
  v_active_positions integer[];
  v_retired_position integer;
begin
  select (public.list_ticket_custom_field_layout(v_actor_id, v_tenant_id)->>'version')::bigint
  into v_version;
  select public.save_ticket_custom_field_section(
    v_actor_id, v_tenant_id, null, 'Positionsquelle', v_version
  ) into v_result;
  v_source_section := (v_result->>'id')::uuid;
  v_version := (v_result->>'version')::bigint;

  select public.save_ticket_custom_field_section(
    v_actor_id, v_tenant_id, null, 'Positionsziel', v_version
  ) into v_result;
  v_target_section := (v_result->>'id')::uuid;
  v_version := (v_result->>'version')::bigint;

  select public.create_ticket_custom_field_definition_at_position(
    v_actor_id, v_tenant_id, 'dnd_alpha', 'Alpha', 'text', false,
    '[]'::jsonb, v_source_section, 0, v_version
  ) into v_result;
  v_alpha := (v_result->>'id')::uuid;
  v_version := (v_result->>'layoutVersion')::bigint;

  select public.create_ticket_custom_field_definition_at_position(
    v_actor_id, v_tenant_id, 'dnd_beta', 'Beta', 'text', false,
    '[]'::jsonb, v_source_section, 1, v_version
  ) into v_result;
  v_beta := (v_result->>'id')::uuid;
  v_version := (v_result->>'layoutVersion')::bigint;

  select public.create_ticket_custom_field_definition_at_position(
    v_actor_id, v_tenant_id, 'dnd_gamma', 'Gamma', 'text', false,
    '[]'::jsonb, v_source_section, 2, v_version
  ) into v_result;
  v_gamma := (v_result->>'id')::uuid;
  v_version := (v_result->>'layoutVersion')::bigint;

  v_stale_version := v_version;
  select public.retire_ticket_custom_field_definition(
    v_actor_id, v_tenant_id, v_beta, v_version
  ) into v_result;
  v_version := (v_result->>'version')::bigint;

  begin
    perform public.move_ticket_custom_field_definition(
      v_actor_id, v_tenant_id, v_gamma, v_source_section, 0, v_stale_version
    );
    raise exception 'Retiring a field did not invalidate the stale layout version';
  exception when raise_exception then
    if sqlerrm <> 'layout_version_conflict' then raise; end if;
  end;

  select array_agg(definition->>'fieldKey' order by (definition->>'position')::integer),
         array_agg((definition->>'position')::integer order by (definition->>'position')::integer)
  into v_keys, v_active_positions
  from jsonb_array_elements(
    public.list_ticket_custom_field_layout(v_actor_id, v_tenant_id)->'definitions'
  ) as definition
  where definition->>'sectionId' = v_source_section::text
    and (definition->>'active')::boolean;
  if v_keys is distinct from array['dnd_alpha', 'dnd_gamma']
    or v_active_positions is distinct from array[0, 1] then
    raise exception 'Retiring a middle field did not repack the active canvas: %, %',
      v_keys, v_active_positions;
  end if;

  select (definition->>'position')::integer into v_retired_position
  from jsonb_array_elements(
    public.list_ticket_custom_field_layout(v_actor_id, v_tenant_id)->'definitions'
  ) as definition
  where definition->>'id' = v_beta::text;
  if v_retired_position <> 2 then
    raise exception 'Retired definition did not follow active definitions: %', v_retired_position;
  end if;

  select public.move_ticket_custom_field_definition(
    v_actor_id, v_tenant_id, v_gamma, v_source_section, 0, v_version
  ) into v_version;
  select array_agg(definition->>'fieldKey' order by (definition->>'position')::integer)
  into v_keys
  from jsonb_array_elements(
    public.list_ticket_custom_field_layout(v_actor_id, v_tenant_id)->'definitions'
  ) as definition
  where definition->>'sectionId' = v_source_section::text
    and (definition->>'active')::boolean;
  if v_keys is distinct from array['dnd_gamma', 'dnd_alpha'] then
    raise exception 'Active same-section move did not honour the requested position: %', v_keys;
  end if;

  select public.move_ticket_custom_field_definition(
    v_actor_id, v_tenant_id, v_alpha, v_target_section, 0, v_version
  ) into v_version;
  select public.move_ticket_custom_field_definition(
    v_actor_id, v_tenant_id, v_gamma, v_target_section, 1, v_version
  ) into v_version;
  select array_agg(definition->>'fieldKey' order by (definition->>'position')::integer)
  into v_keys
  from jsonb_array_elements(
    public.list_ticket_custom_field_layout(v_actor_id, v_tenant_id)->'definitions'
  ) as definition
  where definition->>'sectionId' = v_target_section::text
    and (definition->>'active')::boolean;
  if v_keys is distinct from array['dnd_alpha', 'dnd_gamma'] then
    raise exception 'Cross-section move did not honour active positions: %', v_keys;
  end if;

  v_stale_version := v_version;
  select public.update_ticket_custom_field_definition_at_position(
    v_actor_id, v_tenant_id, v_alpha, 'dnd_alpha', 'Alpha aktualisiert',
    'text', true, '[]'::jsonb, v_source_section, 0, v_version
  ) into v_result;
  v_version := (v_result->>'layoutVersion')::bigint;
  if (v_result->>'id')::uuid <> v_alpha then
    raise exception 'Atomic field update did not return the edited definition';
  end if;

  select array_agg(definition->>'fieldKey' order by (definition->>'position')::integer)
  into v_keys
  from jsonb_array_elements(
    public.list_ticket_custom_field_layout(v_actor_id, v_tenant_id)->'definitions'
  ) as definition
  where definition->>'sectionId' = v_source_section::text
    and (definition->>'active')::boolean;
  if v_keys is distinct from array['dnd_alpha'] then
    raise exception 'Atomic field update did not move the field into the selected section: %', v_keys;
  end if;
  if not exists (
    select 1
    from jsonb_array_elements(
      public.list_ticket_custom_field_layout(v_actor_id, v_tenant_id)->'definitions'
    ) as definition
    where definition->>'id' = v_alpha::text
      and definition->>'label' = 'Alpha aktualisiert'
      and (definition->>'required')::boolean
      and definition->>'sectionId' = v_source_section::text
  ) then
    raise exception 'Atomic field update did not persist the definition and placement together';
  end if;

  begin
    perform public.update_ticket_custom_field_definition_at_position(
      v_actor_id, v_tenant_id, v_gamma, 'dnd_gamma', 'Gamma veraltet',
      'text', false, '[]'::jsonb, v_source_section, 1, v_stale_version
    );
    raise exception 'Atomic field update accepted a stale layout version';
  exception when raise_exception then
    if sqlerrm <> 'layout_version_conflict' then raise; end if;
  end;
  if not exists (
    select 1
    from jsonb_array_elements(
      public.list_ticket_custom_field_layout(v_actor_id, v_tenant_id)->'definitions'
    ) as definition
    where definition->>'id' = v_gamma::text
      and definition->>'label' = 'Gamma'
      and definition->>'sectionId' = v_target_section::text
  ) then
    raise exception 'Stale atomic field update left a partial mutation behind';
  end if;

  begin
    perform public.move_ticket_custom_field_definition(
      v_actor_id, v_tenant_id, v_beta, v_target_section, 0, v_version
    );
    raise exception 'Retired definition remained movable';
  exception when object_not_in_prerequisite_state then
    null;
  end;

  select public.upsert_ticket_custom_field_definition(
    v_actor_id, v_tenant_id, v_beta, 'dnd_beta', 'Beta', 'text', false,
    '[]'::jsonb, v_version
  ) into v_result;
  v_version := (v_result->>'layoutVersion')::bigint;
  if not (v_result->>'active')::boolean then
    raise exception 'Reactivated definition did not become active';
  end if;

  if has_function_privilege(
    'service_role',
    'public.upsert_ticket_custom_field_definition(uuid, uuid, uuid, text, text, text, boolean, jsonb)',
    'execute'
  ) or has_function_privilege(
    'service_role',
    'public.retire_ticket_custom_field_definition(uuid, uuid, uuid)',
    'execute'
  ) then
    raise exception 'Legacy unversioned custom field mutations remain executable';
  end if;
  if not has_function_privilege(
    'service_role',
    'public.create_ticket_custom_field_definition_at_position(uuid, uuid, text, text, text, boolean, jsonb, uuid, integer, bigint)',
    'execute'
  ) then
    raise exception 'Versioned atomic custom field creation is not executable';
  end if;
  if not has_function_privilege(
    'service_role',
    'public.update_ticket_custom_field_definition_at_position(uuid, uuid, uuid, text, text, text, boolean, jsonb, uuid, integer, bigint)',
    'execute'
  ) then
    raise exception 'Versioned atomic custom field editing is not executable';
  end if;
end;
$$;
reset role;
rollback;

insert into public.saved_ticket_views (tenant_id, owner_id, name, visibility, filters) values
  ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', 'Privat A', 'private', '{"query":"intern","queue":"alle","ticketScope":"all"}'),
  ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', 'Privat Agent A', 'private', '{"query":"","queue":"alle","ticketScope":"open"}'),
  ('20000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000004', 'Privat B', 'private', '{"query":"","queue":"alle","ticketScope":"closed"}');

insert into public.tenant_member_directory (tenant_id, user_id, department_id, job_title, offer) values
  ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '11000000-0000-4000-8000-000000000001', 'Support Engineer', 'Arbeitsplatz');

insert into public.tenant_entra_directory_sync_configurations (tenant_id, entra_tenant_id, enabled) values
  ('10000000-0000-4000-8000-000000000001', 'b47990ca-e841-4d86-9517-82f60623ed26', true);
insert into public.tenant_entra_directory_people (
  tenant_id, entra_object_id, email, display_name, job_title, source_department_name,
  local_user_id
) values (
  '10000000-0000-4000-8000-000000000001',
  '30000000-0000-4000-8000-000000000001',
  'neue.person@beispiel-a.ch',
  'Neue Person',
  'Mitarbeiterin',
  'ICT',
  '00000000-0000-4000-8000-000000000001'
);

do $$
begin
  if has_table_privilege('authenticated', 'public.tenant_member_directory', 'select')
    or has_table_privilege('authenticated', 'public.tenant_member_directory', 'insert') then
    raise exception 'Authenticated users must not access tenant_member_directory directly';
  end if;

  begin
    insert into public.tenant_member_directory (tenant_id, user_id, department_id)
    values (
      '10000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000001',
      '21000000-0000-4000-8000-000000000003'
    );
    raise exception 'Cross-tenant department assignment was accepted';
  exception when foreign_key_violation then
    null;
  end;

  if has_table_privilege('authenticated', 'public.tenant_entra_directory_people', 'select')
    or has_table_privilege('authenticated', 'public.tenant_entra_directory_people', 'insert') then
    raise exception 'Authenticated users must not access tenant_entra_directory_people directly';
  end if;

  begin
    insert into public.tenant_entra_directory_people (
      tenant_id, entra_object_id, email, display_name, agent_requested, agent_department_id
    ) values (
      '10000000-0000-4000-8000-000000000001',
      '30000000-0000-4000-8000-000000000002',
      'cross-tenant.agent@beispiel-a.ch',
      'Cross Tenant Agent',
      true,
      '21000000-0000-4000-8000-000000000003'
    );
    raise exception 'Cross-tenant Entra agent department assignment was accepted';
  exception when foreign_key_violation or check_violation then
    null;
  end;
end;
$$;

-- The batch operation is executable only by the Edge Function service role. It
-- is atomic and retains department isolation for the actor supplied by that
-- function.
do $$
declare
  result jsonb;
begin
  if to_regprocedure('public.bulk_update_ticket_statuses(uuid, uuid, uuid[], text)') is not null then
    raise exception 'The obsolete unconfirmed bulk status signature still exists';
  end if;
  if has_function_privilege('authenticated', 'public.bulk_update_ticket_statuses(uuid, uuid, uuid[], text, boolean)', 'execute') then
    raise exception 'authenticated may execute bulk_update_ticket_statuses';
  end if;
  if not has_function_privilege('service_role', 'public.bulk_update_ticket_statuses(uuid, uuid, uuid[], text, boolean)', 'execute') then
    raise exception 'service_role may not execute bulk_update_ticket_statuses';
  end if;

  begin
    perform public.bulk_update_ticket_statuses(
      '00000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000001',
      array['17000000-0000-4000-8000-000000000001']::uuid[],
      'closed',
      false
    );
    raise exception 'Unconfirmed bulk close was accepted';
  exception when raise_exception then
    if sqlerrm <> 'Bulk ticket close confirmation required' then
      raise;
    end if;
  end;

  result := public.bulk_update_ticket_statuses(
    '00000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000001',
    array['17000000-0000-4000-8000-000000000001']::uuid[],
    'closed',
    true
  );
  if (result->>'requested')::integer <> 1
    or (result->>'updated')::integer <> 1
    or result->>'statusKey' <> 'closed' then
    raise exception 'Bulk ticket status result was incomplete';
  end if;
  if not exists (
    select 1
    from public.tickets ticket
    join public.ticket_statuses status on status.id = ticket.status_id
    where ticket.id = '17000000-0000-4000-8000-000000000001'
      and status.key = 'closed'
      and ticket.closed_at is not null
  ) then
    raise exception 'Authorized bulk close did not update the ticket';
  end if;
  if not exists (
    select 1
    from public.ticket_events
    where ticket_id = '17000000-0000-4000-8000-000000000001'
      and actor_id = '00000000-0000-4000-8000-000000000002'
      and event_type = 'ticket.bulk_status_updated'
  ) then
    raise exception 'Bulk status action did not record a ticket event';
  end if;

  begin
    perform public.bulk_update_ticket_statuses(
      '00000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000001',
      array['18000000-0000-4000-8000-000000000002']::uuid[],
      'closed',
      true
    );
    raise exception 'ICT agent updated an unauthorized Infrastructure ticket';
  exception when insufficient_privilege then
    null;
  end;
  if not exists (
    select 1
    from public.tickets ticket
    join public.ticket_statuses status on status.id = ticket.status_id
    where ticket.id = '18000000-0000-4000-8000-000000000002'
      and status.key = 'open'
      and ticket.closed_at is null
  ) then
    raise exception 'Denied bulk update partially changed an unauthorized ticket';
  end if;
end;
$$;

-- Enforce cross-tenant FK integrity.
do $$
begin
  begin
    insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
    values ('10000000-0000-4000-8000-000000000001', '21000000-0000-4000-8000-000000000003', 'BAD-2026-000001', 'Invalid relation', 'Must be rejected', '13000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001');
    raise exception 'Cross-tenant ticket relationship was accepted';
  exception when foreign_key_violation then
    null;
  end;
end;
$$;

do $$
begin
  begin
    insert into public.ticket_tag_assignments (ticket_id, tag_id, tenant_id)
    values (
      '17000000-0000-4000-8000-000000000001',
      '27500000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000001'
    );
    raise exception 'Cross-tenant ticket tag assignment was accepted';
  exception when foreign_key_violation then
    null;
  end;
end;
$$;

-- Sensitive tables must have RLS; ticket number reservation must not be a client RPC.
do $$
declare
  relation_name text;
begin
  foreach relation_name in array array['roles', 'role_permissions', 'user_role_assignments', 'ticket_number_sequences', 'ticket_statuses', 'ticket_priorities', 'ticket_categories', 'ticket_presence_sessions', 'ticket_tags', 'ticket_tag_assignments', 'ticket_custom_field_definitions', 'ticket_custom_field_values']
  loop
    if not (select relrowsecurity from pg_class where oid = format('public.%I', relation_name)::regclass) then
      raise exception 'RLS not enabled for %', relation_name;
    end if;
  end loop;
  if has_function_privilege('authenticated', 'public.reserve_ticket_number(uuid,uuid,text,integer)', 'execute') then
    raise exception 'authenticated may execute reserve_ticket_number';
  end if;
  if has_function_privilege('authenticated', 'public.provision_tenant(uuid,citext,text,uuid,jsonb)', 'execute') then
    raise exception 'authenticated may execute provision_tenant';
  end if;
  if not has_function_privilege('service_role', 'public.provision_tenant(uuid,citext,text,uuid,jsonb)', 'execute') then
    raise exception 'service_role may not execute provision_tenant';
  end if;
  if has_table_privilege('authenticated', 'public.ticket_presence_sessions', 'select')
    or has_table_privilege('authenticated', 'public.ticket_presence_sessions', 'insert') then
    raise exception 'authenticated may access ticket presence sessions directly';
  end if;
end;
$$;

-- Provisioning requires a fresh MFA-verified platform operator and creates isolated defaults.
insert into public.platform_administrators (user_id, enabled, mfa_verified_at)
values ('00000000-0000-4000-8000-000000000001', true, timezone('utc', now()));

do $$
declare
  tenant_c_id uuid;
begin
  tenant_c_id := public.provision_tenant(
    '00000000-0000-4000-8000-000000000001',
    'tenant-c',
    'Tenant C',
    '00000000-0000-4000-8000-000000000004',
    '[{"key":"ict","name":"ICT","kind":"ict"},{"key":"infrastructure","name":"Infrastructure","kind":"infrastructure"}]'::jsonb
  );

  if not exists (select 1 from public.tenant_settings where tenant_id = tenant_c_id) then
    raise exception 'Tenant provisioning did not create settings';
  end if;
  if (select count(*) from public.departments where tenant_id = tenant_c_id) <> 2 then
    raise exception 'Tenant provisioning did not create both departments';
  end if;
  if not public.user_has_tenant_permission('00000000-0000-4000-8000-000000000004', tenant_c_id, 'user.manage') then
    raise exception 'Initial tenant administrator lacks user.manage';
  end if;
end;
$$;

do $$
begin
  begin
    perform public.provision_tenant(
      '00000000-0000-4000-8000-000000000002',
      'tenant-denied',
      'Denied Tenant',
      '00000000-0000-4000-8000-000000000002',
      '[{"key":"ict","name":"ICT","kind":"ict"}]'::jsonb
    );
    raise exception 'Non-operator was allowed to provision a tenant';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;

do $$
declare
  tenant_c_id uuid;
  invitation_id uuid;
begin
  select id into tenant_c_id from public.tenants where slug = 'tenant-c';
  invitation_id := public.prepare_tenant_invitation(
    '00000000-0000-4000-8000-000000000004',
    tenant_c_id,
    'invitee@example.ch'::citext
  );
  perform public.record_tenant_invitation_delivery(
    '00000000-0000-4000-8000-000000000004',
    invitation_id,
    '00000000-0000-4000-8000-000000000005'
  );
  if not exists (
    select 1 from public.tenant_memberships
    where tenant_id = tenant_c_id
      and user_id = '00000000-0000-4000-8000-000000000005'
      and status = 'invited'
  ) then
    raise exception 'Delivered invitation did not create invited membership';
  end if;
end;
$$;

begin;
select set_config('app.test.invitation_id', id::text, true),
       set_config('app.test.tenant_id', tenant_id::text, true)
from public.tenant_invitations
where email = 'invitee@example.ch'::citext;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000005';
set local role authenticated;
do $$
declare
  tenant_c_id uuid;
begin
  tenant_c_id := current_setting('app.test.tenant_id')::uuid;
  if public.accept_current_tenant_invitation(current_setting('app.test.invitation_id')::uuid) <> tenant_c_id then
    raise exception 'Invitation acceptance returned the wrong tenant';
  end if;
end;
$$;
reset role;
commit;

do $$
begin
  if not exists (
    select 1
    from public.tenant_memberships membership
    join public.tenants tenant on tenant.id = membership.tenant_id
    where tenant.slug = 'tenant-c'
      and membership.user_id = '00000000-0000-4000-8000-000000000005'
      and membership.status = 'active'
  ) then
    raise exception 'Invitation acceptance did not activate the membership';
  end if;
end;
$$;

-- Re-inviting a previously privileged but removed user must expire historic roles.
do $$
declare
  tenant_c_id uuid;
  tenant_admin_role_id uuid;
  reinvitation_id uuid;
begin
  select id into tenant_c_id from public.tenants where slug = 'tenant-c';
  select id into tenant_admin_role_id from public.roles where tenant_id = tenant_c_id and name = 'Tenant administrator';

  insert into public.user_role_assignments (tenant_id, user_id, role_id, assigned_by)
  values (tenant_c_id, '00000000-0000-4000-8000-000000000005', tenant_admin_role_id, '00000000-0000-4000-8000-000000000004');
  if not public.user_has_tenant_permission('00000000-0000-4000-8000-000000000005', tenant_c_id, 'user.manage') then
    raise exception 'Test fixture did not grant historical tenant administrator role';
  end if;

  update public.tenant_memberships
  set status = 'removed'
  where tenant_id = tenant_c_id
    and user_id = '00000000-0000-4000-8000-000000000005';

  reinvitation_id := public.prepare_tenant_invitation(
    '00000000-0000-4000-8000-000000000004',
    tenant_c_id,
    'invitee@example.ch'::citext
  );
  perform public.record_tenant_invitation_delivery(
    '00000000-0000-4000-8000-000000000004',
    reinvitation_id,
    '00000000-0000-4000-8000-000000000005'
  );
  if exists (
    select 1 from public.user_role_assignments
    where tenant_id = tenant_c_id
      and user_id = '00000000-0000-4000-8000-000000000005'
      and role_id = tenant_admin_role_id
      and expires_at is null
  ) then
    raise exception 'Re-invite retained a privileged role';
  end if;
end;
$$;

begin;
select set_config('app.test.invitation_id', id::text, true)
from public.tenant_invitations
where email = 'invitee@example.ch'::citext and status = 'sent';
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000005';
set local role authenticated;
select public.accept_current_tenant_invitation(current_setting('app.test.invitation_id')::uuid);
reset role;
commit;

do $$
declare
  tenant_c_id uuid;
begin
  select id into tenant_c_id from public.tenants where slug = 'tenant-c';
  if public.user_has_tenant_permission('00000000-0000-4000-8000-000000000005', tenant_c_id, 'user.manage') then
    raise exception 'Re-invited user regained a privileged role';
  end if;
end;
$$;

do $$
declare
  tenant_c_id uuid;
  cancellation_id uuid;
begin
  select id into tenant_c_id from public.tenants where slug = 'tenant-c';
  cancellation_id := public.prepare_tenant_invitation(
    '00000000-0000-4000-8000-000000000004',
    tenant_c_id,
    'cancel@example.ch'::citext
  );
  perform public.record_tenant_invitation_delivery(
    '00000000-0000-4000-8000-000000000004', cancellation_id, '00000000-0000-4000-8000-000000000006');
  perform public.cancel_tenant_invitation('00000000-0000-4000-8000-000000000004', cancellation_id);
  if not exists (select 1 from public.tenant_invitations where id = cancellation_id and status = 'cancelled')
    or not exists (
      select 1 from public.tenant_memberships
      where tenant_id = tenant_c_id
        and user_id = '00000000-0000-4000-8000-000000000006'
        and status = 'removed'
    ) then
    raise exception 'Invitation cancellation did not remove the staged membership';
  end if;
end;
$$;

do $$
declare
  tenant_c_id uuid;
  tenant_c_ict_id uuid;
  team_id uuid;
begin
  select id into tenant_c_id from public.tenants where slug = 'tenant-c';
  select id into tenant_c_ict_id from public.departments where tenant_id = tenant_c_id and key = 'ict';

  perform public.update_tenant_settings(
    '00000000-0000-4000-8000-000000000004',
    tenant_c_id,
    'Tenant C Helpdesk',
    'support@tenant-c.example.ch',
    true,
    true
  );
  if not exists (
    select 1 from public.tenant_settings
    where tenant_id = tenant_c_id
      and portal_name = 'Tenant C Helpdesk'
      and allow_external_ticket_access
  ) then
    raise exception 'Tenant settings update was not persisted';
  end if;

  update public.tenant_settings
  set portal_name = null
  where tenant_id = tenant_c_id;
  if exists (
    select 1 from public.tenant_settings
    where tenant_id = tenant_c_id
      and portal_name is not null
  ) then
    raise exception 'An explicitly removed portal name was not persisted as null';
  end if;

  team_id := public.create_tenant_team(
    '00000000-0000-4000-8000-000000000004',
    tenant_c_id,
    tenant_c_ict_id,
    'ICT Operations'
  );
  if not exists (select 1 from public.teams where id = team_id and tenant_id = tenant_c_id) then
    raise exception 'Tenant team was not created';
  end if;

  perform public.set_department_membership(
    '00000000-0000-4000-8000-000000000004',
    tenant_c_id,
    tenant_c_ict_id,
    '00000000-0000-4000-8000-000000000005',
    'active'
  );
  if not exists (
    select 1 from public.department_memberships
    where department_id = tenant_c_ict_id
      and user_id = '00000000-0000-4000-8000-000000000005'
      and status = 'active'
  ) then
    raise exception 'Department membership was not persisted';
  end if;
end;
$$;

-- RLS behavior: ICT agent only sees ICT, requester sees own but not internal notes, Tenant B sees none of Tenant A.
begin;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000002';
set local role authenticated;
do $$
begin
  if (select count(*) from public.tickets) <> 1 then
    raise exception 'ICT agent must see exactly one ICT ticket';
  end if;
  if (select count(*) from public.ticket_comments) <> 1 then
    raise exception 'ICT agent must see the internal ICT note';
  end if;
  if has_table_privilege('authenticated', 'public.ticket_tags', 'select')
    or has_table_privilege('authenticated', 'public.ticket_tag_assignments', 'select') then
    raise exception 'Authenticated users must not retain access to retired ticket tags';
  end if;
  begin
    insert into public.ticket_tags (tenant_id, name)
    values ('10000000-0000-4000-8000-000000000001', 'Unzulässig');
    raise exception 'Authenticated client was allowed to create a retired ticket tag directly';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.apply_ticket_category_selection(
      '00000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000001',
      '17000000-0000-4000-8000-000000000001',
      '13500000-0000-4000-8000-000000000001',
      null
    );
    raise exception 'Authenticated client was allowed to call the privileged category procedure directly';
  exception when insufficient_privilege then
    null;
  end;
  if not exists (select 1 from public.ticket_statuses)
    or not exists (select 1 from public.ticket_priorities)
    or not exists (select 1 from public.ticket_categories)
    or exists (select 1 from public.ticket_statuses where tenant_id <> '10000000-0000-4000-8000-000000000001')
    or exists (select 1 from public.ticket_priorities where tenant_id <> '10000000-0000-4000-8000-000000000001')
    or exists (select 1 from public.ticket_categories where tenant_id <> '10000000-0000-4000-8000-000000000001') then
    raise exception 'ICT agent must only see dashboard reference data from Tenant A';
  end if;
end;
$$;
reset role;
rollback;

begin;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000001';
set local role authenticated;
do $$
begin
  if (select count(*) from public.tickets) <> 1 then
    raise exception 'Requester must see exactly one own ticket';
  end if;
  if (select count(*) from public.ticket_comments) <> 0 then
    raise exception 'Requester must not see internal comments';
  end if;
end;
$$;
reset role;
rollback;

begin;
select set_config('app.test.tenant_c_id', id::text, true)
from public.tenants
where slug = 'tenant-c';
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000004';
set local role authenticated;
do $$
begin
  if (select count(*) from public.tickets) <> 0 then
    raise exception 'Tenant B member must not see Tenant A tickets';
  end if;
  if not exists (select 1 from public.ticket_statuses)
    or not exists (select 1 from public.ticket_priorities)
    or not exists (select 1 from public.ticket_categories)
    or exists (select 1 from public.ticket_statuses where tenant_id not in ('20000000-0000-4000-8000-000000000002', current_setting('app.test.tenant_c_id')::uuid))
    or exists (select 1 from public.ticket_priorities where tenant_id not in ('20000000-0000-4000-8000-000000000002', current_setting('app.test.tenant_c_id')::uuid))
    or exists (select 1 from public.ticket_categories where tenant_id not in ('20000000-0000-4000-8000-000000000002', current_setting('app.test.tenant_c_id')::uuid)) then
    raise exception 'Tenant B member must only see reference data from active memberships';
  end if;
end;
$$;
reset role;
rollback;

-- Saved views are personal. Even a tenant administrator cannot read, change or
-- delete another member's saved filters through direct table access.
begin;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000001';
set local role authenticated;
do $$
begin
  if (select count(*) from public.saved_ticket_views) <> 1 then
    raise exception 'Tenant A administrator must see only own saved views';
  end if;
  update public.saved_ticket_views
  set name = 'Unzulässig verwaltet'
  where tenant_id = '10000000-0000-4000-8000-000000000001'
    and owner_id = '00000000-0000-4000-8000-000000000002';
  if found then
    raise exception 'Tenant administrator could update another personal view';
  end if;
end;
$$;
reset role;
rollback;

begin;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000003';
set local role authenticated;
do $$
begin
  if (select count(*) from public.saved_ticket_views) <> 0 then
    raise exception 'Tenant A member must not see another personal view';
  end if;
  insert into public.saved_ticket_views (tenant_id, owner_id, name, visibility, filters)
  values ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000003', 'Privat B', 'private', '{"query":"","queue":"alle","ticketScope":"all"}');
  begin
    insert into public.saved_ticket_views (tenant_id, owner_id, name, visibility, filters)
    values ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', 'Unzulässig', 'private', '{"query":"","queue":"alle","ticketScope":"all"}');
    raise exception 'Member was allowed to create a view for another owner';
  exception when insufficient_privilege then
    null;
  end;
  begin
    insert into public.saved_ticket_views (tenant_id, owner_id, name, visibility, filters)
    values ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000003', 'Mandantenweit', 'tenant', '{"query":"","queue":"alle","ticketScope":"all"}');
    raise exception 'Member was allowed to create a tenant-shared view';
  exception when check_violation or insufficient_privilege then
    null;
  end;
end;
$$;
reset role;
rollback;

begin;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000004';
set local role authenticated;
do $$
begin
  if (select count(*) from public.saved_ticket_views) <> 1
    or exists (select 1 from public.saved_ticket_views where tenant_id <> '20000000-0000-4000-8000-000000000002') then
    raise exception 'Tenant B member must not see Tenant A saved views';
  end if;
end;
$$;
reset role;
rollback;

begin;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000006';
set local role authenticated;
do $$
begin
  if (select count(*) from public.saved_ticket_views) <> 0 then
    raise exception 'User without an active membership must not see saved views';
  end if;
end;
$$;
reset role;
rollback;

begin;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000006';
set local role authenticated;
do $$
begin
  if (select count(*) from public.ticket_statuses) <> 0
    or (select count(*) from public.ticket_priorities) <> 0
    or (select count(*) from public.ticket_categories) <> 0 then
    raise exception 'User without an active membership must not see dashboard reference data';
  end if;
end;
$$;
reset role;
rollback;

-- A knowledge author may draft internal ticket knowledge, but publishing an
-- external article from a ticket requires the separate knowledge.publish grant.
insert into public.roles (id, tenant_id, name, scope) values
  ('16600000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'Knowledge author', 'tenant');
insert into public.role_permissions (role_id, permission_code) values
  ('16600000-0000-4000-8000-000000000002', 'ticket.update'),
  ('16600000-0000-4000-8000-000000000002', 'knowledge.manage');
insert into public.user_role_assignments (tenant_id, user_id, role_id) values
  ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '16600000-0000-4000-8000-000000000002');

begin;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000002';
set local role authenticated;
do $$
begin
  begin
    perform public.ticket_knowledge_mutate(
      'createAndAttach',
      '10000000-0000-4000-8000-000000000001',
      '17000000-0000-4000-8000-000000000001',
      null,
      'external',
      'Unfreigegebene externe Anleitung',
      'Darf ohne knowledge.publish nicht extern sichtbar werden.'
    );
    raise exception 'Knowledge author published ticket knowledge without knowledge.publish';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
reset role;
rollback;

-- The database rejects revoking the final active Tenant administrator even if
-- a future caller bypasses the Edge Function's own preflight.
insert into public.roles (id, tenant_id, name, scope) values
  ('16700000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'Tenant administrator', 'tenant');
insert into public.user_role_assignments (id, tenant_id, user_id, role_id) values
  ('16800000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '16700000-0000-4000-8000-000000000002');

do $$
begin
  begin
    update public.user_role_assignments
    set expires_at = timezone('utc', now())
    where id = '16800000-0000-4000-8000-000000000002';
    raise exception 'Final Tenant administrator assignment was revoked';
  exception when check_violation then
    null;
  end;
end;
$$;

-- 0057 Experience/KI foundation: a Tenant A record must not be observable by
-- a Tenant B member, and anon retains no table privilege.  The AI queue is
-- metadata-only and has no browser table grant at all.
insert into public.workspace_preferences (tenant_id, user_id, preferences)
values (
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001',
  '{"theme":"dark","density":"compact"}'::jsonb
);
insert into public.experience_follow_ups (
  tenant_id, owner_id, ticket_id, title, description, due_at, priority
) values (
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001',
  '17000000-0000-4000-8000-000000000001',
  'Rückfrage', 'Rückfrage nach Abschluss', timezone('utc', now()), 'normal'
);
insert into public.ticket_resolution_confirmations (
  tenant_id, ticket_id, confirmed_by, confirmed, comment
) values (
  '10000000-0000-4000-8000-000000000001',
  '17000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001', true, 'Bestätigt'
);
insert into public.tenant_ai_provider_approvals (
  tenant_id, provider_key, enabled, allowed_purposes, approved_by, approved_at
) values (
  '10000000-0000-4000-8000-000000000001',
  'nextdesk-managed', true, array['general_draft']::text[],
  '00000000-0000-4000-8000-000000000001', timezone('utc', now())
);
insert into public.tenant_ai_provider_approvals (
  tenant_id, provider_key, enabled, allowed_purposes,
  allow_external_article_content, approved_by, approved_at
) values (
  '10000000-0000-4000-8000-000000000001',
  'anthropic', true,
  array['general_draft', 'knowledge_article_draft']::text[],
  true,
  '00000000-0000-4000-8000-000000000001', timezone('utc', now())
);

begin;
set local role service_role;
do $$
declare
  queued uuid;
begin
  select request_id into queued
  from public.queue_ai_draft_request(
    '10000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000001',
    'nextdesk-managed', 'general_draft', 'none', null, 12, 16, 1, false
  );
  if queued is null then
    raise exception 'AI metadata queue did not return a request id';
  end if;
  select request_id into queued
  from public.queue_ai_draft_request(
    '10000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000001',
    'anthropic', 'general_draft', 'none', null, 12, 16, 1, false
  );
  if queued is null then
    raise exception 'Anthropic AI metadata queue did not return a request id';
  end if;
end;
$$;
reset role;
commit;

-- 0095: a tenant's explicit provider approval does not implicitly permit
-- external article content. The atomic queue must reject it before a provider
-- call can occur, even for a not-yet-saved article.
begin;
update public.tenant_ai_provider_approvals
set allow_external_article_content = false
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and provider_key = 'anthropic';
set local role service_role;
do $$
begin
  begin
    perform public.queue_ai_draft_request(
      '10000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000001',
      'anthropic', 'general_draft', 'none', null, 12, 16, 1, true
    );
    raise exception 'External article content was queued without explicit approval';
  exception when sqlstate 'P0003' then
    null;
  end;
end;
$$;
reset role;
rollback;

begin;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000004';
set local role authenticated;
do $$
begin
  if (select count(*) from public.workspace_preferences) <> 0
    or (select count(*) from public.experience_follow_ups) <> 0
    or (select count(*) from public.ticket_resolution_confirmations) <> 0
    or (select count(*) from public.tenant_ai_provider_approvals) <> 0 then
    raise exception 'Tenant B member could see 0057 data from Tenant A';
  end if;
  if has_table_privilege('authenticated', 'public.ai_draft_requests', 'select')
    or has_table_privilege('authenticated', 'public.ai_draft_requests', 'insert')
    or has_function_privilege(
      'authenticated',
      'public.queue_ai_draft_request(uuid, uuid, text, text, text, uuid, integer, integer, integer, boolean)',
      'execute'
    ) then
    raise exception 'Authenticated users must not access AI queue metadata or RPC directly';
  end if;
end;
$$;
reset role;
rollback;

do $$
begin
  if has_table_privilege('anon', 'public.workspace_preferences', 'select')
    or has_table_privilege('anon', 'public.experience_follow_ups', 'select')
    or has_table_privilege('anon', 'public.ticket_resolution_confirmations', 'select')
    or has_table_privilege('anon', 'public.tenant_ai_provider_approvals', 'select')
    or has_table_privilege('anon', 'public.ai_draft_requests', 'select')
    or has_function_privilege(
      'anon',
      'public.queue_ai_draft_request(uuid, uuid, text, text, text, uuid, integer, integer, integer, boolean)',
      'execute'
    ) then
    raise exception 'anon retained access to 0057 Experience or AI data';
  end if;
end;
$$;

-- 0058 Agentenwerkbank/Anfragendenportal: Fremdmandanten erhalten auch bei
-- vorhandener SELECT-Berechtigung keine Zeilen; anon hat keinerlei Zugriff.
insert into public.tenant_macros (tenant_id, name, response_text, created_by)
values (
  '10000000-0000-4000-8000-000000000001', 'Rückmeldung', 'Wir prüfen das.',
  '00000000-0000-4000-8000-000000000002'
);
insert into public.ticket_mentions (tenant_id, ticket_id, mentioned_user_id, author_id)
values (
  '10000000-0000-4000-8000-000000000001',
  '17000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002'
);
insert into public.agent_delegations (tenant_id, agent_id, delegate_id, starts_at, ends_at, created_by)
values (
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000001', timezone('utc', now()),
  timezone('utc', now()) + interval '1 day', '00000000-0000-4000-8000-000000000002'
);
insert into public.service_incident_notices (tenant_id, title, description, created_by)
values (
  '10000000-0000-4000-8000-000000000001', 'Störung', 'Untersuchung läuft.',
  '00000000-0000-4000-8000-000000000002'
);
insert into public.ticket_reopen_requests (tenant_id, ticket_id, requested_by, reason)
values (
  '10000000-0000-4000-8000-000000000001',
  '17000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001', 'Bitte erneut prüfen.'
);

begin;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000004';
set local role authenticated;
do $$
begin
  if (select count(*) from public.tenant_macros) <> 0
    or (select count(*) from public.ticket_mentions) <> 0
    or (select count(*) from public.agent_delegations) <> 0
    or (select count(*) from public.service_incident_notices) <> 0
    or (select count(*) from public.ticket_reopen_requests) <> 0 then
    raise exception 'Tenant B member could read Welle-3 records from Tenant A';
  end if;
  if has_table_privilege('authenticated', 'public.tenant_macros', 'insert')
    or has_table_privilege('authenticated', 'public.ticket_mentions', 'insert')
    or has_table_privilege('authenticated', 'public.agent_delegations', 'insert')
    or has_table_privilege('authenticated', 'public.service_incident_notices', 'insert')
    or has_table_privilege('authenticated', 'public.ticket_reopen_requests', 'insert') then
    raise exception 'Authenticated users retained direct Welle-3 write privileges';
  end if;
  begin
    insert into public.service_incident_notices (tenant_id, title, description, created_by)
    values (
      '10000000-0000-4000-8000-000000000001', 'Unzulässig', 'Fremdmandant.',
      '00000000-0000-4000-8000-000000000004'
    );
    raise exception 'Authenticated foreign tenant could write Welle-3 data';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
reset role;
rollback;

do $$
begin
  if has_table_privilege('anon', 'public.tenant_macros', 'select')
    or has_table_privilege('anon', 'public.ticket_mentions', 'select')
    or has_table_privilege('anon', 'public.agent_delegations', 'select')
    or has_table_privilege('anon', 'public.service_incident_notices', 'select')
    or has_table_privilege('anon', 'public.ticket_reopen_requests', 'select')
    or has_table_privilege('anon', 'public.tenant_macros', 'insert')
    or has_table_privilege('anon', 'public.ticket_mentions', 'insert')
    or has_table_privilege('anon', 'public.agent_delegations', 'insert')
    or has_table_privilege('anon', 'public.service_incident_notices', 'insert')
    or has_table_privilege('anon', 'public.ticket_reopen_requests', 'insert') then
    raise exception 'anon retained access to Welle-3 data';
  end if;
end;
$$;

-- 0059 Anfragendenzusammenarbeit und Outbox-Grundlage: Die Abteilungsansicht
-- ist standardmässig deaktiviert. Outbox-Ereignisse sind ausschliesslich für
-- service_role les- und schreibbar, auch nicht für Mitglieder anderer Mandanten.
do $$
begin
  if (select default_enabled from public.feature_catalog where key = 'requester.department-view') then
    raise exception 'requester.department-view must default to disabled';
  end if;
  if not exists (
    select 1
    from public.tenant_feature_flags
    where tenant_id = '10000000-0000-4000-8000-000000000001'
      and feature_key = 'requester.department-view'
      and not enabled
  ) then
    raise exception 'Existing tenant did not receive disabled requester.department-view flag';
  end if;
  if not (
    select relrowsecurity and relforcerowsecurity
    from pg_class
    where oid = 'public.outbound_events'::regclass
  ) then
    raise exception 'outbound_events must enable and force RLS';
  end if;
  if not has_table_privilege('service_role', 'public.outbound_events', 'select')
    or not has_table_privilege('service_role', 'public.outbound_events', 'insert') then
    raise exception 'service_role must access outbound_events';
  end if;
end;
$$;

begin;
set local role service_role;
insert into public.outbound_events (tenant_id, event_type, entity_type, entity_id, payload)
values (
  '10000000-0000-4000-8000-000000000001',
  'ticket.watcher.added',
  'ticket',
  '17000000-0000-4000-8000-000000000001',
  '{"watcherId":"00000000-0000-4000-8000-000000000001"}'::jsonb
);
reset role;
commit;

begin;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000004';
set local role authenticated;
do $$
begin
  if has_table_privilege('authenticated', 'public.outbound_events', 'select')
    or has_table_privilege('authenticated', 'public.outbound_events', 'insert') then
    raise exception 'Authenticated users retained outbound_events privileges';
  end if;
  begin
    perform count(*) from public.outbound_events;
    raise exception 'Foreign tenant member could read outbound_events';
  exception when insufficient_privilege then
    null;
  end;
  begin
    insert into public.outbound_events (tenant_id, event_type, entity_type, entity_id)
    values (
      '20000000-0000-4000-8000-000000000002',
      'unapproved.event',
      'ticket',
      '17000000-0000-4000-8000-000000000001'
    );
    raise exception 'Foreign tenant member could write outbound_events';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
reset role;
rollback;

begin;
set local role anon;
do $$
begin
  if has_table_privilege('anon', 'public.outbound_events', 'select')
    or has_table_privilege('anon', 'public.outbound_events', 'insert') then
    raise exception 'anon retained outbound_events privileges';
  end if;
  begin
    perform count(*) from public.outbound_events;
    raise exception 'anon could read outbound_events';
  exception when insufficient_privilege then
    null;
  end;
  begin
    insert into public.outbound_events (tenant_id, event_type, entity_type, entity_id)
    values (
      '10000000-0000-4000-8000-000000000001',
      'unapproved.event',
      'ticket',
      '17000000-0000-4000-8000-000000000001'
    );
    raise exception 'anon could write outbound_events';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
reset role;
rollback;

-- Push-Arbeitszeit: Die Tabelle ist mit erzwungener RLS geschützt und der
-- Vertragsstandard gilt, wenn die Mandantenkonfiguration keine Arbeitszeitwerte enthält.
do $$
declare
  v_state jsonb;
begin
  if not (
    select relrowsecurity and relforcerowsecurity
    from pg_class
    where oid = 'public.push_work_checkins'::regclass
  ) then
    raise exception 'Push work check-ins must have forced RLS';
  end if;
  if has_function_privilege('authenticated', 'public.push_work_state(uuid, uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.push_work_state(uuid, uuid)', 'execute') then
    raise exception 'Push work state RPC privileges are not service-role-only';
  end if;
  select public.push_work_state(
    '10000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000001'
  ) into v_state;
  -- Since 0246 nobody checks in; the personal notification window (quiet
  -- hours) alone decides when pushes arrive.
  if coalesce((v_state ->> 'required')::boolean, true) is not false
    or coalesce((v_state ->> 'active')::boolean, false) is not true then
    raise exception 'Push work state still requires a check-in';
  end if;
end;
$$;

-- Push notifications are fail-closed: fixtures explicitly enable the feature
-- and register only the devices required for the positive-path checks below.
update public.tenant_feature_flags
set enabled = true,
    configuration = '{"contentLevel":"minimal","checkInRequired":false}'::jsonb
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key = 'notifications.push';

insert into public.push_devices (id, tenant_id, user_id, apns_token, apns_environment, device_name)
values
  ('a1000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', repeat('a', 64), 'production', 'iPhone A'),
  ('a2000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', repeat('b', 64), 'production', 'iPhone Agent');

insert into public.tickets (
  id, tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id
) values (
  '19000000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000001',
  '11000000-0000-4000-8000-000000000001',
  'ICT-2026-009001',
  'Push Trigger Test',
  'Testticket fuer Push-Benachrichtigungen.',
  '13000000-0000-4000-8000-000000000001',
  '14000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001'
);

begin;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', true);
update public.tickets
set assigned_agent_id = '00000000-0000-4000-8000-000000000002'
where id = '19000000-0000-4000-8000-000000000003';
commit;

-- Edge functions write with the service role and pass the authenticated actor
-- as a header. A self-assignment must not notify the actor, and the header must
-- be ignored for anything but service-role requests. Rolled back afterwards.
begin;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select set_config('request.headers', '{"x-nextdesk-actor-id":"00000000-0000-4000-8000-000000000002"}', true);
update public.tickets set assigned_agent_id = null
where id = '19000000-0000-4000-8000-000000000003';
update public.tickets set assigned_agent_id = '00000000-0000-4000-8000-000000000002'
where id = '19000000-0000-4000-8000-000000000003';
do $$
begin
  if (
    select count(*) from public.ticket_notifications
    where ticket_id = '19000000-0000-4000-8000-000000000003'
      and user_id = '00000000-0000-4000-8000-000000000002'
      and kind = 'ticket.assigned'
  ) <> 1 then
    raise exception 'Service-role self-assignment with actor header must not notify the actor';
  end if;
end;
$$;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
update public.tickets set assigned_agent_id = null
where id = '19000000-0000-4000-8000-000000000003';
update public.tickets set assigned_agent_id = '00000000-0000-4000-8000-000000000002'
where id = '19000000-0000-4000-8000-000000000003';
do $$
begin
  if (
    select count(*) from public.ticket_notifications
    where ticket_id = '19000000-0000-4000-8000-000000000003'
      and user_id = '00000000-0000-4000-8000-000000000002'
      and kind = 'ticket.assigned'
  ) <> 2 then
    raise exception 'Actor header must only be trusted for service-role requests';
  end if;
end;
$$;
rollback;

insert into public.ticket_comments (id, ticket_id, author_id, visibility, body)
values
  ('19100000-0000-4000-8000-000000000003', '19000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000001', 'external', 'Antwort von der anfragenden Person.'),
  ('19200000-0000-4000-8000-000000000003', '19000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000002', 'external', 'Antwort durch den Support.'),
  ('19300000-0000-4000-8000-000000000003', '19000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000002', 'internal', 'Interne Notiz fuer die Erwaehnung.');

insert into public.ticket_mentions (id, tenant_id, ticket_id, comment_id, mentioned_user_id, author_id)
values (
  '19400000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000001',
  '19000000-0000-4000-8000-000000000003',
  '19300000-0000-4000-8000-000000000003',
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002'
);

begin;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
update public.tickets
set resolved_at = timezone('utc', now())
where id = '19000000-0000-4000-8000-000000000003';
commit;

insert into public.role_permissions (role_id, permission_code)
values ('16000000-0000-4000-8000-000000000002', 'ticket.approval.decide')
on conflict do nothing;
insert into public.ticket_approval_requests (
  id, tenant_id, ticket_id, approval_kind, requested_by, reason
) values (
  '19500000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000001',
  '19000000-0000-4000-8000-000000000003',
  'change',
  '00000000-0000-4000-8000-000000000001',
  'Freigabe fuer den Push-Test erforderlich.'
);

do $$
begin
  if not exists (
    select 1 from public.ticket_notifications
    where ticket_id = '19000000-0000-4000-8000-000000000003'
      and user_id = '00000000-0000-4000-8000-000000000002'
      and kind = 'ticket.assigned'
      and payload = '{"ticketNumber":"ICT-2026-009001"}'::jsonb
  ) then
    raise exception 'Assignment did not create the contracted in-app notification';
  end if;
  if not exists (
    select 1 from public.ticket_notifications
    where ticket_id = '19000000-0000-4000-8000-000000000003'
      and user_id = '00000000-0000-4000-8000-000000000002'
      and kind = 'ticket.requester_reply'
      and payload ? 'commentId'
  ) then
    raise exception 'Requester external comment did not notify the assigned agent';
  end if;
  if not exists (
    select 1 from public.ticket_notifications
    where ticket_id = '19000000-0000-4000-8000-000000000003'
      and user_id = '00000000-0000-4000-8000-000000000001'
      and kind = 'ticket.support_reply'
      and payload ? 'commentId'
  ) then
    raise exception 'Support external comment did not notify the requester';
  end if;
  if not exists (
    select 1 from public.ticket_notifications
    where ticket_id = '19000000-0000-4000-8000-000000000003'
      and user_id = '00000000-0000-4000-8000-000000000001'
      and kind = 'ticket.mention'
      and payload ? 'mentionId'
  ) then
    raise exception 'Mention did not create the contracted in-app notification';
  end if;
  if not exists (
    select 1 from public.ticket_notifications
    where ticket_id = '19000000-0000-4000-8000-000000000003'
      and user_id = '00000000-0000-4000-8000-000000000001'
      and kind = 'ticket.resolved'
  ) then
    raise exception 'Resolution did not notify the requester';
  end if;
  if not exists (
    select 1 from public.ticket_notifications
    where ticket_id = '19000000-0000-4000-8000-000000000003'
      and user_id = '00000000-0000-4000-8000-000000000002'
      and kind = 'ticket.approval.requested'
      and payload ? 'approvalId'
  ) then
    raise exception 'Pending approval did not notify a qualified approver';
  end if;
  if not exists (
    select 1
    from public.push_outbox outbox
    join public.ticket_notifications notification on notification.id = outbox.notification_id
    where notification.ticket_id = '19000000-0000-4000-8000-000000000003'
  ) then
    raise exception 'Enabled feature with devices and categories did not enqueue push work';
  end if;
end;
$$;

-- Fällige ticketgebundene Wiedervorlagen erzeugen genau eine In-App-
-- Benachrichtigung. Der Test bleibt vollständig transaktional und benötigt kein pg_cron.
begin;
do $$
declare
  v_due_id uuid := '1f000000-0000-4000-8000-000000000003';
  v_old_id uuid := '1f100000-0000-4000-8000-000000000003';
begin
  insert into public.experience_follow_ups (
    id, tenant_id, owner_id, ticket_id, title, priority, due_at
  ) values (
    v_due_id,
    '10000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    '19000000-0000-4000-8000-000000000003',
    'Rückmeldung einholen',
    'normal',
    timezone('utc', now()) - interval '5 minutes'
  );

  perform public.follow_up_send_due_reminders();
  if (
    select count(*)
    from public.ticket_notifications notification
    where notification.user_id = '00000000-0000-4000-8000-000000000002'
      and notification.ticket_id = '19000000-0000-4000-8000-000000000003'
      and notification.kind = 'ticket.follow_up_due'
      and notification.payload ->> 'followUpId' = v_due_id::text
  ) <> 1 then
    raise exception 'Fällige Wiedervorlage erzeugte nicht genau eine Benachrichtigung';
  end if;
  if not exists (
    select 1
    from public.experience_follow_ups follow_up
    where follow_up.id = v_due_id
      and follow_up.reminder_sent_at is not null
  ) then
    raise exception 'Fällige Wiedervorlage wurde nicht als erinnert markiert';
  end if;

  perform public.follow_up_send_due_reminders();
  if (
    select count(*)
    from public.ticket_notifications notification
    where notification.kind = 'ticket.follow_up_due'
      and notification.payload ->> 'followUpId' = v_due_id::text
      -- Copies for an active stand-in are counted separately below.
      and not notification.payload ? 'delegatedFrom'
  ) <> 1 then
    raise exception 'Wiedervorlagen-Erinnerung wurde doppelt erzeugt';
  end if;
  -- The fixtures contain an active delegation 002 -> 001: the stand-in gets
  -- exactly one copy, marked with the absent agent.
  if (
    select count(*)
    from public.ticket_notifications notification
    where notification.user_id = '00000000-0000-4000-8000-000000000001'
      and notification.kind = 'ticket.follow_up_due'
      and notification.payload ->> 'followUpId' = v_due_id::text
      and notification.payload ->> 'delegatedFrom' = '00000000-0000-4000-8000-000000000002'
  ) <> 1 then
    raise exception 'Stellvertretung erhielt die Benachrichtigung nicht genau einmal';
  end if;

  update public.experience_follow_ups
  set due_at = timezone('utc', now()) + interval '1 hour'
  where id = v_due_id;
  if exists (
    select 1
    from public.experience_follow_ups follow_up
    where follow_up.id = v_due_id
      and follow_up.reminder_sent_at is not null
  ) then
    raise exception 'Änderung der Fälligkeit setzte reminder_sent_at nicht zurück';
  end if;

  insert into public.experience_follow_ups (
    id, tenant_id, owner_id, ticket_id, title, priority, due_at
  ) values (
    v_old_id,
    '10000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    '19000000-0000-4000-8000-000000000003',
    'Historische Wiedervorlage',
    'normal',
    timezone('utc', now()) - interval '24 hours 1 minute'
  );
  perform public.follow_up_send_due_reminders();
  if not exists (
    select 1
    from public.experience_follow_ups follow_up
    where follow_up.id = v_old_id
      and follow_up.reminder_sent_at is not null
  ) then
    raise exception 'Überfälliger Altbestand wurde nicht als erinnert markiert';
  end if;
  if exists (
    select 1
    from public.ticket_notifications notification
    where notification.kind = 'ticket.follow_up_due'
      and notification.payload ->> 'followUpId' = v_old_id::text
  ) then
    raise exception 'Überfälliger Altbestand erzeugte eine Benachrichtigung';
  end if;
end;
$$;
rollback;

begin;
set local role service_role;
do $$
declare
  v_claim record;
  v_claimed integer := 0;
begin
  if not has_function_privilege('service_role', 'public.push_claim_outbox(integer)', 'execute')
    or has_function_privilege('authenticated', 'public.push_claim_outbox(integer)', 'execute')
    or has_function_privilege('authenticated', 'public.push_verify_dispatch_secret(text)', 'execute') then
    raise exception 'Push dispatch RPC privileges are not service-role-only';
  end if;
  for v_claim in select * from public.push_claim_outbox(50)
  loop
    v_claimed := v_claimed + 1;
    if v_claim.subject is not null
      or v_claim.quiet_hours is null
      or jsonb_typeof(v_claim.devices) <> 'array'
      or jsonb_array_length(v_claim.devices) < 1 then
      raise exception 'Push claim did not return contracted minimal delivery data';
    end if;
  end loop;
  if v_claimed < 1 then
    raise exception 'Push claim did not reserve the enabled outbox rows';
  end if;
end;
$$;
reset role;
commit;

-- Seit 0246 braucht es keinen Check-in mehr: Auch eine alte Mandanten-
-- konfiguration mit checkInRequired hält die Zustellung nicht zurück.
update public.tenant_feature_flags
set configuration = '{"contentLevel":"minimal","checkInRequired":true,"workStartHour":0,"workEndHour":24}'::jsonb
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key = 'notifications.push';
insert into public.ticket_notifications (id, tenant_id, user_id, ticket_id, kind, payload)
values (
  '1e100000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001',
  '19000000-0000-4000-8000-000000000003',
  'ticket.assigned',
  '{"ticketNumber":"ICT-2026-009001"}'
);
begin;
set local role service_role;
do $$
begin
  if not exists (
    select 1
    from public.push_claim_outbox(50) claim
    where claim.notification_id = '1e100000-0000-4000-8000-000000000003'
  ) then
    raise exception 'Push claim still waits for a check-in';
  end if;
end;
$$;
reset role;
commit;

begin;
set local role service_role;
do $$
declare
  v_state jsonb;
begin
  select public.push_work_state(
    '10000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000001'
  ) into v_state;
  if coalesce((v_state ->> 'withinWindow')::boolean, false) is not true then
    raise exception 'All-day push work test window was not active';
  end if;
  insert into public.push_work_checkins (tenant_id, user_id, work_date, checked_in_at)
  values (
    '10000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000001',
    (v_state ->> 'localDate')::date,
    timezone('utc', now())
  );
end;
$$;
reset role;
commit;

insert into public.ticket_notifications (id, tenant_id, user_id, ticket_id, kind, payload)
values (
  '1e200000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001',
  '19000000-0000-4000-8000-000000000003',
  'ticket.assigned',
  '{"ticketNumber":"ICT-2026-009001"}'
);
begin;
set local role service_role;
do $$
begin
  if not exists (
    select 1
    from public.push_claim_outbox(50) claim
    where claim.notification_id = '1e200000-0000-4000-8000-000000000003'
  ) then
    raise exception 'Push claim did not return an in-window checked-in user';
  end if;
end;
$$;
reset role;
commit;

-- Actor and recipient being identical must not generate a self-notification.
insert into public.tickets (
  id, tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id
) values (
  '19600000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000001',
  '11000000-0000-4000-8000-000000000001',
  'ICT-2026-009002',
  'Push Selbsttest',
  'Ticket fuer die Selbstbenachrichtigungspruefung.',
  '13000000-0000-4000-8000-000000000001',
  '14000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001'
);
begin;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
update public.tickets
set assigned_agent_id = '00000000-0000-4000-8000-000000000002'
where id = '19600000-0000-4000-8000-000000000003';
commit;
do $$
begin
  if exists (
    select 1 from public.ticket_notifications
    where ticket_id = '19600000-0000-4000-8000-000000000003'
      and kind = 'ticket.assigned'
  ) then
    raise exception 'Self-assignment created a push notification';
  end if;
end;
$$;

-- Enqueue preconditions are independently fail-closed for feature, device and category.
update public.tenant_feature_flags
set enabled = false
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key = 'notifications.push';
insert into public.ticket_notifications (id, tenant_id, user_id, ticket_id, kind, payload)
values ('19700000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', '19000000-0000-4000-8000-000000000003', 'ticket.assigned', '{"ticketNumber":"ICT-2026-009001"}');

update public.tenant_feature_flags
set enabled = true
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key = 'notifications.push';
insert into public.ticket_notifications (id, tenant_id, user_id, ticket_id, kind, payload)
values ('19800000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000003', '19000000-0000-4000-8000-000000000003', 'ticket.assigned', '{"ticketNumber":"ICT-2026-009001"}');

insert into public.push_preferences (tenant_id, user_id, enabled_categories)
values ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', array['mention']::text[])
on conflict (tenant_id, user_id) do update set enabled_categories = excluded.enabled_categories;
insert into public.ticket_notifications (id, tenant_id, user_id, ticket_id, kind, payload)
values ('19900000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '19000000-0000-4000-8000-000000000003', 'ticket.assigned', '{"ticketNumber":"ICT-2026-009001"}');
do $$
begin
  if exists (
    select 1 from public.push_outbox
    where notification_id in (
      '19700000-0000-4000-8000-000000000003',
      '19800000-0000-4000-8000-000000000003',
      '19900000-0000-4000-8000-000000000003'
    )
  ) then
    raise exception 'Push outbox ignored a disabled feature, missing device or disabled category';
  end if;
end;
$$;

-- A provider-side notification failure must never prevent the ticket operation.
alter table public.ticket_notifications
  add constraint push_test_assignment_rejected check (kind <> 'ticket.assigned') not valid;
insert into public.tickets (
  id, tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id
) values (
  '1a000000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000001',
  '11000000-0000-4000-8000-000000000001',
  'ICT-2026-009003',
  'Push Fehlerisolation',
  'Ticket fuer die Fehlerisolation im Trigger.',
  '13000000-0000-4000-8000-000000000001',
  '14000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001'
);
begin;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', true);
update public.tickets
set assigned_agent_id = '00000000-0000-4000-8000-000000000002'
where id = '1a000000-0000-4000-8000-000000000003';
commit;
do $$
begin
  if not exists (
    select 1 from public.tickets
    where id = '1a000000-0000-4000-8000-000000000003'
      and assigned_agent_id = '00000000-0000-4000-8000-000000000002'
  ) then
    raise exception 'Ticket operation failed when notification generation raised an error';
  end if;
end;
$$;
alter table public.ticket_notifications drop constraint push_test_assignment_rejected;

begin;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000001';
set local role authenticated;
do $$
begin
  if (select count(*) from public.push_devices) <> 1 then
    raise exception 'Authenticated user may read push devices other than their own';
  end if;
  if has_table_privilege('authenticated', 'public.push_devices', 'insert')
    or has_table_privilege('authenticated', 'public.push_preferences', 'update')
    or has_table_privilege('authenticated', 'public.push_work_checkins', 'insert') then
    raise exception 'Authenticated users retained direct push write privileges';
  end if;
  begin
    insert into public.push_work_checkins (tenant_id, user_id, work_date)
    values (
      '10000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000001',
      current_date + 1
    );
    raise exception 'Authenticated user directly inserted a push work check-in';
  exception when insufficient_privilege then
    null;
  end;
  if has_schema_privilege('authenticated', 'push_private', 'usage') then
    raise exception 'Authenticated users retained push_private schema access';
  end if;
  begin
    insert into public.push_devices (tenant_id, user_id, apns_token, apns_environment)
    values ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', repeat('c', 64), 'production');
    raise exception 'Authenticated user directly inserted a push device';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
reset role;
rollback;

-- Exchange Online mail: all new tables are private, RLS is forced and direct
-- browser roles have neither access nor a dispatch-secret RPC.
do $$
declare
  relation_name text;
begin
  foreach relation_name in array array[
    'exchange_mail_channels', 'exchange_mail_subscriptions', 'mail_messages'
  ]
  loop
    if not (
      select relrowsecurity and relforcerowsecurity
      from pg_class
      where oid = format('public.%I', relation_name)::regclass
    ) then
      raise exception 'Exchange mail RLS is not enabled and forced for %', relation_name;
    end if;
    if has_table_privilege('anon', format('public.%I', relation_name), 'select')
      or has_table_privilege('authenticated', format('public.%I', relation_name), 'select') then
      raise exception 'Browser role retained Exchange mail table access for %', relation_name;
    end if;
  end loop;
  foreach relation_name in array array[
    'dispatch_config',
    'service_identity',
    'exchange_mail_connection_credentials',
    'exchange_mail_oauth_states'
  ]
  loop
    if not (
      select relrowsecurity and relforcerowsecurity
      from pg_class
      where oid = format('mail_private.%I', relation_name)::regclass
    ) then
      raise exception 'Private Exchange mail RLS is not enabled and forced for %', relation_name;
    end if;
    if has_table_privilege('anon', format('mail_private.%I', relation_name), 'select')
      or has_table_privilege('authenticated', format('mail_private.%I', relation_name), 'select') then
      raise exception 'Browser role retained private Exchange mail table access for %', relation_name;
    end if;
  end loop;
  if has_schema_privilege('anon', 'mail_private', 'usage')
    or has_schema_privilege('authenticated', 'mail_private', 'usage')
    or has_function_privilege('authenticated', 'public.exchange_mail_verify_dispatch_secret(text)', 'execute')
    or has_function_privilege('authenticated', 'public.exchange_mail_create_oauth_state(text, uuid, uuid, text, text, timestamptz)', 'execute')
    or has_function_privilege('authenticated', 'public.exchange_mail_consume_oauth_state(text)', 'execute')
    or has_function_privilege('authenticated', 'public.exchange_mail_store_connection_credential(uuid, uuid, text, smallint)', 'execute')
    or has_function_privilege('authenticated', 'public.exchange_mail_read_connection_credential(uuid, uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.exchange_mail_verify_dispatch_secret(text)', 'execute')
    or not has_function_privilege('service_role', 'public.exchange_mail_create_oauth_state(text, uuid, uuid, text, text, timestamptz)', 'execute')
    or not has_function_privilege('service_role', 'public.exchange_mail_consume_oauth_state(text)', 'execute')
    or not has_function_privilege('service_role', 'public.exchange_mail_store_connection_credential(uuid, uuid, text, smallint)', 'execute')
    or not has_function_privilege('service_role', 'public.exchange_mail_read_connection_credential(uuid, uuid)', 'execute') then
    raise exception 'Exchange mail dispatch privileges are not service-role-only';
  end if;
end;
$$;

-- Before any active channel or due mail exists, maintenance has no work and its
-- optional pg_net wakeup must be a no-op in the local cluster.
do $$
begin
  if exists (select 1 from public.exchange_mail_channels where status = 'active')
    or exists (
      select 1 from public.mail_messages
      where processing_status in ('pending', 'failed') and next_attempt_at <= now()
    ) then
    raise exception 'Exchange mail no-op maintenance fixture is not clean';
  end if;
  perform public.exchange_mail_kick_maintenance();
end;
$$;

insert into public.ticket_requesters (id, tenant_id, email, display_name, source) values
  ('1b000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001', 'requester@tenant-a.example', 'Requester A', 'email');
insert into public.ticket_requesters (tenant_id, email, display_name, source)
values (
  '10000000-0000-4000-8000-000000000001',
  'upsert-requester@tenant-a.example',
  'Initial requester',
  'email'
)
on conflict (tenant_id, email) do update
set display_name = excluded.display_name;
insert into public.ticket_requesters (tenant_id, email, display_name, source)
values (
  '10000000-0000-4000-8000-000000000001',
  'upsert-requester@tenant-a.example',
  'Updated requester',
  'email'
)
on conflict (tenant_id, email) do update
set display_name = excluded.display_name;
do $$
begin
  if (select count(*) from public.ticket_requesters where tenant_id = '10000000-0000-4000-8000-000000000001' and email = 'upsert-requester@tenant-a.example') <> 1
     or (select display_name from public.ticket_requesters where tenant_id = '10000000-0000-4000-8000-000000000001' and email = 'upsert-requester@tenant-a.example') <> 'Updated requester' then
    raise exception 'Email requester upsert conflict target is not usable';
  end if;
end;
$$;
update public.tickets
set requester_contact_id = '1b000000-0000-4000-8000-000000000003'
where id = '17000000-0000-4000-8000-000000000001';
insert into public.ticket_statuses (id, tenant_id, key, label, is_closed, sort_order)
values ('13100000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'resolved', 'Gelöst', true, 99)
on conflict (tenant_id, key) do nothing;
update public.tenant_feature_flags
set enabled = true
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key = 'integrations.email';
insert into public.exchange_mail_connections (
  id, tenant_id, entra_tenant_id, connector_object_id, connector_principal,
  granted_scopes, created_by, updated_by
) values (
  '1e000000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000001',
  '1d000000-0000-4000-8000-000000000003',
  '1f000000-0000-4000-8000-000000000003',
  'connector@tenant-a.example',
  array['user.read', 'mail.read', 'mail.send', 'mail.read.shared', 'mail.send.shared'],
  '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000002'
);
insert into public.exchange_mail_channels (
  id, tenant_id, entra_tenant_id, connection_id, access_mode, mailbox_address, mailbox_object_id, default_department_id,
  send_agent_replies, send_resolution, status, created_by, updated_by, activated_at
) values (
  '1c000000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000001',
  '1d000000-0000-4000-8000-000000000003',
  '1e000000-0000-4000-8000-000000000003',
  'delegated',
  'support@tenant-a.example',
  '1a000000-0000-4000-8000-000000000003',
  '11000000-0000-4000-8000-000000000001',
  true, true, 'active',
  '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000002', now()
);
update public.tickets
set exchange_mail_channel_id = '1c000000-0000-4000-8000-000000000003'
where id = '17000000-0000-4000-8000-000000000001';

-- Saving a delegated mailbox draft must not require Entra directory-profile
-- access for that mailbox. The explicit verification step later proves actual
-- mailbox, read and send access through the connector's Exchange delegation.
insert into public.exchange_mail_channels (
  id, tenant_id, entra_tenant_id, connection_id, access_mode, mailbox_address,
  mailbox_object_id, default_department_id, send_agent_replies, send_resolution,
  status, created_by, updated_by
) values (
  '1c000000-0000-4000-8000-000000000004',
  '10000000-0000-4000-8000-000000000001',
  '1d000000-0000-4000-8000-000000000003',
  '1e000000-0000-4000-8000-000000000003',
  'delegated',
  'draft-support@tenant-a.example',
  null,
  '11000000-0000-4000-8000-000000000001',
  false, false, 'draft',
  '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000002'
);
do $$
begin
  if not exists (
    select 1
    from public.exchange_mail_channels
    where id = '1c000000-0000-4000-8000-000000000004'
      and access_mode = 'delegated'
      and connection_id is not null
      and mailbox_object_id is null
      and status = 'draft'
  ) then
    raise exception 'Delegated address-only mailbox draft was not accepted';
  end if;
end;
$$;

create schema if not exists net;
create table net.http_post_calls (
  id bigint generated always as identity primary key,
  body jsonb not null,
  params jsonb not null
);
create function net.http_post(
  url text,
  body jsonb,
  params jsonb,
  headers jsonb,
  timeout_milliseconds integer
)
returns bigint
language plpgsql
as $$
declare
  v_id bigint;
begin
  insert into net.http_post_calls (body, params)
  values (body, params)
  returning id into v_id;
  return v_id;
end;
$$;

select public.exchange_mail_wake_worker(
  jsonb_build_object('action', 'maintenance')
);
do $$
begin
  if not exists (
    select 1
    from net.http_post_calls
    where body = jsonb_build_object('action', 'maintenance')
      and params = '{}'::jsonb
  ) then
    raise exception 'Exchange worker dispatch did not send the action in the JSON body';
  end if;
end;
$$;

-- Exactly one external portal response from a tenant agent queues exactly one
-- agent reply. Internal notes, customer responses and a paused channel queue none.
insert into public.ticket_comments (ticket_id, author_id, visibility, body)
values ('17000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', 'external', 'Externe Agentenantwort');
do $$
begin
  if (select count(*) from public.mail_messages where kind = 'agent_reply' and ticket_id = '17000000-0000-4000-8000-000000000001') <> 1 then
    raise exception 'External agent reply did not create exactly one Exchange outbound entry';
  end if;
end;
$$;
insert into public.ticket_comments (ticket_id, author_id, visibility, body)
values ('17000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', 'internal', 'Interne Notiz');
insert into public.ticket_comments (ticket_id, author_id, visibility, body)
values ('17000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', 'external', 'Kundenantwort');
update public.exchange_mail_channels set status = 'paused'
where id = '1c000000-0000-4000-8000-000000000003';
insert into public.ticket_comments (ticket_id, author_id, visibility, body)
values ('17000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', 'external', 'Antwort bei pausiertem Kanal');
do $$
begin
  if (select count(*) from public.mail_messages where kind = 'agent_reply' and ticket_id = '17000000-0000-4000-8000-000000000001') <> 1 then
    raise exception 'Internal note, customer reply or paused channel queued Exchange mail';
  end if;
end;
$$;

-- The established tenant-local resolved status is the resolution category and
-- queues the optional resolution notice only when the channel is active.
update public.exchange_mail_channels set status = 'active'
where id = '1c000000-0000-4000-8000-000000000003';
update public.tickets
set status_id = (
  select id
  from public.ticket_statuses
  where tenant_id = '10000000-0000-4000-8000-000000000001'
    and key = 'resolved'
)
where id = '17000000-0000-4000-8000-000000000001';
do $$
begin
  if (select count(*) from public.mail_messages where kind = 'resolution' and ticket_id = '17000000-0000-4000-8000-000000000001') <> 1 then
    raise exception 'Resolved ticket did not queue exactly one Exchange resolution notice';
  end if;
end;
$$;

-- Removing a support mailbox retains its ticket origin and message history,
-- releases its active address reservation and rejects every later queue entry
-- for the archived channel.
update public.exchange_mail_channels
set status = 'paused',
    deleted_at = timezone('utc', now()),
    deleted_by = '00000000-0000-4000-8000-000000000002',
    configuration_version = configuration_version + 1
where id = '1c000000-0000-4000-8000-000000000003';
insert into public.exchange_mail_channels (
  id, tenant_id, entra_tenant_id, connection_id, access_mode, mailbox_address,
  mailbox_object_id, default_department_id, send_agent_replies, send_resolution,
  status, created_by, updated_by, activated_at
) values (
  '1c000000-0000-4000-8000-000000000005',
  '10000000-0000-4000-8000-000000000001',
  '1d000000-0000-4000-8000-000000000003',
  '1e000000-0000-4000-8000-000000000003',
  'delegated',
  'support@tenant-a.example',
  '1a000000-0000-4000-8000-000000000005',
  '11000000-0000-4000-8000-000000000001',
  true, true, 'active',
  '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000002', now()
);
insert into public.mail_messages (
  tenant_id, channel_id, exchange_configuration_version, direction, kind,
  from_address, to_addresses, subject
) values (
  '10000000-0000-4000-8000-000000000001',
  '1c000000-0000-4000-8000-000000000005',
  1, 'outbound', 'test', 'support@tenant-a.example',
  array['recipient@tenant-a.example'], 'Aktiver Kanal akzeptiert Queue'
);
update public.exchange_mail_channels
set status = 'paused',
    deleted_at = timezone('utc', now()),
    deleted_by = '00000000-0000-4000-8000-000000000002',
    configuration_version = configuration_version + 1
where id = '1c000000-0000-4000-8000-000000000005';
insert into public.mail_messages (
  tenant_id, channel_id, exchange_configuration_version, direction, kind,
  from_address, to_addresses, subject
) values (
  '10000000-0000-4000-8000-000000000001',
  '1c000000-0000-4000-8000-000000000005',
  1, 'outbound', 'test', 'support@tenant-a.example',
  array['recipient@tenant-a.example'], 'Entfernter Kanal darf nicht queueen'
);
do $$
begin
  if not exists (
    select 1 from public.tickets
    where id = '17000000-0000-4000-8000-000000000001'
      and exchange_mail_channel_id = '1c000000-0000-4000-8000-000000000003'
  ) then
    raise exception 'Mailbox removal lost the historical ticket origin';
  end if;
  if (select count(*) from public.exchange_mail_channels
      where mailbox_address = 'support@tenant-a.example' and deleted_at is null) <> 0 then
    raise exception 'Archived mailbox still reserves an active mailbox address';
  end if;
  if not exists (
    select 1 from public.mail_messages
    where subject = 'Aktiver Kanal akzeptiert Queue'
  ) or exists (
    select 1 from public.mail_messages
    where subject = 'Entfernter Kanal darf nicht queueen'
  ) then
    raise exception 'Mailbox queue guard did not fence archived channels';
  end if;
end;
$$;
-- OAuth states and encrypted credentials remain private, but Edge Functions with
-- a service-role context can use only the narrow, atomic RPC surface.
begin;
select set_config('request.jwt.claim.role', 'service_role', true);
select public.exchange_mail_create_oauth_state(
  repeat('a', 64),
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  repeat('A', 43),
  repeat('b', 64),
  timezone('utc', now()) + interval '10 minutes'
);
do $$
begin
  if not exists (
    select 1 from mail_private.exchange_mail_oauth_states
    where state_hash = repeat('a', 64)
      and consumed_at is null
  ) then
    raise exception 'Service-role OAuth-state RPC did not store the state';
  end if;
  if (select count(*) from public.exchange_mail_consume_oauth_state(repeat('a', 64))) <> 1
     or (select count(*) from public.exchange_mail_consume_oauth_state(repeat('a', 64))) <> 0 then
    raise exception 'OAuth-state consumption is not atomic and single-use';
  end if;
end;
$$;
select set_config('request.jwt.claim.role', '', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.exchange_mail_create_oauth_state(
  repeat('f', 64),
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  repeat('A', 43),
  repeat('e', 64),
  timezone('utc', now()) + interval '10 minutes'
);
do $$
begin
  if (select count(*) from public.exchange_mail_consume_oauth_state(repeat('f', 64))) <> 1 then
    raise exception 'Current Supabase JWT claims did not authorize the OAuth-state RPC';
  end if;
end;
$$;
select public.exchange_mail_store_connection_credential(
  '1e000000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000001',
  repeat('c', 64),
  1::smallint
);
do $$
begin
  if (select refresh_token_ciphertext from public.exchange_mail_read_connection_credential(
    '1e000000-0000-4000-8000-000000000003',
    '10000000-0000-4000-8000-000000000001'
  )) <> repeat('c', 64) then
    raise exception 'Service-role credential RPC did not return the stored ciphertext';
  end if;
end;
$$;
commit;
begin;
select set_config('request.jwt.claim.role', 'authenticated', true);
do $$
begin
  begin
    perform public.exchange_mail_create_oauth_state(
      repeat('d', 64),
      '10000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      repeat('A', 43),
      repeat('e', 64),
      timezone('utc', now()) + interval '10 minutes'
    );
    raise exception 'Authenticated callers created a private OAuth state';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.exchange_mail_read_connection_credential(
      '1e000000-0000-4000-8000-000000000003',
      '10000000-0000-4000-8000-000000000001'
    );
    raise exception 'Authenticated callers read a private Exchange credential';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
rollback;

-- Permanent bulk deletion requires an explicit confirmation and the dedicated
-- ticket.delete permission for every selected ticket. Legal holds block the
-- mutation, department boundaries keep it atomic and the durable audit record
-- survives the cascaded ticket history.
do $$
declare
  result jsonb;
  cleanup_job_id uuid;
begin
  if has_function_privilege('authenticated', 'public.bulk_delete_tickets(uuid, uuid, uuid[], boolean)', 'execute') then
    raise exception 'authenticated may execute bulk_delete_tickets';
  end if;
  if not has_function_privilege('service_role', 'public.bulk_delete_tickets(uuid, uuid, uuid[], boolean)', 'execute') then
    raise exception 'service_role may not execute bulk_delete_tickets';
  end if;
  if has_table_privilege('authenticated', 'public.ticket_deletion_attachment_cleanup', 'select')
    or has_function_privilege('authenticated', 'public.claim_ticket_deletion_attachment_cleanup(uuid, integer)', 'execute')
    or has_function_privilege('authenticated', 'public.complete_ticket_deletion_attachment_cleanup(uuid[])', 'execute')
    or has_function_privilege('authenticated', 'public.release_ticket_deletion_attachment_cleanup(uuid[])', 'execute') then
    raise exception 'authenticated retained ticket attachment cleanup access';
  end if;
  if not has_function_privilege('service_role', 'public.claim_ticket_deletion_attachment_cleanup(uuid, integer)', 'execute')
    or not has_function_privilege('service_role', 'public.complete_ticket_deletion_attachment_cleanup(uuid[])', 'execute')
    or not has_function_privilege('service_role', 'public.release_ticket_deletion_attachment_cleanup(uuid[])', 'execute') then
    raise exception 'service_role may not maintain ticket attachment cleanup';
  end if;

  insert into public.tickets (
    id, tenant_id, department_id, ticket_number, subject, description,
    status_id, priority_id, requester_id
  ) values
    (
      '1f000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000001',
      '11000000-0000-4000-8000-000000000001',
      'ICT-2026-DELETE01',
      'Delete test ICT',
      'Must be removed only with ticket.delete',
      '13000000-0000-4000-8000-000000000001',
      '14000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000001'
    ),
    (
      '1f000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000001',
      '12000000-0000-4000-8000-000000000002',
      'INF-2026-DELETE01',
      'Delete test Infrastructure',
      'Must remain outside the ICT scope',
      '13000000-0000-4000-8000-000000000001',
      '14000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000003'
    );
  insert into public.ticket_comments (ticket_id, author_id, visibility, body)
  values (
    '1f000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    'internal',
    'Comment that must cascade with the deletion'
  );
  insert into public.ticket_attachments (
    id, ticket_id, uploaded_by, storage_bucket, storage_object_path,
    original_filename, content_type, byte_size, malware_status
  ) values (
    '1f000000-0000-4000-8000-000000000003',
    '1f000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    'ticket-attachments',
    '10000000-0000-4000-8000-000000000001/1f000000-0000-4000-8000-000000000001/1f000000-0000-4000-8000-000000000004',
    'delete-test.txt',
    'text/plain',
    12,
    'clean'
  );
  insert into public.experience_follow_ups (
    id, tenant_id, owner_id, ticket_id, title, priority, resolved_at, resolved_by
  ) values (
    '1f000000-0000-4000-8000-000000000007',
    '10000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    '1f000000-0000-4000-8000-000000000001',
    'Erledigte Wiedervorlage zur Löschregression',
    'normal',
    timezone('utc', now()),
    '00000000-0000-4000-8000-000000000002'
  );
  insert into public.ticket_resolution_confirmations (
    id, tenant_id, ticket_id, confirmed_by, confirmed
  ) values (
    '1f000000-0000-4000-8000-000000000008',
    '10000000-0000-4000-8000-000000000001',
    '1f000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000001',
    true
  );

  begin
    perform public.bulk_delete_tickets(
      '00000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000001',
      array['1f000000-0000-4000-8000-000000000001']::uuid[],
      false
    );
    raise exception 'Unconfirmed bulk delete was accepted';
  exception when raise_exception then
    if sqlerrm <> 'Bulk ticket delete confirmation required' then
      raise;
    end if;
  end;

  update public.tenant_data_retention_policies
  set legal_hold = true
  where tenant_id = '10000000-0000-4000-8000-000000000001';
  begin
    perform public.bulk_delete_tickets(
      '00000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000001',
      array['1f000000-0000-4000-8000-000000000001']::uuid[],
      true
    );
    raise exception 'Legal hold did not block bulk delete';
  exception when raise_exception then
    if sqlerrm <> 'Ticket deletion blocked by legal hold' then
      raise;
    end if;
  end;
  update public.tenant_data_retention_policies
  set legal_hold = false
  where tenant_id = '10000000-0000-4000-8000-000000000001';

  begin
    perform public.bulk_delete_tickets(
      '00000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000001',
      array['1f000000-0000-4000-8000-000000000001']::uuid[],
      true
    );
    raise exception 'Ticket deletion without ticket.delete was accepted';
  exception when insufficient_privilege then
    null;
  end;

  insert into public.role_permissions (role_id, permission_code)
  values ('16000000-0000-4000-8000-000000000002', 'ticket.delete');

  begin
    perform public.bulk_delete_tickets(
      '00000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000001',
      array[
        '1f000000-0000-4000-8000-000000000001',
        '1f000000-0000-4000-8000-000000000002'
      ]::uuid[],
      true
    );
    raise exception 'ICT agent deleted an Infrastructure ticket';
  exception when insufficient_privilege then
    null;
  end;
  if (select count(*) from public.tickets where id in (
    '1f000000-0000-4000-8000-000000000001',
    '1f000000-0000-4000-8000-000000000002'
  )) <> 2 then
    raise exception 'Denied bulk deletion partially changed tickets';
  end if;

  result := public.bulk_delete_tickets(
    '00000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000001',
    array['1f000000-0000-4000-8000-000000000001']::uuid[],
    true
  );
  if (result->>'requested')::integer <> 1
    or (result->>'deleted')::integer <> 1
    or (result->>'cleanupQueued')::integer <> 0 then
    raise exception 'Authorized bulk deletion returned an incomplete result';
  end if;
  -- 0262: Löschen verschiebt in den Papierkorb; Daten bleiben erhalten.
  if not exists (
    select 1 from public.tickets
    where id = '1f000000-0000-4000-8000-000000000001'
      and deleted_at is not null
      and deleted_by = '00000000-0000-4000-8000-000000000002'
  ) or not exists (
    select 1 from public.ticket_comments
    where ticket_id = '1f000000-0000-4000-8000-000000000001'
  ) then
    raise exception 'Bulk deletion did not move the ticket to the trash';
  end if;
  -- Nach 90 Tagen endgültig entfernen (0263).
  update public.tickets set deleted_at = timezone('utc', now()) - interval '91 days'
  where id = '1f000000-0000-4000-8000-000000000001';
  if public.purge_expired_deleted_tickets(500) < 1 then
    raise exception 'Expired trash ticket was not purged';
  end if;
  if exists (
    select 1 from public.tickets
    where id = '1f000000-0000-4000-8000-000000000001'
  ) or exists (
    select 1 from public.ticket_comments
    where ticket_id = '1f000000-0000-4000-8000-000000000001'
  ) or exists (
    select 1 from public.experience_follow_ups
    where ticket_id = '1f000000-0000-4000-8000-000000000001'
  ) or exists (
    select 1 from public.ticket_resolution_confirmations
    where ticket_id = '1f000000-0000-4000-8000-000000000001'
  ) then
    raise exception 'Authorized bulk deletion did not cascade every ticket-scoped record';
  end if;
  if not exists (
    select 1 from public.audit_logs
    where tenant_id = '10000000-0000-4000-8000-000000000001'
      and actor_id = '00000000-0000-4000-8000-000000000002'
      and action = 'ticket.deleted'
      and entity_type = 'ticket'
      and entity_id = '1f000000-0000-4000-8000-000000000001'
      and severity = 'warning'
  ) then
    raise exception 'Authorized bulk deletion did not write a durable audit record';
  end if;
  if not exists (
    select 1 from public.ticket_deletion_attachment_cleanup
    where tenant_id = '10000000-0000-4000-8000-000000000001'
      and ticket_id = '1f000000-0000-4000-8000-000000000001'
      and status = 'pending'
  ) then
    raise exception 'Ticket deletion did not persist attachment cleanup before cascade';
  end if;

  perform set_config('request.jwt.claim.role', 'service_role', true);
  select cleanup_id
  into cleanup_job_id
  from public.claim_ticket_deletion_attachment_cleanup(
    '10000000-0000-4000-8000-000000000001',
    1
  );
  if cleanup_job_id is null then
    raise exception 'Ticket attachment cleanup was not claimable';
  end if;
  if public.complete_ticket_deletion_attachment_cleanup(array[cleanup_job_id]) <> 1 then
    raise exception 'Ticket attachment cleanup was not completable';
  end if;
  if exists (
    select 1 from public.ticket_deletion_attachment_cleanup
    where id = cleanup_job_id
  ) then
    raise exception 'Completed ticket attachment cleanup remained queued';
  end if;
end;
$$;

-- The standard tenant-administrator system role must receive the dedicated
-- sensitive permission so it can execute the already-confirmed, audited and
-- legal-hold-protected bulk deletion flow for its own tenant.
do $$
declare
  v_result jsonb;
begin
  insert into public.roles (id, tenant_id, name, scope, is_system)
  values (
    '1f000000-0000-4000-8000-000000000005',
    '20000000-0000-4000-8000-000000000002',
    'Tenant administrator',
    'tenant',
    true
  );
  if not exists (
    select 1
    from public.role_permissions
    where role_id = '1f000000-0000-4000-8000-000000000005'
      and permission_code = 'ticket.delete'
  ) then
    raise exception 'Tenant administrator did not receive ticket.delete';
  end if;
  if has_function_privilege(
    'authenticated',
    'public.grant_ticket_delete_to_tenant_administrator()',
    'execute'
  ) then
    raise exception 'Authenticated callers may execute the tenant-admin delete permission trigger';
  end if;

  insert into public.department_memberships (department_id, tenant_id, user_id, status)
  values (
    '21000000-0000-4000-8000-000000000003',
    '20000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000004',
    'active'
  );
  insert into public.user_role_assignments (tenant_id, user_id, role_id)
  values (
    '20000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000004',
    '1f000000-0000-4000-8000-000000000005'
  );
  insert into public.tickets (
    id, tenant_id, department_id, ticket_number, subject, description,
    status_id, priority_id, requester_id
  ) values (
    '1f000000-0000-4000-8000-000000000006',
    '20000000-0000-4000-8000-000000000002',
    '21000000-0000-4000-8000-000000000003',
    'ICT-B-2026-DELETE02',
    'Tenant-administrator deletion',
    'Must be deletable by the standard tenant administrator role.',
    '23000000-0000-4000-8000-000000000002',
    '24000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000004'
  );
  v_result := public.bulk_delete_tickets(
    '00000000-0000-4000-8000-000000000004',
    '20000000-0000-4000-8000-000000000002',
    array['1f000000-0000-4000-8000-000000000006']::uuid[],
    true
  );
  if (v_result->>'deleted')::integer <> 1
    or not exists (
      select 1 from public.tickets
      where id = '1f000000-0000-4000-8000-000000000006'
        and deleted_at is not null
    ) then
    raise exception 'Tenant administrator could not delete an authorized tenant ticket';
  end if;
end;
$$;

-- Die Listen-RPC muss vor Pagination global sortieren und exakt dieselben
-- Ticketrechte wie die RLS anwenden. Ein ICT-Agent darf keine Daten der
-- Infrastrukturabteilung lesen oder über Agentennamen erschliessen.
insert into public.ticket_priorities (id, tenant_id, key, label, sort_order)
values (
  '14100000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000001',
  'filter_sort_urgent',
  'Filter Sort Dringend',
  1
)
on conflict do nothing;
insert into public.tickets (
  id, tenant_id, department_id, ticket_number, subject, description,
  status_id, priority_id, requester_id, assigned_agent_id, updated_at
)
values
  (
    '1a000000-0000-4000-8000-000000000001',
    '10000000-0000-4000-8000-000000000001',
    '11000000-0000-4000-8000-000000000001',
    'ICT-2099-000001',
    'Filter sort dringend',
    'Sichtbar und prioritär sortiert',
    '13000000-0000-4000-8000-000000000001',
    '14100000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    '2099-01-01T00:00:00Z'
  ),
  (
    '1a000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000001',
    '11000000-0000-4000-8000-000000000001',
    'ICT-2099-000002',
    'Filter sort normal',
    'Sichtbar und nachrangig sortiert',
    '13000000-0000-4000-8000-000000000001',
    '14000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000001',
    '2099-01-02T00:00:00Z'
  );
begin;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
do $$
declare
  v_expected_count bigint;
  v_reported_count bigint;
  v_first_subject text;
  v_fulltext_count bigint;
begin
  select count(*)
  into v_expected_count
  from public.tickets ticket
  where ticket.tenant_id = '10000000-0000-4000-8000-000000000001'
    and public.can_read_ticket(ticket.id);

  select page.matching_ticket_count, page.subject
  into v_reported_count, v_first_subject
  from public.list_authorized_ticket_list_page(
    '10000000-0000-4000-8000-000000000001',
    null, null, null, null, false, 'priority', 'asc', 1, 0
  ) page;
  if v_reported_count <> v_expected_count
    or v_first_subject <> 'Filter sort dringend' then
    raise exception 'Authorized ticket list did not count or globally sort before pagination';
  end if;

  if exists (
    select 1
    from public.list_authorized_ticket_list_page(
      '10000000-0000-4000-8000-000000000001',
      null, null, null, null, false, 'updated', 'desc', 1, 0
    ) page
    where to_jsonb(page) ? 'assigned_agent_name'
  ) then
    raise exception 'Authorized ticket list exposed a user profile display name';
  end if;

  select page.subject
  into v_first_subject
  from public.list_authorized_ticket_list_page(
    p_tenant_id => '10000000-0000-4000-8000-000000000001',
    p_sort_by => 'agent',
    p_sort_direction => 'asc',
    p_limit => 1,
    p_agent_sort_order => array[
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002'
    ]::uuid[]
  ) page;
  if v_first_subject <> 'Filter sort normal' then
    raise exception 'Authorized ticket list did not globally apply agent sort order';
  end if;

  if exists (
    select 1
    from public.list_authorized_ticket_list_page(
      '10000000-0000-4000-8000-000000000001',
      null, null,
      array['12000000-0000-4000-8000-000000000002']::uuid[],
      null, false, 'updated', 'desc', 51, 0
    )
  ) then
    raise exception 'Authorized ticket list exposed an unreadable department';
  end if;

  if exists (
    select 1
    from public.list_authorized_ticket_list_page(
      p_tenant_id => '10000000-0000-4000-8000-000000000001',
      p_queue_key => 'infrastructure'
    )
  ) then
    raise exception 'Queue filter exposed an unreadable department after pagination';
  end if;

  select count(*)
  into v_fulltext_count
  from public.list_authorized_ticket_list_page(
    p_tenant_id => '10000000-0000-4000-8000-000000000001',
    p_search_free_text => array['prioritär']::text[]
  ) page;
  if v_fulltext_count <> 1 then
    raise exception 'Ticket description full-text search did not return the authorized match';
  end if;

  select count(*)
  into v_fulltext_count
  from public.list_authorized_ticket_list_page(
    p_tenant_id => '10000000-0000-4000-8000-000000000001',
    p_search_free_text => array['x']::text[]
  ) page;
  if v_fulltext_count <> v_expected_count then
    raise exception 'Ticket full-text search did not ignore a one-character term';
  end if;

  if exists (
    select 1
    from public.list_authorized_ticket_list_page(
      p_tenant_id => '10000000-0000-4000-8000-000000000001',
      p_search_free_text => array['hidden']::text[]
    ) page
  ) then
    raise exception 'Ticket full-text search exposed an unreadable ticket description';
  end if;

  begin
    perform public.list_authorized_ticket_list_page(
      '10000000-0000-4000-8000-000000000001',
      null, null, null, null, false, 'invalid', 'desc', 51, 0
    );
    raise exception 'Invalid ticket sort was accepted';
  exception when invalid_parameter_value then
    null;
  end;
end;
$$;
reset role;

-- Die Entra-Agentenzuordnung ist immer eine bewusste Mandantenadmin-Aktion.
-- Sie wird bei noch nicht angemeldeten Personen nur vorgemerkt, erst beim
-- objektgebundenen Login angewendet und beim Entra-Offboarding zuverlässig
-- beendet. Browserrollen erhalten nie direkten Zugriff auf die RPCs.
do $$
declare
  v_result jsonb;
  v_assignment_id uuid;
  v_assignment_starts_at timestamptz;
  v_assignment_expires_at timestamptz;
begin
  if has_function_privilege(
    'authenticated',
    'public.set_entra_agent_request(uuid, uuid, boolean, uuid, uuid)',
    'execute'
  ) or has_function_privilege(
    'authenticated',
    'public.apply_entra_agent_request(uuid, uuid, uuid)',
    'execute'
  ) or has_function_privilege(
    'authenticated',
    'public.deactivate_stale_entra_directory_people(uuid, timestamptz, uuid)',
    'execute'
  ) then
    raise exception 'authenticated may execute Entra agent assignment RPCs';
  end if;
  if not has_function_privilege(
    'service_role',
    'public.set_entra_agent_request(uuid, uuid, boolean, uuid, uuid)',
    'execute'
  ) then
    raise exception 'service_role may not execute Entra agent assignment RPCs';
  end if;

  if not exists (
    select 1 from public.roles
    where tenant_id = '10000000-0000-4000-8000-000000000001'
      and name = 'Support agent'
      and scope = 'department'
  ) then
    insert into public.roles (tenant_id, name, scope)
    values (
      '10000000-0000-4000-8000-000000000001',
      'Support agent',
      'department'
    );
  end if;

  insert into public.user_profiles (id, display_name)
  values ('00000000-0000-4000-8000-000000000005', 'Vorher nicht angemeldet')
  on conflict (id) do nothing;
  insert into public.tenant_memberships (tenant_id, user_id, status, joined_at)
  values (
    '10000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000005',
    'active',
    timezone('utc', now())
  ) on conflict (tenant_id, user_id) do update set status = 'active';

  insert into public.tenant_entra_directory_people (
    tenant_id, entra_object_id, email, display_name
  ) values (
    '10000000-0000-4000-8000-000000000001',
    '30000000-0000-4000-8000-000000000003',
    'vormerkung@beispiel-a.ch',
    'Vorgemerkte Person'
  );

  begin
    perform public.set_entra_agent_request(
      '10000000-0000-4000-8000-000000000001',
      '30000000-0000-4000-8000-000000000003',
      true,
      '11000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000001'
    );
    raise exception 'Non-admin set an Entra agent request';
  exception when raise_exception then
    if sqlerrm <> 'tenant_admin_required' then
      raise;
    end if;
  end;

  select public.set_entra_agent_request(
    '10000000-0000-4000-8000-000000000001',
    '30000000-0000-4000-8000-000000000003',
    true,
    '11000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002'
  ) into v_result;
  if not coalesce((v_result->>'updated')::boolean, false)
    or coalesce((v_result->>'effectiveImmediately')::boolean, true)
    or not exists (
      select 1 from public.tenant_entra_directory_people
      where tenant_id = '10000000-0000-4000-8000-000000000001'
        and entra_object_id = '30000000-0000-4000-8000-000000000003'
        and agent_requested
        and agent_requested_by = '00000000-0000-4000-8000-000000000002'
        and agent_requested_at is not null
        and agent_role_assignment_id is null
    ) then
    raise exception 'Pre-login Entra agent request was not only recorded';
  end if;

  update public.tenant_entra_directory_people
  set local_user_id = '00000000-0000-4000-8000-000000000003'
  where tenant_id = '10000000-0000-4000-8000-000000000001'
    and entra_object_id = '30000000-0000-4000-8000-000000000003';
  select public.apply_entra_agent_request(
    '10000000-0000-4000-8000-000000000001',
    '30000000-0000-4000-8000-000000000003',
    '00000000-0000-4000-8000-000000000003'
  ) into v_result;
  if not coalesce((v_result->>'applied')::boolean, false)
    or not exists (
      select 1
      from public.tenant_entra_directory_people person
      join public.user_role_assignments assignment
        on assignment.id = person.agent_role_assignment_id
      join public.roles role on role.id = assignment.role_id
      where person.tenant_id = '10000000-0000-4000-8000-000000000001'
        and person.entra_object_id = '30000000-0000-4000-8000-000000000003'
        and assignment.user_id = '00000000-0000-4000-8000-000000000003'
        and assignment.department_id = '11000000-0000-4000-8000-000000000001'
        and role.name = 'Support agent'
        and role.scope = 'department'
        and assignment.starts_at <= timezone('utc', now())
        and (assignment.expires_at is null or assignment.expires_at > timezone('utc', now()))
  ) then
    raise exception 'Verified Entra login did not apply the requested agent role';
  end if;

  select agent_role_assignment_id
  into v_assignment_id
  from public.tenant_entra_directory_people
  where tenant_id = '10000000-0000-4000-8000-000000000001'
    and entra_object_id = '30000000-0000-4000-8000-000000000003';
  perform set_config('nextdesk.entra_agent_assignment_operation', 'off', true);
  begin
    update public.user_role_assignments
    set expires_at = timezone('utc', now())
    where id = v_assignment_id;
    raise exception 'Generic role revocation changed a tracked Entra agent role';
  exception when raise_exception then
    if sqlerrm <> 'entra_agent_assignment_managed_separately' then
      raise;
    end if;
  end;
  select public.apply_entra_agent_request(
    '10000000-0000-4000-8000-000000000001',
    '30000000-0000-4000-8000-000000000003',
    '00000000-0000-4000-8000-000000000003'
  ) into v_result;
  if not coalesce((v_result->>'applied')::boolean, false)
    or not coalesce((v_result->>'alreadyApplied')::boolean, false) then
    raise exception 'Repeated Entra SSO did not preserve the protected tracked role';
  end if;

  perform public.set_entra_agent_request(
    '10000000-0000-4000-8000-000000000001',
    '30000000-0000-4000-8000-000000000003',
    false,
    null,
    '00000000-0000-4000-8000-000000000002'
  );
  if exists (
    select 1
    from public.tenant_entra_directory_people person
    join public.user_role_assignments assignment
      on assignment.id = person.agent_role_assignment_id
    where person.tenant_id = '10000000-0000-4000-8000-000000000001'
      and person.entra_object_id = '30000000-0000-4000-8000-000000000003'
  ) or not exists (
    select 1
    from public.user_role_assignments assignment
    where assignment.tenant_id = '10000000-0000-4000-8000-000000000001'
      and assignment.user_id = '00000000-0000-4000-8000-000000000003'
      and assignment.expires_at is not null
      and assignment.expires_at > assignment.starts_at
  ) then
    raise exception 'Revoking an Entra agent request did not safely end its role';
  end if;

  insert into public.tenant_entra_directory_people (
    tenant_id, entra_object_id, email, display_name, local_user_id
  ) values (
    '10000000-0000-4000-8000-000000000001',
    '30000000-0000-4000-8000-000000000005',
    'offboarding@beispiel-a.ch',
    'Offboarding Person',
    '00000000-0000-4000-8000-000000000005'
  );
  perform public.set_entra_agent_request(
    '10000000-0000-4000-8000-000000000001',
    '30000000-0000-4000-8000-000000000005',
    true,
    '11000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002'
  );
  if not exists (
    select 1
    from public.tenant_member_directory directory
    where directory.tenant_id = '10000000-0000-4000-8000-000000000001'
      and directory.user_id = '00000000-0000-4000-8000-000000000005'
      and directory.department_id = '11000000-0000-4000-8000-000000000001'
  ) then
    raise exception 'Immediate Entra agent assignment did not update the member directory';
  end if;
  select assignment.id, assignment.starts_at
  into v_assignment_id, v_assignment_starts_at
  from public.tenant_entra_directory_people person
  join public.user_role_assignments assignment
    on assignment.id = person.agent_role_assignment_id
  where person.tenant_id = '10000000-0000-4000-8000-000000000001'
    and person.entra_object_id = '30000000-0000-4000-8000-000000000005';
  perform set_config('nextdesk.entra_agent_assignment_operation', 'on', true);
  update public.user_role_assignments
  set starts_at = timezone('utc', now()) + interval '1 hour'
  where id = v_assignment_id;
  perform set_config('nextdesk.entra_agent_assignment_operation', 'off', true);
  update public.tenant_entra_directory_people
  set account_enabled = false,
      inactive_at = timezone('utc', now()),
      last_synced_at = timezone('utc', now()) + interval '1 hour'
  where tenant_id = '10000000-0000-4000-8000-000000000001'
    and entra_object_id = '30000000-0000-4000-8000-000000000005';
  perform public.deactivate_stale_entra_directory_people(
    '10000000-0000-4000-8000-000000000001',
    timezone('utc', now()),
    '00000000-0000-4000-8000-000000000002'
  );
  select starts_at, expires_at
  into v_assignment_starts_at, v_assignment_expires_at
  from public.user_role_assignments
  where id = v_assignment_id;
  if v_assignment_expires_at is null
    or v_assignment_expires_at > timezone('utc', now())
    or v_assignment_starts_at >= v_assignment_expires_at
    or exists (
      select 1 from public.user_role_assignments assignment
      where assignment.id = v_assignment_id
        and assignment.starts_at <= timezone('utc', now())
        and (assignment.expires_at is null or assignment.expires_at > timezone('utc', now()))
    )
    or exists (
      select 1 from public.tenant_entra_directory_people
      where tenant_id = '10000000-0000-4000-8000-000000000001'
        and entra_object_id = '30000000-0000-4000-8000-000000000005'
        and agent_requested
    ) then
    raise exception 'Direct Entra account disable did not revoke the tracked agent role';
  end if;
end;
$$;

-- The scheduler must receive only new breaches. Existing events, closed or
-- answered tickets and disabled tenant features must not consume a small batch
-- before later valid tickets.
update public.tenant_feature_flags
set enabled = true
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key = 'automation.sla';

insert into public.tickets (
  id, tenant_id, department_id, ticket_number, subject, description,
  status_id, priority_id, requester_id
) values
  ('51000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000001', 'ICT-2026-SLA-001', 'Bereits verarbeitet', 'SLA-Regressionsfall mit bestehendem Breach.', '13000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001'),
  ('51000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000001', 'ICT-2026-SLA-002', 'Noch ausstehend', 'SLA-Regressionsfall ohne Breach.', '13000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001'),
  ('52000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000002', '21000000-0000-4000-8000-000000000003', 'ICTB-2026-SLA-003', 'Deaktivierter Mandant', 'SLA-Regressionsfall ohne aktivierte Automatisierung.', '23000000-0000-4000-8000-000000000002', '24000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003'),
  ('51000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000001', 'ICT-2026-SLA-004', 'Geschlossen', 'SLA-Regressionsfall mit geschlossenem Ticket.', '13000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001'),
  ('51000000-0000-4000-8000-000000000005', '10000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000001', 'ICT-2026-SLA-005', 'Bereits beantwortet', 'SLA-Regressionsfall mit bereits erfolgter Antwort.', '13000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001');

update public.tickets
set response_due_at = case id
      when '51000000-0000-4000-8000-000000000001' then clock_timestamp() - interval '3 hours'
      when '51000000-0000-4000-8000-000000000002' then clock_timestamp() - interval '2 hours'
      when '52000000-0000-4000-8000-000000000003' then clock_timestamp() - interval '4 hours'
      when '51000000-0000-4000-8000-000000000004' then clock_timestamp() - interval '5 hours'
      else clock_timestamp() - interval '6 hours'
    end,
    resolution_due_at = case id
      when '51000000-0000-4000-8000-000000000001' then clock_timestamp() - interval '3 hours'
      when '51000000-0000-4000-8000-000000000002' then clock_timestamp() - interval '2 hours'
      else null
    end,
    first_responded_at = case
      when id = '51000000-0000-4000-8000-000000000005' then clock_timestamp()
      else first_responded_at
    end,
    closed_at = case
      when id = '51000000-0000-4000-8000-000000000004' then clock_timestamp()
      else closed_at
    end
where id in (
  '51000000-0000-4000-8000-000000000001',
  '51000000-0000-4000-8000-000000000002',
  '52000000-0000-4000-8000-000000000003',
  '51000000-0000-4000-8000-000000000004',
  '51000000-0000-4000-8000-000000000005'
);

insert into public.ticket_sla_events (ticket_id, event_type, occurred_at, metadata)
values (
  '51000000-0000-4000-8000-000000000001',
  'response_breached',
  timezone('utc', now()),
  '{"source":"test"}'::jsonb
);

begin;
set local role service_role;
do $$
declare
  v_ticket_ids uuid[];
begin
  select array_agg(candidate.id order by candidate.id)
  into v_ticket_ids
  from public.list_pending_sla_breaches('response', 1) as candidate;

  if v_ticket_ids is distinct from array['51000000-0000-4000-8000-000000000002'::uuid] then
    raise exception 'Pending SLA selection was blocked by an earlier event or disabled tenant';
  end if;

  select array_agg(candidate.id order by candidate.id)
  into v_ticket_ids
  from public.list_pending_sla_breaches('resolution', 1) as candidate;

  if v_ticket_ids is distinct from array['51000000-0000-4000-8000-000000000001'::uuid] then
    raise exception 'A response breach incorrectly suppressed a pending resolution breach';
  end if;

  if exists (
    select 1
    from public.list_pending_sla_breaches('response', 100) as candidate
    where candidate.id in (
      '51000000-0000-4000-8000-000000000004'::uuid,
      '51000000-0000-4000-8000-000000000005'::uuid
    )
  ) then
    raise exception 'Closed or answered ticket was selected for a response breach';
  end if;

  begin
    perform public.list_pending_sla_breaches('unsupported', 1);
    raise exception 'Unsupported SLA kind was accepted';
  exception when invalid_parameter_value then
    null;
  end;

  begin
    perform public.list_pending_sla_breaches(null, 1);
    raise exception 'Null SLA kind was accepted';
  exception when invalid_parameter_value then
    null;
  end;

  begin
    perform public.list_pending_sla_breaches('response', 0);
    raise exception 'Zero SLA limit was accepted';
  exception when invalid_parameter_value then
    null;
  end;

  begin
    perform public.list_pending_sla_breaches('response', 101);
    raise exception 'Oversized SLA limit was accepted';
  exception when invalid_parameter_value then
    null;
  end;
end;
$$;
commit;

update public.tenant_feature_flags
set pilot_ends_at = clock_timestamp() - interval '1 minute'
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key = 'automation.sla';

begin;
set local role service_role;
do $$
begin
  if exists (
    select 1 from public.list_pending_sla_breaches('response', 100)
  ) then
    raise exception 'Expired SLA pilot still selected candidates';
  end if;
end;
$$;
commit;

update public.tenant_feature_flags
set pilot_ends_at = null,
    enabled = false
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key = 'automation.sla';

begin;
set local role service_role;
do $$
declare
  v_applied boolean;
begin
  select public.apply_sla_breach(
    '51000000-0000-4000-8000-000000000002',
    'response_breached',
    '51000000-0000-4000-8000-000000000099'
  ) into v_applied;

  if v_applied then
    raise exception 'Disabled SLA feature allowed a direct breach mutation';
  end if;
end;
$$;
commit;

do $$
begin
  if exists (
    select 1
    from public.ticket_sla_events
    where ticket_id = '51000000-0000-4000-8000-000000000002'
      and event_type = 'response_breached'
  ) then
    raise exception 'Disabled SLA feature created a breach event';
  end if;
end;
$$;

update public.tenant_feature_flags
set enabled = true
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key = 'automation.sla';

begin;
set local role service_role;
do $$
declare
  v_response_applied boolean;
  v_response_repeat boolean;
  v_resolution_applied boolean;
  v_resolution_repeat boolean;
begin
  select public.apply_sla_breach(
    '51000000-0000-4000-8000-000000000002',
    'response_breached',
    '51000000-0000-4000-8000-000000000100'
  ) into v_response_applied;
  select public.apply_sla_breach(
    '51000000-0000-4000-8000-000000000002',
    'response_breached',
    '51000000-0000-4000-8000-000000000101'
  ) into v_response_repeat;
  select public.apply_sla_breach(
    '51000000-0000-4000-8000-000000000001',
    'resolution_breached',
    '51000000-0000-4000-8000-000000000102'
  ) into v_resolution_applied;
  select public.apply_sla_breach(
    '51000000-0000-4000-8000-000000000001',
    'resolution_breached',
    '51000000-0000-4000-8000-000000000103'
  ) into v_resolution_repeat;

  if v_response_applied is not true
    or v_resolution_applied is not true
    or v_response_repeat is not false
    or v_resolution_repeat is not false then
    raise exception 'SLA breach mutation did not remain idempotent per breach type';
  end if;
end;
$$;
commit;

do $$
begin
  if (select count(*) from public.ticket_sla_events
      where ticket_id = '51000000-0000-4000-8000-000000000002'
        and event_type = 'response_breached') <> 1
    or (select count(*) from public.ticket_sla_events
        where ticket_id = '51000000-0000-4000-8000-000000000001'
          and event_type = 'resolution_breached') <> 1
    or (select count(*) from public.ticket_escalations
        where ticket_id = '51000000-0000-4000-8000-000000000001'
          and kind = 'sla') <> 1
    or (select escalation_level from public.tickets
        where id = '51000000-0000-4000-8000-000000000001') <> 1 then
    raise exception 'SLA breach mutation did not write exactly one expected event and escalation';
  end if;
end;
$$;

begin;
set local role authenticated;
do $$
begin
  begin
    perform public.list_pending_sla_breaches('response', 1);
    raise exception 'Authenticated role executed private SLA candidate selection';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.apply_sla_breach(
      '51000000-0000-4000-8000-000000000002',
      'response_breached',
      '51000000-0000-4000-8000-000000000104'
    );
    raise exception 'Authenticated role executed private SLA breach mutation';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
rollback;

begin;
set local role anon;
do $$
begin
  begin
    perform public.list_pending_sla_breaches('response', 1);
    raise exception 'Anonymous role executed private SLA candidate selection';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.apply_sla_breach(
      '51000000-0000-4000-8000-000000000002',
      'response_breached',
      '51000000-0000-4000-8000-000000000105'
    );
    raise exception 'Anonymous role executed private SLA breach mutation';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
rollback;

-- The Entra directory connector is exclusively operated through service-role
-- RPCs. Its Entra tenant is derived from the active tenant-specific Azure SSO
-- URL; browser roles can neither read its private configuration nor call it.
do $$
begin
  if has_table_privilege('anon', 'public.tenant_entra_directory_sync_configurations', 'select')
    or has_table_privilege('authenticated', 'public.tenant_entra_directory_sync_configurations', 'select') then
    raise exception 'Browser roles retained Entra directory configuration access';
  end if;
  if has_function_privilege('authenticated', 'public.configure_entra_directory_sync(uuid, uuid, boolean)', 'execute')
    or has_function_privilege('authenticated', 'public.record_entra_directory_connection_test(uuid, uuid, uuid, bigint, boolean)', 'execute')
    or has_function_privilege('authenticated', 'public.claim_entra_directory_sync_run(uuid, uuid, uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.renew_entra_directory_sync_run(uuid, uuid, uuid, bigint, uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.upsert_fenced_entra_directory_people_batch(uuid, uuid, uuid, bigint, uuid, timestamptz, jsonb)', 'execute')
    or has_function_privilege('authenticated', 'public.finalize_fenced_entra_directory_sync_run(uuid, uuid, uuid, bigint, uuid, timestamptz, integer)', 'execute')
    or has_function_privilege('authenticated', 'public.fail_entra_directory_sync_run(uuid, uuid, uuid, bigint)', 'execute')
    or has_function_privilege('authenticated', 'public.trusted_entra_tenant_id_for_tenant(uuid)', 'execute') then
    raise exception 'Authenticated role executed Entra directory service RPCs';
  end if;
  if not has_function_privilege('service_role', 'public.configure_entra_directory_sync(uuid, uuid, boolean)', 'execute')
    or not has_function_privilege('service_role', 'public.record_entra_directory_connection_test(uuid, uuid, uuid, bigint, boolean)', 'execute')
    or not has_function_privilege('service_role', 'public.claim_entra_directory_sync_run(uuid, uuid, uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.renew_entra_directory_sync_run(uuid, uuid, uuid, bigint, uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.upsert_fenced_entra_directory_people_batch(uuid, uuid, uuid, bigint, uuid, timestamptz, jsonb)', 'execute')
    or not has_function_privilege('service_role', 'public.finalize_fenced_entra_directory_sync_run(uuid, uuid, uuid, bigint, uuid, timestamptz, integer)', 'execute')
    or not has_function_privilege('service_role', 'public.fail_entra_directory_sync_run(uuid, uuid, uuid, bigint)', 'execute')
    or not has_function_privilege('service_role', 'public.trusted_entra_tenant_id_for_tenant(uuid)', 'execute') then
    raise exception 'Service role lost an Entra directory service RPC';
  end if;
end;
$$;

begin;
update public.tenant_sso_configurations
set provider = 'azure_ad',
    enabled = true,
    issuer_url = 'https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111/v2.0',
    discovery_url = null
where tenant_id = '10000000-0000-4000-8000-000000000001';
set local role service_role;
do $$
declare
  v_tenant_a constant uuid := '10000000-0000-4000-8000-000000000001';
  v_admin constant uuid := '00000000-0000-4000-8000-000000000002';
  v_requester constant uuid := '00000000-0000-4000-8000-000000000001';
  v_entra_tenant constant uuid := '11111111-1111-4111-8111-111111111111';
  v_first_run constant uuid := '40000000-0000-4000-8000-000000000001';
  v_second_run constant uuid := '40000000-0000-4000-8000-000000000002';
  v_third_run constant uuid := '40000000-0000-4000-8000-000000000003';
  v_outcome text;
  v_claimed_tenant uuid;
  v_started_at timestamptz;
  v_sync_generation bigint;
  v_test_generation bigint;
  v_connection_test_status text;
  v_completed boolean;
  v_configured_tenant uuid;
  v_configured_enabled boolean;
  v_connection_tested_at timestamptz;
begin
  begin
    perform public.configure_entra_directory_sync(v_requester, v_tenant_a, false);
    raise exception 'Non-admin configured the Entra directory connector';
  exception when others then
    if sqlstate = 'P0001' and sqlerrm = 'Non-admin configured the Entra directory connector' then
      raise;
    end if;
  end;

  if public.trusted_entra_tenant_id_for_tenant(v_tenant_a) is distinct from v_entra_tenant then
    raise exception 'Tenant-specific active Azure SSO issuer was not trusted';
  end if;

  select entra_tenant_id, enabled, last_connection_tested_at
  into v_configured_tenant, v_configured_enabled, v_connection_tested_at
  from public.configure_entra_directory_sync(v_admin, v_tenant_a, false);
  if v_configured_tenant is distinct from v_entra_tenant
    or v_configured_enabled is distinct from false
    or v_connection_tested_at is not null then
    raise exception 'Disabled Entra connector was not bound to the trusted SSO tenant';
  end if;

  -- An active connector without a successful test must stay blocked. A saved
  -- but disabled connector can then be tested without enabling a sync.
  perform public.configure_entra_directory_sync(v_admin, v_tenant_a, true);
  select outcome
  into v_outcome
  from public.claim_entra_directory_sync_run(v_admin, v_tenant_a, v_first_run);
  if v_outcome <> 'not_ready' then
    raise exception 'Untested Entra connector permitted an actual sync claim';
  end if;
  select sync_generation
  into v_test_generation
  from public.configure_entra_directory_sync(v_admin, v_tenant_a, false);
  perform public.record_entra_directory_connection_test(
    v_admin,
    v_tenant_a,
    v_entra_tenant,
    v_test_generation,
    true
  );

  select outcome, entra_tenant_id, started_at
  into v_outcome, v_claimed_tenant, v_started_at
  from public.claim_entra_directory_sync_run(v_admin, v_tenant_a, v_first_run);
  if v_outcome <> 'not_ready' or v_claimed_tenant is not null or v_started_at is not null then
    raise exception 'Disabled Entra connector permitted an actual sync claim';
  end if;

  perform public.configure_entra_directory_sync(v_admin, v_tenant_a, true);
  select outcome, entra_tenant_id, started_at, sync_generation
  into v_outcome, v_claimed_tenant, v_started_at, v_sync_generation
  from public.claim_entra_directory_sync_run(v_admin, v_tenant_a, v_first_run);
  if v_outcome <> 'claimed'
    or v_claimed_tenant is distinct from v_entra_tenant
    or v_started_at is null
    or v_sync_generation < 1 then
    raise exception 'Enabled Entra connector did not issue a bound sync lease';
  end if;

  select outcome
  into v_outcome
  from public.claim_entra_directory_sync_run(v_admin, v_tenant_a, v_second_run);
  if v_outcome <> 'in_progress' then
    raise exception 'Concurrent Entra sync was not prevented by the lease';
  end if;

  begin
    perform public.configure_entra_directory_sync(v_admin, v_tenant_a, false);
    raise exception 'Entra connector changed during an active sync';
  exception when others then
    if sqlstate = 'P0001' and sqlerrm = 'Entra connector changed during an active sync' then
      raise;
    end if;
  end;

  select public.fail_entra_directory_sync_run(
    v_admin, v_tenant_a, v_second_run, v_sync_generation
  ) into v_completed;
  if v_completed then
    raise exception 'A sync run with a mismatched run ID was completed';
  end if;

  begin
    perform public.fail_entra_directory_sync_run(
      v_requester, v_tenant_a, v_first_run, v_sync_generation
    );
    raise exception 'Non-admin completed an Entra sync run';
  exception when others then
    if sqlstate = 'P0001' and sqlerrm = 'Non-admin completed an Entra sync run' then
      raise;
    end if;
  end;

end;
$$;
reset role;
select set_config(
  'nextdesk.test_entra_sync_generation',
  (
    select sync_generation::text
    from public.tenant_entra_directory_sync_configurations
    where tenant_id = '10000000-0000-4000-8000-000000000001'
  ),
  true
);
update public.tenant_sso_configurations
set issuer_url = 'https://login.microsoftonline.com/22222222-2222-4222-8222-222222222222/v2.0'
where tenant_id = '10000000-0000-4000-8000-000000000001';
set local role service_role;
do $$
declare
  v_generation bigint := current_setting('nextdesk.test_entra_sync_generation', true)::bigint;
begin
  begin
    perform public.upsert_fenced_entra_directory_people_batch(
      '00000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000001',
      '40000000-0000-4000-8000-000000000001',
      v_generation,
      '11111111-1111-4111-8111-111111111111',
      timezone('utc', now()),
      jsonb_build_array(jsonb_build_object(
        'entra_object_id', '40000000-0000-4000-8000-000000000099',
        'email', 'old-directory@example.test',
        'display_name', 'Old Directory',
        'job_title', null,
        'source_department_name', null,
        'account_enabled', true
      ))
    );
    raise exception 'Rebound SSO permitted an old Entra directory write';
  exception when others then
    if sqlstate = 'P0001' and sqlerrm = 'Rebound SSO permitted an old Entra directory write' then
      raise;
    end if;
  end;
end;
$$;
reset role;
update public.tenant_sso_configurations
set issuer_url = 'https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111/v2.0'
where tenant_id = '10000000-0000-4000-8000-000000000001';
update public.tenant_entra_directory_sync_configurations
set sync_lease_expires_at = timezone('utc', now()) - interval '1 second'
where tenant_id = '10000000-0000-4000-8000-000000000001';
set local role service_role;
do $$
declare
  v_tenant_a constant uuid := '10000000-0000-4000-8000-000000000001';
  v_admin constant uuid := '00000000-0000-4000-8000-000000000002';
  v_entra_tenant constant uuid := '11111111-1111-4111-8111-111111111111';
  v_third_run constant uuid := '40000000-0000-4000-8000-000000000003';
  v_outcome text;
  v_claimed_tenant uuid;
  v_started_at timestamptz;
  v_sync_generation bigint;
begin
  select outcome, entra_tenant_id, started_at, sync_generation
  into v_outcome, v_claimed_tenant, v_started_at, v_sync_generation
  from public.claim_entra_directory_sync_run(v_admin, v_tenant_a, v_third_run);
  if v_outcome <> 'claimed'
    or v_claimed_tenant is distinct from v_entra_tenant
    or v_started_at is null
    or v_sync_generation < 1 then
    raise exception 'Expired Entra sync lease was not recoverable';
  end if;

  perform *
  from public.finalize_fenced_entra_directory_sync_run(
    v_admin,
    v_tenant_a,
    v_third_run,
    v_sync_generation,
    v_entra_tenant,
    v_started_at,
    12
  );
end;
$$;
reset role;
-- A late success for a test started against tenant A must never unlock a
-- connector that has meanwhile been rebound and saved for tenant B.
select set_config(
  'nextdesk.test_entra_connection_generation',
  (
    select sync_generation::text
    from public.tenant_entra_directory_sync_configurations
    where tenant_id = '10000000-0000-4000-8000-000000000001'
  ),
  true
);
update public.tenant_sso_configurations
set issuer_url = 'https://login.microsoftonline.com/22222222-2222-4222-8222-222222222222/v2.0'
where tenant_id = '10000000-0000-4000-8000-000000000001';
set local role service_role;
do $$
declare
  v_tenant_a constant uuid := '10000000-0000-4000-8000-000000000001';
  v_admin constant uuid := '00000000-0000-4000-8000-000000000002';
  v_tenant_a_entra constant uuid := '11111111-1111-4111-8111-111111111111';
  v_old_generation bigint := current_setting('nextdesk.test_entra_connection_generation', true)::bigint;
  v_connection_test_status text;
begin
  select last_connection_test_status
  into v_connection_test_status
  from public.configure_entra_directory_sync(v_admin, v_tenant_a, false);
  if v_connection_test_status is not null then
    raise exception 'Rebound Entra configuration retained a prior test success';
  end if;

  begin
    perform public.record_entra_directory_connection_test(
      v_admin,
      v_tenant_a,
      v_tenant_a_entra,
      v_old_generation,
      true
    );
    raise exception 'Late Entra connection test marked a rebound configuration as successful';
  exception when others then
    if sqlstate = 'P0001'
      and sqlerrm = 'Late Entra connection test marked a rebound configuration as successful' then
      raise;
    end if;
  end;

  select last_connection_test_status
  into v_connection_test_status
  from public.configure_entra_directory_sync(v_admin, v_tenant_a, false);
  if v_connection_test_status is not null then
    raise exception 'Rebound Entra configuration retained a late test success';
  end if;
end;
$$;
reset role;
update public.tenant_sso_configurations
set issuer_url = 'https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111/v2.0'
where tenant_id = '10000000-0000-4000-8000-000000000001';
set local role service_role;
do $$
declare
  v_tenant_a constant uuid := '10000000-0000-4000-8000-000000000001';
  v_admin constant uuid := '00000000-0000-4000-8000-000000000002';
  v_tenant_a_entra constant uuid := '11111111-1111-4111-8111-111111111111';
  v_generation bigint;
begin
  select sync_generation
  into v_generation
  from public.configure_entra_directory_sync(v_admin, v_tenant_a, true);
  perform public.record_entra_directory_connection_test(
    v_admin,
    v_tenant_a,
    v_tenant_a_entra,
    v_generation,
    true
  );
end;
$$;
reset role;
do $$
begin
  if exists (
    select 1
    from public.audit_logs
	    where tenant_id = '10000000-0000-4000-8000-000000000001'
	      and action like 'tenant.entra_directory.%'
	      and (metadata ? 'email' or metadata ? 'token' or metadata ? 'entra_tenant_id')
	  ) then
	    raise exception 'Entra directory audit metadata retained sensitive values';
	  end if;
	end;
	$$;

	-- P1.5: the Intune control plane is local-only, auditable and explicitly
	-- idempotent. It must not become a hidden Graph sync or browser-writable table.
update public.tenant_feature_flags
set enabled = true
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key = 'assets.management';
insert into public.assets (
  id, tenant_id, name, asset_tag, inventory_number, serial_number, kind, status
) values (
  '71000000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000001',
  'P1.5 Privacy Test Asset',
  'P15-PRIVACY',
  'P15-INV-001',
  'P15-SERIAL-001',
  'computer',
  'active'
);
insert into public.asset_intune_asset_links (
  tenant_id, asset_id, canonical_external_device_id
) values (
  '10000000-0000-4000-8000-000000000001',
  '71000000-0000-4000-8000-000000000001',
  'p15-intune-device-001'
);
insert into public.asset_intune_devices (
  tenant_id, asset_id, external_device_id, device_name, user_display_name,
  user_principal_name, snapshot
) values (
  '10000000-0000-4000-8000-000000000001',
  '71000000-0000-4000-8000-000000000001',
  'P15-INTUNE-DEVICE-001',
  'P1.5 Privacy Test Device',
  'Private Test Person',
  'private.test@example.invalid',
  jsonb_build_object('sensitive_provider_snapshot', true)
);
do $$
begin
  if has_table_privilege('authenticated', 'public.asset_intune_devices', 'select')
    or has_table_privilege('authenticated', 'public.asset_identifiers', 'select')
    or has_table_privilege('authenticated', 'public.asset_intune_asset_links', 'select') then
    raise exception 'Authenticated browser role retained a private Intune table privilege';
  end if;
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'assets'
      and column_name = 'intune_device_id'
  ) then
    raise exception 'Browser-readable assets table retained an Intune device ID column';
  end if;
  begin
    update public.assets
    set metadata = jsonb_build_object('external_device_id', 'must-remain-private')
    where id = '71000000-0000-4000-8000-000000000001';
    raise exception 'Asset metadata accepted a private provider device ID';
  exception when invalid_parameter_value then
    null;
  end;
  if exists (
    select 1
    from public.assets
    where id = '71000000-0000-4000-8000-000000000001'
      and metadata ? 'external_device_id'
  ) then
    raise exception 'Private provider device ID remained in asset metadata';
  end if;
  begin
    update public.assets
    set metadata = jsonb_build_object(
      'provider', jsonb_build_object('user_display_name', 'must-remain-private'),
      'array', jsonb_build_array(
        jsonb_build_object('managed_device_id', 'must-remain-private')
      )
    )
    where id = '71000000-0000-4000-8000-000000000001';
    raise exception 'Asset metadata accepted a nested private provider device ID';
  exception when invalid_parameter_value then
    null;
  end;
  if not exists (
    select 1
    from pg_policies policy
    where policy.schemaname = 'public'
      and policy.tablename = 'assets'
      and policy.policyname = 'assets_select_member'
      and policy.qual like '%is_asset_management_client_enabled%'
  ) then
    raise exception 'Asset read policy did not enforce the feature and pilot gate';
  end if;
  if (
    select count(*)
    from pg_policies policy
    where policy.schemaname = 'public'
      and policy.tablename in ('ticket_services', 'ticket_assets', 'problem_tickets')
      and policy.policyname like '%_select_member'
      and policy.qual like '%is_asset_management_client_enabled%'
  ) <> 3 then
    raise exception 'Ticket asset link policies did not enforce the feature and pilot gate';
  end if;
end;
$$;
insert into public.role_permissions (role_id, permission_code)
select assignment.role_id, 'asset.integration.manage'
from public.user_role_assignments assignment
where assignment.tenant_id = '10000000-0000-4000-8000-000000000001'
  and assignment.user_id = '00000000-0000-4000-8000-000000000002'
on conflict do nothing;

update public.tenant_feature_flags
set enabled = true
where tenant_id = '20000000-0000-4000-8000-000000000002'
  and feature_key = 'assets.management';

set local role authenticated;
	select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
	do $$
	begin
	  if not exists (
	    select 1
	    from public.assets
	    where id = '71000000-0000-4000-8000-000000000001'
	  ) then
	    raise exception 'Enabled asset feature unexpectedly hid an authorized asset';
	  end if;
	  begin
	    perform public.configure_asset_intune_preflight(
	      '00000000-0000-4000-8000-000000000002',
	      '10000000-0000-4000-8000-000000000001',
	      true
	    );
	    raise exception 'Authenticated browser role configured Intune preflight directly';
	  exception when insufficient_privilege then
	    null;
	  end;
	  begin
	    perform 1
	    from public.asset_intune_connections
	    limit 1;
	    raise exception 'Authenticated browser role read private Intune configuration';
	  exception when insufficient_privilege then
	    null;
	  end;
	  begin
	    perform 1 from public.asset_intune_devices limit 1;
	    raise exception 'Authenticated browser role read private Intune device data';
	  exception when insufficient_privilege then
	    null;
	  end;
	  begin
	    perform 1 from public.asset_identifiers limit 1;
	    raise exception 'Authenticated browser role read private asset identifiers';
	  exception when insufficient_privilege then
	    null;
	  end;
		  begin
		    perform 1 from public.asset_intune_asset_links limit 1;
		    raise exception 'Authenticated browser role read private Intune device links';
		  exception when insufficient_privilege then
		    null;
		  end;
		  if public.is_asset_management_client_enabled(
		    '20000000-0000-4000-8000-000000000002'
		  ) then
		    raise exception 'An active member could probe the asset feature state of another tenant';
		  end if;
		end;
		$$;
	reset role;
	update public.tenant_feature_flags
	set enabled = false
	where tenant_id = '10000000-0000-4000-8000-000000000001'
	  and feature_key = 'assets.management';
	set local role authenticated;
	select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
	do $$
	begin
	  if exists (
	    select 1
	    from public.assets
	    where id = '71000000-0000-4000-8000-000000000001'
	  ) then
	    raise exception 'Disabled asset feature still exposed direct browser asset reads';
	  end if;
	end;
	$$;
	reset role;
	update public.tenant_feature_flags
	set enabled = true
	where tenant_id = '10000000-0000-4000-8000-000000000001'
	  and feature_key = 'assets.management';

	set local role service_role;
	do $$
	declare
	  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
	  v_admin constant uuid := '00000000-0000-4000-8000-000000000002';
  v_first record;
  v_duplicate record;
  v_retry record;
  v_blocked record;
	  v_generation bigint;
	begin
	  select configuration_generation
	  into v_generation
	  from public.configure_asset_intune_preflight(v_admin, v_tenant, true);
	  if v_generation < 2 then
	    raise exception 'Intune preflight configuration did not advance its generation';
	  end if;
	  if exists (
	    select 1
	    from public.asset_intune_connections
	    where tenant_id = v_tenant and sync_enabled
	  ) then
	    raise exception 'Local Intune preflight enabled a provider sync';
	  end if;

	  select * into v_first
	  from public.run_asset_intune_local_preflight(
	    v_admin,
	    v_tenant,
	    '60000000-0000-4000-8000-000000000001'
	  );
	  if v_first.status <> 'succeeded'
	    or v_first.result_code <> 'preflight_ready'
	    or v_first.provider_contacted
	    or v_first.attempt_no <> 1 then
	    raise exception 'Local Intune preflight was not provider-free and ready';
	  end if;
	  if exists (
	    select 1
	    from public.asset_intune_sync_runs
	    where id = v_first.id
	      and (devices_seen <> 0 or assets_created <> 0 or assets_updated <> 0)
	  ) then
	    raise exception 'Local Intune preflight modified asset counters';
	  end if;

	  select * into v_duplicate
	  from public.run_asset_intune_local_preflight(
	    v_admin,
	    v_tenant,
	    '60000000-0000-4000-8000-000000000001'
	  );
	  if v_duplicate.id <> v_first.id then
	    raise exception 'Duplicate local Intune preflight was not idempotent';
	  end if;

	  select * into v_retry
	  from public.run_asset_intune_local_preflight(
	    v_admin,
	    v_tenant,
	    '60000000-0000-4000-8000-000000000002',
	    v_first.id
	  );
	  if v_retry.retry_of_run_id <> v_first.id
	    or v_retry.root_run_id <> v_first.root_run_id
	    or v_retry.attempt_no <> 2
	    or v_retry.provider_contacted then
	    raise exception 'Local Intune preflight retry lost its audited recovery lineage';
	  end if;

	  perform public.configure_asset_intune_preflight(v_admin, v_tenant, false);
	  select * into v_blocked
	  from public.run_asset_intune_local_preflight(
	    v_admin,
	    v_tenant,
	    '60000000-0000-4000-8000-000000000003'
	  );
	  if v_blocked.status <> 'blocked'
	    or v_blocked.result_code <> 'connection_disabled'
	    or v_blocked.provider_contacted then
	    raise exception 'Disabled Intune preflight was not safely recorded as local-only';
	  end if;
	end;
	$$;
	reset role;

	do $$
	declare
	  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
	begin
	  if exists (
	    select 1
	    from public.audit_logs audit
	    where audit.tenant_id = v_tenant
	      and audit.action like 'asset.intune_preflight.%'
			  and audit.metadata ?| array['directory_tenant_id', 'device_id', 'token', 'provider_error']
		  ) then
		    raise exception 'Local Intune preflight audit leaked provider or tenant details';
		  end if;
		end;
		$$;

	-- Der manuelle P1.5.1-Graph-Lauf bleibt privat, gefencet, idempotent und
	-- trennt Vorschau und Übernahme. Der Test kontaktiert keinen Provider;
	-- der dokumentierte Graph-Kontakt wird nur über die service-role-RPC
	-- markiert, wie dies die Edge Function unmittelbar vor dem GET tut.
	do $$
	begin
	  if has_table_privilege('authenticated', 'public.asset_intune_manual_sync_runs', 'select')
	    or has_table_privilege('authenticated', 'public.asset_intune_manual_sync_stage', 'select')
	    or has_table_privilege('authenticated', 'public.asset_intune_primary_person_links', 'select')
	    or has_function_privilege(
	      'authenticated',
	      'public.claim_asset_intune_manual_sync_run(uuid, uuid, uuid, text, uuid)',
	      'execute'
	    ) or has_function_privilege(
	      'authenticated',
	      'public.sync_asset_intune_primary_person_link(uuid, uuid, uuid, uuid)',
	      'execute'
	    ) then
	    raise exception 'Authenticated browser role retained private manual Intune sync access';
	  end if;
	end;
	$$;

	set local role service_role;
	do $$
	declare
	  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
	  v_admin constant uuid := '00000000-0000-4000-8000-000000000002';
	  v_configuration record;
	  v_dry_claim record;
	  v_dry_complete record;
	  v_sync_claim record;
	  v_sync_complete record;
	  v_duplicate record;
	  v_expired_claim record;
	  v_stage_count integer;
	begin
	  perform public.configure_asset_intune_preflight(v_admin, v_tenant, true);
	  select * into v_configuration
	  from public.configure_asset_intune_manual_sync(v_admin, v_tenant, true);
	  if not v_configuration.manual_sync_enabled then
	    raise exception 'Manual Intune sync configuration did not enable explicitly';
	  end if;
	  if exists (
	    select 1 from public.asset_intune_connections
	    where tenant_id = v_tenant and sync_enabled
	  ) then
	    raise exception 'Manual Intune sync configuration enabled a scheduler switch';
	  end if;

	  select * into v_dry_claim
	  from public.claim_asset_intune_manual_sync_run(
	    v_admin,
	    v_tenant,
	    '60000000-0000-4000-8000-000000000011',
	    'dry_run'
	  );
	  if v_dry_claim.outcome <> 'claimed'
	    or v_dry_claim.status <> 'running'
	    or v_dry_claim.entra_tenant_id is null then
	    raise exception 'Manual Intune dry run was not claimed with a server-bound tenant';
	  end if;
	  begin
	    perform public.stage_asset_intune_manual_sync_devices(
	      v_admin, v_tenant, v_dry_claim.id,
	      v_dry_claim.configuration_generation, v_dry_claim.manual_sync_generation,
	      '[]'::jsonb
	    );
	    raise exception 'Manual Intune staging proceeded before a confirmed Graph request';
	  exception when sqlstate 'P0002' then
	    null;
	  end;
	  perform public.mark_asset_intune_manual_sync_provider_contact(
	    v_admin, v_tenant, v_dry_claim.id,
	    v_dry_claim.configuration_generation, v_dry_claim.manual_sync_generation
	  );
	  perform public.renew_asset_intune_manual_sync_fence(
	    v_admin, v_tenant, v_dry_claim.id,
	    v_dry_claim.configuration_generation, v_dry_claim.manual_sync_generation
	  );
	  select public.stage_asset_intune_manual_sync_devices(
	    v_admin, v_tenant, v_dry_claim.id,
	    v_dry_claim.configuration_generation, v_dry_claim.manual_sync_generation,
	    jsonb_build_array(
	      jsonb_build_object(
	        'external_device_id', 'P15-INTUNE-DEVICE-001',
	        'device_name', 'Eindeutig verknüpftes Gerät',
	        'serial_number', 'P15-SERIAL-001',
	        'manufacturer', 'nextDesk Test',
	        'model', 'Ambiguous',
	        'operating_system', 'Windows',
	        'os_version', '11',
	        'compliance_state', 'compliant',
	        'is_encrypted', true,
	        'last_sync_at', '2026-10-21T05:00:00Z',
	        'enrolled_at', '2026-10-01T05:00:00Z'
	      ),
	      jsonb_build_object(
	        'external_device_id', 'P15-DRY-NEW-001',
	        'device_name', 'P1.5.1 Dry Run neu',
	        'serial_number', 'P15-DRY-NEW-001',
	        'manufacturer', 'nextDesk Test',
	        'model', 'Preview',
	        'operating_system', 'Windows',
	        'os_version', '11',
	        'compliance_state', 'compliant',
	        'is_encrypted', true,
	        'last_sync_at', '2026-10-21T05:00:00Z',
	        'enrolled_at', '2026-10-01T05:00:00Z'
	      ),
	      jsonb_build_object(
	        'external_device_id', 'P15-SERIAL-COLLISION-001',
	        'device_name', 'P1.5.1 Seriennummernkollision',
	        'serial_number', 'P15-SERIAL-001',
	        'manufacturer', 'nextDesk Test',
	        'model', 'Collision',
	        'operating_system', 'Windows',
	        'os_version', '11',
	        'compliance_state', 'compliant',
	        'is_encrypted', true,
	        'last_sync_at', '2026-10-21T05:00:00Z',
	        'enrolled_at', '2026-10-01T05:00:00Z'
	      )
	    )
	  ) into v_stage_count;
	  if v_stage_count <> 3 then
	    raise exception 'Manual Intune dry run did not stage every bounded device';
	  end if;
	  select * into v_dry_complete
	  from public.complete_asset_intune_manual_sync_run(
	    v_admin, v_tenant, v_dry_claim.id,
	    v_dry_claim.configuration_generation, v_dry_claim.manual_sync_generation
	  );
	  if v_dry_complete.status <> 'succeeded'
	    or v_dry_complete.result_code <> 'provider_dry_run_succeeded'
	    or not v_dry_complete.provider_contacted
	    or v_dry_complete.devices_seen <> 3
	    or v_dry_complete.assets_created <> 1
	    or v_dry_complete.assets_updated <> 1
	    or v_dry_complete.assets_skipped <> 1
	    or v_dry_complete.ambiguous_devices <> 0 then
	    raise exception 'Manual Intune dry run did not retain its atomic preview contract';
	  end if;
	  if exists (
	    select 1 from public.assets
	    where tenant_id = v_tenant and name = 'P1.5.1 Dry Run neu'
	  ) or exists (
	    select 1 from public.asset_intune_manual_sync_stage
	    where run_id = v_dry_claim.id and tenant_id = v_tenant
	  ) then
	    raise exception 'Manual Intune dry run persisted staged or preview-only data';
	  end if;

	  select * into v_sync_claim
	  from public.claim_asset_intune_manual_sync_run(
	    v_admin,
	    v_tenant,
	    '60000000-0000-4000-8000-000000000012',
	    'synchronize'
	  );
	  perform public.mark_asset_intune_manual_sync_provider_contact(
	    v_admin, v_tenant, v_sync_claim.id,
	    v_sync_claim.configuration_generation, v_sync_claim.manual_sync_generation
	  );
	  perform public.stage_asset_intune_manual_sync_devices(
	    v_admin, v_tenant, v_sync_claim.id,
	    v_sync_claim.configuration_generation, v_sync_claim.manual_sync_generation,
	    jsonb_build_array(jsonb_build_object(
	      'external_device_id', 'P15-SYNC-NEW-001',
	      'device_name', 'P1.5.1 Synchronisation neu',
	      'serial_number', 'P15-SYNC-NEW-001',
	      'manufacturer', 'nextDesk Test',
	      'model', 'Sync',
	      'operating_system', 'Windows',
	      'os_version', '11',
	      'compliance_state', 'compliant',
	      'is_encrypted', true,
	      'last_sync_at', '2026-10-21T05:00:00Z',
	      'enrolled_at', '2026-10-01T05:00:00Z',
	      'primary_user_object_id', '30000000-0000-4000-8000-000000000003'
	    ))
	  );
	  select * into v_sync_complete
	  from public.complete_asset_intune_manual_sync_run(
	    v_admin, v_tenant, v_sync_claim.id,
	    v_sync_claim.configuration_generation, v_sync_claim.manual_sync_generation
	  );
	  if v_sync_complete.status <> 'succeeded'
	    or v_sync_complete.result_code <> 'provider_sync_succeeded'
	    or v_sync_complete.assets_created <> 1
	    or v_sync_complete.assets_updated <> 0 then
	    raise exception 'Manual Intune sync did not create the explicitly confirmed new asset';
	  end if;
	  select * into v_duplicate
	  from public.claim_asset_intune_manual_sync_run(
	    v_admin,
	    v_tenant,
	    '60000000-0000-4000-8000-000000000012',
	    'synchronize'
	  );
	  if v_duplicate.outcome <> 'existing' or v_duplicate.id <> v_sync_claim.id then
	    raise exception 'Manual Intune sync request was not idempotent';
	  end if;

	  select * into v_expired_claim
	  from public.claim_asset_intune_manual_sync_run(
	    v_admin,
	    v_tenant,
	    '60000000-0000-4000-8000-000000000013',
	    'dry_run'
	  );
	  perform public.mark_asset_intune_manual_sync_provider_contact(
	    v_admin, v_tenant, v_expired_claim.id,
	    v_expired_claim.configuration_generation, v_expired_claim.manual_sync_generation
	  );
	  perform public.stage_asset_intune_manual_sync_devices(
	    v_admin, v_tenant, v_expired_claim.id,
	    v_expired_claim.configuration_generation, v_expired_claim.manual_sync_generation,
	    jsonb_build_array(jsonb_build_object('external_device_id', 'P15-EXPIRED-001'))
	  );
	end;
	$$;
	reset role;
	update public.asset_intune_connections
	set manual_sync_lease_expires_at = timezone('utc', now()) - interval '1 second'
	where tenant_id = '10000000-0000-4000-8000-000000000001'
	  and active_manual_sync_run_id = (
	    select run.id
	    from public.asset_intune_manual_sync_runs run
	    where run.tenant_id = '10000000-0000-4000-8000-000000000001'
	      and run.client_request_id = '60000000-0000-4000-8000-000000000013'
	  );
	set local role service_role;
	do $$
	declare
	  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
	  v_admin constant uuid := '00000000-0000-4000-8000-000000000002';
	  v_recovery_claim record;
	begin
	  select * into v_recovery_claim
	  from public.claim_asset_intune_manual_sync_run(
	    v_admin,
	    v_tenant,
	    '60000000-0000-4000-8000-000000000014',
	    'dry_run'
	  );
	  if v_recovery_claim.outcome <> 'claimed' then
	    raise exception 'Expired manual Intune run blocked the next manual recovery (outcome %, status %, result %)',
	      v_recovery_claim.outcome, v_recovery_claim.status, v_recovery_claim.result_code;
	  end if;
	  perform public.fail_asset_intune_manual_sync_run(
	    v_tenant, v_recovery_claim.id, 'run_expired'
	  );
	end;
	$$;
	reset role;
	do $$
	begin
	  if not exists (
	    select 1
	    from public.asset_intune_manual_sync_runs run
	    where run.tenant_id = '10000000-0000-4000-8000-000000000001'
	      and run.client_request_id = '60000000-0000-4000-8000-000000000013'
	      and run.status = 'blocked'
	      and run.result_code = 'run_expired'
	  ) or exists (
	    select 1
	    from public.asset_intune_manual_sync_stage stage
	    join public.asset_intune_manual_sync_runs run on run.id = stage.run_id
	    where run.tenant_id = '10000000-0000-4000-8000-000000000001'
	      and run.client_request_id = '60000000-0000-4000-8000-000000000013'
	  ) then
	    raise exception 'Expired manual Intune run was not closed and purged before recovery';
	  end if;
	  if not exists (
	    select 1
	    from public.assets asset
	    join public.asset_intune_asset_links link
	      on link.tenant_id = asset.tenant_id and link.asset_id = asset.id
	    where asset.tenant_id = '10000000-0000-4000-8000-000000000001'
	      and asset.name = 'P1.5.1 Synchronisation neu'
	      and link.canonical_external_device_id = 'p15-sync-new-001'
	  ) then
	    raise exception 'Manual Intune sync did not create its private exact device link';
	  end if;
	end;
	$$;

	do $$
	declare
	  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
	  v_admin constant uuid := '00000000-0000-4000-8000-000000000002';
	begin
	  update public.tenant_feature_flags
	  set pilot_ends_at = timezone('utc', now()) - interval '1 second'
	  where tenant_id = v_tenant and feature_key = 'assets.management';
	  begin
	    perform public.get_asset_intune_preflight_configuration(v_admin, v_tenant);
	    raise exception 'Expired asset pilot still allowed a local Intune preflight operation';
	  exception when insufficient_privilege then
	    null;
	  end;
	  update public.tenant_feature_flags
	  set pilot_ends_at = null
	  where tenant_id = v_tenant and feature_key = 'assets.management';
	end;
	$$;

	do $$
	declare
	  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
	  v_admin constant uuid := '00000000-0000-4000-8000-000000000002';
	  v_problem uuid := '70000000-0000-4000-8000-000000000001';
	begin
	  insert into public.problems (
	    id, tenant_id, title, description, status, owner_id, created_by
	  ) values (
	    v_problem, v_tenant, 'Owner integrity test', 'P1.5 test case', 'open', v_admin, v_admin
	  );
	  begin
	    update public.problems
	    set owner_id = '00000000-0000-4000-8000-000000000099'
	    where id = v_problem and tenant_id = v_tenant;
	    raise exception 'An inactive or foreign problem owner was accepted';
	  exception when foreign_key_violation then
	    null;
	  end;
	end;
	$$;

		-- A verified SSO claim may promote an invitation, but a later cancellation
		-- must still terminate that membership and expire every active role. A retry
		-- of the SSO claim then remains removed instead of restoring access.
		do $$
		declare
		  v_tenant uuid;
		  v_department uuid;
		  v_invitation uuid;
		  v_role uuid;
		  v_claim jsonb;
		  v_user constant uuid := '00000000-0000-4000-8000-000000000006';
		  v_current_invitation_user constant uuid := '00000000-0000-4000-8000-000000000007';
		  v_after_claim_user constant uuid := '00000000-0000-4000-8000-000000000008';
		  v_admin constant uuid := '00000000-0000-4000-8000-000000000004';
		begin
		  select id into v_tenant
		  from public.tenants
		  where slug = 'tenant-c';
		  select id into v_role
		  from public.roles
		  where tenant_id = v_tenant
		    and name = 'Requester'
		    and scope = 'tenant';
		  select id into v_department
		  from public.departments
		  where tenant_id = v_tenant
		    and key = 'ict';

		  v_invitation := public.prepare_tenant_invitation(
		    v_admin,
		    v_tenant,
		    'sso-offboarding@example.ch'::citext
		  );
		  perform public.record_tenant_invitation_delivery(
		    v_admin,
		    v_invitation,
		    v_user
		  );
		  v_claim := public.claim_verified_tenant_sso_membership(
		    v_tenant,
		    v_user,
		    'sso-offboarding@example.ch'::citext
		  );
		  if v_claim->>'status' <> 'active'
		    or coalesce((v_claim->>'was_active')::boolean, true) then
		    raise exception 'Verified SSO claim did not activate an invited member';
		  end if;

		  insert into public.user_role_assignments (
		    tenant_id,
		    user_id,
		    role_id,
		    assigned_by
		  ) values (v_tenant, v_user, v_role, v_admin);
		  update public.tenant_invitations
		  set status = 'accepted',
		      accepted_at = timezone('utc', now())
		  where id = v_invitation
		    and status = 'sent';
		  perform public.cancel_tenant_invitation(v_admin, v_invitation);

		  if not exists (
		    select 1
		    from public.tenant_memberships membership
		    where membership.tenant_id = v_tenant
		      and membership.user_id = v_user
		      and membership.status = 'removed'
		  ) or exists (
		    select 1
		    from public.user_role_assignments assignment
		    where assignment.tenant_id = v_tenant
		      and assignment.user_id = v_user
		      and (
		        assignment.expires_at is null
		        or assignment.expires_at > timezone('utc', now()) + interval '1 second'
		      )
		  ) then
		    raise exception 'Cancelling an SSO invitation did not remove access atomically';
		  end if;

		  v_claim := public.claim_verified_tenant_sso_membership(
		    v_tenant,
		    v_user,
		    'sso-offboarding@example.ch'::citext
		  );
		  if v_claim->>'status' <> 'removed' then
		    raise exception 'Delayed SSO claim reactivated a removed membership';
		  end if;
		  begin
		    update public.tenant_memberships
		    set status = 'active'
		    where tenant_id = v_tenant and user_id = v_user;
		    raise exception 'Removed membership was reactivated outside a re-invitation';
		  exception when raise_exception then
		    if sqlerrm <> 'A removed tenant membership cannot be reactivated' then
		      raise;
		    end if;
		  end;

		  -- The current tenant-users invitation flow has no local membership until
		  -- its locked acceptance claim promotes it. Revocation must therefore both
		  -- block a future claim and remove a claim that committed immediately before.
		  insert into auth.users (id)
		  values (v_current_invitation_user)
		  on conflict (id) do nothing;
		  insert into public.user_profiles (id, display_name)
		  values (v_current_invitation_user, 'Current invitation SSO test')
		  on conflict (id) do nothing;
		  insert into public.tenant_user_invitations (
		    tenant_id,
		    email,
		    invited_by,
		    expires_at,
		    role_name
		  ) values (
		    v_tenant,
		    'sso-current-revocation@example.ch'::citext,
		    v_admin,
		    timezone('utc', now()) + interval '1 day',
		    'Requester'
		  ) returning id into v_invitation;
		  v_claim := public.claim_current_tenant_user_invitation(
		    v_current_invitation_user,
		    'sso-current-revocation@example.ch'::citext,
		    v_invitation
		  );
		  if v_claim->>'status' <> 'active' or v_claim->'invitation' is null then
		    raise exception 'Current invitation claim did not lock and bind the invitation';
		  end if;
		  if not exists (
		    select 1 from public.roles
		    where tenant_id = v_tenant
		      and name = 'Support agent'
		      and scope = 'department'
		  ) then
		    insert into public.roles (tenant_id, name, scope)
		    values (v_tenant, 'Support agent', 'department');
		  end if;
		  insert into public.tenant_entra_directory_people (
		    tenant_id,
		    entra_object_id,
		    email,
		    display_name,
		    local_user_id
		  ) values (
		    v_tenant,
		    '30000000-0000-4000-8000-000000000009',
		    'sso-current-revocation@example.ch',
		    'Tracked current invitation agent',
		    v_current_invitation_user
		  );
		  perform public.set_entra_agent_request(
		    v_tenant,
		    '30000000-0000-4000-8000-000000000009',
		    true,
		    v_department,
		    v_admin
		  );
		  if not exists (
		    select 1
		    from public.tenant_entra_directory_people person
		    join public.user_role_assignments assignment
		      on assignment.id = person.agent_role_assignment_id
		    where person.tenant_id = v_tenant
		      and person.entra_object_id = '30000000-0000-4000-8000-000000000009'
		      and assignment.user_id = v_current_invitation_user
		      and assignment.expires_at is null
		  ) then
		    raise exception 'Test fixture did not create a tracked Entra agent role';
		  end if;
		  insert into public.user_role_assignments (
		    tenant_id,
		    user_id,
		    role_id,
		    assigned_by
		  ) values (
		    v_tenant,
		    v_current_invitation_user,
		    v_role,
		    v_admin
		  );
		  update public.tenant_user_invitations
		  set status = 'accepted',
		      accepted_at = timezone('utc', now())
		  where id = v_invitation
		    and status = 'sent'
		    and accepted_by = v_current_invitation_user;
		  perform public.revoke_tenant_user_invitation(
		    v_admin,
		    v_tenant,
		    v_invitation
		  );
		  if not exists (
		    select 1
		    from public.tenant_user_invitations invitation
		    where invitation.id = v_invitation
		      and invitation.status = 'revoked'
		      and invitation.accepted_by = v_current_invitation_user
		  ) or not exists (
		    select 1
		    from public.tenant_memberships membership
		    where membership.tenant_id = v_tenant
		      and membership.user_id = v_current_invitation_user
		      and membership.status = 'removed'
		  ) or exists (
		    select 1
		    from public.user_role_assignments assignment
		    where assignment.tenant_id = v_tenant
		      and assignment.user_id = v_current_invitation_user
		      and (
		        assignment.expires_at is null
		        or assignment.expires_at > timezone('utc', now()) + interval '1 second'
		      )
		  ) then
		    raise exception 'Revoking a current invitation left SSO access or a role active';
		  end if;
		  v_claim := public.claim_current_tenant_user_invitation(
		    v_current_invitation_user,
		    'sso-current-revocation@example.ch'::citext,
		    v_invitation
		  );
		  if v_claim->>'status' <> 'removed' then
		    raise exception 'Revoked current invitation allowed a later SSO claim';
		  end if;

		  -- If a revocation happens after the claim but before the browser can
		  -- write downstream profile/role data, the locked role trigger must make
		  -- the late role grant fail. This models the TOCTOU window in the former
		  -- acceptMyInvitations browser path.
		  insert into auth.users (id)
		  values (v_after_claim_user)
		  on conflict (id) do nothing;
		  insert into public.user_profiles (id, display_name)
		  values (v_after_claim_user, 'Post claim revocation SSO test')
		  on conflict (id) do nothing;
		  insert into public.tenant_user_invitations (
		    tenant_id,
		    email,
		    invited_by,
		    expires_at,
		    role_name
		  ) values (
		    v_tenant,
		    'sso-after-claim-revocation@example.ch'::citext,
		    v_admin,
		    timezone('utc', now()) + interval '1 day',
		    'Requester'
		  ) returning id into v_invitation;
		  v_claim := public.claim_current_tenant_user_invitation(
		    v_after_claim_user,
		    'sso-after-claim-revocation@example.ch'::citext,
		    v_invitation
		  );
		  if v_claim->>'status' <> 'active' then
		    raise exception 'Current invitation claim was not active before revocation race test';
		  end if;
		  perform public.revoke_tenant_user_invitation(v_admin, v_tenant, v_invitation);
		  begin
		    insert into public.user_role_assignments (
		      tenant_id,
		      user_id,
		      role_id,
		      assigned_by
		    ) values (v_tenant, v_after_claim_user, v_role, v_admin);
		    raise exception 'Role write after current invitation revocation was accepted';
		  exception when raise_exception then
		    if sqlerrm <> 'A role can only be assigned to an active tenant member' then
		      raise;
		    end if;
		  end;
		  if public.claim_current_tenant_user_invitation(
		    v_after_claim_user,
		    'sso-after-claim-revocation@example.ch'::citext,
		    v_invitation
		  )->>'status' <> 'removed' then
		    raise exception 'Current invitation claim reactivated access after post-claim revocation';
		  end if;
		end;
		$$;

		do $$
		begin
		  if has_function_privilege(
		    'authenticated',
		    'public.claim_verified_tenant_sso_membership(uuid, uuid, citext)',
		    'execute'
		  ) or has_function_privilege(
		    'anon',
		    'public.claim_verified_tenant_sso_membership(uuid, uuid, citext)',
		    'execute'
		  ) or not has_function_privilege(
		    'service_role',
		    'public.claim_verified_tenant_sso_membership(uuid, uuid, citext)',
		    'execute'
		  ) or has_function_privilege(
		    'authenticated',
		    'public.claim_current_tenant_user_invitation(uuid, citext, uuid)',
		    'execute'
		  ) or has_function_privilege(
		    'anon',
		    'public.claim_current_tenant_user_invitation(uuid, citext, uuid)',
		    'execute'
		  ) or not has_function_privilege(
		    'service_role',
		    'public.claim_current_tenant_user_invitation(uuid, citext, uuid)',
		    'execute'
		  ) then
		    raise exception 'SSO invitation claims did not remain service-role-only';
		  end if;
			end;
			$$;

			-- P1.6: Only a fresh, actor-bound and server-revalidated confirmation
			-- may close the reviewed resolved tickets. Browser roles see neither the
			-- private confirmation rows nor the service-only procedures.
			select set_config('request.jwt.claim.role', 'service_role', true);
			do $$
			declare
			  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
			  v_admin constant uuid := '00000000-0000-4000-8000-000000000002';
			  v_department_operator constant uuid := '00000000-0000-4000-8000-000000000009';
			  v_resolved_status uuid;
			  v_closed_status uuid;
			  v_priority uuid;
			  v_prepared record;
			  v_second_prepared record;
			  v_expiring_prepared record;
			  v_execution record;
			begin
			  insert into public.role_permissions (role_id, permission_code)
			  values
			    ('16500000-0000-4000-8000-000000000002', 'automation.manage'),
			    ('16500000-0000-4000-8000-000000000002', 'ticket.update'),
			    ('16500000-0000-4000-8000-000000000002', 'ticket.close'),
			    ('16000000-0000-4000-8000-000000000002', 'automation.manage')
			  on conflict do nothing;
			  insert into auth.users (id) values (v_department_operator)
			  on conflict (id) do nothing;
			  insert into public.user_profiles (id, display_name)
			  values (v_department_operator, 'P1.6 Department automation test')
			  on conflict (id) do nothing;
			  insert into public.tenant_memberships (tenant_id, user_id, status, joined_at)
			  values (v_tenant, v_department_operator, 'active', timezone('utc', now()))
			  on conflict (tenant_id, user_id) do update set status = 'active';
			  insert into public.department_memberships (department_id, tenant_id, user_id, status)
			  values (
			    '11000000-0000-4000-8000-000000000001', v_tenant,
			    v_department_operator, 'active'
			  ) on conflict (department_id, user_id) do update set status = 'active';
			  insert into public.user_role_assignments (
			    tenant_id, user_id, role_id, department_id, assigned_by
			  ) values (
			    v_tenant, v_department_operator,
			    '16000000-0000-4000-8000-000000000002',
			    '11000000-0000-4000-8000-000000000001', v_admin
			  );

			  update public.tenant_feature_flags
			  set enabled = true,
			      pilot_ends_at = null
			  where tenant_id = v_tenant
			    and feature_key = 'automation.sla';
			  update public.tenant_automation_policies
			  set enabled = true,
			      configuration = jsonb_build_object('afterDays', 1, 'requirePreview', true),
			      updated_by = v_admin,
			      updated_at = timezone('utc', now())
			  where tenant_id = v_tenant
			    and policy_key = 'auto_close';

			  insert into public.ticket_statuses (tenant_id, key, label, sort_order)
			  select v_tenant, 'resolved', 'Gelöst', coalesce(max(status.sort_order), 0) + 1
			  from public.ticket_statuses status
			  where status.tenant_id = v_tenant
			  on conflict (tenant_id, key) do update
			  set is_closed = false;
			  insert into public.ticket_statuses (tenant_id, key, label, is_closed, sort_order)
			  select v_tenant, 'closed', 'Geschlossen', true, coalesce(max(status.sort_order), 0) + 1
			  from public.ticket_statuses status
			  where status.tenant_id = v_tenant
			  on conflict (tenant_id, key) do update
			  set is_closed = true;
			  select id into v_resolved_status
			  from public.ticket_statuses
			  where tenant_id = v_tenant and key = 'resolved';
			  select id into v_closed_status
			  from public.ticket_statuses
			  where tenant_id = v_tenant and key = 'closed';
			  select id into v_priority
			  from public.ticket_priorities
			  where tenant_id = v_tenant
			  limit 1;
			  if v_resolved_status is null or v_closed_status is null or v_priority is null then
			    raise exception 'P1.6 fixture could not establish resolved and closed ticket states';
			  end if;
			  begin
			    perform public.prepare_ticket_automation_auto_close(
			      v_department_operator,
			      v_tenant,
			      array['17000000-0000-4000-8000-000000000001'::uuid]
			    );
			    raise exception 'A department-scoped automation permission prepared a tenant-wide confirmation';
			  exception when insufficient_privilege then
			    null;
			  end;

			  insert into public.tickets (
			    id, tenant_id, department_id, ticket_number, subject, description,
			    status_id, priority_id, requester_id, resolved_at
			  ) values (
			    '76000000-0000-4000-8000-000000000001', v_tenant,
			    '11000000-0000-4000-8000-000000000001', 'ICT-2026-AUTO-001',
			    'Kontrollierter Automationsabschluss', 'P1.6-Revalidierungsfixtur',
			    v_resolved_status, v_priority, '00000000-0000-4000-8000-000000000001',
			    timezone('utc', now()) - interval '2 days'
			  );
			  select * into v_prepared
			  from public.prepare_ticket_automation_auto_close(
			    v_admin, v_tenant, array['76000000-0000-4000-8000-000000000001'::uuid]
			  );
			  if v_prepared.candidate_count <> 1 or v_prepared.expires_at <= timezone('utc', now()) then
			    raise exception 'P1.6 did not issue a bounded auto-close confirmation';
			  end if;
			  select * into v_execution
			  from public.execute_ticket_automation_auto_close(v_admin, v_tenant);
			  if v_execution.outcome <> 'executed' or v_execution.requested <> 1 or v_execution.updated <> 1 then
			    raise exception 'P1.6 confirmation did not execute the reviewed close';
			  end if;
			  select * into v_execution
			  from public.execute_ticket_automation_auto_close(v_admin, v_tenant);
			  if v_execution.outcome <> 'unavailable' or v_execution.requested <> 0 or v_execution.updated <> 0 then
			    raise exception 'P1.6 allowed a confirmation to be executed more than once';
			  end if;
			  if not exists (
			    select 1 from public.tickets ticket
			    where ticket.id = '76000000-0000-4000-8000-000000000001'
			      and ticket.status_id = v_closed_status
			      and ticket.closed_at is not null
			  ) then
			    raise exception 'P1.6 executed confirmation did not close the reviewed ticket';
			  end if;

			  insert into public.tickets (
			    id, tenant_id, department_id, ticket_number, subject, description,
			    status_id, priority_id, requester_id, resolved_at
			  ) values (
			    '76000000-0000-4000-8000-000000000002', v_tenant,
			    '11000000-0000-4000-8000-000000000001', 'ICT-2026-AUTO-002',
			    'Ungültige Automationsfreigabe', 'P1.6-Kandidatenänderungsfixtur',
			    v_resolved_status, v_priority, '00000000-0000-4000-8000-000000000001',
			    timezone('utc', now()) - interval '2 days'
			  );
			  select * into v_second_prepared
			  from public.prepare_ticket_automation_auto_close(
			    v_admin, v_tenant, array['76000000-0000-4000-8000-000000000002'::uuid]
			  );
			  update public.tickets
			  set resolved_at = timezone('utc', now())
			  where id = '76000000-0000-4000-8000-000000000002';
			  select * into v_execution
			  from public.execute_ticket_automation_auto_close(v_admin, v_tenant);
			  if v_execution.outcome <> 'invalidated' or exists (
			    select 1 from public.tickets
			    where id = '76000000-0000-4000-8000-000000000002' and closed_at is not null
			  ) then
			    raise exception 'P1.6 executed a changed auto-close candidate';
			  end if;

			  update public.tickets
			  set resolved_at = timezone('utc', now()) - interval '2 days'
			  where id = '76000000-0000-4000-8000-000000000002';
			  select * into v_expiring_prepared
			  from public.prepare_ticket_automation_auto_close(
			    v_admin, v_tenant, array['76000000-0000-4000-8000-000000000002'::uuid]
			  );
			  update public.tenant_automation_confirmation_requests
			  set created_at = timezone('utc', now()) - interval '2 minutes',
			      expires_at = timezone('utc', now()) - interval '1 second'
			  where id = v_expiring_prepared.confirmation_id;
			  select * into v_execution
			  from public.execute_ticket_automation_auto_close(v_admin, v_tenant);
			  if v_execution.outcome <> 'expired' then
			    raise exception 'P1.6 executed an expired auto-close confirmation';
			  end if;

			  insert into public.tickets (
			    id, tenant_id, department_id, ticket_number, subject, description,
			    status_id, priority_id, requester_id, resolved_at
			  ) values (
			    '76000000-0000-4000-8000-000000000003', v_tenant,
			    '11000000-0000-4000-8000-000000000001', 'ICT-2026-AUTO-003',
			    'Ersetzte Automationsfreigabe', 'P1.6-Bestaetigungsersetzungsfixtur',
			    v_resolved_status, v_priority, '00000000-0000-4000-8000-000000000001',
			    timezone('utc', now()) - interval '2 days'
			  );
			  select * into v_prepared
			  from public.prepare_ticket_automation_auto_close(
			    v_admin, v_tenant, array['76000000-0000-4000-8000-000000000003'::uuid]
			  );
			  select * into v_second_prepared
			  from public.prepare_ticket_automation_auto_close(
			    v_admin, v_tenant, array['76000000-0000-4000-8000-000000000003'::uuid]
			  );
			  if not exists (
			    select 1
			    from public.tenant_automation_confirmation_requests request
			    where request.id = v_prepared.confirmation_id
			      and request.state = 'invalidated'
			      and request.result ->> 'reason' = 'superseded'
			  ) then
			    raise exception 'P1.6 did not supersede the former pending confirmation';
			  end if;
			  select * into v_execution
			  from public.execute_ticket_automation_auto_close(v_admin, v_tenant);
			  if v_execution.outcome <> 'executed' or v_execution.updated <> 1 then
			    raise exception 'P1.6 did not execute the sole current confirmation';
			  end if;

			  insert into public.tickets (
			    id, tenant_id, department_id, ticket_number, subject, description,
			    status_id, priority_id, requester_id, resolved_at
			  ) values (
			    '76000000-0000-4000-8000-000000000004', v_tenant,
			    '11000000-0000-4000-8000-000000000001', 'ICT-2026-AUTO-004',
			    'Geaenderte Automationsregel', 'P1.6-Policy-Revalidierungsfixtur',
			    v_resolved_status, v_priority, '00000000-0000-4000-8000-000000000001',
			    timezone('utc', now()) - interval '2 days'
			  );
			  select * into v_prepared
			  from public.prepare_ticket_automation_auto_close(
			    v_admin, v_tenant, array['76000000-0000-4000-8000-000000000004'::uuid]
			  );
			  update public.tenant_automation_policies
			  set configuration = jsonb_build_object('afterDays', 2, 'requirePreview', true),
			      updated_at = timezone('utc', now())
			  where tenant_id = v_tenant and policy_key = 'auto_close';
			  select * into v_execution
			  from public.execute_ticket_automation_auto_close(v_admin, v_tenant);
			  if v_execution.outcome <> 'invalidated' or exists (
			    select 1 from public.tickets
			    where id = '76000000-0000-4000-8000-000000000004' and closed_at is not null
			  ) then
			    raise exception 'P1.6 executed after the auto-close policy changed';
			  end if;
			  update public.tenant_automation_policies
			  set configuration = jsonb_build_object('afterDays', 1, 'requirePreview', true),
			      updated_at = timezone('utc', now())
			  where tenant_id = v_tenant and policy_key = 'auto_close';

			  if exists (
			    select 1 from public.audit_logs audit
			    where audit.tenant_id = v_tenant
			      and audit.action like 'automation.auto_close.%'
			      and (
			        audit.entity_id is not null
			        or audit.metadata ?| array['ticketIds', 'subject', 'description']
			      )
			  ) then
			    raise exception 'P1.6 automation audit retained ticket details or an internal confirmation ID';
			  end if;
			end;
			$$;

			-- Veranstaltungsräume sind planbare ICT-Arbeit und dürfen weder
			-- Ticketdaten erzeugen noch mandantenübergreifend verknüpft werden.
			insert into public.event_spaces (
			  id, tenant_id, name, kind, location, capacity, created_by
			) values (
			  '79000000-0000-4000-8000-000000000001',
			  '10000000-0000-4000-8000-000000000001',
			  'Aula Test', 'event_room', 'Hauptgebäude', 120,
			  '00000000-0000-4000-8000-000000000002'
			);
			insert into public.event_space_requests (
			  id, tenant_id, space_id, title, starts_at, ends_at,
			  responsible_user_id, created_by
			) values (
			  '79100000-0000-4000-8000-000000000001',
			  '10000000-0000-4000-8000-000000000001',
			  '79000000-0000-4000-8000-000000000001',
			  'Raumauftrag Regression', timezone('utc', now()) + interval '1 day',
			  timezone('utc', now()) + interval '1 day 1 hour',
			  '00000000-0000-4000-8000-000000000002',
			  '00000000-0000-4000-8000-000000000002'
			);
			insert into public.event_space_request_equipment (
			  tenant_id, request_id, equipment_key
			) values (
			  '10000000-0000-4000-8000-000000000001',
			  '79100000-0000-4000-8000-000000000001', 'projector'
			);
			insert into public.event_space_tasks (
			  tenant_id, request_id, template_id, title, position
			)
			select
			  '10000000-0000-4000-8000-000000000001',
			  '79100000-0000-4000-8000-000000000001',
			  template.id, template.task_label, template.position
			from public.event_space_task_templates as template
			where template.tenant_id = '10000000-0000-4000-8000-000000000001'
			  and template.name = 'Standard Raumauftrag'
			  and template.active;
			do $$
			begin
			  if (
			    select count(*)
			    from public.event_space_task_templates
			    where tenant_id = '10000000-0000-4000-8000-000000000001'
			      and name = 'Standard Raumauftrag'
			      and active
			  ) <> 5 or (
			    select count(*)
			    from public.event_space_tasks
			    where request_id = '79100000-0000-4000-8000-000000000001'
			  ) <> 5 then
			    raise exception 'Event-space standard tasks were not created exactly once';
			  end if;
			  begin
			    insert into public.event_space_request_equipment (
			      tenant_id, request_id, equipment_key
			    ) values (
			      '20000000-0000-4000-8000-000000000002',
			      '79100000-0000-4000-8000-000000000001', 'videocall'
			    );
			    raise exception 'Event-space equipment accepted a request from another tenant';
			  exception when foreign_key_violation then
			    null;
			  end;
			  if exists (
			    select 1 from public.tickets
			    where ticket_number = 'EVENT-SPACE-REGRESSION'
			  ) then
			    raise exception 'Event-space planning created a ticket';
			  end if;
				end;
				$$;

				-- Future tenant provisioning assigns ticket baselines after role creation.
				-- The event-space rights must follow that proven provisioning path.
				insert into public.tenants (id, slug, name) values
				  ('79200000-0000-4000-8000-000000000001', 'event-space-future', 'Event Space Future');
				insert into public.roles (id, tenant_id, name, scope, is_system) values
				  ('79200000-0000-4000-8000-000000000010', '79200000-0000-4000-8000-000000000001', 'Future Requester', 'tenant', false),
				  ('79200000-0000-4000-8000-000000000011', '79200000-0000-4000-8000-000000000001', 'Future Support', 'department', false);
				insert into public.role_permissions (role_id, permission_code) values
				  ('79200000-0000-4000-8000-000000000010', 'ticket.create'),
				  ('79200000-0000-4000-8000-000000000011', 'ticket.update');
				do $$
				begin
				  if not exists (
				    select 1 from public.role_permissions
				    where role_id = '79200000-0000-4000-8000-000000000010'
				      and permission_code = 'event.spaces.request'
				  ) or not exists (
				    select 1 from public.role_permissions
				    where role_id = '79200000-0000-4000-8000-000000000011'
				      and permission_code = 'event.spaces.manage'
				  ) or not exists (
				    select 1 from public.role_permissions
				    where role_id = '79200000-0000-4000-8000-000000000011'
				      and permission_code = 'event.spaces.request'
				  ) then
				    raise exception 'Future tenant role baselines did not receive event-space permissions';
				  end if;
				end;
				$$;

				-- Final conflict revalidation, task creation and audit happen in one
				-- service-only transaction. A subsequent unconfirmed collision returns
				-- aggregate counts and leaves no partial request behind.
				do $$
				declare
				  v_created integer;
				  v_room_conflicts integer;
				  v_equipment_conflicts integer;
				  v_room_signature text;
				  v_equipment_signature text;
				  v_snapshot text;
				begin
				  select created_count, room_conflict_count, equipment_conflict_count
				    into v_created, v_room_conflicts, v_equipment_conflicts
				  from public.create_event_space_request_series(
				    '10000000-0000-4000-8000-000000000001',
				    '79000000-0000-4000-8000-000000000001',
				    'Atomarer Raumauftrag', null, 18,
				    '00000000-0000-4000-8000-000000000002',
				    'none',
				    array[timezone('utc', now()) + interval '3 days'],
				    array[timezone('utc', now()) + interval '3 days 1 hour'],
				    array['audio']::text[], false, null,
				    '00000000-0000-4000-8000-000000000002'
				  );
				  if v_created <> 1 or v_room_conflicts <> 0 or v_equipment_conflicts <> 0 then
				    raise exception 'Atomic event-space creation did not create the expected clean request';
				  end if;
				  if (
				    select count(*) from public.event_space_tasks task
				    join public.event_space_requests request on request.id = task.request_id
				    where request.tenant_id = '10000000-0000-4000-8000-000000000001'
				      and request.title = 'Atomarer Raumauftrag'
				  ) <> 5 then
				    raise exception 'Atomic event-space creation did not create its complete task template';
				  end if;
				  select created_count, room_conflict_count, equipment_conflict_count
				    into v_created, v_room_conflicts, v_equipment_conflicts
				  from public.create_event_space_request_series(
				    '10000000-0000-4000-8000-000000000001',
				    '79000000-0000-4000-8000-000000000001',
				    'Unbestätigte Kollision', null, 18,
				    '00000000-0000-4000-8000-000000000002',
				    'none',
				    array[timezone('utc', now()) + interval '3 days'],
				    array[timezone('utc', now()) + interval '3 days 1 hour'],
				    array['audio']::text[], false, null,
				    '00000000-0000-4000-8000-000000000002'
				  );
				  if v_created <> 0 or v_room_conflicts < 1 or v_equipment_conflicts < 1
				    or exists (
				      select 1 from public.event_space_requests
				      where tenant_id = '10000000-0000-4000-8000-000000000001'
				        and title = 'Unbestätigte Kollision'
				    ) then
				    raise exception 'Atomic event-space conflict handling allowed an unconfirmed collision';
				  end if;
				  select
				    encode(digest(string_agg(request.id::text, ',' order by request.id::text), 'sha256'), 'hex'),
				    encode(digest(string_agg(request.id::text, ',' order by request.id::text), 'sha256'), 'hex')
				    into v_room_signature, v_equipment_signature
				  from public.event_space_requests request
				  join public.event_space_request_equipment equipment
				    on equipment.request_id = request.id
				   and equipment.tenant_id = request.tenant_id
				   and equipment.equipment_key = 'audio'
				  where request.tenant_id = '10000000-0000-4000-8000-000000000001'
				    and request.title = 'Atomarer Raumauftrag';
				  v_snapshot := v_room_signature || '.' || v_equipment_signature;
				  select created_count, room_conflict_count, equipment_conflict_count
				    into v_created, v_room_conflicts, v_equipment_conflicts
				  from public.create_event_space_request_series(
				    '10000000-0000-4000-8000-000000000001',
				    '79000000-0000-4000-8000-000000000001',
				    'Bestätigte Kollision', null, 18,
				    '00000000-0000-4000-8000-000000000002',
				    'none',
				    array[timezone('utc', now()) + interval '3 days'],
				    array[timezone('utc', now()) + interval '3 days 1 hour'],
				    array['audio']::text[], true, v_snapshot,
				    '00000000-0000-4000-8000-000000000002'
				  );
				  if v_created <> 1 or v_room_conflicts <> 1 or v_equipment_conflicts <> 1 then
				    raise exception 'A matching event-space conflict snapshot was not accepted';
				  end if;
				  select
				    encode(digest(string_agg(request.id::text, ',' order by request.id::text), 'sha256'), 'hex'),
				    encode(digest(string_agg(request.id::text, ',' order by request.id::text), 'sha256'), 'hex')
				    into v_room_signature, v_equipment_signature
				  from public.event_space_requests request
				  join public.event_space_request_equipment equipment
				    on equipment.request_id = request.id
				   and equipment.tenant_id = request.tenant_id
				   and equipment.equipment_key = 'audio'
				  where request.tenant_id = '10000000-0000-4000-8000-000000000001'
				    and request.title in ('Atomarer Raumauftrag', 'Bestätigte Kollision');
				  v_snapshot := v_room_signature || '.' || v_equipment_signature;
				  insert into public.event_space_requests (
				    tenant_id, space_id, title, starts_at, ends_at, responsible_user_id, created_by
				  ) values (
				    '10000000-0000-4000-8000-000000000001',
				    '79000000-0000-4000-8000-000000000001', 'Zwischenzeitliche Kollision',
				    timezone('utc', now()) + interval '3 days',
				    timezone('utc', now()) + interval '3 days 1 hour',
				    '00000000-0000-4000-8000-000000000002',
				    '00000000-0000-4000-8000-000000000002'
				  );
				  select created_count, room_conflict_count, equipment_conflict_count
				    into v_created, v_room_conflicts, v_equipment_conflicts
				  from public.create_event_space_request_series(
				    '10000000-0000-4000-8000-000000000001',
				    '79000000-0000-4000-8000-000000000001',
				    'Veraltete Bestätigung', null, 18,
				    '00000000-0000-4000-8000-000000000002',
				    'none',
				    array[timezone('utc', now()) + interval '3 days'],
				    array[timezone('utc', now()) + interval '3 days 1 hour'],
				    array['audio']::text[], true, v_snapshot,
				    '00000000-0000-4000-8000-000000000002'
				  );
				  if v_created <> 0 or v_room_conflicts <> 3 or v_equipment_conflicts <> 2
				    or exists (
				      select 1 from public.event_space_requests
				      where title = 'Veraltete Bestätigung'
				    ) then
				    raise exception 'A stale event-space conflict snapshot created an unconfirmed collision';
				  end if;
				  begin
				    perform * from public.create_event_space_request_series(
				      '10000000-0000-4000-8000-000000000001',
				      '79000000-0000-4000-8000-000000000001', 'Ungültig wöchentlich', null, 1,
				      '00000000-0000-4000-8000-000000000002', 'weekly',
				      array['2027-02-03 08:00:00+00'::timestamptz, '2027-02-04 08:00:00+00'::timestamptz],
				      array['2027-02-03 10:00:00+00'::timestamptz, '2027-02-04 10:00:00+00'::timestamptz],
				      array[]::text[], false, null,
				      '00000000-0000-4000-8000-000000000002'
				    );
				    raise exception 'Service-only creation accepted a non-weekly or internally overlapping series';
				  exception when invalid_parameter_value then
				    null;
				  end;
				  begin
				    perform * from public.create_event_space_request_series(
				      '10000000-0000-4000-8000-000000000001',
				      '79000000-0000-4000-8000-000000000001', 'Ungültig monatlich', null, 1,
				      '00000000-0000-4000-8000-000000000002', 'monthly',
				      array['2027-01-31 08:00:00+00'::timestamptz, '2027-02-15 08:00:00+00'::timestamptz],
				      array['2027-01-31 10:00:00+00'::timestamptz, '2027-02-15 10:00:00+00'::timestamptz],
				      array[]::text[], false, null,
				      '00000000-0000-4000-8000-000000000002'
				    );
				    raise exception 'Service-only creation accepted an invalid monthly series';
				  exception when invalid_parameter_value then
				    null;
				  end;
				end;
				$$;
				-- Ein E-Mail-Raumticket bleibt nach einem fehlgeschlagenen Intake
				-- ausschliesslich über einen bewussten Einzel-Claim wiederholbar.
				-- Der Claim ist mandantengebunden, kurz gelockt, maximal dreimal
				-- möglich und schreibt keine Maildaten in den Audit-Trail.
				insert into public.ticket_requesters (
				  id, tenant_id, email, display_name, source
				) values (
				  '79300000-0000-4000-8000-000000000001',
				  '10000000-0000-4000-8000-000000000001',
				  'recovery@example.invalid', 'Recovery Test', 'email'
				);
				insert into public.tickets (
				  id, tenant_id, department_id, ticket_number, subject, description,
				  status_id, priority_id, requester_id, requester_contact_id, source
				) values (
				  '79310000-0000-4000-8000-000000000001',
				  '10000000-0000-4000-8000-000000000001',
				  '11000000-0000-4000-8000-000000000001', 'ICT-2026-RECOVERY-001',
				  'Neuer Auftrag Einrichten [RECOVERY-1] für [Raumtest]',
				  'Eingegangene E-Mail von Recovery Test\n\nAnlassdatum: 2026-12-01',
				  '13000000-0000-4000-8000-000000000001',
				  '14000000-0000-4000-8000-000000000001',
				  '00000000-0000-4000-8000-000000000001',
				  '79300000-0000-4000-8000-000000000001', 'email'
				);
				set local role service_role;
				do $$
				declare
				  v_outcome text;
				  v_retry_count integer;
				  v_subject text;
				  v_description text;
				begin
				  select outcome, retry_count, ticket_subject, ticket_description
				    into v_outcome, v_retry_count, v_subject, v_description
				  from public.claim_event_space_email_ticket_intake_retry(
				    '10000000-0000-4000-8000-000000000001',
				    '79310000-0000-4000-8000-000000000001',
				    '00000000-0000-4000-8000-000000000002'
				  );
				  if v_outcome <> 'claimed' or v_retry_count <> 1
				    or v_subject is null or v_description is null then
				    raise exception 'Manual event-space intake recovery did not claim the linked e-mail ticket';
				  end if;
				  select outcome, retry_count into v_outcome, v_retry_count
				  from public.claim_event_space_email_ticket_intake_retry(
				    '10000000-0000-4000-8000-000000000001',
				    '79310000-0000-4000-8000-000000000001',
				    '00000000-0000-4000-8000-000000000002'
				  );
				  if v_outcome <> 'busy' or v_retry_count <> 1 then
				    raise exception 'Concurrent manual recovery was not held by the short retry lease';
				  end if;
				  update public.event_space_ticket_intake_outbox
				  set retry_lease_expires_at = now() - interval '1 hour'
				  where ticket_id = '79310000-0000-4000-8000-000000000001';
				  select outcome, retry_count into v_outcome, v_retry_count
				  from public.claim_event_space_email_ticket_intake_retry(
				    '10000000-0000-4000-8000-000000000001',
				    '79310000-0000-4000-8000-000000000001',
				    '00000000-0000-4000-8000-000000000002'
				  );
				  if v_outcome <> 'claimed' or v_retry_count <> 2 then
				    raise exception 'An explicit stale recovery lease could not be reclaimed';
				  end if;
				  update public.event_space_ticket_intake_outbox
				  set retry_lease_expires_at = now() - interval '1 hour'
				  where ticket_id = '79310000-0000-4000-8000-000000000001';
				  select outcome, retry_count into v_outcome, v_retry_count
				  from public.claim_event_space_email_ticket_intake_retry(
				    '10000000-0000-4000-8000-000000000001',
				    '79310000-0000-4000-8000-000000000001',
				    '00000000-0000-4000-8000-000000000002'
				  );
				  if v_outcome <> 'claimed' or v_retry_count <> 3 then
				    raise exception 'The third explicit event-space intake retry was not recorded';
				  end if;
				  update public.event_space_ticket_intake_outbox
				  set retry_lease_expires_at = now() - interval '1 hour'
				  where ticket_id = '79310000-0000-4000-8000-000000000001';
				  select outcome, retry_count into v_outcome, v_retry_count
				  from public.claim_event_space_email_ticket_intake_retry(
				    '10000000-0000-4000-8000-000000000001',
				    '79310000-0000-4000-8000-000000000001',
				    '00000000-0000-4000-8000-000000000002'
				  );
				  if v_outcome <> 'retry_limit_reached' or v_retry_count <> 3 then
				    raise exception 'Manual event-space intake recovery exceeded the three-attempt bound';
				  end if;
				  select outcome into v_outcome
				  from public.claim_event_space_email_ticket_intake_retry(
				    '20000000-0000-4000-8000-000000000002',
				    '79310000-0000-4000-8000-000000000001',
				    '00000000-0000-4000-8000-000000000004'
				  );
				  if v_outcome <> 'unavailable' then
				    raise exception 'Manual event-space intake recovery crossed a tenant boundary';
				  end if;
				end;
				$$;

				reset role;
				-- Die service-only Erstellung bleibt idempotent, tenant-gebunden und
				-- erzeugt nur nach vollständigem, konfliktfreiem Intake einen Raumauftrag.
				insert into public.tickets (
				  id, tenant_id, department_id, ticket_number, subject, description,
				  status_id, priority_id, requester_id, requester_contact_id, source
				) values
				  (
				    '79320000-0000-4000-8000-000000000001',
				    '10000000-0000-4000-8000-000000000001',
				    '11000000-0000-4000-8000-000000000001', 'ICT-2026-INTAKE-001',
				    'Neuer Auftrag Einrichten [IDEMPOTENT-1] für [Aula Test]', 'E-Mail-Test',
				    '13000000-0000-4000-8000-000000000001',
				    '14000000-0000-4000-8000-000000000001',
				    '00000000-0000-4000-8000-000000000001',
				    '79300000-0000-4000-8000-000000000001', 'email'
				  ),
				  (
				    '79330000-0000-4000-8000-000000000001',
				    '10000000-0000-4000-8000-000000000001',
				    '11000000-0000-4000-8000-000000000001', 'ICT-2026-INTAKE-002',
				    'Neuer Auftrag Einrichten [CLARIFY-1] für [Aula Test]', 'E-Mail-Test',
				    '13000000-0000-4000-8000-000000000001',
				    '14000000-0000-4000-8000-000000000001',
				    '00000000-0000-4000-8000-000000000001',
				    '79300000-0000-4000-8000-000000000001', 'email'
				  );
				set local role service_role;
				do $$
				declare
				  v_first uuid;
				  v_repeat uuid;
				  v_clarification uuid;
				  v_status text;
				  v_resolved boolean;
				  v_starts_at timestamptz := timezone('utc', now()) + interval '20 days';
				begin
				  select request_id, request_status into v_first, v_status
				  from public.create_event_space_email_ticket_request(
				    '10000000-0000-4000-8000-000000000001',
				    '79320000-0000-4000-8000-000000000001', 'IDEMPOTENT-1',
				    'Aula Test', 'Test Organisation',
				    '79000000-0000-4000-8000-000000000001', 'Aula Test',
				    v_starts_at, v_starts_at + interval '30 minutes', array[]::text[],
				    true, false, false, false, false, null, null, null, array[]::text[]
				  );
				  if v_first is null or v_status <> 'planned' then
				    raise exception 'Event-space e-mail intake did not create a planned request';
				  end if;
				  select request_id, request_status into v_repeat, v_status
				  from public.create_event_space_email_ticket_request(
				    '10000000-0000-4000-8000-000000000001',
				    '79320000-0000-4000-8000-000000000001', 'IDEMPOTENT-1',
				    'Aula Test', 'Test Organisation',
				    '79000000-0000-4000-8000-000000000001', 'Aula Test',
				    v_starts_at, v_starts_at + interval '30 minutes', array[]::text[],
				    true, false, false, false, false, null, null, null, array[]::text[]
				  );
				  if v_repeat is distinct from v_first or v_status <> 'planned' then
				    raise exception 'Event-space e-mail intake did not return the prior request on repetition';
				  end if;
				  begin
				    perform * from public.create_event_space_email_ticket_request(
				      '20000000-0000-4000-8000-000000000002',
				      '79320000-0000-4000-8000-000000000001', 'FOREIGN-1',
				      'Fremdmandant', null, null, 'Fremder Raum',
				      v_starts_at, v_starts_at + interval '30 minutes', array[]::text[],
				      false, false, false, false, false, null, null, null, array[]::text[]
				    );
				    raise exception 'Event-space e-mail intake crossed a tenant boundary';
				  exception when foreign_key_violation then
				    null;
				  end;
				  select request_id, request_status into v_clarification, v_status
				  from public.create_event_space_email_ticket_request(
				    '10000000-0000-4000-8000-000000000001',
				    '79330000-0000-4000-8000-000000000001', 'CLARIFY-1',
				    'Klärung Aula Test', null, null, 'Aula Test',
				    v_starts_at + interval '1 day', v_starts_at + interval '1 day 30 minutes',
				    array[]::text[], true, false, false, false, false, null, null, null,
				    array[]::text[]
				  );
				  if v_clarification is null or v_status <> 'clarification_required' then
				    raise exception 'Incomplete e-mail intake did not remain a clarification case';
				  end if;
				  begin
				    perform * from public.resolve_event_space_email_ticket_request(
				      '20000000-0000-4000-8000-000000000002', v_clarification,
				      '79000000-0000-4000-8000-000000000001',
				      '00000000-0000-4000-8000-000000000002',
				      v_starts_at + interval '1 day', v_starts_at + interval '1 day 30 minutes',
				      '00000000-0000-4000-8000-000000000004'
				    );
				    raise exception 'Event-space clarification resolution crossed a tenant boundary';
				  exception when no_data_found then
				    null;
				  end;
				  select resolved into v_resolved
				  from public.resolve_event_space_email_ticket_request(
				    '10000000-0000-4000-8000-000000000001', v_clarification,
				    '79000000-0000-4000-8000-000000000001',
				    '00000000-0000-4000-8000-000000000002',
				    v_starts_at + interval '1 day', v_starts_at + interval '1 day 30 minutes',
				    '00000000-0000-4000-8000-000000000002'
				  );
				  if not v_resolved then
				    raise exception 'A valid event-space clarification was not resolved consciously';
				  end if;
				end;
				$$;

				reset role;
				do $$
				begin
				  if (
				    select count(*)
				    from public.event_space_requests
				    where source_ticket_id = '79320000-0000-4000-8000-000000000001'
				  ) <> 1 then
				    raise exception 'Event-space e-mail intake did not persist exactly one ticket-bound request';
				  end if;
				  if not exists (
				    select 1
				    from public.event_space_requests
				    where source_ticket_id = '79330000-0000-4000-8000-000000000001'
				      and status = 'planned'
				  ) then
				    raise exception 'A valid event-space clarification was not persisted as planned';
				  end if;
				end;
				$$;
				do $$
				begin
				  if (
				    select count(*)
				    from public.audit_logs audit
				    where audit.tenant_id = '10000000-0000-4000-8000-000000000001'
				      and audit.action = 'event_spaces.email_ticket_intake.retry_started'
				      and audit.entity_id = '79310000-0000-4000-8000-000000000001'
				  ) <> 3 or exists (
				    select 1
				    from public.audit_logs audit
				    where audit.entity_id = '79310000-0000-4000-8000-000000000001'
				      and audit.metadata ?| array['subject', 'description', 'ticketSubject', 'ticketDescription']
				  ) then
				    raise exception 'Manual event-space intake recovery audit was incomplete or retained mail data';
				  end if;
				end;
				$$;

				-- Strukturierte Quellreservationen bleiben opt-in, haben keine
				-- Rückwirkung und dürfen Raumaufträge oder Eintritte bei fehlendem
				-- Bestand beziehungsweise einer inaktiven Zielkonfiguration nie
				-- zurückrollen. Erfolgreiche Entfernungen lösen ausschliesslich eine
				-- noch offene Reservation mit einer Gegenbewegung.
				update public.tenant_feature_flags
				set enabled = true
				where tenant_id = '10000000-0000-4000-8000-000000000001'
				  and feature_key = 'inventory.management';
				insert into public.inventory_locations (id, tenant_id, code, name) values (
				  '7a100000-0000-4000-8000-000000000001',
				  '10000000-0000-4000-8000-000000000001', 'source-auto', 'Source Auto'
				);
				insert into public.inventory_items (id, tenant_id, article_number, name) values (
				  '7a100000-0000-4000-8000-000000000002',
				  '10000000-0000-4000-8000-000000000001', 'source-auto-item', 'Source Auto Item'
				);
				insert into public.inventory_stock_balances (
				  tenant_id, item_id, location_id, physical_quantity, reserved_quantity
				) values (
				  '10000000-0000-4000-8000-000000000001',
				  '7a100000-0000-4000-8000-000000000002',
				  '7a100000-0000-4000-8000-000000000001', 5, 0
				);
				insert into public.inventory_source_reservation_rules (
				  id, tenant_id, source_kind, event_equipment_key, item_id, location_id, quantity, enabled
				) values
				  (
				    '7a100000-0000-4000-8000-000000000010',
				    '10000000-0000-4000-8000-000000000001', 'event_space_equipment', 'projector',
				    '7a100000-0000-4000-8000-000000000002', '7a100000-0000-4000-8000-000000000001', 2, true
				  ),
				  (
				    '7a100000-0000-4000-8000-000000000011',
				    '10000000-0000-4000-8000-000000000001', 'event_space_equipment', 'audio',
				    '7a100000-0000-4000-8000-000000000002', '7a100000-0000-4000-8000-000000000001', 6, true
				  ),
				  (
				    '7a100000-0000-4000-8000-000000000012',
				    '10000000-0000-4000-8000-000000000001', 'event_space_equipment', 'display',
				    '7a100000-0000-4000-8000-000000000002', '7a100000-0000-4000-8000-000000000001', 1, true
				  ),
				  (
				    '7a100000-0000-4000-8000-000000000013',
				    '10000000-0000-4000-8000-000000000001', 'event_space_equipment', 'videocall',
				    '7a100000-0000-4000-8000-000000000002', '7a100000-0000-4000-8000-000000000001', 1, false
				  );
				do $$
				begin
				  if exists (
				    select 1
				    from public.inventory_source_reservations source_reservation
				    where source_reservation.event_space_request_id = '79100000-0000-4000-8000-000000000001'
				  ) then
				    raise exception 'An automatic rule was applied retrospectively to an existing room source';
				  end if;
				  if (select enabled from public.inventory_source_reservation_rules
				      where id = '7a100000-0000-4000-8000-000000000013') then
				    raise exception 'Automatic source reservation rules are not disabled by default';
				  end if;
				end;
				$$;
				insert into public.event_space_requests (
				  id, tenant_id, space_id, title, starts_at, ends_at, responsible_user_id, created_by
				) values
				  (
				    '7a100000-0000-4000-8000-000000000020',
				    '10000000-0000-4000-8000-000000000001',
				    '79000000-0000-4000-8000-000000000001', 'Source Reservation Event',
				    timezone('utc', now()) + interval '11 days', timezone('utc', now()) + interval '11 days 1 hour',
				    '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000002'
				  ),
				  (
				    '7a100000-0000-4000-8000-000000000021',
				    '10000000-0000-4000-8000-000000000001',
				    '79000000-0000-4000-8000-000000000001', 'Source Exception Event',
				    timezone('utc', now()) + interval '12 days', timezone('utc', now()) + interval '12 days 1 hour',
				    '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000002'
				  ),
				  (
				    '7a100000-0000-4000-8000-000000000022',
				    '10000000-0000-4000-8000-000000000001',
				    '79000000-0000-4000-8000-000000000001', 'Source Disabled Event',
				    timezone('utc', now()) + interval '13 days', timezone('utc', now()) + interval '13 days 1 hour',
				    '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000002'
				  );
				insert into public.event_space_request_equipment (tenant_id, request_id, equipment_key) values (
				  '10000000-0000-4000-8000-000000000001',
				  '7a100000-0000-4000-8000-000000000020', 'projector'
				);
				do $$
				declare
				  v_reservation_id uuid;
				begin
				  select reservation_id into v_reservation_id
				  from public.inventory_source_reservations
				  where tenant_id = '10000000-0000-4000-8000-000000000001'
				    and rule_id = '7a100000-0000-4000-8000-000000000010'
				    and event_space_request_id = '7a100000-0000-4000-8000-000000000020'
				    and event_equipment_key = 'projector';
				  if v_reservation_id is null
				    or not exists (
				      select 1 from public.inventory_reservations reservation
				      where reservation.id = v_reservation_id
				        and reservation.status = 'open' and reservation.quantity = 2
				    )
				    or (select reserved_quantity from public.inventory_stock_balances
				        where tenant_id = '10000000-0000-4000-8000-000000000001'
				          and item_id = '7a100000-0000-4000-8000-000000000002'
				          and location_id = '7a100000-0000-4000-8000-000000000001') <> 2 then
				    raise exception 'A new room-equipment source did not create its exact open inventory hold';
				  end if;
				end;
				$$;
				do $$
				begin
				  perform public.create_inventory_source_reservation(
				    '10000000-0000-4000-8000-000000000001', 'event_space_equipment',
				    '7a100000-0000-4000-8000-000000000020', 'projector', null, null,
				    '7a100000-0000-4000-8000-000000000010',
				    '00000000-0000-4000-8000-000000000002'
				  );
				  if (select count(*) from public.inventory_source_reservations source_reservation
				      where source_reservation.rule_id = '7a100000-0000-4000-8000-000000000010'
				        and source_reservation.event_space_request_id = '7a100000-0000-4000-8000-000000000020') <> 1
				    or not exists (
				      select 1 from public.inventory_source_reservation_exceptions exception_state
				      where exception_state.rule_id = '7a100000-0000-4000-8000-000000000010'
				        and exception_state.event_space_request_id = '7a100000-0000-4000-8000-000000000020'
				        and exception_state.exception_code = 'duplicate_source'
				    ) then
				    raise exception 'A duplicate source delivery was not idempotent and auditable';
				  end if;
				end;
				$$;
				delete from public.event_space_request_equipment
				where tenant_id = '10000000-0000-4000-8000-000000000001'
				  and request_id = '7a100000-0000-4000-8000-000000000020'
				  and equipment_key = 'projector';
				do $$
				begin
				  if exists (
				    select 1
				    from public.inventory_reservations reservation
				    where reservation.tenant_id = '10000000-0000-4000-8000-000000000001'
				      and reservation.item_id = '7a100000-0000-4000-8000-000000000002'
				      and reservation.location_id = '7a100000-0000-4000-8000-000000000001'
				      and reservation.status = 'open'
				  ) or (select reserved_quantity from public.inventory_stock_balances
				        where tenant_id = '10000000-0000-4000-8000-000000000001'
				          and item_id = '7a100000-0000-4000-8000-000000000002'
				          and location_id = '7a100000-0000-4000-8000-000000000001') <> 0
				    or not exists (
				      select 1 from public.inventory_events event
				      where event.tenant_id = '10000000-0000-4000-8000-000000000001'
				        and event.event_type = 'reservation_release'
				    ) then
				    raise exception 'Removing an equipment source did not release only its open hold by counterbooking';
					  end if;
					end;
					$$;
					-- Eine fehlgeschlagene Gegenbuchung, Statusaktualisierung oder Auditierung
					-- darf die Quellenloeschung nicht bis zur FK-Cascade fortsetzen. Die
					-- Quelle und ihr Mapping muessen fuer einen spaeteren Retry erhalten bleiben.
					insert into public.event_space_request_equipment (tenant_id, request_id, equipment_key) values (
					  '10000000-0000-4000-8000-000000000001',
					  '7a100000-0000-4000-8000-000000000020', 'projector'
					);
					create or replace function public.reject_inventory_source_reservation_release_audit()
					returns trigger
					language plpgsql
					set search_path = pg_catalog, public, pg_temp
					as $$
					begin
					  if new.action = 'inventory.source_reservation.released' then
					    raise exception 'Injected inventory source release audit failure' using errcode = 'P0001';
					  end if;
					  return new;
					end;
					$$;
					create trigger reject_inventory_source_reservation_release_audit
					before insert on public.audit_logs
					for each row execute function public.reject_inventory_source_reservation_release_audit();
					do $$
					declare
					  v_reservation_id uuid;
					begin
					  select source_reservation.reservation_id into v_reservation_id
					  from public.inventory_source_reservations source_reservation
					  where source_reservation.tenant_id = '10000000-0000-4000-8000-000000000001'
					    and source_reservation.rule_id = '7a100000-0000-4000-8000-000000000010'
					    and source_reservation.event_space_request_id = '7a100000-0000-4000-8000-000000000020'
					    and source_reservation.event_equipment_key = 'projector';
					  if v_reservation_id is null then
					    raise exception 'The audit-failure regression source did not create an open hold';
					  end if;

					  begin
					    delete from public.event_space_request_equipment
					    where tenant_id = '10000000-0000-4000-8000-000000000001'
					      and request_id = '7a100000-0000-4000-8000-000000000020'
					      and equipment_key = 'projector';
					    raise exception 'Source deletion continued despite a failed release audit';
					  exception when raise_exception then
					    if sqlerrm <> 'Injected inventory source release audit failure' then
					      raise;
					    end if;
					  end;

					  if not exists (
					    select 1 from public.event_space_request_equipment equipment
					    where equipment.tenant_id = '10000000-0000-4000-8000-000000000001'
					      and equipment.request_id = '7a100000-0000-4000-8000-000000000020'
					      and equipment.equipment_key = 'projector'
					  ) or not exists (
					    select 1 from public.inventory_source_reservations source_reservation
					    where source_reservation.reservation_id = v_reservation_id
					      and source_reservation.tenant_id = '10000000-0000-4000-8000-000000000001'
					  ) or not exists (
					    select 1 from public.inventory_reservations reservation
					    where reservation.id = v_reservation_id and reservation.status = 'open'
					  ) or exists (
					    select 1 from public.inventory_events event
					    where event.tenant_id = '10000000-0000-4000-8000-000000000001'
					      and event.event_type = 'reservation_release'
					      and event.reference_id = v_reservation_id
					  ) or (select reserved_quantity from public.inventory_stock_balances
					        where tenant_id = '10000000-0000-4000-8000-000000000001'
					          and item_id = '7a100000-0000-4000-8000-000000000002'
					          and location_id = '7a100000-0000-4000-8000-000000000001') <> 2 then
					    raise exception 'A failed source-release audit did not retain a retryable source, mapping and open hold';
					  end if;
					end;
					$$;
					drop trigger reject_inventory_source_reservation_release_audit on public.audit_logs;
					drop function public.reject_inventory_source_reservation_release_audit();
					delete from public.event_space_request_equipment
					where tenant_id = '10000000-0000-4000-8000-000000000001'
					  and request_id = '7a100000-0000-4000-8000-000000000020'
					  and equipment_key = 'projector';
					do $$
					begin
					  if exists (
					    select 1 from public.event_space_request_equipment equipment
					    where equipment.tenant_id = '10000000-0000-4000-8000-000000000001'
					      and equipment.request_id = '7a100000-0000-4000-8000-000000000020'
					      and equipment.equipment_key = 'projector'
					  ) or exists (
					    select 1 from public.inventory_source_reservations source_reservation
					    where source_reservation.tenant_id = '10000000-0000-4000-8000-000000000001'
					      and source_reservation.rule_id = '7a100000-0000-4000-8000-000000000010'
					      and source_reservation.event_space_request_id = '7a100000-0000-4000-8000-000000000020'
					      and source_reservation.event_equipment_key = 'projector'
					  ) or exists (
					    select 1 from public.inventory_reservations reservation
					    where reservation.tenant_id = '10000000-0000-4000-8000-000000000001'
					      and reservation.item_id = '7a100000-0000-4000-8000-000000000002'
					      and reservation.location_id = '7a100000-0000-4000-8000-000000000001'
					      and reservation.status = 'open'
					  ) or (select reserved_quantity from public.inventory_stock_balances
					        where tenant_id = '10000000-0000-4000-8000-000000000001'
					          and item_id = '7a100000-0000-4000-8000-000000000002'
					          and location_id = '7a100000-0000-4000-8000-000000000001') <> 0 then
					    raise exception 'The successful source-release retry did not release the retained hold';
					  end if;
					end;
					$$;
					insert into public.event_space_request_equipment (tenant_id, request_id, equipment_key) values
					  ('10000000-0000-4000-8000-000000000001', '7a100000-0000-4000-8000-000000000021', 'audio'),
					  ('10000000-0000-4000-8000-000000000001', '7a100000-0000-4000-8000-000000000022', 'videocall');
				update public.inventory_locations
				set active = false
				where id = '7a100000-0000-4000-8000-000000000001';
				insert into public.event_space_request_equipment (tenant_id, request_id, equipment_key) values (
				  '10000000-0000-4000-8000-000000000001',
				  '7a100000-0000-4000-8000-000000000021', 'display'
				);
				update public.inventory_locations
				set active = true
				where id = '7a100000-0000-4000-8000-000000000001';
				do $$
				begin
				  if not exists (
				    select 1 from public.event_space_request_equipment equipment
				    where equipment.request_id = '7a100000-0000-4000-8000-000000000021'
				      and equipment.equipment_key = 'audio'
				  ) or exists (
				    select 1 from public.inventory_source_reservations source_reservation
				    where source_reservation.event_space_request_id = '7a100000-0000-4000-8000-000000000021'
				  ) then
				    raise exception 'A source reservation failure rolled back a room source or created a partial link';
				  end if;
				  if not exists (
				    select 1 from public.inventory_source_reservation_exceptions exception_state
				    where exception_state.event_space_request_id = '7a100000-0000-4000-8000-000000000021'
				      and exception_state.exception_code = 'stock_unavailable'
				  ) or not exists (
				    select 1 from public.inventory_source_reservation_exceptions exception_state
				    where exception_state.event_space_request_id = '7a100000-0000-4000-8000-000000000021'
				      and exception_state.exception_code = 'location_unavailable'
				  ) or exists (
				    select 1 from public.inventory_source_reservations source_reservation
				    where source_reservation.event_space_request_id = '7a100000-0000-4000-8000-000000000022'
				  ) then
				    raise exception 'Structured source exceptions or the disabled rule boundary were not preserved';
				  end if;
				end;
				$$;
				do $$
				declare
				  v_template_id uuid;
				  v_template_task_id uuid;
				  v_entry_id uuid;
				  v_onboarding_task_id uuid;
				  v_reservation_id uuid;
				begin
				  select template.id, template_task.id
				  into v_template_id, v_template_task_id
				  from public.onboarding_templates template
				  join public.onboarding_template_tasks template_task
				    on template_task.template_id = template.id
				    and template_task.tenant_id = template.tenant_id
				  where template.tenant_id = '10000000-0000-4000-8000-000000000001'
				    and template.template_key = 'standard'
				    and template_task.task_key = 'device';
				  insert into public.inventory_source_reservation_rules (
				    id, tenant_id, source_kind, onboarding_template_id, onboarding_template_task_id,
				    item_id, location_id, quantity, enabled
				  ) values (
				    '7a100000-0000-4000-8000-000000000014',
				    '10000000-0000-4000-8000-000000000001', 'onboarding_template_task',
				    v_template_id, v_template_task_id,
				    '7a100000-0000-4000-8000-000000000002', '7a100000-0000-4000-8000-000000000001', 1, true
				  );
				  select public.create_onboarding_entry(
				    '10000000-0000-4000-8000-000000000001', 'Source Reservation Entry', current_date + 30,
				    'ICT', 'Test', '00000000-0000-4000-8000-000000000002',
				    '00000000-0000-4000-8000-000000000002', v_template_id,
				    '00000000-0000-4000-8000-000000000002'
				  ) into v_entry_id;
				  select source_reservation.onboarding_task_id, source_reservation.reservation_id
				  into v_onboarding_task_id, v_reservation_id
				  from public.inventory_source_reservations source_reservation
				  where source_reservation.tenant_id = '10000000-0000-4000-8000-000000000001'
				    and source_reservation.rule_id = '7a100000-0000-4000-8000-000000000014'
				    and source_reservation.onboarding_entry_id = v_entry_id;
				  if v_onboarding_task_id is null or v_reservation_id is null
				    or not exists (
				      select 1 from public.inventory_reservations reservation
				      where reservation.id = v_reservation_id and reservation.status = 'open'
				    ) then
				    raise exception 'A concrete onboarding template task did not create its source hold';
				  end if;
				  delete from public.onboarding_tasks where id = v_onboarding_task_id;
				  if not exists (
				    select 1 from public.inventory_reservations reservation
				    where reservation.id = v_reservation_id and reservation.status = 'released'
				  ) then
				    raise exception 'Removing an onboarding task did not release its open source hold';
				  end if;
				end;
				$$;
				savepoint inventory_source_reservation_rls_test;
				set local role authenticated;
				select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
				do $$
				begin
				  begin
				    perform 1 from public.inventory_source_reservation_rules limit 1;
				    raise exception 'Authenticated browser role read source reservation rules';
				  exception when insufficient_privilege then
				    null;
				  end;
				  begin
				    perform 1 from public.inventory_source_reservations limit 1;
				    raise exception 'Authenticated browser role read source reservation links';
				  exception when insufficient_privilege then
				    null;
				  end;
				  begin
				    perform 1 from public.inventory_source_reservation_exceptions limit 1;
				    raise exception 'Authenticated browser role read source reservation exceptions';
				  exception when insufficient_privilege then
				    null;
				  end;
				  begin
				    perform public.create_inventory_source_reservation(
				      '10000000-0000-4000-8000-000000000001', 'event_space_equipment',
				      '7a100000-0000-4000-8000-000000000020', 'projector', null, null,
				      '7a100000-0000-4000-8000-000000000010',
				      '00000000-0000-4000-8000-000000000002'
				    );
				    raise exception 'Authenticated browser role called the private source reservation creator';
				  exception when insufficient_privilege then
				    null;
				  end;
				end;
				$$;
				rollback to savepoint inventory_source_reservation_rls_test;
				release savepoint inventory_source_reservation_rls_test;
				do $$
				begin
				  if exists (
				    select 1 from public.audit_logs audit
				    where audit.action like 'inventory.source_reservation.%'
				      and audit.metadata ?| array['name', 'quantity', 'supplier', 'free_text']
				  ) then
				    raise exception 'Source-reservation audit metadata retained disallowed detail';
				  end if;
				end;
				$$;

				set local role authenticated;
				select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
				do $$
			begin
			  begin
			    perform public.prepare_ticket_automation_auto_close(
			      '00000000-0000-4000-8000-000000000002',
			      '10000000-0000-4000-8000-000000000001',
			      array['76000000-0000-4000-8000-000000000001'::uuid]
			    );
			    raise exception 'Authenticated browser role prepared an automation confirmation';
			  exception when insufficient_privilege then
			    null;
			  end;
			  begin
			    perform 1 from public.tenant_automation_confirmation_requests limit 1;
			    raise exception 'Authenticated browser role read automation confirmations';
			  exception when insufficient_privilege then
			    null;
			  end;
			  begin
			    perform 1 from public.event_spaces limit 1;
			    raise exception 'Authenticated browser role read direct event-space data';
			  exception when insufficient_privilege then
			    null;
			  end;
				  begin
				    perform 1 from public.event_space_requests limit 1;
				    raise exception 'Authenticated browser role read direct event-space requests';
				  exception when insufficient_privilege then
				    null;
				  end;
				  begin
				    perform * from public.claim_event_space_email_ticket_intake_retry(
				      '10000000-0000-4000-8000-000000000001',
				      '79310000-0000-4000-8000-000000000001',
				      '00000000-0000-4000-8000-000000000002'
				    );
				    raise exception 'Authenticated browser role claimed an event-space intake retry';
				  exception when insufficient_privilege then
				    null;
				  end;
				  begin
			    perform 1 from public.onboarding_entries limit 1;
			    raise exception 'Authenticated browser role read direct onboarding entries';
			  exception when insufficient_privilege then
			    null;
			  end;
			  begin
			    perform public.create_onboarding_entry(
			      '10000000-0000-4000-8000-000000000001', 'Browser blocked', current_date,
			      null, null, '00000000-0000-4000-8000-000000000002',
			      '00000000-0000-4000-8000-000000000002',
			      (select id from public.onboarding_templates where tenant_id = '10000000-0000-4000-8000-000000000001' limit 1),
			      '00000000-0000-4000-8000-000000000002'
			    );
			    raise exception 'Authenticated browser role called the onboarding creation RPC';
			  exception when insufficient_privilege then
			    null;
			  end;
				  begin
				    perform * from public.create_event_space_request_series(
				      '10000000-0000-4000-8000-000000000001',
				      '79000000-0000-4000-8000-000000000001',
				      'Browser blocked', null, 1,
				      '00000000-0000-4000-8000-000000000002',
				      'none', array[timezone('utc', now()) + interval '4 days'],
				      array[timezone('utc', now()) + interval '4 days 1 hour'],
				      array[]::text[], false, null,
				      '00000000-0000-4000-8000-000000000002'
				    );
				    raise exception 'Authenticated browser role called the event-space creation RPC';
				  exception when insufficient_privilege then
				    null;
				  end;
				end;
			$$;
			rollback;

-- Wissensartikel werden serverseitig über Titel, Zusammenfassung und Revisionstext
-- durchsucht. Externe Personen sehen dabei ausschliesslich die veröffentlichte
-- Revision und niemals interne oder fremdmandantige Treffer.
insert into public.customer_organizations (id, tenant_id, name, active) values
  (
    '93000000-0000-4000-8000-000000000001',
    '10000000-0000-4000-8000-000000000001',
    'Volltext Organisation aktiv',
    true
  ),
  (
    '93000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000001',
    'Volltext Organisation inaktiv',
    false
  );
insert into public.customer_memberships (
  customer_organization_id, user_id, access
) values (
  '93000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  'company'
);
insert into public.knowledge_articles (
  id, tenant_id, title, slug, visibility, status, current_revision, created_by
) values
  (
    '91000000-0000-4000-8000-000000000001',
    '10000000-0000-4000-8000-000000000001',
    'Quasar-Drucker einrichten',
    'quasar-drucker-einrichten',
    'internal',
    'draft',
    1,
    '00000000-0000-4000-8000-000000000002'
  ),
  (
    '91000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000001',
    'Öffentliche Netzwerkanleitung',
    'oeffentliche-netzwerkanleitung',
    'external',
    'published',
    1,
    '00000000-0000-4000-8000-000000000002'
  ),
  (
    '92000000-0000-4000-8000-000000000003',
    '20000000-0000-4000-8000-000000000002',
    'Fremdmandant-Dokument',
    'fremdmandant-dokument',
    'internal',
    'draft',
    1,
    '00000000-0000-4000-8000-000000000004'
  ),
  (
    '91000000-0000-4000-8000-000000000004',
    '10000000-0000-4000-8000-000000000001',
    'Inaktive Titelkennzeichnung',
    'inaktive-titelkennzeichnung',
    'external',
    'published',
    1,
    '00000000-0000-4000-8000-000000000002'
  );
update public.knowledge_articles
set published_revision = 1,
    published_at = timezone('utc', now()),
    customer_organization_id = '93000000-0000-4000-8000-000000000001'
where id = '91000000-0000-4000-8000-000000000002';
update public.knowledge_articles
set published_revision = 1,
    published_at = timezone('utc', now()),
    customer_organization_id = '93000000-0000-4000-8000-000000000002'
where id = '91000000-0000-4000-8000-000000000004';
insert into public.knowledge_article_revisions (
  article_id, revision, body, summary, author_id
) values
  (
    '91000000-0000-4000-8000-000000000001',
    1,
    'Mit dem Wolkenfeder-Schlüssel wird die sichere Druckerverbindung eingerichtet.',
    'Druckerverbindung',
    '00000000-0000-4000-8000-000000000002'
  ),
  (
    '91000000-0000-4000-8000-000000000002',
    1,
    'Das Lichtsignal bestätigt die freigegebene Netzwerkverbindung.',
    'Netzwerkzugang',
    '00000000-0000-4000-8000-000000000002'
  ),
  (
    '92000000-0000-4000-8000-000000000003',
    1,
    'Wolkenfeder aus einem anderen Mandanten.',
    'Fremdmandant',
    '00000000-0000-4000-8000-000000000004'
  ),
  (
    '91000000-0000-4000-8000-000000000004',
    1,
    'Inhalt der nicht mehr aktiven Organisation.',
    'Inaktiver Zugriff',
    '00000000-0000-4000-8000-000000000002'
  );

begin;
set local role service_role;
do $$
begin
  if has_function_privilege(
    'authenticated',
    'public.search_knowledge_article_ids(uuid, text, boolean, uuid[])',
    'execute'
  ) then
    raise exception 'Authenticated browser role executed knowledge full-text search';
  end if;
  if not has_function_privilege(
    'service_role',
    'public.search_knowledge_article_ids(uuid, text, boolean, uuid[])',
    'execute'
  ) then
    raise exception 'service_role may not execute knowledge full-text search';
  end if;
  if not exists (
    select 1
    from public.search_knowledge_article_ids(
      '10000000-0000-4000-8000-000000000001',
      'Wolkenfeder',
      true,
      array[]::uuid[]
    ) result
    where result.article_id = '91000000-0000-4000-8000-000000000001'
  ) then
    raise exception 'Knowledge full-text search missed an article body match';
  end if;
  if not exists (
    select 1
    from public.search_knowledge_article_ids(
      '10000000-0000-4000-8000-000000000001',
      'Druckerverbindung',
      true,
      array[]::uuid[]
    ) result
    where result.article_id = '91000000-0000-4000-8000-000000000001'
  ) then
    raise exception 'Knowledge full-text search missed an article summary match';
  end if;
  if not exists (
    select 1
    from public.search_knowledge_article_ids(
      '10000000-0000-4000-8000-000000000001',
      'Quasar',
      true,
      array[]::uuid[]
    ) result
    where result.article_id = '91000000-0000-4000-8000-000000000001'
  ) then
    raise exception 'Knowledge full-text search missed an article title match';
  end if;
  if exists (
    select 1
    from public.search_knowledge_article_ids(
      '10000000-0000-4000-8000-000000000001',
      'Wolkenfeder',
      false,
      array[]::uuid[]
    ) result
    where result.article_id = '91000000-0000-4000-8000-000000000001'
  ) then
    raise exception 'External knowledge search exposed an internal revision';
  end if;
  if not exists (
    select 1
    from public.search_knowledge_article_ids(
      '10000000-0000-4000-8000-000000000001',
      'Lichtsignal',
      false,
      array['93000000-0000-4000-8000-000000000001'::uuid]
    ) result
    where result.article_id = '91000000-0000-4000-8000-000000000002'
  ) then
    raise exception 'External knowledge search did not find a published revision';
  end if;
  if not exists (
    select 1
    from public.search_knowledge_article_ids(
      '10000000-0000-4000-8000-000000000001',
      'Netzwerkanleitung',
      false,
      array['93000000-0000-4000-8000-000000000001'::uuid]
    ) result
    where result.article_id = '91000000-0000-4000-8000-000000000002'
  ) then
    raise exception 'External knowledge search missed a published revision title';
  end if;
  if exists (
    select 1
    from public.search_knowledge_article_ids(
      '10000000-0000-4000-8000-000000000001',
      'Netzwerkanleitung',
      false,
      array[]::uuid[]
    ) result
    where result.article_id = '91000000-0000-4000-8000-000000000002'
  ) then
    raise exception 'External knowledge search ignored the customer organisation scope';
  end if;
  if exists (
    select 1
    from public.search_knowledge_article_ids(
      '10000000-0000-4000-8000-000000000001',
      'Titelkennzeichnung',
      false,
      array['93000000-0000-4000-8000-000000000002'::uuid]
    ) result
    where result.article_id = '91000000-0000-4000-8000-000000000004'
  ) then
    raise exception 'External knowledge search exposed an inactive customer organisation';
  end if;
  if exists (
    select 1
    from public.search_knowledge_article_ids(
      '10000000-0000-4000-8000-000000000001',
      'Wolkenfeder',
      true,
      array[]::uuid[]
    ) result
    where result.article_id = '92000000-0000-4000-8000-000000000003'
  ) then
    raise exception 'Knowledge full-text search crossed a tenant boundary';
  end if;
end;
$$;
rollback;
begin;
insert into public.experience_follow_ups (
  id, tenant_id, owner_id, title, priority
) values (
  '94000000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  'Kometenfeder',
  'normal'
);
insert into public.role_permissions (role_id, permission_code)
select distinct assignment.role_id, 'knowledge.read'
from public.user_role_assignments assignment
where assignment.tenant_id = '10000000-0000-4000-8000-000000000001'
  and assignment.user_id = '00000000-0000-4000-8000-000000000002'
on conflict do nothing;
update public.tenant_feature_flags
set enabled = true, pilot_ends_at = null
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key in ('knowledge.base', 'experience.workspace');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
do $$
begin
  if not has_function_privilege(
    'authenticated',
    'public.search_global_workspace(uuid, text, integer)',
    'execute'
  ) then
    raise exception 'Authenticated users may not execute the global search RPC';
  end if;
  if not exists (
    select 1
    from public.search_global_workspace(
      '10000000-0000-4000-8000-000000000001',
      'Wolkenfeder',
      40
    ) result
    where result.result_type = 'knowledge'
      and result.entity_id = '91000000-0000-4000-8000-000000000001'
  ) then
    raise exception 'Global search missed an accessible full-text knowledge match';
  end if;
  if exists (
    select 1
    from public.search_global_workspace(
      '10000000-0000-4000-8000-000000000001',
      'Wolkenfeder',
      40
    ) result
    where result.entity_id = '92000000-0000-4000-8000-000000000003'
  ) then
    raise exception 'Global search crossed a tenant boundary';
  end if;
  if not exists (
    select 1
    from public.search_global_workspace(
      '10000000-0000-4000-8000-000000000001',
      'Kometenfeder',
      40
    ) result
    where result.result_type = 'follow_up'
      and result.entity_id = '94000000-0000-4000-8000-000000000001'
  ) then
    raise exception 'Global search missed an accessible own follow-up';
  end if;
end;
$$;
reset role;
update public.tenant_feature_flags
set enabled = false
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key = 'knowledge.base';
update public.tenant_feature_flags
set enabled = true, pilot_ends_at = timezone('utc', now()) - interval '1 hour'
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key = 'experience.workspace';
set local role authenticated;
do $$
begin
  if exists (
    select 1
    from public.search_global_workspace(
      '10000000-0000-4000-8000-000000000001',
      'Wolkenfeder',
      40
    ) result
    where result.result_type = 'knowledge'
  ) then
    raise exception 'Global search exposed knowledge while the feature was disabled';
  end if;
  if exists (
    select 1
    from public.search_global_workspace(
      '10000000-0000-4000-8000-000000000001',
      'Kometenfeder',
      40
    ) result
    where result.result_type = 'follow_up'
  ) then
    raise exception 'Global search exposed follow-ups while the feature pilot expired';
  end if;
end;
$$;
rollback;

-- Reine Anfragende dürfen weder persönliche Wiedervorlagen noch passende
-- globale Suchtreffer erhalten oder erzeugen. Die Sperre wird über die neue
-- gemeinsame Ticketarbeitsprüfung direkt unter authentifiziertem RLS geprüft.
begin;
insert into public.experience_follow_ups (
  id, tenant_id, owner_id, title, priority
) values (
  '95000000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001',
  'Nur Agent:innen dürfen dies sehen',
  'normal'
);
update public.tenant_feature_flags
set enabled = true, pilot_ends_at = null
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key = 'experience.workspace';
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', true);
do $$
begin
  if public.can_work_tickets_in_tenant('10000000-0000-4000-8000-000000000001') then
    raise exception 'Requester unexpectedly passed the ticket-work authorization check';
  end if;
  if exists (
    select 1
    from public.experience_follow_ups follow_up
    where follow_up.id = '95000000-0000-4000-8000-000000000001'
  ) then
    raise exception 'Requester could read an own follow-up without ticket work permission';
  end if;
  if exists (
    select 1
    from public.search_global_workspace(
      '10000000-0000-4000-8000-000000000001',
      'Agent:innen',
      40
    ) result
    where result.result_type = 'follow_up'
  ) then
    raise exception 'Requester global search exposed a follow-up without ticket work permission';
  end if;
  update public.experience_follow_ups
  set resolved_at = timezone('utc', now()),
      resolved_by = '00000000-0000-4000-8000-000000000001'
  where id = '95000000-0000-4000-8000-000000000001';
  begin
    insert into public.experience_follow_ups (
      tenant_id, owner_id, title, priority
    ) values (
      '10000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000001',
      'Unzulässige Wiedervorlage',
      'normal'
    );
    raise exception 'Requester could create a follow-up without ticket work permission';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
reset role;
do $$
begin
  if exists (
    select 1
    from public.experience_follow_ups follow_up
    where follow_up.id = '95000000-0000-4000-8000-000000000001'
      and follow_up.resolved_at is not null
  ) then
    raise exception 'Requester could resolve an own follow-up without ticket work permission';
  end if;
end;
$$;
rollback;

-- Ticketbearbeitende behalten ihren persönlichen Wiedervorlagenzugriff, dürfen
-- jedoch weder in einen fremden Mandanten schreiben noch fremde Daten berühren.
begin;
insert into public.experience_follow_ups (
  id, tenant_id, owner_id, title, priority
) values (
  '95000000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  'Agenten-Wiedervorlage',
  'normal'
);
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
do $$
begin
  if not public.can_work_tickets_in_tenant('10000000-0000-4000-8000-000000000001') then
    raise exception 'Ticket agent did not pass the ticket-work authorization check';
  end if;
  if not exists (
    select 1
    from public.experience_follow_ups follow_up
    where follow_up.id = '95000000-0000-4000-8000-000000000002'
  ) then
    raise exception 'Ticket agent could not read an own follow-up';
  end if;
  insert into public.experience_follow_ups (
    id, tenant_id, owner_id, title, priority
  ) values (
    '95000000-0000-4000-8000-000000000003',
    '10000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    'Agenten-Wiedervorlage neu',
    'normal'
  );
  update public.experience_follow_ups
  set resolved_at = timezone('utc', now()),
      resolved_by = '00000000-0000-4000-8000-000000000002'
  where id = '95000000-0000-4000-8000-000000000002';
  begin
    insert into public.experience_follow_ups (
      tenant_id, owner_id, title, priority
    ) values (
      '20000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000002',
      'Fremdmandanten-Wiedervorlage',
      'normal'
    );
    raise exception 'Ticket agent could create a follow-up in a foreign tenant';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
reset role;
do $$
begin
  if not exists (
    select 1
    from public.experience_follow_ups follow_up
    where follow_up.id = '95000000-0000-4000-8000-000000000002'
      and follow_up.resolved_at is not null
      and follow_up.resolved_by = '00000000-0000-4000-8000-000000000002'
  ) then
    raise exception 'Ticket agent could not resolve an own follow-up';
  end if;
  if not exists (
    select 1
    from public.experience_follow_ups follow_up
    where follow_up.id = '95000000-0000-4000-8000-000000000003'
  ) then
    raise exception 'Ticket agent could not create an own follow-up';
  end if;
end;
$$;
rollback;

-- Migration 0101: der serverseitige Präferenz-Upsert muss beide CHECK-Hilfen
-- ausführen können; Browserrollen erhalten daraus keine neuen Rechte.
begin;
set local role service_role;
insert into public.push_preferences (
  tenant_id, user_id, enabled_categories, category_modes, global_enabled,
  summary_hour, quiet_hours_enabled, quiet_start, quiet_end, timezone
) values (
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  array['assigned']::text[],
  jsonb_build_object('assigned', 'immediate', 'contract_deadline', 'off'),
  false, 9, false, 22, 7, 'Europe/Zurich'
)
on conflict (tenant_id, user_id) do update
  set enabled_categories = excluded.enabled_categories,
      category_modes = excluded.category_modes,
      global_enabled = excluded.global_enabled,
      summary_hour = excluded.summary_hour;
do $$
begin
  if not exists (
    select 1
    from public.push_preferences preference
    where preference.tenant_id = '10000000-0000-4000-8000-000000000001'
      and preference.user_id = '00000000-0000-4000-8000-000000000002'
      and preference.global_enabled = false
      and preference.category_modes ->> 'contract_deadline' = 'off'
      and preference.summary_hour = 9
  ) then
    raise exception 'Service role could not persist personal push modes';
  end if;
end;
$$;
rollback;

-- Migration 0102: Ein Teamticket bleibt für Abteilungsagenten ohne
-- Mitgliedschaft unsichtbar, auch wenn es ihnen noch persönlich zugewiesen ist.
-- Beim Wechsel der Teamabteilung erzwingt die Datenbank die passenden
-- Abteilungsmitgliedschaften aller bestehenden Teammitglieder.
begin;
insert into public.teams (id, tenant_id, department_id, name, active)
values (
  '98000000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000001',
  '11000000-0000-4000-8000-000000000001',
  'System Engineering',
  true
);
insert into public.tickets (
  id, tenant_id, department_id, assigned_team_id, assigned_agent_id,
  ticket_number, subject, description, status_id, priority_id, requester_id
) values (
  '98000000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000001',
  '11000000-0000-4000-8000-000000000001',
  '98000000-0000-4000-8000-000000000001',
  null,
  'ICT-2026-TEAM-001',
  'Teamtest',
  'Darf nur dem zuständigen Team angezeigt werden.',
  '13000000-0000-4000-8000-000000000001',
  '14000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001'
);
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
do $$
begin
  if public.can_read_ticket('98000000-0000-4000-8000-000000000002') then
    raise exception 'Agent without team membership could read a personally assigned team ticket';
  end if;
end;
$$;
do $$
begin
  perform public.create_ticket_department_question(
    '10000000-0000-4000-8000-000000000001',
    '98000000-0000-4000-8000-000000000002',
    'Teamgrenze prüfen'
  );
  raise exception 'Agent outside a team could create a department question for a team ticket';
exception when insufficient_privilege then
  null;
end;
$$;
reset role;
insert into public.team_memberships (team_id, user_id, tenant_id)
values (
  '98000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000001'
);
update public.tickets
set assigned_agent_id = '00000000-0000-4000-8000-000000000002'
where id = '98000000-0000-4000-8000-000000000002';
insert into public.teams (id, tenant_id, department_id, name, active)
values (
  '98000000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000001',
  '11000000-0000-4000-8000-000000000001',
  'Support',
  true
);
insert into public.team_memberships (team_id, user_id, tenant_id)
values (
  '98000000-0000-4000-8000-000000000003',
  '00000000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000001'
);
do $$
begin
  begin
    update public.teams
    set department_id = '12000000-0000-4000-8000-000000000002'
    where id = '98000000-0000-4000-8000-000000000003';
    raise exception 'Team changed department without matching member department membership';
  exception when foreign_key_violation then
    null;
  end;
end;
$$;
insert into public.department_memberships (department_id, tenant_id, user_id, status)
values (
  '12000000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  'active'
) on conflict (department_id, user_id) do update set status = 'active';
update public.teams
set department_id = '12000000-0000-4000-8000-000000000002'
where id = '98000000-0000-4000-8000-000000000003';
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
do $$
begin
  if not public.can_read_ticket('98000000-0000-4000-8000-000000000002') then
    raise exception 'Agent with matching team membership could not read the team ticket';
  end if;
end;
$$;
reset role;

-- Migration 0103: Ticketmetadaten dürfen nicht an aktive Watcher ausserhalb
-- des zugewiesenen Teams gelangen. Auch bereits eingereihte Alt-Einträge
-- werden vor einer Push-Zustellung neutral ausgesondert.
do $$
begin
  if public.ticket_notification_recipient_authorized(
    '10000000-0000-4000-8000-000000000001',
    '98000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000003'
  ) then
    raise exception 'Watcher outside the assigned team was notification-authorized';
  end if;
  if not public.ticket_notification_recipient_authorized(
    '10000000-0000-4000-8000-000000000001',
    '98000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000002'
  ) then
    raise exception 'Matching team member was not notification-authorized';
  end if;
end;
$$;
select public.push_insert_ticket_notification(
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000003',
  '98000000-0000-4000-8000-000000000002',
  'ticket.escalation_opened',
  jsonb_build_object('regression', 'outside-team-helper'),
  '00000000-0000-4000-8000-000000000001'
);
do $$
begin
  if exists (
    select 1 from public.ticket_notifications
    where ticket_id = '98000000-0000-4000-8000-000000000002'
      and user_id = '00000000-0000-4000-8000-000000000003'
      and payload ->> 'regression' = 'outside-team-helper'
  ) then
    raise exception 'Notification helper persisted metadata for an outside-team watcher';
  end if;
end;
$$;
alter table public.ticket_notifications
  disable trigger ticket_notifications_authorize_recipient_trigger;
insert into public.ticket_notifications (tenant_id, user_id, ticket_id, kind, payload)
values (
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000003',
  '98000000-0000-4000-8000-000000000002',
  'ticket.escalation_opened',
  jsonb_build_object('regression', 'outside-team-queued')
);
alter table public.ticket_notifications
  enable trigger ticket_notifications_authorize_recipient_trigger;
insert into public.push_outbox (tenant_id, user_id, notification_id)
select tenant_id, user_id, id
from public.ticket_notifications
where ticket_id = '98000000-0000-4000-8000-000000000002'
  and user_id = '00000000-0000-4000-8000-000000000003'
  and payload ->> 'regression' = 'outside-team-queued'
on conflict (notification_id) do nothing;
select public.push_skip_unauthorized_ticket_outbox();
do $$
begin
  if not exists (
    select 1
    from public.push_outbox outbox
    join public.ticket_notifications notification on notification.id = outbox.notification_id
    where notification.payload ->> 'regression' = 'outside-team-queued'
      and outbox.status = 'skipped'
      and outbox.last_error = 'recipient_not_authorized'
  ) then
    raise exception 'Queued outside-team push was not skipped before delivery';
  end if;
end;
$$;

-- Team replacement is a delta. Only departing members lose their open
-- assignments; retained members and every closed-ticket assignment are kept.
-- Department membership loss must remove matching team memberships on both a
-- status withdrawal and a DELETE, again without changing historical tickets.
insert into public.department_memberships (department_id, tenant_id, user_id, status)
values (
  '11000000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000003',
  'active'
) on conflict (department_id, user_id) do update set status = 'active';
insert into public.team_memberships (team_id, user_id, tenant_id)
values (
  '98000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000001'
);
insert into public.tickets (
  id, tenant_id, department_id, assigned_team_id, assigned_agent_id,
  ticket_number, subject, description, status_id, priority_id, requester_id, closed_at
) values
(
  '98000000-0000-4000-8000-000000000004',
  '10000000-0000-4000-8000-000000000001',
  '11000000-0000-4000-8000-000000000001',
  '98000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000003',
  'ICT-2026-TEAM-002',
  'Delta beibehalten',
  'Die beibehaltene Mitgliedschaft darf nicht kurz entfernt werden.',
  '13000000-0000-4000-8000-000000000001',
  '14000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001',
  null
),
(
  '98000000-0000-4000-8000-000000000005',
  '10000000-0000-4000-8000-000000000001',
  '11000000-0000-4000-8000-000000000001',
  '98000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  'ICT-2026-TEAM-003',
  'Geschlossene Historie A',
  'Eine entfernte Mitgliedschaft darf die historische Zuweisung nicht löschen.',
  '13000000-0000-4000-8000-000000000001',
  '14000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001',
  timezone('utc', now())
),
(
  '98000000-0000-4000-8000-000000000006',
  '10000000-0000-4000-8000-000000000001',
  '11000000-0000-4000-8000-000000000001',
  '98000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000003',
  'ICT-2026-TEAM-004',
  'Geschlossene Historie B',
  'Auch ein Departmententzug darf diese historische Zuweisung nicht löschen.',
  '13000000-0000-4000-8000-000000000001',
  '14000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001',
  timezone('utc', now())
);
do $$
begin
  if public.replace_team_memberships(
    '10000000-0000-4000-8000-000000000001',
    '98000000-0000-4000-8000-000000000001',
    array['00000000-0000-4000-8000-000000000003']::uuid[]
  ) <> 'updated' then
    raise exception 'Atomic team-member replacement did not report success';
  end if;
  if exists (
    select 1 from public.team_memberships
    where team_id = '98000000-0000-4000-8000-000000000001'
      and user_id = '00000000-0000-4000-8000-000000000002'
  ) or not exists (
    select 1 from public.team_memberships
    where team_id = '98000000-0000-4000-8000-000000000001'
      and user_id = '00000000-0000-4000-8000-000000000003'
  ) or exists (
    select 1 from public.tickets
    where id = '98000000-0000-4000-8000-000000000002'
      and assigned_agent_id is not null
  ) then
    raise exception 'Team replacement did not remove only the departing open assignment';
  end if;
  if not exists (
    select 1 from public.tickets
    where id = '98000000-0000-4000-8000-000000000004'
      and assigned_agent_id = '00000000-0000-4000-8000-000000000003'
  ) or not exists (
    select 1 from public.tickets
    where id = '98000000-0000-4000-8000-000000000005'
      and assigned_agent_id = '00000000-0000-4000-8000-000000000002'
  ) then
    raise exception 'Team replacement changed a retained or closed-ticket assignment';
  end if;
end;
$$;

update public.tickets
set assigned_agent_id = '00000000-0000-4000-8000-000000000003'
where id = '98000000-0000-4000-8000-000000000004';
update public.department_memberships
set status = 'suspended'
where department_id = '11000000-0000-4000-8000-000000000001'
  and user_id = '00000000-0000-4000-8000-000000000003';
do $$
begin
  if exists (
    select 1 from public.team_memberships
    where team_id = '98000000-0000-4000-8000-000000000001'
      and user_id = '00000000-0000-4000-8000-000000000003'
  ) or exists (
    select 1 from public.tickets
    where id = '98000000-0000-4000-8000-000000000004'
      and assigned_agent_id is not null
  ) then
    raise exception 'Department status loss retained a team membership or open assignment';
  end if;
  if not exists (
    select 1 from public.tickets
    where id = '98000000-0000-4000-8000-000000000006'
      and assigned_agent_id = '00000000-0000-4000-8000-000000000003'
  ) then
    raise exception 'Department status loss altered a closed ticket assignment';
  end if;
end;
$$;

update public.department_memberships
set status = 'active'
where department_id = '11000000-0000-4000-8000-000000000001'
  and user_id = '00000000-0000-4000-8000-000000000003';
insert into public.team_memberships (team_id, user_id, tenant_id)
values (
  '98000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000001'
);
update public.tickets
set assigned_agent_id = '00000000-0000-4000-8000-000000000003'
where id = '98000000-0000-4000-8000-000000000004';
delete from public.department_memberships
where department_id = '11000000-0000-4000-8000-000000000001'
  and user_id = '00000000-0000-4000-8000-000000000003';
do $$
begin
  if exists (
    select 1 from public.team_memberships
    where team_id = '98000000-0000-4000-8000-000000000001'
      and user_id = '00000000-0000-4000-8000-000000000003'
  ) or exists (
    select 1 from public.tickets
    where id = '98000000-0000-4000-8000-000000000004'
      and assigned_agent_id is not null
  ) or not exists (
    select 1 from public.tickets
    where id = '98000000-0000-4000-8000-000000000006'
      and assigned_agent_id = '00000000-0000-4000-8000-000000000003'
  ) then
    raise exception 'Department membership DELETE did not preserve the required integrity boundary';
  end if;
end;
$$;

-- Archiving uses one locked check/update, permits closed history to remain and
-- prevents a ticket from becoming open again after the team is archived.
insert into public.team_memberships (team_id, user_id, tenant_id)
values (
  '98000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000001'
);
update public.tickets
set assigned_agent_id = '00000000-0000-4000-8000-000000000002'
where id = '98000000-0000-4000-8000-000000000002';
do $$
begin
  begin
    update public.teams
    set active = false
    where id = '98000000-0000-4000-8000-000000000001';
    raise exception 'Direct team archive accepted an open team ticket';
  exception when check_violation then
    null;
  end;
  if public.archive_team_if_no_open_tickets(
    '10000000-0000-4000-8000-000000000001',
    '98000000-0000-4000-8000-000000000001'
  ) <> 'team_has_open_tickets' then
    raise exception 'Atomic team archive did not reject open team tickets';
  end if;
end;
$$;
update public.tickets
set closed_at = timezone('utc', now())
where assigned_team_id = '98000000-0000-4000-8000-000000000001'
  and closed_at is null;
do $$
begin
  if public.archive_team_if_no_open_tickets(
    '10000000-0000-4000-8000-000000000001',
    '98000000-0000-4000-8000-000000000001'
  ) <> 'archived' then
    raise exception 'Atomic team archive did not archive a team with only closed tickets';
  end if;
  if not exists (
    select 1 from public.tickets
    where id = '98000000-0000-4000-8000-000000000002'
      and assigned_agent_id = '00000000-0000-4000-8000-000000000002'
  ) or not exists (
    select 1 from public.tickets
    where id = '98000000-0000-4000-8000-000000000005'
      and assigned_agent_id = '00000000-0000-4000-8000-000000000002'
  ) then
    raise exception 'Team archive altered a closed ticket assignment';
  end if;
  begin
    update public.tickets
    set closed_at = null
    where id = '98000000-0000-4000-8000-000000000002';
    raise exception 'Archived team ticket could be reopened';
  exception when check_violation then
    null;
  end;
  if has_function_privilege(
    'authenticated',
    'public.replace_team_memberships(uuid, uuid, uuid[])',
    'execute'
  ) or has_function_privilege(
    'authenticated',
    'public.archive_team_if_no_open_tickets(uuid, uuid)',
    'execute'
  ) or not has_function_privilege(
    'service_role',
    'public.replace_team_memberships(uuid, uuid, uuid[])',
    'execute'
  ) or not has_function_privilege(
    'service_role',
    'public.archive_team_if_no_open_tickets(uuid, uuid)',
    'execute'
  ) then
    raise exception 'Team mutation RPC privileges are not service-role-only';
  end if;
end;
$$;
rollback;

-- Migration 0105 must find active root and direct-child taxonomy assignments
-- for internal readers, while external search never learns taxonomy names.
begin;
insert into public.tenants (id, slug, name) values
  ('f1050000-0000-4000-8000-000000000001', 'knowledge-search-a', 'Wissenssuche A'),
  ('f1050000-0000-4000-8000-000000000002', 'knowledge-search-b', 'Wissenssuche B');

insert into public.knowledge_collections (id, tenant_id, name, slug, parent_id, active) values
  ('f1050000-0000-4000-8000-000000000010', 'f1050000-0000-4000-8000-000000000001', 'Hardware', 'hardware', null, true),
  ('f1050000-0000-4000-8000-000000000011', 'f1050000-0000-4000-8000-000000000001', 'Drucker', 'hardware-drucker', 'f1050000-0000-4000-8000-000000000010', true),
  ('f1050000-0000-4000-8000-000000000012', 'f1050000-0000-4000-8000-000000000001', 'Veraltet', 'hardware-veraltet', 'f1050000-0000-4000-8000-000000000010', false),
  ('f1050000-0000-4000-8000-000000000013', 'f1050000-0000-4000-8000-000000000001', 'Verborgene Kategorie', 'verborgene-kategorie', null, false),
  ('f1050000-0000-4000-8000-000000000014', 'f1050000-0000-4000-8000-000000000001', 'Verschwunden', 'verborgene-unterkategorie', 'f1050000-0000-4000-8000-000000000013', true),
  ('f1050000-0000-4000-8000-000000000015', 'f1050000-0000-4000-8000-000000000001', 'Zwischenebene', 'hardware-zwischenebene', 'f1050000-0000-4000-8000-000000000010', true),
  ('f1050000-0000-4000-8000-000000000016', 'f1050000-0000-4000-8000-000000000001', 'Kundensegment', 'kundensegment', null, true),
  ('f1050000-0000-4000-8000-000000000018', 'f1050000-0000-4000-8000-000000000001', 'Kundenanleitung', 'kundensegment-anleitung', 'f1050000-0000-4000-8000-000000000016', true),
  ('f1050000-0000-4000-8000-000000000020', 'f1050000-0000-4000-8000-000000000002', 'Hardware', 'hardware', null, true);

-- The production trigger forbids a third level. A controlled malformed row
-- proves the search nevertheless fails closed if historical corruption exists.
set local session_replication_role = replica;
insert into public.knowledge_collections (id, tenant_id, name, slug, parent_id, active)
values ('f1050000-0000-4000-8000-000000000017', 'f1050000-0000-4000-8000-000000000001', 'Tiefe Kategorie', 'hardware-tiefe-kategorie', 'f1050000-0000-4000-8000-000000000015', true);
set local session_replication_role = origin;

insert into public.knowledge_articles (
  id, tenant_id, title, slug, visibility, status, current_revision, published_revision
) values
  ('f1050000-0000-4000-8000-000000000101', 'f1050000-0000-4000-8000-000000000001', 'Interner Leitfaden für Geräte', 'internes-geraet', 'internal', 'published', 1, 1),
  ('f1050000-0000-4000-8000-000000000102', 'f1050000-0000-4000-8000-000000000001', 'Interner Leitfaden für Wartung', 'interne-wartung', 'internal', 'published', 1, 1),
  ('f1050000-0000-4000-8000-000000000103', 'f1050000-0000-4000-8000-000000000001', 'Interner Leitfaden für Altbestand', 'interner-altbestand', 'internal', 'published', 1, 1),
  ('f1050000-0000-4000-8000-000000000104', 'f1050000-0000-4000-8000-000000000001', 'Interner Leitfaden für geschützte Abläufe', 'interner-geschuetzt', 'internal', 'published', 1, 1),
  ('f1050000-0000-4000-8000-000000000105', 'f1050000-0000-4000-8000-000000000001', 'Interner Leitfaden für Sonderfälle', 'interner-sonderfall', 'internal', 'published', 1, 1),
  ('f1050000-0000-4000-8000-000000000106', 'f1050000-0000-4000-8000-000000000001', 'Externer Leitfaden für Kundschaft', 'externer-leitfaden', 'external', 'published', 1, 1),
  ('f1050000-0000-4000-8000-000000000201', 'f1050000-0000-4000-8000-000000000002', 'Fremder Leitfaden', 'fremder-leitfaden', 'internal', 'published', 1, 1);

insert into public.knowledge_article_revisions (article_id, revision, body, summary) values
  ('f1050000-0000-4000-8000-000000000101', 1, 'Ein allgemeiner Ablauf ohne Taxonomiebegriff.', null),
  ('f1050000-0000-4000-8000-000000000102', 1, 'Ein weiterer allgemeiner Ablauf ohne Taxonomiebegriff.', null),
  ('f1050000-0000-4000-8000-000000000103', 1, 'Ein neutraler Artikelinhalt ohne Taxonomiebegriff.', null),
  ('f1050000-0000-4000-8000-000000000104', 1, 'Ein neutraler geschützter Ablauf ohne Taxonomiebegriff.', null),
  ('f1050000-0000-4000-8000-000000000105', 1, 'Ein neutraler Sonderablauf ohne Taxonomiebegriff.', null),
  ('f1050000-0000-4000-8000-000000000106', 1, 'Ein veröffentlichter Artikel ohne Taxonomiebegriff.', null),
  ('f1050000-0000-4000-8000-000000000201', 1, 'Ein fremder Artikel ohne Taxonomiebegriff.', null);

insert into public.knowledge_article_collections (tenant_id, article_id, collection_id) values
  ('f1050000-0000-4000-8000-000000000001', 'f1050000-0000-4000-8000-000000000101', 'f1050000-0000-4000-8000-000000000010'),
  ('f1050000-0000-4000-8000-000000000001', 'f1050000-0000-4000-8000-000000000102', 'f1050000-0000-4000-8000-000000000011'),
  ('f1050000-0000-4000-8000-000000000001', 'f1050000-0000-4000-8000-000000000103', 'f1050000-0000-4000-8000-000000000012'),
  ('f1050000-0000-4000-8000-000000000001', 'f1050000-0000-4000-8000-000000000104', 'f1050000-0000-4000-8000-000000000014'),
  ('f1050000-0000-4000-8000-000000000001', 'f1050000-0000-4000-8000-000000000105', 'f1050000-0000-4000-8000-000000000017'),
  ('f1050000-0000-4000-8000-000000000001', 'f1050000-0000-4000-8000-000000000106', 'f1050000-0000-4000-8000-000000000018'),
  ('f1050000-0000-4000-8000-000000000002', 'f1050000-0000-4000-8000-000000000201', 'f1050000-0000-4000-8000-000000000020');

do $$
begin
  if not exists (
    select 1 from public.search_knowledge_article_ids(
      'f1050000-0000-4000-8000-000000000001', 'Hardware', true, array[]::uuid[]
    ) where article_id = 'f1050000-0000-4000-8000-000000000101'
  ) or not exists (
    select 1 from public.search_knowledge_article_ids(
      'f1050000-0000-4000-8000-000000000001', 'Hardware', true, array[]::uuid[]
    ) where article_id = 'f1050000-0000-4000-8000-000000000102'
  ) or exists (
    select 1 from public.search_knowledge_article_ids(
      'f1050000-0000-4000-8000-000000000001', 'Hardware', true, array[]::uuid[]
    ) where article_id = 'f1050000-0000-4000-8000-000000000201'
  ) then
    raise exception 'Knowledge taxonomy root search did not retain direct-child and tenant fences';
  end if;

  if not exists (
    select 1 from public.search_knowledge_article_ids(
      'f1050000-0000-4000-8000-000000000001', 'Drucker', true, array[]::uuid[]
    ) where article_id = 'f1050000-0000-4000-8000-000000000102'
  ) or exists (
    select 1 from public.search_knowledge_article_ids(
      'f1050000-0000-4000-8000-000000000001', 'Drucker', true, array[]::uuid[]
    ) where article_id = 'f1050000-0000-4000-8000-000000000101'
  ) then
    raise exception 'Knowledge taxonomy subcategory search was not exact';
  end if;

  if exists (
    select 1 from public.search_knowledge_article_ids(
      'f1050000-0000-4000-8000-000000000001', 'Veraltet', true, array[]::uuid[]
    )
  ) or exists (
    select 1 from public.search_knowledge_article_ids(
      'f1050000-0000-4000-8000-000000000001', 'Verschwunden', true, array[]::uuid[]
    )
  ) or exists (
    select 1 from public.search_knowledge_article_ids(
      'f1050000-0000-4000-8000-000000000001', 'Tiefe Kategorie', true, array[]::uuid[]
    )
  ) then
    raise exception 'Knowledge taxonomy search accepted an inactive or incomplete hierarchy';
  end if;

  if not exists (
    select 1 from public.search_knowledge_article_ids(
      'f1050000-0000-4000-8000-000000000001', 'Kundensegment', true, array[]::uuid[]
    ) where article_id = 'f1050000-0000-4000-8000-000000000106'
  ) or exists (
    select 1 from public.search_knowledge_article_ids(
      'f1050000-0000-4000-8000-000000000001', 'Kundensegment', false, array[]::uuid[]
    )
  ) or exists (
    select 1 from public.search_knowledge_article_ids(
      'f1050000-0000-4000-8000-000000000001', 'Kundenanleitung', false, array[]::uuid[]
    )
  ) then
    raise exception 'Knowledge taxonomy leaked into an external search scope';
  end if;
end;
$$;

-- Der Systemstatus bleibt mandantengefencet, zeichnet Zustandswechsel atomar
-- auf und ist ohne eine explizite Seitenfreigabe nie öffentlich.
insert into public.tenants (id, slug, name) values
  ('f1060000-0000-4000-8000-000000000001', 'service-status-a', 'Service Status A'),
  ('f1060000-0000-4000-8000-000000000002', 'service-status-b', 'Service Status B');
insert into public.services (
  id, tenant_id, name, status, status_public
) values
  (
    'f1060000-0000-4000-8000-000000000010',
    'f1060000-0000-4000-8000-000000000001',
    'Öffentlicher Dienst A',
    'operational',
    true
  ),
  (
    'f1060000-0000-4000-8000-000000000020',
    'f1060000-0000-4000-8000-000000000002',
    'Fremder Dienst B',
    'major_outage',
    true
  );

update public.services
   set status = 'partial_outage'
 where id = 'f1060000-0000-4000-8000-000000000010';

insert into public.service_status_pages (
  tenant_id, title, public_enabled
) values (
  'f1060000-0000-4000-8000-000000000001',
  'Öffentlicher Systemstatus',
  true
);

update public.service_status_events
   set changed_at = timezone('utc', now()) - interval '120 days'
 where tenant_id = 'f1060000-0000-4000-8000-000000000001'
   and service_id = 'f1060000-0000-4000-8000-000000000010'
   and status = 'operational';
update public.service_status_events
   set changed_at = timezone('utc', now()) - interval '1 day'
 where tenant_id = 'f1060000-0000-4000-8000-000000000001'
   and service_id = 'f1060000-0000-4000-8000-000000000010'
   and status = 'partial_outage';

do $$
begin
  if (select count(*) from public.service_status_events
      where tenant_id = 'f1060000-0000-4000-8000-000000000001'
        and service_id = 'f1060000-0000-4000-8000-000000000010') <> 2 then
    raise exception 'Service status history did not record creation and transition';
  end if;
  if not exists (
    select 1 from public.service_status_events
    where tenant_id = 'f1060000-0000-4000-8000-000000000001'
      and service_id = 'f1060000-0000-4000-8000-000000000010'
      and status = 'partial_outage'
  ) then
    raise exception 'Service status history lost the explicit current transition';
  end if;
  if not exists (
    select 1
    from public.service_status_history_baselines(
      'f1060000-0000-4000-8000-000000000001',
      array['f1060000-0000-4000-8000-000000000010']::uuid[],
      timezone('utc', now()) - interval '89 days'
    ) as baseline
    where baseline.service_id = 'f1060000-0000-4000-8000-000000000010'
      and baseline.status = 'operational'
  ) then
    raise exception 'Service status history baseline did not preserve the pre-window state';
  end if;
  if not exists (
    select 1 from public.service_status_pages
    where tenant_id = 'f1060000-0000-4000-8000-000000000001'
      and public_enabled
      and public_id is not null
  ) then
    raise exception 'Explicit public status page was not persisted';
  end if;
  if not (
    select relrowsecurity and relforcerowsecurity
    from pg_class
    where oid = 'public.service_status_events'::regclass
  ) or not (
    select relrowsecurity and relforcerowsecurity
    from pg_class
    where oid = 'public.service_status_pages'::regclass
  ) then
    raise exception 'Service status tables must enable and force RLS';
  end if;
  if has_table_privilege('anon', 'public.service_status_events', 'select')
    or has_table_privilege('authenticated', 'public.service_status_events', 'select')
    or has_table_privilege('anon', 'public.service_status_pages', 'select')
    or has_table_privilege('authenticated', 'public.service_status_pages', 'select') then
    raise exception 'Browser roles retained direct access to service status data';
  end if;
  begin
    insert into public.service_status_events (
      tenant_id, service_id, status
    ) values (
      'f1060000-0000-4000-8000-000000000001',
      'f1060000-0000-4000-8000-000000000020',
      'operational'
    );
    raise exception 'A cross-tenant service status event was accepted';
  exception when foreign_key_violation then
    null;
  end;
  begin
    update public.services
       set status = 'invented_status'
     where id = 'f1060000-0000-4000-8000-000000000010';
    raise exception 'An invalid service status was accepted';
  exception when check_violation then
    null;
  end;
end;
$$;

-- Wartungsfenster bleiben mandantengefencet, haben keine Browserpolicies und
-- verknüpfen Services ausschliesslich über zusammengesetzte Tenant-FKs.
insert into public.service_status_maintenances (
  id, tenant_id, title, description, starts_at, ends_at, state, public_enabled
) values (
  'f1060000-0000-4000-8000-000000000030',
  'f1060000-0000-4000-8000-000000000001',
  'Geplante Wartung',
  'Kurzzeitige Wartung am öffentlichen Dienst.',
  timezone('utc', now()) + interval '1 hour',
  timezone('utc', now()) + interval '2 hours',
  'scheduled',
  true
);
insert into public.service_status_maintenance_services (
  tenant_id, maintenance_id, service_id
) values (
  'f1060000-0000-4000-8000-000000000001',
  'f1060000-0000-4000-8000-000000000030',
  'f1060000-0000-4000-8000-000000000010'
);

do $$
begin
  if not (
    select relrowsecurity and relforcerowsecurity
    from pg_class
    where oid = 'public.service_status_maintenances'::regclass
  ) or not (
    select relrowsecurity and relforcerowsecurity
    from pg_class
    where oid = 'public.service_status_maintenance_services'::regclass
  ) then
    raise exception 'Maintenance tables must enable and force RLS';
  end if;
  if has_table_privilege('anon', 'public.service_status_maintenances', 'select')
    or has_table_privilege('authenticated', 'public.service_status_maintenances', 'select')
    or has_table_privilege('anon', 'public.service_status_maintenance_services', 'select')
    or has_table_privilege('authenticated', 'public.service_status_maintenance_services', 'select') then
    raise exception 'Browser roles retained direct access to maintenance data';
  end if;
  if not has_table_privilege('service_role', 'public.service_status_maintenances', 'select')
    or has_table_privilege('service_role', 'public.service_status_maintenances', 'insert')
    or has_table_privilege('service_role', 'public.service_status_maintenances', 'update')
    or has_table_privilege('service_role', 'public.service_status_maintenance_services', 'insert')
    or has_table_privilege('service_role', 'public.service_status_maintenance_services', 'delete') then
    raise exception 'Maintenance writes must be available only through the atomic RPC';
  end if;
  if exists (
    select 1 from pg_policies
    where schemaname = 'public'
      and tablename in (
        'service_status_maintenances',
        'service_status_maintenance_services'
      )
  ) then
    raise exception 'Maintenance tables must not define browser policies';
  end if;
  if to_regclass('public.service_status_maintenances_tenant_window_idx') is null
    or to_regclass('public.service_status_maintenances_public_window_idx') is null then
    raise exception 'Maintenance lookup indexes were not created';
  end if;
  begin
    insert into public.service_status_maintenance_services (
      tenant_id, maintenance_id, service_id
    ) values (
      'f1060000-0000-4000-8000-000000000001',
      'f1060000-0000-4000-8000-000000000030',
      'f1060000-0000-4000-8000-000000000020'
    );
    raise exception 'A cross-tenant maintenance service link was accepted';
  exception when foreign_key_violation then
    null;
  end;
  begin
    update public.service_status_maintenances
       set ends_at = starts_at
     where id = 'f1060000-0000-4000-8000-000000000030';
    raise exception 'A maintenance window accepted a non-later end';
  exception when check_violation then
    null;
  end;
  begin
    update public.service_status_maintenances
       set state = 'automatic'
     where id = 'f1060000-0000-4000-8000-000000000030';
    raise exception 'An invalid maintenance state was accepted';
  exception when check_violation then
    null;
  end;
end;
$$;

-- The Edge Function service role receives exactly one maintenance write entry
-- point. The function itself owns the complete transaction, including links and
-- audit. These tests force failures after the maintenance insert to prove that
-- no unreadable, linkless maintenance window can survive.
begin;

insert into public.tenant_memberships (tenant_id, user_id, status, joined_at)
values (
  'f1060000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  'active',
  timezone('utc', now())
);
insert into public.roles (id, tenant_id, name, scope) values (
  'f1060000-0000-4000-8000-000000000040',
  'f1060000-0000-4000-8000-000000000001',
  'Status publication manager',
  'tenant'
);
insert into public.role_permissions (role_id, permission_code) values (
  'f1060000-0000-4000-8000-000000000040',
  'tenant.settings.manage'
);
insert into public.user_role_assignments (tenant_id, user_id, role_id) values (
  'f1060000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  'f1060000-0000-4000-8000-000000000040'
);

do $$
begin
  if has_function_privilege(
    'anon',
    'public.save_service_status_maintenance(uuid, uuid, uuid, text, text, timestamptz, timestamptz, text, boolean, uuid[])',
    'execute'
  ) or has_function_privilege(
    'authenticated',
    'public.save_service_status_maintenance(uuid, uuid, uuid, text, text, timestamptz, timestamptz, text, boolean, uuid[])',
    'execute'
  ) then
    raise exception 'Browser roles may not execute the maintenance mutation RPC';
  end if;
  if not has_function_privilege(
    'service_role',
    'public.save_service_status_maintenance(uuid, uuid, uuid, text, text, timestamptz, timestamptz, text, boolean, uuid[])',
    'execute'
  ) then
    raise exception 'service_role may not execute the maintenance mutation RPC';
  end if;
end;
$$;

set local role service_role;
select public.save_service_status_maintenance(
  '00000000-0000-4000-8000-000000000002',
  'f1060000-0000-4000-8000-000000000001',
  null,
  'Atomare RPC-Wartung',
  'Nur die atomare Wartungs-RPC darf diese Daten speichern.',
  timezone('utc', now()) + interval '4 hours',
  timezone('utc', now()) + interval '5 hours',
  'scheduled',
  true,
  array['f1060000-0000-4000-8000-000000000010']::uuid[]
);
reset role;

do $$
declare
  v_maintenance_id uuid;
begin
  select id into v_maintenance_id
    from public.service_status_maintenances
   where tenant_id = 'f1060000-0000-4000-8000-000000000001'
     and title = 'Atomare RPC-Wartung';
  if v_maintenance_id is null
    or not exists (
      select 1
      from public.service_status_maintenance_services as link
      where link.tenant_id = 'f1060000-0000-4000-8000-000000000001'
        and link.maintenance_id = v_maintenance_id
        and link.service_id = 'f1060000-0000-4000-8000-000000000010'
    ) then
    raise exception 'Atomic maintenance RPC did not persist the complete maintenance window';
  end if;
  if not exists (
    select 1
    from public.audit_logs as audit
    where audit.tenant_id = 'f1060000-0000-4000-8000-000000000001'
      and audit.entity_id = v_maintenance_id
      and audit.action = 'service_status_maintenance.created'
      and audit.before_data is null
      and audit.after_data is null
      and audit.metadata = jsonb_build_object(
        'source', 'service_status',
        'state', 'scheduled',
        'publicEnabled', true,
        'serviceCount', 1
      )
  ) then
    raise exception 'Atomic maintenance RPC did not write data-minimal audit metadata';
  end if;
end;
$$;

-- A public window remains publication-protected inside the RPC, independent of
-- the Edge Function's earlier user-bound checks.
do $$
declare
  v_maintenance_id uuid;
begin
  if public.user_has_tenant_permission(
    '00000000-0000-4000-8000-000000000006',
    'f1060000-0000-4000-8000-000000000001',
    'tenant.settings.manage'
  ) then
    raise exception 'The selected public-maintenance denial actor unexpectedly has publication permission';
  end if;
  select id into v_maintenance_id
    from public.service_status_maintenances
   where tenant_id = 'f1060000-0000-4000-8000-000000000001'
     and title = 'Atomare RPC-Wartung';
  if v_maintenance_id is null then
    raise exception 'The public maintenance test fixture is missing';
  end if;
  perform set_config(
    'nextdesk.test_public_maintenance_id',
    v_maintenance_id::text,
    true
  );
end;
$$;
set local role service_role;
do $$
declare
  v_maintenance_id uuid := current_setting(
    'nextdesk.test_public_maintenance_id',
    true
  )::uuid;
begin
  begin
    perform public.save_service_status_maintenance(
      '00000000-0000-4000-8000-000000000006',
      'f1060000-0000-4000-8000-000000000001',
      v_maintenance_id,
      'Unberechtigte Änderung',
      null,
      timezone('utc', now()) + interval '4 hours',
      timezone('utc', now()) + interval '5 hours',
      'scheduled',
      false,
      array['f1060000-0000-4000-8000-000000000010']::uuid[]
    );
    raise exception 'A public maintenance window was editable without publication permission';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
reset role;

do $$
begin
  if not exists (
    select 1
    from public.service_status_maintenances
    where tenant_id = 'f1060000-0000-4000-8000-000000000001'
      and title = 'Atomare RPC-Wartung'
      and public_enabled
  ) then
    raise exception 'Denied public maintenance update left a partial mutation behind';
  end if;
end;
$$;

create function public.test_service_status_reject_link_insert()
returns trigger
language plpgsql
as $$
begin
  if new.tenant_id = 'f1060000-0000-4000-8000-000000000001'
    and new.service_id = 'f1060000-0000-4000-8000-000000000010' then
    raise exception 'service-status-test-link-insert-failure';
  end if;
  return new;
end;
$$;
create trigger test_service_status_reject_link_insert
before insert on public.service_status_maintenance_services
for each row execute function public.test_service_status_reject_link_insert();

set local role service_role;
do $$
begin
  begin
    perform public.save_service_status_maintenance(
      '00000000-0000-4000-8000-000000000002',
      'f1060000-0000-4000-8000-000000000001',
      null,
      'Link-Fehler ohne Restdaten',
      null,
      timezone('utc', now()) + interval '6 hours',
      timezone('utc', now()) + interval '7 hours',
      'scheduled',
      false,
      array['f1060000-0000-4000-8000-000000000010']::uuid[]
    );
    raise exception 'Forced maintenance link insert failure was accepted';
  exception when raise_exception then
    if sqlerrm <> 'service-status-test-link-insert-failure' then
      raise;
    end if;
  end;
end;
$$;
reset role;

do $$
begin
  if exists (
    select 1
    from public.service_status_maintenances
    where tenant_id = 'f1060000-0000-4000-8000-000000000001'
      and title = 'Link-Fehler ohne Restdaten'
  ) then
    raise exception 'Failed maintenance link insert left a maintenance row behind';
  end if;
  if exists (
    select 1
    from public.audit_logs
    where tenant_id = 'f1060000-0000-4000-8000-000000000001'
      and action = 'service_status_maintenance.created'
      and entity_id not in (
        select id from public.service_status_maintenances
      )
  ) then
    raise exception 'Failed maintenance link insert left an orphan audit row behind';
  end if;
end;
$$;
drop trigger test_service_status_reject_link_insert
  on public.service_status_maintenance_services;
drop function public.test_service_status_reject_link_insert();

create function public.test_service_status_reject_audit_insert()
returns trigger
language plpgsql
as $$
begin
  if new.action = 'service_status_maintenance.created'
    and new.metadata->>'source' = 'service_status' then
    raise exception 'service-status-test-audit-insert-failure';
  end if;
  return new;
end;
$$;
create trigger test_service_status_reject_audit_insert
before insert on public.audit_logs
for each row execute function public.test_service_status_reject_audit_insert();

set local role service_role;
do $$
begin
  begin
    perform public.save_service_status_maintenance(
      '00000000-0000-4000-8000-000000000002',
      'f1060000-0000-4000-8000-000000000001',
      null,
      'Audit-Fehler ohne Restdaten',
      null,
      timezone('utc', now()) + interval '8 hours',
      timezone('utc', now()) + interval '9 hours',
      'scheduled',
      false,
      array['f1060000-0000-4000-8000-000000000010']::uuid[]
    );
    raise exception 'Forced maintenance audit insert failure was accepted';
  exception when raise_exception then
    if sqlerrm <> 'service-status-test-audit-insert-failure' then
      raise;
    end if;
  end;
end;
$$;
reset role;

do $$
begin
  if exists (
    select 1
    from public.service_status_maintenances
    where tenant_id = 'f1060000-0000-4000-8000-000000000001'
      and title = 'Audit-Fehler ohne Restdaten'
  ) or exists (
    select 1
    from public.service_status_maintenance_services as link
    join public.service_status_maintenances as maintenance
      on maintenance.id = link.maintenance_id
     and maintenance.tenant_id = link.tenant_id
    where maintenance.tenant_id = 'f1060000-0000-4000-8000-000000000001'
      and maintenance.title = 'Audit-Fehler ohne Restdaten'
  ) then
    raise exception 'Failed maintenance audit insert left partial maintenance data behind';
  end if;
end;
$$;
drop trigger test_service_status_reject_audit_insert on public.audit_logs;
drop function public.test_service_status_reject_audit_insert();
rollback;

-- Unterbestands-Empfängerbelege dürfen auch für service-role-Schreibpfade nur
-- innerhalb eines Mandanten auf die erzeugte Benachrichtigung und eine passende
-- Mitgliedschaft zeigen. Der tatsächliche Event-Trigger bleibt dabei mit den
-- zusammengesetzten Fremdschlüsseln schreibfähig.
begin;
update public.tenant_feature_flags
set enabled = true,
    pilot_ends_at = null
where tenant_id = '10000000-0000-4000-8000-000000000001'
  and feature_key in ('inventory.management', 'notifications.push');
insert into public.roles (id, tenant_id, name, scope) values (
  '11700000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000001',
  'Low-stock FK Testrolle',
  'tenant'
);
insert into public.role_permissions (role_id, permission_code) values (
  '11700000-0000-4000-8000-000000000001',
  'inventory.manage'
);
insert into public.user_role_assignments (tenant_id, user_id, role_id) values (
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  '11700000-0000-4000-8000-000000000001'
);
insert into public.push_preferences (
  tenant_id, user_id, enabled_categories, category_modes, global_enabled,
  summary_hour, quiet_hours_enabled, quiet_start, quiet_end, timezone
) values (
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  array['inventory_low_stock']::text[],
  jsonb_build_object('inventory_low_stock', 'immediate'),
  true,
  8,
  false,
  22,
  7,
  'Europe/Zurich'
)
on conflict (tenant_id, user_id) do update set
  enabled_categories = excluded.enabled_categories,
  category_modes = excluded.category_modes,
  global_enabled = excluded.global_enabled,
  summary_hour = excluded.summary_hour,
  quiet_hours_enabled = excluded.quiet_hours_enabled,
  quiet_start = excluded.quiet_start,
  quiet_end = excluded.quiet_end,
  timezone = excluded.timezone;
insert into public.inventory_locations (id, tenant_id, code, name) values (
  '11700000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000001',
  'low-stock-fk',
  'Low-stock FK Lager'
);
insert into public.inventory_items (
  id, tenant_id, article_number, name, minimum_quantity, target_quantity
) values (
  '11700000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000001',
  'low-stock-fk-item',
  'Low-stock FK Artikel',
  1,
  1
);
insert into public.inventory_events (
  id, tenant_id, client_request_id, event_type, actor_id
) values (
  '11700000-0000-4000-8000-000000000004',
  '10000000-0000-4000-8000-000000000001',
  '11700000-0000-4000-8000-000000000005',
  'movement_receipt',
  '00000000-0000-4000-8000-000000000001'
);
insert into public.inventory_event_lines (
  tenant_id, event_id, item_id, location_id, physical_delta
) values (
  '10000000-0000-4000-8000-000000000001',
  '11700000-0000-4000-8000-000000000004',
  '11700000-0000-4000-8000-000000000003',
  '11700000-0000-4000-8000-000000000002',
  1
);
do $$
begin
  if not exists (
    select 1
    from public.inventory_low_stock_episode_recipients as recipient
    join public.inventory_low_stock_episodes as episode
      on episode.id = recipient.episode_id
     and episode.tenant_id = recipient.tenant_id
    join public.ticket_notifications as notification
      on notification.id = recipient.notification_id
     and notification.tenant_id = recipient.tenant_id
    where episode.tenant_id = '10000000-0000-4000-8000-000000000001'
      and episode.item_id = '11700000-0000-4000-8000-000000000003'
      and recipient.recipient_user_id = '00000000-0000-4000-8000-000000000002'
      and notification.kind = 'inventory.low_stock'
  ) then
    raise exception 'Low-stock trigger could not create a tenant-bound recipient receipt';
  end if;
end;
$$;
insert into public.ticket_notifications (id, tenant_id, user_id, kind) values
  (
    '11700000-0000-4000-8000-000000000006',
    '20000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000004',
    'low-stock-fk-test'
  ),
  (
    '11700000-0000-4000-8000-000000000007',
    '10000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    'low-stock-fk-test'
  );
set local role service_role;
do $$
declare
  v_episode_id uuid;
begin
  select id into v_episode_id
  from public.inventory_low_stock_episodes
  where tenant_id = '10000000-0000-4000-8000-000000000001'
    and item_id = '11700000-0000-4000-8000-000000000003';
  if v_episode_id is null then
    raise exception 'Low-stock FK regression fixture has no episode';
  end if;

  begin
    insert into public.inventory_low_stock_episode_recipients (
      tenant_id, episode_id, recipient_user_id, notification_id
    ) values (
      '10000000-0000-4000-8000-000000000001',
      v_episode_id,
      '00000000-0000-4000-8000-000000000001',
      '11700000-0000-4000-8000-000000000006'
    );
    raise exception 'Service role linked a low-stock recipient to a foreign-tenant notification';
  exception when foreign_key_violation then
    null;
  end;

  begin
    insert into public.inventory_low_stock_episode_recipients (
      tenant_id, episode_id, recipient_user_id, notification_id
    ) values (
      '10000000-0000-4000-8000-000000000001',
      v_episode_id,
      '00000000-0000-4000-8000-000000000004',
      '11700000-0000-4000-8000-000000000007'
    );
    raise exception 'Service role linked a low-stock recipient without a same-tenant membership';
  exception when foreign_key_violation then
    null;
  end;
end;
$$;
reset role;
rollback;

-- Exchange-Inlinebilder bleiben private Ticketanhänge. Die Content-ID ist nur
-- ein begrenztes, nicht ausführbares Zuordnungsmerkmal und akzeptiert weder
-- Leerzeichen noch Markersteuerzeichen.
begin;
insert into public.ticket_attachments (
  id, ticket_id, uploaded_by, storage_bucket, storage_object_path,
  original_filename, content_type, byte_size, malware_status, inline_content_id
) values (
  '6f000000-0000-4000-8000-000000000001',
  '17000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  'ticket-attachments',
  '10000000-0000-4000-8000-000000000001/17000000-0000-4000-8000-000000000001/6f000000-0000-4000-8000-000000000002',
  'logo.png',
  'image/png',
  42,
  'clean',
  'logo-1@mail'
);
do $$
begin
  if not exists (
    select 1
    from public.ticket_attachments
    where id = '6f000000-0000-4000-8000-000000000001'
      and inline_content_id = 'logo-1@mail'
  ) then
    raise exception 'Exchange inline Content-ID was not persisted privately';
  end if;
  begin
    insert into public.ticket_attachments (
      ticket_id, uploaded_by, storage_bucket, storage_object_path,
      original_filename, content_type, byte_size, malware_status, inline_content_id
    ) values (
      '17000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      'ticket-attachments',
      '10000000-0000-4000-8000-000000000001/17000000-0000-4000-8000-000000000001/6f000000-0000-4000-8000-000000000003',
      'invalid-logo.png',
      'image/png',
      42,
      'clean',
      'invalid cid]'
    );
    raise exception 'Unsafe Exchange inline Content-ID was accepted';
  exception when check_violation then
    null;
  end;
end;
$$;

-- Active services remain visible to active members with Asset Management,
-- whereas archived services require the separate asset.manage permission.
grant select on public.services to authenticated;
insert into public.tenants (id, slug, name) values
  ('f1420000-0000-4000-8000-000000000001', 'service-archive-rls', 'Service Archive RLS');
insert into auth.users (id) values
  ('f1420000-0000-4000-8000-000000000011'),
  ('f1420000-0000-4000-8000-000000000012');
insert into public.user_profiles (id, display_name) values
  ('f1420000-0000-4000-8000-000000000011', 'Service Read Member'),
  ('f1420000-0000-4000-8000-000000000012', 'Service Manager');
insert into public.tenant_memberships (tenant_id, user_id, status, joined_at) values
  ('f1420000-0000-4000-8000-000000000001', 'f1420000-0000-4000-8000-000000000011', 'active', timezone('utc', now())),
  ('f1420000-0000-4000-8000-000000000001', 'f1420000-0000-4000-8000-000000000012', 'active', timezone('utc', now()));
update public.tenant_feature_flags
set enabled = true
where tenant_id = 'f1420000-0000-4000-8000-000000000001'
  and feature_key = 'assets.management';
insert into public.roles (id, tenant_id, name, scope) values
  ('f1420000-0000-4000-8000-000000000021', 'f1420000-0000-4000-8000-000000000001', 'Service Archive Manager', 'tenant');
insert into public.role_permissions (role_id, permission_code) values
  ('f1420000-0000-4000-8000-000000000021', 'asset.manage');
insert into public.user_role_assignments (tenant_id, user_id, role_id) values
  ('f1420000-0000-4000-8000-000000000001', 'f1420000-0000-4000-8000-000000000012', 'f1420000-0000-4000-8000-000000000021');
insert into public.services (id, tenant_id, name, active) values
  ('f1420000-0000-4000-8000-000000000031', 'f1420000-0000-4000-8000-000000000001', 'Active RLS Service', true),
  ('f1420000-0000-4000-8000-000000000032', 'f1420000-0000-4000-8000-000000000001', 'Archived RLS Service', false);

set local role authenticated;
select set_config('request.jwt.claim.sub', 'f1420000-0000-4000-8000-000000000011', true);
do $$
begin
  if not exists (
    select 1 from public.services
    where id = 'f1420000-0000-4000-8000-000000000031'
  ) then
    raise exception 'Active service was hidden from an active non-manager member';
  end if;
  if exists (
    select 1 from public.services
    where id = 'f1420000-0000-4000-8000-000000000032'
  ) then
    raise exception 'Archived service was exposed to a non-manager member';
  end if;
end;
$$;
reset role;

set local role authenticated;
select set_config('request.jwt.claim.sub', 'f1420000-0000-4000-8000-000000000012', true);
do $$
begin
  if (
    select count(*) from public.services
    where tenant_id = 'f1420000-0000-4000-8000-000000000001'
  ) <> 2 then
    raise exception 'An asset manager could not read both active and archived tenant services';
  end if;
end;
$$;
reset role;

-- Serviceverantwortliche dürfen nur aktuell wirksame Ticket-Agent:innen des
-- eigenen Mandanten sein. Der Trigger bleibt auch bei service_role aktiv.
insert into auth.users (id) values
  ('f1430000-0000-4000-8000-000000000011'),
  ('f1430000-0000-4000-8000-000000000012');
insert into public.user_profiles (id, display_name) values
  ('f1430000-0000-4000-8000-000000000011', 'Service Agent'),
  ('f1430000-0000-4000-8000-000000000012', 'Kein Service Agent');
insert into public.tenant_memberships (tenant_id, user_id, status, joined_at) values
  ('f1420000-0000-4000-8000-000000000001', 'f1430000-0000-4000-8000-000000000011', 'active', timezone('utc', now())),
  ('f1420000-0000-4000-8000-000000000001', 'f1430000-0000-4000-8000-000000000012', 'active', timezone('utc', now()));
insert into public.departments (id, tenant_id, key, name) values
  ('f1430000-0000-4000-8000-000000000021', 'f1420000-0000-4000-8000-000000000001', 'service', 'Service');
insert into public.department_memberships (department_id, tenant_id, user_id, status) values
  ('f1430000-0000-4000-8000-000000000021', 'f1420000-0000-4000-8000-000000000001', 'f1430000-0000-4000-8000-000000000011', 'active');
insert into public.roles (id, tenant_id, name, scope) values
  ('f1430000-0000-4000-8000-000000000031', 'f1420000-0000-4000-8000-000000000001', 'Service Responsible Agent', 'tenant');
insert into public.role_permissions (role_id, permission_code) values
  ('f1430000-0000-4000-8000-000000000031', 'ticket.update');
insert into public.user_role_assignments (tenant_id, user_id, role_id) values
  ('f1420000-0000-4000-8000-000000000001', 'f1430000-0000-4000-8000-000000000011', 'f1430000-0000-4000-8000-000000000031');
insert into public.services (id, tenant_id, name, primary_responsible_id) values
  ('f1430000-0000-4000-8000-000000000041', 'f1420000-0000-4000-8000-000000000001', 'Responsible Service', 'f1430000-0000-4000-8000-000000000011');
do $$
begin
  begin
    insert into public.services (tenant_id, name, primary_responsible_id)
    values (
      'f1420000-0000-4000-8000-000000000001',
      'Invalid Responsible Service',
      'f1430000-0000-4000-8000-000000000012'
    );
    raise exception 'A non-agent was accepted as service responsible';
  exception when check_violation then
    null;
  end;

  begin
    update public.services
    set secondary_responsible_id = 'f1430000-0000-4000-8000-000000000011'
    where id = 'f1430000-0000-4000-8000-000000000041';
    raise exception 'The same agent was accepted as primary and secondary responsible';
  exception when check_violation then
    null;
  end;
end;
$$;
delete from public.tenant_memberships
where tenant_id = 'f1420000-0000-4000-8000-000000000001'
  and user_id = 'f1430000-0000-4000-8000-000000000011';
do $$
begin
  if exists (
    select 1
    from public.services
    where id = 'f1430000-0000-4000-8000-000000000041'
      and primary_responsible_id is not null
  ) then
    raise exception 'Deleting a membership did not clear the service responsible';
  end if;
end;
$$;

-- Servicekategorien bleiben mandantenlokal, haben maximal drei Ebenen und
-- können nur als aktive Kategorie einem Service zugeordnet werden.
insert into public.service_categories (id, tenant_id, name) values
  ('f1440000-0000-4000-8000-000000000051', 'f1420000-0000-4000-8000-000000000001', 'Fachanwendungen'),
  ('f1440000-0000-4000-8000-000000000052', 'f1420000-0000-4000-8000-000000000001', 'Finanzen'),
  ('f1440000-0000-4000-8000-000000000055', 'f1420000-0000-4000-8000-000000000001', 'Alternative Wurzel'),
  ('f1440000-0000-4000-8000-000000000054', '20000000-0000-4000-8000-000000000002', 'Fremde Kategorie');
update public.service_categories
set parent_id = 'f1440000-0000-4000-8000-000000000051'
where id = 'f1440000-0000-4000-8000-000000000052';
insert into public.service_categories (id, tenant_id, name, parent_id) values
  (
    'f1440000-0000-4000-8000-000000000053',
    'f1420000-0000-4000-8000-000000000001',
    'Abacus',
    'f1440000-0000-4000-8000-000000000052'
  );
insert into public.services (id, tenant_id, name, service_category_id) values
  (
    'f1440000-0000-4000-8000-000000000061',
    'f1420000-0000-4000-8000-000000000001',
    'Service mit Detailkategorie',
    'f1440000-0000-4000-8000-000000000053'
  );
do $$
begin
  begin
    insert into public.service_categories (tenant_id, name, parent_id)
    values (
      'f1420000-0000-4000-8000-000000000001',
      'Nicht erlaubte vierte Ebene',
      'f1440000-0000-4000-8000-000000000053'
    );
    raise exception 'A fourth service category level was accepted';
  exception when check_violation then
    null;
  end;
  begin
    insert into public.service_categories (tenant_id, name, parent_id)
    values (
      'f1420000-0000-4000-8000-000000000001',
      'Fremde Unterkategorie',
      'f1440000-0000-4000-8000-000000000054'
    );
    raise exception 'A cross-tenant service category parent was accepted';
  exception when foreign_key_violation then
    null;
  end;
  begin
    update public.service_categories
    set parent_id = 'f1440000-0000-4000-8000-000000000055'
    where id = 'f1440000-0000-4000-8000-000000000051';
    raise exception 'Reparenting a category tree created an accepted fourth level';
  exception when check_violation then
    null;
  end;
  begin
    insert into public.services (tenant_id, name, service_category_id)
    values (
      'f1420000-0000-4000-8000-000000000001',
      'Fremde Kategoriezuordnung',
      'f1440000-0000-4000-8000-000000000054'
    );
    raise exception 'A cross-tenant service category assignment was accepted';
  exception when foreign_key_violation then
    null;
  end;
end;
$$;
set local role authenticated;
select set_config('request.jwt.claim.sub', 'f1420000-0000-4000-8000-000000000011', true);
do $$
begin
  if (
    select count(*)
    from public.service_categories
    where tenant_id = 'f1420000-0000-4000-8000-000000000001'
  ) <> 4 then
    raise exception 'An active service member could not read active categories';
  end if;
  begin
    insert into public.service_categories (tenant_id, name)
    values (
      'f1420000-0000-4000-8000-000000000001',
      'Unauthorised Category'
    );
    raise exception 'A non-manager could create a service category';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
reset role;
rollback;
SQL

# Both validation triggers take the same tenant-scoped transaction lock. These
# real parallel sessions prove that a valid tree move cannot race a valid child
# insertion into a fourth level, and a deactivation cannot race a service
# assignment into an inactive category.
psql -v ON_ERROR_STOP=1 <<'SQL'
insert into public.tenants (id, slug, name) values
  ('f1440000-0000-4000-8000-000000000101', 'service-category-race', 'Service Category Race');
insert into public.service_categories (id, tenant_id, name, parent_id) values
  ('f1440000-0000-4000-8000-000000000102', 'f1440000-0000-4000-8000-000000000101', 'Root A', null),
  ('f1440000-0000-4000-8000-000000000103', 'f1440000-0000-4000-8000-000000000101', 'Child B', 'f1440000-0000-4000-8000-000000000102'),
  ('f1440000-0000-4000-8000-000000000104', 'f1440000-0000-4000-8000-000000000101', 'Root D', null),
  ('f1440000-0000-4000-8000-000000000105', 'f1440000-0000-4000-8000-000000000101', 'Lifecycle', null);
SQL

tree_move_log="$TEST_DIR/service-category-tree-move.log"
tree_insert_log="$TEST_DIR/service-category-tree-insert.log"
(
  psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
update public.service_categories
set parent_id = 'f1440000-0000-4000-8000-000000000104'
where id = 'f1440000-0000-4000-8000-000000000102';
select pg_sleep(1);
commit;
SQL
) >"$tree_move_log" 2>&1 &
tree_move_pid=$!
sleep 0.1
(
  psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
insert into public.service_categories (id, tenant_id, name, parent_id) values (
  'f1440000-0000-4000-8000-000000000106',
  'f1440000-0000-4000-8000-000000000101',
  'Concurrent Detail C',
  'f1440000-0000-4000-8000-000000000103'
);
commit;
SQL
) >"$tree_insert_log" 2>&1 &
tree_insert_pid=$!
tree_move_status=0
tree_insert_status=0
wait "$tree_move_pid" || tree_move_status=$?
wait "$tree_insert_pid" || tree_insert_status=$?
tree_successes=0
if [[ "$tree_move_status" -eq 0 ]]; then tree_successes=$((tree_successes + 1)); fi
if [[ "$tree_insert_status" -eq 0 ]]; then tree_successes=$((tree_successes + 1)); fi
if [[ "$tree_successes" -ne 1 ]]; then
  cat "$tree_move_log" "$tree_insert_log" >&2
  echo "Service category tree race did not reject exactly one concurrent write" >&2
  exit 1
fi

lifecycle_deactivate_log="$TEST_DIR/service-category-lifecycle-deactivate.log"
lifecycle_assign_log="$TEST_DIR/service-category-lifecycle-assign.log"
(
  psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
update public.service_categories
set active = false
where id = 'f1440000-0000-4000-8000-000000000105';
select pg_sleep(1);
commit;
SQL
) >"$lifecycle_deactivate_log" 2>&1 &
lifecycle_deactivate_pid=$!
sleep 0.1
(
  psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
insert into public.services (id, tenant_id, name, service_category_id) values (
  'f1440000-0000-4000-8000-000000000107',
  'f1440000-0000-4000-8000-000000000101',
  'Concurrent Lifecycle Assignment',
  'f1440000-0000-4000-8000-000000000105'
);
commit;
SQL
) >"$lifecycle_assign_log" 2>&1 &
lifecycle_assign_pid=$!
lifecycle_deactivate_status=0
lifecycle_assign_status=0
wait "$lifecycle_deactivate_pid" || lifecycle_deactivate_status=$?
wait "$lifecycle_assign_pid" || lifecycle_assign_status=$?
lifecycle_successes=0
if [[ "$lifecycle_deactivate_status" -eq 0 ]]; then lifecycle_successes=$((lifecycle_successes + 1)); fi
if [[ "$lifecycle_assign_status" -eq 0 ]]; then lifecycle_successes=$((lifecycle_successes + 1)); fi
if [[ "$lifecycle_successes" -ne 1 ]]; then
  cat "$lifecycle_deactivate_log" "$lifecycle_assign_log" >&2
  echo "Service category lifecycle race did not reject exactly one concurrent write" >&2
  exit 1
fi

invalid_tree_depth="$(psql -At -c "
  with recursive tree as (
    select id, tenant_id, 1 as depth
    from public.service_categories
    where tenant_id = 'f1440000-0000-4000-8000-000000000101'
      and parent_id is null
    union all
    select child.id, child.tenant_id, tree.depth + 1
    from public.service_categories child
    join tree
      on tree.id = child.parent_id
     and tree.tenant_id = child.tenant_id
  )
  select count(*) from tree where depth > 3
" | tr -d '[:space:]')"
[[ "$invalid_tree_depth" == "0" ]]
inactive_assignments="$(psql -At -c "
  select count(*)
  from public.services service
  join public.service_categories category
    on category.id = service.service_category_id
   and category.tenant_id = service.tenant_id
  where service.tenant_id = 'f1440000-0000-4000-8000-000000000101'
    and service.active
    and not category.active
" | tr -d '[:space:]')"
[[ "$inactive_assignments" == "0" ]]

# Room requests distinguish the requester from the internal agent assignment.
# The service-only detail RPC must retain that separation while checking room,
# time and agent eligibility inside one transaction.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
insert into public.tenants (id, slug, name) values
  ('f1450000-0000-4000-8000-000000000001', 'room-assignment', 'Room Assignment');
insert into auth.users (id) values
  ('f1450000-0000-4000-8000-000000000002'),
  ('f1450000-0000-4000-8000-000000000003'),
  ('f1450000-0000-4000-8000-000000000004');
insert into public.user_profiles (id, display_name) values
  ('f1450000-0000-4000-8000-000000000002', 'Anfragende Person'),
  ('f1450000-0000-4000-8000-000000000003', 'Raumplanungs Agent'),
  ('f1450000-0000-4000-8000-000000000004', 'Kein Raumplanungs Agent');
insert into public.tenant_memberships (tenant_id, user_id, status, joined_at) values
  ('f1450000-0000-4000-8000-000000000001', 'f1450000-0000-4000-8000-000000000002', 'active', timezone('utc', now())),
  ('f1450000-0000-4000-8000-000000000001', 'f1450000-0000-4000-8000-000000000003', 'active', timezone('utc', now())),
  ('f1450000-0000-4000-8000-000000000001', 'f1450000-0000-4000-8000-000000000004', 'active', timezone('utc', now()));
insert into public.roles (id, tenant_id, name, scope) values
  ('f1450000-0000-4000-8000-000000000005', 'f1450000-0000-4000-8000-000000000001', 'Raumplanungs Agent', 'tenant');
insert into public.role_permissions (role_id, permission_code) values
  ('f1450000-0000-4000-8000-000000000005', 'ticket.update');
insert into public.user_role_assignments (tenant_id, user_id, role_id) values
  ('f1450000-0000-4000-8000-000000000001', 'f1450000-0000-4000-8000-000000000003', 'f1450000-0000-4000-8000-000000000005');
insert into public.event_spaces (id, tenant_id, name, kind, created_by) values
  ('f1450000-0000-4000-8000-000000000010', 'f1450000-0000-4000-8000-000000000001', 'Raum Zuordnung', 'meeting_room', 'f1450000-0000-4000-8000-000000000002');
insert into public.event_space_requests (
  id, tenant_id, space_id, title, organizer, starts_at, ends_at,
  responsible_user_id, status, intake_source, created_by
) values (
  'f1450000-0000-4000-8000-000000000020',
  'f1450000-0000-4000-8000-000000000001',
  'f1450000-0000-4000-8000-000000000010',
  'Manuelle Anfragende', null,
  timezone('utc', now()) + interval '3 days',
  timezone('utc', now()) + interval '3 days 1 hour',
  'f1450000-0000-4000-8000-000000000002', 'planned', 'manual',
  'f1450000-0000-4000-8000-000000000002'
), (
  'f1450000-0000-4000-8000-000000000021',
  'f1450000-0000-4000-8000-000000000001',
  'f1450000-0000-4000-8000-000000000010',
  'E-Mail Anfragende', 'Erstellt von E-Mail',
  timezone('utc', now()) + interval '4 days',
  timezone('utc', now()) + interval '4 days 30 minutes',
  null, 'planned', 'email_ticket', null
);
do $$
begin
  if not public.is_active_event_space_agent(
    'f1450000-0000-4000-8000-000000000001',
    'f1450000-0000-4000-8000-000000000003'
  ) or public.is_active_event_space_agent(
    'f1450000-0000-4000-8000-000000000001',
    'f1450000-0000-4000-8000-000000000004'
  ) then
    raise exception 'Event-space agent eligibility did not distinguish the valid agent';
  end if;
  begin
    update public.event_space_requests
    set assigned_agent_id = 'f1450000-0000-4000-8000-000000000004'
    where id = 'f1450000-0000-4000-8000-000000000020';
    raise exception 'A non-agent was accepted as a room request assignment';
  exception when check_violation then
    null;
  end;
end;
$$;
update public.event_space_requests
set assigned_agent_id = 'f1450000-0000-4000-8000-000000000003'
where id in (
  'f1450000-0000-4000-8000-000000000020',
  'f1450000-0000-4000-8000-000000000021'
);
set local role service_role;
do $$
declare
  v_updated boolean;
begin
  select updated into v_updated
  from public.update_event_space_request_details(
    'f1450000-0000-4000-8000-000000000001',
    'f1450000-0000-4000-8000-000000000020',
    'f1450000-0000-4000-8000-000000000010',
    'f1450000-0000-4000-8000-000000000002',
    null,
    timezone('utc', now()) + interval '5 days',
    timezone('utc', now()) + interval '5 days 1 hour',
    'f1450000-0000-4000-8000-000000000003'
  );
  if v_updated is not true then
    raise exception 'Room detail RPC did not update a conflict-free request';
  end if;
end;
$$;
reset role;
do $$
begin
  if not exists (
    select 1 from public.event_space_requests
    where id = 'f1450000-0000-4000-8000-000000000020'
      and responsible_user_id = 'f1450000-0000-4000-8000-000000000002'
      and assigned_agent_id = 'f1450000-0000-4000-8000-000000000003'
  ) or not exists (
    select 1 from public.event_space_requests
    where id = 'f1450000-0000-4000-8000-000000000021'
      and organizer = 'Erstellt von E-Mail'
      and responsible_user_id is null
      and assigned_agent_id = 'f1450000-0000-4000-8000-000000000003'
  ) then
    raise exception 'Requester and agent assignment were not stored independently';
  end if;
  if has_function_privilege(
    'authenticated',
    'public.update_event_space_request_details(uuid, uuid, uuid, uuid, text, timestamptz, timestamptz, uuid)',
    'execute'
  ) or not has_function_privilege(
    'service_role',
    'public.update_event_space_request_details(uuid, uuid, uuid, uuid, text, timestamptz, timestamptz, uuid)',
    'execute'
  ) then
    raise exception 'Room detail RPC has invalid browser or service role privileges';
  end if;
end;
$$;
rollback;
SQL
# Personal workspaces: self-service provisioning, SSO exclusion and complete
# account deletion including a fully populated workspace.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'f1530000-0000-4000-8000-000000000001';
  v_tenant uuid;
  v_ticket_status uuid;
  v_ticket_priority uuid;
  v_department uuid;
  v_result jsonb;
  v_leftover text;
  v_table record;
  v_found boolean;
begin
  insert into auth.users (id) values (v_owner);

  begin
    perform public.provision_personal_workspace(v_owner, 'solo@example.ch', ' ');
    raise exception 'A blank workspace name was accepted';
  exception when sqlstate '22023' then null;
  end;

  v_tenant := public.provision_personal_workspace(v_owner, 'solo@example.ch', '  Mein   Team ');
  if not exists (
    select 1 from public.tenants
    where id = v_tenant and workspace_kind = 'personal'
      and owner_user_id = v_owner and name = 'Mein Team'
  ) then
    raise exception 'Personal workspace was not stored with its owner';
  end if;
  if not exists (
    select 1 from public.tenant_memberships
    where tenant_id = v_tenant and user_id = v_owner and status = 'active'
  ) then
    raise exception 'Owner is not an active member of the personal workspace';
  end if;
  if not exists (
    select 1
    from public.user_role_assignments assignment
    join public.role_permissions permission on permission.role_id = assignment.role_id
    where assignment.tenant_id = v_tenant and assignment.user_id = v_owner
      and permission.permission_code = 'user.manage'
  ) then
    raise exception 'Owner cannot manage team members';
  end if;

  begin
    perform public.provision_personal_workspace(v_owner, 'solo@example.ch', 'Zweites Team');
    raise exception 'A second personal workspace was accepted';
  exception when unique_violation then null;
  end;

  begin
    insert into public.tenant_sso_allowed_domains (tenant_id, domain)
    values (v_tenant, 'example.ch');
    raise exception 'SSO domain routing was accepted for a personal workspace';
  exception when insufficient_privilege then null;
  end;

  select id into v_department from public.departments where tenant_id = v_tenant limit 1;
  select id into v_ticket_status from public.ticket_statuses where tenant_id = v_tenant order by sort_order limit 1;
  select id into v_ticket_priority from public.ticket_priorities where tenant_id = v_tenant limit 1;
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
  values (v_tenant, v_department, 'P-2026-000001', 'Drucker', 'Druckt nicht', v_ticket_status, v_ticket_priority, v_owner);

  v_result := public.delete_user_account(v_owner);
  if (v_result ->> 'profileDeleted')::boolean is not true
    or jsonb_array_length(v_result -> 'purgedWorkspaceIds') <> 1 then
    raise exception 'Account deletion result is incomplete: %', v_result;
  end if;
  if exists (select 1 from public.tenants where id = v_tenant)
    or exists (select 1 from public.tickets where tenant_id = v_tenant)
    or exists (select 1 from public.user_profiles where id = v_owner) then
    raise exception 'Personal workspace data survived the account deletion';
  end if;

  -- A person referenced by another organisation's records is anonymised and
  -- loses every access instead of breaking that organisation's history.
  v_result := public.delete_user_account('00000000-0000-4000-8000-000000000003');
  if (v_result ->> 'profileDeleted')::boolean then
    raise exception 'Expected anonymisation for a referenced requester';
  end if;
  if exists (
    select 1 from public.tenant_memberships
    where user_id = '00000000-0000-4000-8000-000000000003' and status <> 'removed'
  ) or exists (
    select 1 from public.user_role_assignments
    where user_id = '00000000-0000-4000-8000-000000000003'
  ) then
    raise exception 'Anonymised account kept workspace access';
  end if;

  -- Purge stress test: the most heavily seeded test tenant is treated as a
  -- personal workspace and must disappear completely.
  update public.tenants
     set workspace_kind = 'personal', owner_user_id = '00000000-0000-4000-8000-000000000001'
   where id = '10000000-0000-4000-8000-000000000001';
  perform public.purge_personal_workspace('10000000-0000-4000-8000-000000000001');
  for v_table in
    select namespace.nspname, class.relname
    from pg_class class
    join pg_namespace namespace on namespace.oid = class.relnamespace
    join pg_attribute attribute on attribute.attrelid = class.oid and attribute.attname = 'tenant_id'
    where namespace.nspname not like 'pg\_%' and namespace.nspname not in ('information_schema', 'auth')
      and class.relkind = 'r'
  loop
    execute format('select exists (select 1 from %I.%I where tenant_id = $1)', v_table.nspname, v_table.relname)
      into v_found using '10000000-0000-4000-8000-000000000001'::uuid;
    if v_found then
      v_leftover := concat_ws(', ', v_leftover, v_table.nspname || '.' || v_table.relname);
    end if;
  end loop;
  if v_leftover is not null or exists (
    select 1 from public.tenants where id = '10000000-0000-4000-8000-000000000001'
  ) then
    raise exception 'Workspace purge left rows in: %', v_leftover;
  end if;

  if has_function_privilege('authenticated', 'public.delete_user_account(uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.provision_personal_workspace(uuid, text, text)', 'execute')
    or has_function_privilege('authenticated', 'public.purge_personal_workspace(uuid)', 'execute') then
    raise exception 'Account functions must not be callable from the browser';
  end if;
end;
$$;
rollback;
SQL
# Self-service shop: ordering, approval by the manager, reservation, hand-out
# out of the inventory ledger and loan returns.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'f1540000-0000-4000-8000-000000000001';
  v_employee constant uuid := 'f1540000-0000-4000-8000-000000000002';
  v_manager constant uuid := 'f1540000-0000-4000-8000-000000000003';
  v_tenant uuid;
  v_requester_role uuid;
  v_location uuid;
  v_cable uuid;
  v_beamer uuid;
  v_cat_cable uuid;
  v_cat_headset uuid;
  v_cat_beamer uuid;
  v_order uuid;
  v_status text;
  v_physical numeric;
  v_reserved numeric;
begin
  insert into auth.users (id) values (v_owner), (v_employee), (v_manager);
  v_tenant := public.provision_personal_workspace(v_owner, 'owner@shop.example', 'Shop Test');
  select id into v_requester_role from public.roles where tenant_id = v_tenant and name = 'Requester';
  insert into public.user_profiles (id, display_name) values (v_employee, 'Erika Muster'), (v_manager, 'Chef Muster');
  insert into public.tenant_memberships (tenant_id, user_id, status, joined_at)
  values (v_tenant, v_employee, 'active', now()), (v_tenant, v_manager, 'active', now());
  insert into public.user_role_assignments (tenant_id, user_id, role_id, assigned_by)
  values (v_tenant, v_employee, v_requester_role, v_owner), (v_tenant, v_manager, v_requester_role, v_owner);
  insert into public.tenant_member_directory (tenant_id, user_id, manager_user_id)
  values (v_tenant, v_employee, v_manager);

  if not public.shop_has_permission(v_employee, v_tenant, 'shop.order')
     or public.shop_has_permission(v_employee, v_tenant, 'shop.fulfill')
     or not public.shop_has_permission(v_owner, v_tenant, 'shop.fulfill') then
    raise exception 'Default shop permissions are wrong';
  end if;
  if public.shop_effective_manager(v_tenant, v_employee) is distinct from v_manager then
    raise exception 'Manual manager was not resolved';
  end if;

  if not public.shop_feature_enabled(v_tenant) then
    raise exception 'The shop must be active by default for new workspaces';
  end if;
  update public.tenant_feature_flags set enabled = true
  where tenant_id = v_tenant and feature_key = 'inventory.management';

  insert into public.inventory_locations (tenant_id, code, name) values (v_tenant, 'lager', 'Lager')
  returning id into v_location;
  insert into public.inventory_items (tenant_id, article_number, name)
  values (v_tenant, 'usb-c-kabel', 'USB-C-Kabel') returning id into v_cable;
  insert into public.inventory_items (tenant_id, article_number, name)
  values (v_tenant, 'beamer', 'Beamer') returning id into v_beamer;
  perform public.inventory_apply_event(v_tenant, v_owner, gen_random_uuid(), 'movement_receipt',
    jsonb_build_array(
      jsonb_build_object('item_id', v_cable, 'location_id', v_location, 'physical_delta', 3, 'reserved_delta', 0),
      jsonb_build_object('item_id', v_beamer, 'location_id', v_location, 'physical_delta', 1, 'reserved_delta', 0)
    ), null, null);

  insert into public.shop_catalog_items (tenant_id, inventory_item_id, name, kind)
  values (v_tenant, v_cable, 'USB-C-Kabel', 'order') returning id into v_cat_cable;
  insert into public.shop_catalog_items (tenant_id, name, kind, requires_approval)
  values (v_tenant, 'Headset', 'order', true) returning id into v_cat_headset;
  insert into public.shop_catalog_items (tenant_id, inventory_item_id, name, kind, max_loan_days)
  values (v_tenant, v_beamer, 'Beamer', 'loan', 14) returning id into v_cat_beamer;

  -- 1. Simple order: reserved immediately, booked out at hand-out.
  v_order := public.shop_submit_order(v_employee, v_tenant, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_cable, 'quantity', 2)),
    'pickup', null, null, null, null, 'Für das Büro');
  select physical_quantity, reserved_quantity into v_physical, v_reserved
  from public.inventory_stock_balances where tenant_id = v_tenant and item_id = v_cable;
  if v_physical <> 3 or v_reserved <> 2 then
    raise exception 'Order did not reserve stock: % / %', v_physical, v_reserved;
  end if;
  begin
    perform public.shop_update_order(v_employee, v_tenant, v_order, 'issue', '{}'::jsonb);
    raise exception 'An employee could hand out an order';
  exception when insufficient_privilege then null;
  end;
  v_status := public.shop_update_order(v_owner, v_tenant, v_order, 'accept', '{}'::jsonb);
  v_status := public.shop_update_order(v_owner, v_tenant, v_order, 'issue', '{}'::jsonb);
  select physical_quantity, reserved_quantity into v_physical, v_reserved
  from public.inventory_stock_balances where tenant_id = v_tenant and item_id = v_cable;
  if v_status <> 'issued' or v_physical <> 1 or v_reserved <> 0 then
    raise exception 'Hand-out did not book stock: % % %', v_status, v_physical, v_reserved;
  end if;

  -- 2. Not enough stock: backorder, cancellation releases nothing wrongly.
  v_order := public.shop_submit_order(v_employee, v_tenant, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_cable, 'quantity', 4)),
    'desk', 'Büro 2.14', null, null, null, null);
  if not exists (select 1 from public.shop_order_lines where order_id = v_order and status = 'backorder') then
    raise exception 'Missing stock did not produce a backorder';
  end if;
  v_status := public.shop_update_order(v_employee, v_tenant, v_order, 'cancel', '{}'::jsonb);

  -- 3. Approval by the manager.
  v_order := public.shop_submit_order(v_employee, v_tenant, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_headset, 'quantity', 1)),
    'pickup', null, null, null, null, null);
  if not exists (select 1 from public.shop_orders where id = v_order and status = 'pending_approval' and approver_id = v_manager) then
    raise exception 'Approval was not requested from the manager';
  end if;
  if not exists (select 1 from public.ticket_notifications where user_id = v_manager and kind = 'shop.order.approval_requested') then
    raise exception 'Manager was not notified';
  end if;
  begin
    perform public.shop_update_order(v_owner, v_tenant, v_order, 'approve', '{}'::jsonb);
    raise exception 'Somebody else than the manager approved';
  exception when insufficient_privilege then null;
  end;
  v_status := public.shop_update_order(v_manager, v_tenant, v_order, 'approve', '{}'::jsonb);
  if v_status <> 'submitted' then
    raise exception 'Approval did not release the order';
  end if;
  v_status := public.shop_update_order(v_owner, v_tenant, v_order, 'issue', '{}'::jsonb);
  if v_status <> 'issued' then
    raise exception 'Free item could not be handed out';
  end if;

  -- 4. Loan: out and back in.
  v_order := public.shop_submit_order(v_employee, v_tenant, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_beamer, 'quantity', 1)),
    'pickup', null, null, (timezone('Europe/Zurich', now()))::date, (timezone('Europe/Zurich', now()))::date + 2, null);
  v_status := public.shop_update_order(v_owner, v_tenant, v_order, 'issue', '{}'::jsonb);
  select physical_quantity into v_physical from public.inventory_stock_balances
  where tenant_id = v_tenant and item_id = v_beamer;
  if v_status <> 'loaned' or v_physical <> 0 then
    raise exception 'Loan was not booked out';
  end if;
  v_status := public.shop_update_order(v_owner, v_tenant, v_order, 'return', '{}'::jsonb);
  select physical_quantity into v_physical from public.inventory_stock_balances
  where tenant_id = v_tenant and item_id = v_beamer;
  if v_status <> 'returned' or v_physical <> 1 then
    raise exception 'Loan return was not booked in';
  end if;
  begin
    perform public.shop_submit_order(v_employee, v_tenant, gen_random_uuid(),
      jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_beamer, 'quantity', 1)),
      'pickup', null, null, (timezone('Europe/Zurich', now()))::date, (timezone('Europe/Zurich', now()))::date + 30, null);
    raise exception 'A too long loan was accepted';
  exception when invalid_parameter_value then null;
  end;

  -- 5. An agent orders for an employee; the employee's manager approves.
  begin
    perform public.shop_submit_order_for(v_employee, v_tenant, v_manager, gen_random_uuid(),
      jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_cable, 'quantity', 1)),
      'pickup', null, null, null, null, null);
    raise exception 'An employee ordered for somebody else';
  exception when insufficient_privilege then null;
  end;
  v_order := public.shop_submit_order_for(v_owner, v_tenant, v_employee, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_headset, 'quantity', 1)),
    'desk', 'Büro 2.14', null, null, null, 'Telefonisch bestellt');
  if not exists (
    select 1 from public.shop_orders
    where id = v_order and requester_id = v_employee and placed_by = v_owner
      and status = 'pending_approval' and approver_id = v_manager
  ) then
    raise exception 'Order on behalf was not stored for the employee';
  end if;
  if not exists (select 1 from public.ticket_notifications
                 where user_id = v_employee and kind = 'shop.order.placed_for_you') then
    raise exception 'Employee was not told about the order on behalf';
  end if;
  v_status := public.shop_update_order(v_employee, v_tenant, v_order, 'cancel', '{}'::jsonb);

  -- 6. Managed categories and internal article details.
  declare
    v_category uuid;
  begin
    insert into public.shop_categories (tenant_id, name) values (v_tenant, 'Kabel & Adapter')
    returning id into v_category;
    begin
      insert into public.shop_categories (tenant_id, name) values (v_tenant, 'kabel & adapter');
      raise exception 'A duplicate category name was accepted';
    exception when unique_violation then null;
    end;
    update public.shop_catalog_items
       set category_id = v_category, category = 'Kabel & Adapter',
           article_number = 'USB-C-1M', supplier_url = 'https://shop.example/usb-c'
     where id = v_cat_cable;
    begin
      update public.shop_catalog_items set supplier_url = 'javascript:alert(1)' where id = v_cat_cable;
      raise exception 'An invalid supplier link was accepted';
    exception when check_violation then null;
    end;
  end;

  -- Shop orders never create tickets.
  if exists (select 1 from public.tickets where tenant_id = v_tenant) then
    raise exception 'A shop order created a ticket';
  end if;

  -- The personal workspace including all shop data can still be deleted.
  perform public.delete_user_account(v_owner);
  if exists (select 1 from public.shop_orders where tenant_id = v_tenant) then
    raise exception 'Shop data survived the workspace deletion';
  end if;
end;
$$;
rollback;
SQL
# Learning from solutions (0185): closing a ticket records "resolved"
# outcomes for its linked articles once, the counts aggregate per article and
# recent_similar_tickets finds the readable tickets of the last hours only.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'f1850000-0000-4000-8000-000000000001';
  v_tenant uuid;
  v_open uuid;
  v_closed uuid;
  v_priority uuid;
  v_department uuid;
  v_article constant uuid := 'f1850000-0000-4000-8000-000000000101';
  v_ticket constant uuid := 'f1850000-0000-4000-8000-000000000201';
  v_count integer;
begin
  insert into auth.users (id) values (v_owner);
  v_tenant := public.provision_personal_workspace(v_owner, 'loesung@example.ch', 'Lösungsteam');
  select id into v_department from public.departments where tenant_id = v_tenant limit 1;
  -- An open status other than "Neu": tickets cannot go back to "Neu" (0195).
  select id into v_open from public.ticket_statuses where tenant_id = v_tenant and not is_closed and key <> 'new' order by sort_order limit 1;
  select id into v_closed from public.ticket_statuses where tenant_id = v_tenant and is_closed order by sort_order limit 1;
  select id into v_priority from public.ticket_priorities where tenant_id = v_tenant limit 1;
  if v_open is null or v_closed is null then
    raise exception 'Personal workspace statuses are missing';
  end if;

  insert into public.knowledge_articles (id, tenant_id, title, slug, visibility, status, current_revision)
  values (v_article, v_tenant, 'VPN neu verbinden', 'vpn-neu-verbinden', 'internal', 'published', 1);
  insert into public.tickets (id, tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id, assigned_agent_id)
  values (v_ticket, v_tenant, v_department, 'L-2026-000001', 'VPN Verbindung bricht ab', 'Das VPN trennt sich ständig im Homeoffice', v_open, v_priority, v_owner, v_owner);
  insert into public.ticket_knowledge_links (ticket_id, article_id) values (v_ticket, v_article);

  update public.tickets set status_id = v_closed, closed_at = now() where id = v_ticket;
  update public.tickets set status_id = v_open, closed_at = null where id = v_ticket;
  update public.tickets set status_id = v_closed, closed_at = now() where id = v_ticket;
  select count(*) into v_count from public.knowledge_article_outcomes
  where article_id = v_article and ticket_id = v_ticket and kind = 'resolved';
  if v_count <> 1 then
    raise exception 'Closing a ticket recorded % resolved outcomes instead of one', v_count;
  end if;

  insert into public.knowledge_article_outcomes (tenant_id, article_id, kind, created_at)
  values
    (v_tenant, v_article, 'not_helpful', now()),
    (v_tenant, v_article, 'not_helpful', now() - interval '120 days'),
    (v_tenant, v_article, 'deflected', now() - interval '120 days');
  if not exists (
    select 1 from public.knowledge_article_outcome_counts(v_tenant, array[v_article], now() - interval '90 days')
    where article_id = v_article and resolved_recent = 1 and not_helpful_recent = 1
      and deflected_recent = 0 and resolved_total = 1 and not_helpful_total = 2
      and deflected_total = 1
  ) then
    raise exception 'Knowledge article outcome counts are wrong';
  end if;

  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id, created_at)
  values
    (v_tenant, v_department, 'L-2026-000002', 'VPN Verbindung getrennt', 'VPN trennt Verbindung', v_open, v_priority, v_owner, now()),
    (v_tenant, v_department, 'L-2026-000003', 'VPN Verbindung langsam', 'VPN seit heute langsam', v_open, v_priority, v_owner, now() - interval '5 hours'),
    (v_tenant, v_department, 'L-2026-000004', 'Drucker Verbindung', 'Drucker offline', v_open, v_priority, v_owner, now());
  perform set_config('request.jwt.claim.sub', v_owner::text, true);
  select count(*) into v_count
  from public.recent_similar_tickets(v_tenant, 'VPN Verbindung bricht ab', now() - interval '2 hours', v_ticket, 50);
  if v_count <> 1 then
    raise exception 'recent_similar_tickets returned % tickets instead of one', v_count;
  end if;
  perform set_config('request.jwt.claim.sub', '', true);
  select count(*) into v_count
  from public.recent_similar_tickets(v_tenant, 'VPN Verbindung bricht ab', now() - interval '2 hours', v_ticket, 50);
  if v_count <> 0 then
    raise exception 'recent_similar_tickets answered without a signed-in person';
  end if;
end;
$$;
rollback;
SQL
# Department follow-ups (0187): a new inventory item gets its department in
# the create command itself, an edit keeps or changes it on request only, and
# expiry reminder tickets go to the department of the contract or license
# (falling back to the ICT department).
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'f1870000-0000-4000-8000-000000000001';
  v_tenant uuid;
  v_ict uuid;
  v_facility uuid;
  v_inactive uuid;
  v_item uuid;
  v_again uuid;
  v_department uuid;
  v_contract uuid;
  v_contract_ict uuid;
  v_license uuid;
  v_ticket uuid;
  v_created integer;
begin
  insert into auth.users (id) values (v_owner);
  v_tenant := public.provision_personal_workspace(v_owner, 'abteilung@example.ch', 'Abteilungsteam');
  select id into v_ict from public.departments where tenant_id = v_tenant and kind = 'ict' limit 1;
  if v_ict is null then
    insert into public.departments (tenant_id, key, name, kind)
    values (v_tenant, 'ict', 'ICT', 'ict') returning id into v_ict;
  end if;
  insert into public.departments (tenant_id, key, name, kind)
  values (v_tenant, 'facility', 'Facility', 'custom') returning id into v_facility;
  insert into public.departments (tenant_id, key, name, kind, active)
  values (v_tenant, 'archiv', 'Archiv', 'custom', false) returning id into v_inactive;

  -- 1. Inventory items.
  if has_function_privilege('authenticated',
       'public.upsert_inventory_item(uuid, uuid, uuid, uuid, text, text, text, text, text, numeric, numeric, text, text, text, text, boolean, uuid, boolean)',
       'execute')
     or not has_function_privilege('service_role',
       'public.upsert_inventory_item(uuid, uuid, uuid, uuid, text, text, text, text, text, numeric, numeric, text, text, text, text, boolean, uuid, boolean)',
       'execute')
     or to_regprocedure('public.upsert_inventory_item(uuid, uuid, uuid, uuid, text, text, text, text, text, numeric, numeric, text, text, text, text, boolean)') is not null then
    raise exception 'upsert_inventory_item grants or overloads are wrong';
  end if;
  v_item := public.upsert_inventory_item(
    p_actor_id => v_owner, p_tenant_id => v_tenant,
    p_client_request_id => 'f1870000-0000-4000-8000-000000000101', p_item_id => null,
    p_article_number => 'dock-1', p_name => 'Dockingstation', p_category => 'Zubehör',
    p_unit => 'stk', p_tracking_mode => 'quantity', p_minimum_quantity => 1,
    p_target_quantity => 2, p_manufacturer => null, p_model => null, p_supplier => null,
    p_note => null, p_active => true, p_department_id => v_facility, p_set_department => true);
  select department_id into v_department from public.inventory_items where id = v_item;
  if v_department is distinct from v_facility then
    raise exception 'A new inventory item did not get its department';
  end if;
  -- Retrying the same request returns the same item.
  v_again := public.upsert_inventory_item(
    p_actor_id => v_owner, p_tenant_id => v_tenant,
    p_client_request_id => 'f1870000-0000-4000-8000-000000000101', p_item_id => null,
    p_article_number => 'dock-1', p_name => 'Dockingstation', p_category => 'Zubehör',
    p_unit => 'stk', p_tracking_mode => 'quantity', p_minimum_quantity => 1,
    p_target_quantity => 2, p_manufacturer => null, p_model => null, p_supplier => null,
    p_note => null, p_active => true, p_department_id => v_ict, p_set_department => true);
  if v_again <> v_item then
    raise exception 'Retrying the item create returned another item';
  end if;
  -- An edit with the old parameters keeps the department.
  perform public.upsert_inventory_item(
    p_actor_id => v_owner, p_tenant_id => v_tenant,
    p_client_request_id => 'f1870000-0000-4000-8000-000000000102', p_item_id => v_item,
    p_article_number => 'dock-1', p_name => 'Dockingstation USB-C', p_category => 'Zubehör',
    p_unit => 'stk', p_tracking_mode => 'quantity', p_minimum_quantity => 1,
    p_target_quantity => 2, p_manufacturer => null, p_model => null, p_supplier => null,
    p_note => null, p_active => true);
  select department_id into v_department from public.inventory_items where id = v_item;
  if v_department is distinct from v_facility then
    raise exception 'An edit without department changed the department';
  end if;
  -- A requested change moves the item.
  perform public.upsert_inventory_item(
    p_actor_id => v_owner, p_tenant_id => v_tenant,
    p_client_request_id => 'f1870000-0000-4000-8000-000000000103', p_item_id => v_item,
    p_article_number => 'dock-1', p_name => 'Dockingstation USB-C', p_category => 'Zubehör',
    p_unit => 'stk', p_tracking_mode => 'quantity', p_minimum_quantity => 1,
    p_target_quantity => 2, p_manufacturer => null, p_model => null, p_supplier => null,
    p_note => null, p_active => true, p_department_id => v_ict, p_set_department => true);
  select department_id into v_department from public.inventory_items where id = v_item;
  if v_department is distinct from v_ict then
    raise exception 'The department change of an inventory item was not stored';
  end if;
  if not exists (
    select 1 from public.audit_logs
    where entity_id = v_item and action = 'inventory.item.upserted'
      and metadata ->> 'department_changed' = 'true'
  ) then
    raise exception 'The department change was not audited';
  end if;
  -- Inactive or foreign departments are rejected.
  begin
    perform public.upsert_inventory_item(
      p_actor_id => v_owner, p_tenant_id => v_tenant,
      p_client_request_id => 'f1870000-0000-4000-8000-000000000104', p_item_id => v_item,
      p_article_number => 'dock-1', p_name => 'Dockingstation USB-C', p_category => 'Zubehör',
      p_unit => 'stk', p_tracking_mode => 'quantity', p_minimum_quantity => 1,
      p_target_quantity => 2, p_manufacturer => null, p_model => null, p_supplier => null,
      p_note => null, p_active => true, p_department_id => v_inactive, p_set_department => true);
    raise exception 'An inactive department was accepted';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.upsert_inventory_item(
      p_actor_id => v_owner, p_tenant_id => v_tenant,
      p_client_request_id => 'f1870000-0000-4000-8000-000000000105', p_item_id => null,
      p_article_number => 'dock-2', p_name => 'Dockingstation 2', p_category => 'Zubehör',
      p_unit => 'stk', p_tracking_mode => 'quantity', p_minimum_quantity => 1,
      p_target_quantity => 2, p_manufacturer => null, p_model => null, p_supplier => null,
      p_note => null, p_active => true, p_department_id => gen_random_uuid(), p_set_department => true);
    raise exception 'A foreign department was accepted';
  exception when invalid_parameter_value then null;
  end;
  -- Shared items (without department) can still be kept shared.
  perform public.upsert_inventory_item(
    p_actor_id => v_owner, p_tenant_id => v_tenant,
    p_client_request_id => 'f1870000-0000-4000-8000-000000000106', p_item_id => v_item,
    p_article_number => 'dock-1', p_name => 'Dockingstation USB-C', p_category => 'Zubehör',
    p_unit => 'stk', p_tracking_mode => 'quantity', p_minimum_quantity => 1,
    p_target_quantity => 2, p_manufacturer => null, p_model => null, p_supplier => null,
    p_note => null, p_active => true, p_department_id => null, p_set_department => true);
  select department_id into v_department from public.inventory_items where id = v_item;
  if v_department is not null then
    raise exception 'An item could not be shared with all departments';
  end if;

  -- 2. Expiry reminder tickets.
  if to_regprocedure('public.create_expiry_reminder_ticket(uuid, uuid, text, text)') is not null
     or has_function_privilege('authenticated',
       'public.create_expiry_reminder_ticket(uuid, uuid, text, text, uuid)', 'execute') then
    raise exception 'create_expiry_reminder_ticket overloads or grants are wrong';
  end if;
  v_ticket := public.create_expiry_reminder_ticket(v_tenant, v_owner, 'Alte Erinnerung', 'Ohne Abteilung');
  if (select department_id from public.tickets where id = v_ticket) is distinct from v_ict then
    raise exception 'A reminder without department did not go to ICT';
  end if;
  v_ticket := public.create_expiry_reminder_ticket(v_tenant, v_owner, 'Inaktiv', 'Inaktive Abteilung', v_inactive);
  if (select department_id from public.tickets where id = v_ticket) is distinct from v_ict then
    raise exception 'A reminder for an inactive department did not go to ICT';
  end if;

  insert into public.tenant_feature_flags (tenant_id, feature_key, enabled)
  values (v_tenant, 'contracts.management', true)
  on conflict (tenant_id, feature_key) do update set enabled = true, pilot_ends_at = null;
  insert into public.contracts (
    tenant_id, title, counterparty_name, status, ends_on, reminder_days_before,
    created_by, updated_by, department_id
  ) values (
    v_tenant, 'Reinigungsvertrag', 'Putz AG', 'active', current_date + 10, 30,
    v_owner, v_owner, v_facility
  ) returning id into v_contract;
  insert into public.contracts (
    tenant_id, title, counterparty_name, status, ends_on, reminder_days_before,
    created_by, updated_by, department_id
  ) values (
    v_tenant, 'Supportvertrag', 'Support AG', 'active', current_date + 10, 30,
    v_owner, v_owner, null
  ) returning id into v_contract_ict;
  insert into public.licenses (
    tenant_id, title, vendor_name, status, ends_on, reminder_days_before,
    created_by, updated_by, department_id
  ) values (
    v_tenant, 'Gebäudeleitsystem', 'Haustech AG', 'active', current_date + 10, 30,
    v_owner, v_owner, v_facility
  ) returning id into v_license;

  v_created := public.create_due_expiry_reminders();
  if v_created <> 3 then
    raise exception 'create_due_expiry_reminders created % tickets instead of 3', v_created;
  end if;
  if (select ticket.department_id from public.contracts item
      join public.tickets ticket on ticket.id = item.reminder_ticket_id
      where item.id = v_contract) is distinct from v_facility
     or (select ticket.department_id from public.licenses item
         join public.tickets ticket on ticket.id = item.reminder_ticket_id
         where item.id = v_license) is distinct from v_facility then
    raise exception 'Reminder tickets did not go to the department of the record';
  end if;
  if (select ticket.department_id from public.contracts item
      join public.tickets ticket on ticket.id = item.reminder_ticket_id
      where item.id = v_contract_ict) is distinct from v_ict then
    raise exception 'A reminder for a record without department did not go to ICT';
  end if;
  if public.create_due_expiry_reminders() <> 0 then
    raise exception 'Reminders were created twice';
  end if;
end;
$$;
rollback;
SQL
# Knowledge follow-ups (0186): a comment sent to the requester replaces the
# internal image references and points to the article in the portal, and a
# category is deleted together with its subcategories in one transaction.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
insert into public.role_permissions (role_id, permission_code) values
  ('16600000-0000-4000-8000-000000000002', 'knowledge.publish')
  on conflict do nothing;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000002';
set local role authenticated;
do $$
declare
  v_result jsonb;
  v_article uuid;
  v_body text;
begin
  v_result := public.ticket_knowledge_mutate('createAndAttach',
    '10000000-0000-4000-8000-000000000001', '17000000-0000-4000-8000-000000000001',
    null, 'external', 'VPN einrichten',
    E'Schritt 1\n\n![Menü](kb-image:0a1b2c3d-1111-4222-8333-444455556666)\n');
  v_article := (v_result->'link'->>'articleId')::uuid;
  v_result := public.ticket_knowledge_mutate('sendToRequester',
    '10000000-0000-4000-8000-000000000001', '17000000-0000-4000-8000-000000000001', v_article);
  select body into v_body from public.ticket_comments where id = (v_result->>'commentId')::uuid;
  if v_body like '%kb-image:%' or v_body not like '%[Bild: Menü – im Wissensartikel «VPN einrichten» ansehen]%'
    or v_body not like '%im Bereich «Wissen»%' then
    raise exception 'Unexpected requester comment: %', v_body;
  end if;
  raise notice 'comment: %', v_body;
end;
$$;
reset role;
rollback;

begin;
do $$
declare
  v_tenant uuid := '10000000-0000-4000-8000-000000000001';
  v_root uuid := gen_random_uuid();
  v_child1 uuid := gen_random_uuid();
  v_child2 uuid := gen_random_uuid();
  v_other uuid := gen_random_uuid();
  v_article uuid;
  r record;
begin
  insert into public.knowledge_collections (id, tenant_id, name, slug, parent_id, active) values
    (v_root, v_tenant, 'Wurzel 186', 'wurzel-186', null, true),
    (v_other, v_tenant, 'Andere 186', 'andere-186', null, true);
  insert into public.knowledge_collections (id, tenant_id, name, slug, parent_id, active) values
    (v_child1, v_tenant, 'Kind 1', 'kind-1-186', v_root, true),
    (v_child2, v_tenant, 'Kind 2', 'kind-2-186', v_root, true);
  select id into v_article from public.knowledge_articles where tenant_id = v_tenant limit 1;
  insert into public.knowledge_article_collections (tenant_id, article_id, collection_id) values
    (v_tenant, v_article, v_child1), (v_tenant, v_article, v_root), (v_tenant, v_article, v_other);
  select * into r from public.delete_knowledge_collection(v_tenant, v_root, null);
  if r.collection_id <> v_root or r.deleted_subcategories <> 2 or r.removed_assignments <> 2
    or cardinality(r.deleted_collection_ids) <> 3 then
    raise exception 'Unexpected delete result %', row_to_json(r);
  end if;
  if exists (select 1 from public.knowledge_collections where id in (v_root, v_child1, v_child2))
    or not exists (select 1 from public.knowledge_collections where id = v_other)
    or not exists (select 1 from public.knowledge_articles where id = v_article)
    or (select count(*) from public.knowledge_article_collections where article_id = v_article) <> 1
    or not exists (select 1 from public.audit_logs where entity_id = v_root and action = 'knowledge.collection.deleted') then
    raise exception 'Category subtree was not deleted atomically';
  end if;
  begin
    perform public.delete_knowledge_collection(v_tenant, v_root, null);
    raise exception 'Deleting a missing collection succeeded';
  exception when no_data_found then null;
  end;
  if has_function_privilege('authenticated', 'public.delete_knowledge_collection(uuid, uuid, uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.delete_knowledge_collection(uuid, uuid, uuid)', 'execute') then
    raise exception 'delete_knowledge_collection grants are wrong';
  end if;
end;
$$;
rollback;
SQL
# Follow-up fixes (0188): the requester comments sent before 0186 are
# rewritten once (keeping their timestamps); other comments stay unchanged and
# a replay of the migration changes nothing.
psql -v ON_ERROR_STOP=1 <<'SQL'
do $$
declare
  v_body text;
  v_updated timestamptz;
begin
  select body, updated_at into v_body, v_updated
  from public.ticket_comments where id = 'f1880000-0000-4000-8000-000000000301';
  if v_body like '%kb-image:%'
     or v_body not like '%[Bild: Menü – im Wissensartikel «Drucker verbinden» ansehen]%'
     or v_body not like '%im Bereich «Wissen»%' then
    raise exception 'A requester comment sent before 0186 was not rewritten: %', v_body;
  end if;
  if v_updated <> '2026-01-01 08:00:00+00' then
    raise exception 'Rewriting a requester comment changed its timestamp';
  end if;
  if (select body from public.ticket_comments where id = 'f1880000-0000-4000-8000-000000000302')
       <> 'Eigener Text ![Bild](kb-image:0a1b2c3d-1111-4222-8333-444455556666)'
     or (select body from public.ticket_comments where id = 'f1880000-0000-4000-8000-000000000303')
       not like '%» mit allen Bildern finden Sie im Portal% kb-image:0a1b2c3d-1111-4222-8333-444455556666' then
    raise exception 'A comment that does not need the rewrite was changed';
  end if;
  if not exists (
    select 1 from pg_trigger
    where tgrelid = 'public.ticket_comments'::regclass
      and tgname = 'ticket_comments_updated_at' and tgenabled = 'O'
  ) then
    raise exception 'The updated_at trigger of ticket_comments was not enabled again';
  end if;
end;
$$;
SQL
legacy_requester_comments_before="$(psql -At -c "
  select string_agg(id::text || ':' || md5(body) || ':' || updated_at::text, ',' order by id)
  from public.ticket_comments
  where id::text like 'f1880000-%'
" | tr -d '\n')"
psql -v ON_ERROR_STOP=1 -f "$ROOT_DIR/supabase/migrations/0188_followup_fixes.sql" >/dev/null
legacy_requester_comments_after="$(psql -At -c "
  select string_agg(id::text || ':' || md5(body) || ':' || updated_at::text, ',' order by id)
  from public.ticket_comments
  where id::text like 'f1880000-%'
" | tr -d '\n')"
[[ "$legacy_requester_comments_before" == "$legacy_requester_comments_after" ]]
# Incident clusters (0189): one call clusters the recent readable tickets of
# the signed-in person with the word-overlap rule of recent_similar_tickets,
# without duplicate clusters, the largest first and at most p_limit.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'f1890000-0000-4000-8000-000000000001';
  v_stranger constant uuid := 'f1890000-0000-4000-8000-000000000002';
  v_tenant uuid;
  v_open uuid;
  v_priority uuid;
  v_department uuid;
  v_vpn uuid[];
  v_count integer;
  v_first record;
  v_index integer;
begin
  if has_function_privilege('anon', 'public.recent_incident_clusters(uuid, timestamptz, integer, integer)', 'execute')
     or not has_function_privilege('authenticated', 'public.recent_incident_clusters(uuid, timestamptz, integer, integer)', 'execute')
     or not has_function_privilege('service_role', 'public.recent_incident_clusters(uuid, timestamptz, integer, integer)', 'execute') then
    raise exception 'recent_incident_clusters grants are wrong';
  end if;
  insert into auth.users (id) values (v_owner), (v_stranger);
  v_tenant := public.provision_personal_workspace(v_owner, 'stoerfall@example.ch', 'Störfallteam');
  select id into v_department from public.departments where tenant_id = v_tenant limit 1;
  select id into v_open from public.ticket_statuses where tenant_id = v_tenant and not is_closed order by sort_order limit 1;
  select id into v_priority from public.ticket_priorities where tenant_id = v_tenant limit 1;

  for v_index in 1..6 loop
    insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id, created_at)
    values (v_tenant, v_department, 'S-2026-0000' || v_index, 'VPN Verbindung bricht ab', 'Das VPN trennt die Verbindung im Homeoffice', v_open, v_priority, v_owner, now() - (v_index || ' minutes')::interval)
    returning array_append(coalesce(v_vpn, array[]::uuid[]), id) into v_vpn;
  end loop;
  for v_index in 1..5 loop
    insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id, created_at)
    values (v_tenant, v_department, 'S-2026-0001' || v_index, 'Drucker druckt nicht', 'Der Drucker im Büro druckt keine Seiten', v_open, v_priority, v_owner, now() - ((10 + v_index) || ' minutes')::interval);
  end loop;
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id, created_at)
  values
    (v_tenant, v_department, 'S-2026-00021', 'Passwort vergessen', 'Anmeldung klappt nicht', v_open, v_priority, v_owner, now()),
    (v_tenant, v_department, 'S-2026-00022', 'Monitor flackert', 'Bildschirm flackert', v_open, v_priority, v_owner, now()),
    -- Outside the window: no member.
    (v_tenant, v_department, 'S-2026-00023', 'VPN Verbindung bricht ab', 'VPN trennt die Verbindung', v_open, v_priority, v_owner, now() - interval '5 hours');

  perform set_config('request.jwt.claim.sub', v_owner::text, true);
  select count(*) into v_count from public.recent_incident_clusters(v_tenant, now() - interval '2 hours');
  if v_count <> 2 then
    raise exception 'recent_incident_clusters returned % clusters instead of two', v_count;
  end if;
  select * into v_first from public.recent_incident_clusters(v_tenant, now() - interval '2 hours') limit 1;
  if v_first.ticket_count <> 6 or v_first.subject <> 'VPN Verbindung bricht ab'
     or cardinality(v_first.ticket_ids) <> 6
     or not (v_first.ticket_ids @> v_vpn and v_vpn @> v_first.ticket_ids)
     or jsonb_array_length(v_first.tickets) <> 6
     or v_first.ticket_id <> v_first.ticket_ids[1] then
    raise exception 'The largest incident cluster is wrong: %', row_to_json(v_first);
  end if;
  -- No ticket is part of two clusters.
  select count(*) - count(distinct member) into v_count
  from public.recent_incident_clusters(v_tenant, now() - interval '2 hours') clusters,
    unnest(clusters.ticket_ids) member;
  if v_count <> 0 then
    raise exception 'recent_incident_clusters returned duplicate members';
  end if;
  select count(*) into v_count from public.recent_incident_clusters(v_tenant, now() - interval '2 hours', 5, 1);
  if v_count <> 1 then
    raise exception 'recent_incident_clusters ignored p_limit';
  end if;
  select count(*) into v_count from public.recent_incident_clusters(v_tenant, now() - interval '2 hours', 6, 3);
  if v_count <> 1 then
    raise exception 'recent_incident_clusters ignored p_min_size (% clusters)', v_count;
  end if;
  select count(*) into v_count from public.recent_incident_clusters(v_tenant, now() - interval '2 hours', 7, 3);
  if v_count <> 0 then
    raise exception 'recent_incident_clusters reported a cluster below p_min_size';
  end if;
  -- Merged tickets are no members.
  update public.tickets set merged_into_ticket_id = v_vpn[1] where id = v_vpn[6];
  select ticket_count into v_count from public.recent_incident_clusters(v_tenant, now() - interval '2 hours')
  where subject = 'VPN Verbindung bricht ab';
  if v_count is distinct from 5 then
    raise exception 'A merged ticket was counted in a cluster (% members)', v_count;
  end if;

  perform set_config('request.jwt.claim.sub', v_stranger::text, true);
  if exists (select 1 from public.recent_incident_clusters(v_tenant, now() - interval '2 hours')) then
    raise exception 'recent_incident_clusters answered a person outside the tenant';
  end if;
  perform set_config('request.jwt.claim.sub', '', true);
  if exists (select 1 from public.recent_incident_clusters(v_tenant, now() - interval '2 hours')) then
    raise exception 'recent_incident_clusters answered without a signed-in person';
  end if;
end;
$$;
rollback;
SQL
# Inventory scope check (0190): upsert_inventory_item_scoped rejects an item of a
# department outside p_allowed_department_ids with SQLSTATE ND409.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'f1900000-0000-4000-8000-000000000001';
  v_tenant uuid;
  v_a uuid;
  v_b uuid;
  v_item uuid;
  v_department uuid;
begin
  insert into auth.users (id) values (v_owner);
  v_tenant := public.provision_personal_workspace(v_owner, 'scope0190@example.ch', 'Scope 0190');
  insert into public.departments (tenant_id, key, name, kind)
  values (v_tenant, 'abt-a', 'Abteilung A', 'custom') returning id into v_a;
  insert into public.departments (tenant_id, key, name, kind)
  values (v_tenant, 'abt-b', 'Abteilung B', 'custom') returning id into v_b;
  v_item := public.upsert_inventory_item_scoped(
    p_actor_id => v_owner, p_tenant_id => v_tenant,
    p_client_request_id => 'f1900000-0000-4000-8000-000000000101', p_item_id => null,
    p_article_number => 'scope-1', p_name => 'Monitor', p_category => 'Zubehör',
    p_unit => 'stk', p_tracking_mode => 'quantity', p_minimum_quantity => 0,
    p_target_quantity => 0, p_manufacturer => null, p_model => null, p_supplier => null,
    p_note => null, p_active => true, p_department_id => v_a, p_set_department => true,
    p_allowed_department_ids => array[v_a]);
  -- A create with the same article number from department B is refused.
  begin
    perform public.upsert_inventory_item_scoped(
      p_actor_id => v_owner, p_tenant_id => v_tenant,
      p_client_request_id => 'f1900000-0000-4000-8000-000000000102', p_item_id => null,
      p_article_number => 'scope-1', p_name => 'Monitor B', p_category => 'Zubehör',
      p_unit => 'stk', p_tracking_mode => 'quantity', p_minimum_quantity => 0,
      p_target_quantity => 0, p_manufacturer => null, p_model => null, p_supplier => null,
      p_note => null, p_active => true, p_department_id => v_b, p_set_department => true,
      p_allowed_department_ids => array[v_b]);
    raise exception 'An item of another department was overwritten';
  exception when sqlstate 'ND409' then null;
  end;
  select department_id into v_department from public.inventory_items where id = v_item;
  if v_department is distinct from v_a then
    raise exception 'The refused create changed the department';
  end if;
  -- Within the scope, or unscoped (null), the update still works.
  perform public.upsert_inventory_item_scoped(
    p_actor_id => v_owner, p_tenant_id => v_tenant,
    p_client_request_id => 'f1900000-0000-4000-8000-000000000103', p_item_id => v_item,
    p_article_number => 'scope-1', p_name => 'Monitor 27', p_category => 'Zubehör',
    p_unit => 'stk', p_tracking_mode => 'quantity', p_minimum_quantity => 0,
    p_target_quantity => 0, p_manufacturer => null, p_model => null, p_supplier => null,
    p_note => null, p_active => true, p_allowed_department_ids => array[v_a, v_b]);
  perform public.upsert_inventory_item_scoped(
    p_actor_id => v_owner, p_tenant_id => v_tenant,
    p_client_request_id => 'f1900000-0000-4000-8000-000000000104', p_item_id => v_item,
    p_article_number => 'scope-1', p_name => 'Monitor 27 Zoll', p_category => 'Zubehör',
    p_unit => 'stk', p_tracking_mode => 'quantity', p_minimum_quantity => 0,
    p_target_quantity => 0, p_manufacturer => null, p_model => null, p_supplier => null,
    p_note => null, p_active => true);
  if (select name from public.inventory_items where id = v_item) <> 'Monitor 27 Zoll' then
    raise exception 'Scoped or unscoped edits were not stored';
  end if;
end
$$;
rollback;
SQL

# Supervisor requests (0193): an agent asks another agent of the ticket; the
# question and the answer become internal notes and notifications. Only the
# addressed person can answer, and only once.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'f1930000-0000-4000-8000-000000000001';
  v_lead constant uuid := 'f1930000-0000-4000-8000-000000000002';
  v_stranger constant uuid := 'f1930000-0000-4000-8000-000000000003';
  v_tenant uuid;
  v_ticket uuid;
  v_request uuid;
  v_count integer;
begin
  if has_function_privilege('anon', 'public.create_ticket_supervisor_request(uuid, uuid, text)', 'execute')
     or has_function_privilege('anon', 'public.answer_ticket_supervisor_request(uuid, text)', 'execute') then
    raise exception 'Supervisor request functions are open to anon';
  end if;
  insert into auth.users (id) values (v_owner), (v_lead), (v_stranger);
  v_tenant := public.provision_personal_workspace(v_owner, 'leitung@example.ch', 'Leitungsteam');
  insert into public.user_profiles (id, display_name) values (v_lead, 'Lea Leitung')
    on conflict (id) do update set display_name = excluded.display_name;
  -- The lead gets the same memberships and roles as the owner.
  insert into public.tenant_memberships (tenant_id, user_id, status)
    values (v_tenant, v_lead, 'active');
  insert into public.department_memberships (tenant_id, department_id, user_id, status)
    select tenant_id, department_id, v_lead, status
    from public.department_memberships where tenant_id = v_tenant and user_id = v_owner;
  insert into public.user_role_assignments (tenant_id, user_id, role_id, department_id)
    select tenant_id, v_lead, role_id, department_id
    from public.user_role_assignments where tenant_id = v_tenant and user_id = v_owner;

  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
  select v_tenant, department.id, 'L-2026-00001', 'Lizenz fehlt', 'Bitte Lizenz freigeben',
    (select id from public.ticket_statuses where tenant_id = v_tenant and not is_closed order by sort_order limit 1),
    (select id from public.ticket_priorities where tenant_id = v_tenant limit 1),
    v_owner
  from public.departments department where department.tenant_id = v_tenant limit 1
  returning id into v_ticket;

  perform set_config('request.jwt.claim.sub', v_owner::text, true);
  if not exists (
    select 1 from public.list_ticket_supervisor_candidates(v_ticket) where user_id = v_lead
  ) or exists (
    select 1 from public.list_ticket_supervisor_candidates(v_ticket) where user_id in (v_owner, v_stranger)
  ) then
    raise exception 'Supervisor candidates are wrong';
  end if;
  begin
    perform public.create_ticket_supervisor_request(v_ticket, v_stranger, 'Darf ich?');
    raise exception 'A person outside the tenant could be asked';
  exception when sqlstate '23514' then null;
  end;
  v_request := public.create_ticket_supervisor_request(v_ticket, v_lead, 'Darf ich die Lizenz freigeben?');
  select count(*) into v_count from public.ticket_comments
  where ticket_id = v_ticket and visibility = 'internal' and body like 'Anfrage an Lea Leitung:%';
  if v_count <> 1 then
    raise exception 'The question was not stored as an internal note';
  end if;
  if not exists (
    select 1 from public.ticket_notifications
    where user_id = v_lead and kind = 'ticket.supervisor_request'
      and payload ->> 'requestId' = v_request::text
  ) then
    raise exception 'The addressed person got no notification';
  end if;
  -- The asker cannot answer the own request.
  begin
    perform public.answer_ticket_supervisor_request(v_request, 'Ja');
    raise exception 'The asker answered the own request';
  exception when sqlstate 'P0002' then null;
  end;

  perform set_config('request.jwt.claim.sub', v_lead::text, true);
  perform public.answer_ticket_supervisor_request(v_request, 'Ja, bitte freigeben.');
  if (select status from public.ticket_supervisor_requests where id = v_request) <> 'answered' then
    raise exception 'The request was not marked as answered';
  end if;
  if not exists (
    select 1 from public.ticket_comments
    where ticket_id = v_ticket and author_id = v_lead and visibility = 'internal'
      and body like 'Antwort auf die Anfrage von %Ja, bitte freigeben.'
  ) then
    raise exception 'The answer was not stored as an internal note';
  end if;
  if not exists (
    select 1 from public.ticket_notifications
    where user_id = v_owner and kind = 'ticket.supervisor_answer'
  ) then
    raise exception 'The asker got no answer notification';
  end if;
  begin
    perform public.answer_ticket_supervisor_request(v_request, 'Nochmals');
    raise exception 'A request was answered twice';
  exception when sqlstate '23505' then null;
  end;
  perform set_config('request.jwt.claim.sub', '', true);
end;
$$;
rollback;
SQL

# Status rules (0195): "Neu" is left only with an assignee; no way back to
# "Neu"; merging a duplicate stays possible without an assignee.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'f1950000-0000-4000-8000-000000000001';
  v_tenant uuid;
  v_new uuid;
  v_progress uuid;
  v_closed uuid;
  v_ticket uuid;
  v_duplicate uuid;
begin
  insert into auth.users (id) values (v_owner);
  v_tenant := public.provision_personal_workspace(v_owner, 'status@example.ch', 'Statusteam');
  select id into v_new from public.ticket_statuses where tenant_id = v_tenant and key = 'new';
  select id into v_progress from public.ticket_statuses where tenant_id = v_tenant and not is_closed and key <> 'new' order by sort_order limit 1;
  select id into v_closed from public.ticket_statuses where tenant_id = v_tenant and is_closed order by sort_order limit 1;
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
  select v_tenant, d.id, 'S-2026-00001', 'Neu', 'Neu', v_new,
    (select id from public.ticket_priorities where tenant_id = v_tenant limit 1), v_owner
  from public.departments d where d.tenant_id = v_tenant limit 1
  returning id into v_ticket;
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
  select v_tenant, department_id, 'S-2026-00002', 'Duplikat', 'Duplikat', v_new, priority_id, v_owner
  from public.tickets where id = v_ticket
  returning id into v_duplicate;

  begin
    update public.tickets set status_id = v_progress where id = v_ticket;
    raise exception 'A new ticket left "Neu" without an assignee';
  exception when check_violation then null;
  end;
  update public.tickets set assigned_agent_id = v_owner, status_id = v_progress where id = v_ticket;
  begin
    update public.tickets set status_id = v_new where id = v_ticket;
    raise exception 'A ticket went back to "Neu"';
  exception when check_violation then null;
  end;
  -- Merging closes an unassigned duplicate.
  update public.tickets
  set merged_into_ticket_id = v_ticket, status_id = v_closed, closed_at = now()
  where id = v_duplicate;
end;
$$;
rollback;
SQL

# Employee ticket visibility (0196): an employee reads own tickets (by e-mail
# of the requester contact) and the tickets of direct reports from Entra; a
# colleague without that relation does not.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'f1960000-0000-4000-8000-000000000001';
  v_manager constant uuid := 'f1960000-0000-4000-8000-000000000002';
  v_report constant uuid := 'f1960000-0000-4000-8000-000000000003';
  v_colleague constant uuid := 'f1960000-0000-4000-8000-000000000004';
  v_tenant uuid;
  v_contact uuid;
  v_ticket uuid;
begin
  insert into auth.users (id, email) values
    (v_owner, 'owner@firma.ch'), (v_manager, 'chefin@firma.ch'),
    (v_report, 'mitarbeiter@firma.ch'), (v_colleague, 'kollege@firma.ch');
  v_tenant := public.provision_personal_workspace(v_owner, 'owner@firma.ch', 'Firma');
  insert into public.user_profiles (id, display_name) values
    (v_manager, 'Chefin'), (v_report, 'Mitarbeiter'), (v_colleague, 'Kollege')
    on conflict (id) do nothing;
  insert into public.tenant_memberships (tenant_id, user_id, status) values
    (v_tenant, v_manager, 'active'), (v_tenant, v_report, 'active'),
    (v_tenant, v_colleague, 'active');
  insert into public.tenant_entra_directory_people (tenant_id, entra_object_id, email, display_name, manager_entra_object_id) values
    (v_tenant, 'f1960000-0000-4000-8000-0000000000e1', 'chefin@firma.ch', 'Chefin', null),
    (v_tenant, 'f1960000-0000-4000-8000-0000000000e2', 'mitarbeiter@firma.ch', 'Mitarbeiter', 'f1960000-0000-4000-8000-0000000000e1'),
    (v_tenant, 'f1960000-0000-4000-8000-0000000000e3', 'kollege@firma.ch', 'Kollege', null);
  insert into public.ticket_requesters (tenant_id, email, display_name, source)
    values (v_tenant, 'mitarbeiter@firma.ch', 'Mitarbeiter', 'manual')
    returning id into v_contact;
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id, requester_contact_id)
  select v_tenant, d.id, 'E-2026-00001', 'Drucker', 'Druckt nicht',
    (select id from public.ticket_statuses where tenant_id = v_tenant order by sort_order limit 1),
    (select id from public.ticket_priorities where tenant_id = v_tenant limit 1),
    v_owner, v_contact
  from public.departments d where d.tenant_id = v_tenant limit 1
  returning id into v_ticket;

  perform set_config('request.jwt.claim.sub', v_report::text, true);
  if not public.can_read_ticket(v_ticket) then
    raise exception 'The requester (by e-mail) cannot read the own ticket';
  end if;
  perform set_config('request.jwt.claim.sub', v_manager::text, true);
  if not public.can_read_ticket(v_ticket) then
    raise exception 'The manager cannot read the ticket of a direct report';
  end if;
  perform set_config('request.jwt.claim.sub', v_colleague::text, true);
  if public.can_read_ticket(v_ticket) then
    raise exception 'A colleague without a manager relation reads the ticket';
  end if;
  perform set_config('request.jwt.claim.sub', '', true);
end;
$$;
rollback;
SQL

# 0202: supervisor role, handover and alert jobs run without errors; a new
# assignment to an absent agent goes to the stand-in when allowed.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_role uuid;
  v_ticket uuid;
  v_agent uuid;
  v_delegate uuid;
  v_department uuid;
begin
  select id into v_tenant from public.tenants order by created_at limit 1;
  select id into v_role from public.roles
  where tenant_id = v_tenant and name = 'Vorgesetzter Agent' and scope = 'department';
  if v_role is null then
    raise exception 'Role Vorgesetzter Agent was not seeded';
  end if;
  if not exists (
    select 1 from public.role_permissions
    where role_id = v_role and permission_code = 'team.supervise'
  ) then
    raise exception 'Role Vorgesetzter Agent lacks team.supervise';
  end if;
  perform public.delegation_send_handover_notifications();
  perform public.supervisor_send_ticket_alerts();

  -- Redirect: pick a ticket and two department agents, if the fixtures have them.
  select ticket.id, ticket.department_id into v_ticket, v_department
  from public.tickets ticket
  where ticket.tenant_id = v_tenant and ticket.assigned_team_id is null
  limit 1;
  select dm.user_id into v_agent from public.department_memberships dm
  where dm.department_id = v_department and dm.status = 'active'
  order by dm.user_id limit 1;
  select dm.user_id into v_delegate from public.department_memberships dm
  where dm.department_id = v_department and dm.status = 'active' and dm.user_id <> v_agent
  order by dm.user_id limit 1;
  if v_ticket is null or v_agent is null or v_delegate is null then
    return;
  end if;
  update public.agent_delegations set ended_at = timezone('utc', now())
  where tenant_id = v_tenant and agent_id = v_agent and ended_at is null;
  insert into public.agent_delegations (tenant_id, agent_id, delegate_id, starts_at, ends_at, created_by)
  values (v_tenant, v_agent, v_delegate, timezone('utc', now()) - interval '1 hour',
    timezone('utc', now()) + interval '1 day', v_agent);
  update public.tickets set assigned_agent_id = null where id = v_ticket;
  update public.tickets set assigned_agent_id = v_agent where id = v_ticket;
  if public.user_has_ticket_permission_for(v_delegate, v_tenant, v_department, 'ticket.read.department')
    or public.user_has_ticket_permission_for(v_delegate, v_tenant, v_department, 'ticket.read.assigned') then
    if (select assigned_agent_id from public.tickets where id = v_ticket) <> v_delegate then
      raise exception 'Assignment to an absent agent was not redirected to the stand-in';
    end if;
  elsif (select assigned_agent_id from public.tickets where id = v_ticket) <> v_agent then
    raise exception 'Assignment was redirected to a stand-in without access';
  end if;
end;
$$;
rollback;
SQL

# 0204: watchers are notified about status changes, reassignment and new
# comments, but never about their own changes.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_ticket record;
  v_watcher uuid;
  v_other uuid;
  v_status uuid;
  v_count integer;
begin
  select ticket.id, ticket.tenant_id, ticket.department_id, ticket.status_id
  into v_ticket
  from public.tickets ticket
  where ticket.assigned_team_id is null
  limit 1;
  if v_ticket.id is null then
    return;
  end if;
  select dm.user_id into v_watcher from public.department_memberships dm
  where dm.department_id = v_ticket.department_id and dm.status = 'active'
    and public.ticket_notification_recipient_authorized(v_ticket.tenant_id, v_ticket.id, dm.user_id)
  order by dm.user_id limit 1;
  -- A second person writes the comments and changes the status.
  v_other := gen_random_uuid();
  insert into auth.users (id, email) values (v_other, 'watch-actor@example.ch');
  insert into public.user_profiles (id, display_name) values (v_other, 'Kollegin')
    on conflict (id) do nothing;
  if v_watcher is null then
    return;
  end if;
  -- Statuses other than «Neu» need an assignee.
  update public.tickets set assigned_agent_id = v_watcher where id = v_ticket.id;
  insert into public.ticket_watchers (ticket_id, user_id) values (v_ticket.id, v_watcher)
  on conflict do nothing;

  select status.id into v_status from public.ticket_statuses status
  where status.tenant_id = v_ticket.tenant_id and status.id <> v_ticket.status_id
  order by status.sort_order limit 1;
  update public.tickets set status_id = v_status where id = v_ticket.id;
  select count(*) into v_count from public.ticket_notifications
  where user_id = v_watcher and ticket_id = v_ticket.id and kind = 'ticket.watch.status';
  if v_count <> 1 then
    raise exception 'Watcher got % status notifications instead of 1', v_count;
  end if;

  insert into public.ticket_comments (ticket_id, author_id, visibility, body)
  values (v_ticket.id, v_other, 'internal', 'Interne Notiz für Beobachtende');
  select count(*) into v_count from public.ticket_notifications
  where user_id = v_watcher and ticket_id = v_ticket.id and kind = 'ticket.watch.comment';
  if v_count <> 1 then
    raise exception 'Watcher got % comment notifications instead of 1', v_count;
  end if;

  -- Own comment: no notification for the author.
  insert into public.ticket_comments (ticket_id, author_id, visibility, body)
  values (v_ticket.id, v_watcher, 'internal', 'Eigene Notiz');
  select count(*) into v_count from public.ticket_notifications
  where user_id = v_watcher and ticket_id = v_ticket.id and kind = 'ticket.watch.comment';
  if v_count <> 1 then
    raise exception 'Watcher was notified about their own comment';
  end if;

  if public.push_notification_category('ticket.watch.status') <> 'mention' then
    raise exception 'Watch notifications have no push category';
  end if;
  raise notice 'watch notification checks ran';
end;
$$;
rollback;
SQL

# 0344: Wochenenden zählen beim Ticket-Ablauf nicht mit.
psql -v ON_ERROR_STOP=1 <<'SQL'
do $$
declare
  v_interval interval;
begin
  -- Freitag 15:00 bis Montag 15:00 sind 24 Stunden Werktagszeit (Fr 9 h + Mo 15 h).
  v_interval := public.working_time_between(
    timestamp '2026-11-13 15:00' at time zone 'Europe/Zurich',
    timestamp '2026-11-16 15:00' at time zone 'Europe/Zurich');
  if v_interval <> interval '24 hours' then
    raise exception 'working_time_between Wochenende: % statt 24 Stunden', v_interval;
  end if;
  -- Mitte der Woche zählt voll.
  v_interval := public.working_time_between(
    timestamp '2026-11-10 08:00' at time zone 'Europe/Zurich',
    timestamp '2026-11-12 08:00' at time zone 'Europe/Zurich');
  if v_interval <> interval '48 hours' then
    raise exception 'working_time_between Wochentage: % statt 48 Stunden', v_interval;
  end if;
  -- Nur Wochenende: null; umgekehrte Reihenfolge: null.
  if public.working_time_between(
       timestamp '2026-11-14 08:00' at time zone 'Europe/Zurich',
       timestamp '2026-11-15 20:00' at time zone 'Europe/Zurich') <> interval '0'
     or public.working_time_between(now(), now() - interval '1 day') <> interval '0' then
    raise exception 'working_time_between: Wochenende oder umgekehrte Reihenfolge nicht null';
  end if;
  -- Der Erinnerungstext zählt in Werktagen und folgt der Anrede.
  if position('Ist Ihr Problem' in pg_get_functiondef('public.ticket_lifecycle_run()'::regprocedure)) = 0
     or position('Ist dein Problem' in pg_get_functiondef('public.ticket_lifecycle_run()'::regprocedure)) = 0
     or position('weiteren Werktagen' in pg_get_functiondef('public.ticket_lifecycle_run()'::regprocedure)) = 0 then
    raise exception 'ticket_lifecycle_run: Anrede oder Werktage im Erinnerungstext fehlen';
  end if;
  raise notice 'lifecycle working-day checks ran';
end;
$$;
SQL

# 0205: lifecycle run reminds, solves and closes according to the settings.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_ticket record;
  v_agent uuid;
  v_waiting uuid;
  v_result jsonb;
  v_key text;
begin
  select ticket.id, ticket.tenant_id, ticket.department_id into v_ticket
  from public.tickets ticket where ticket.closed_at is null limit 1;
  if v_ticket.id is null then
    raise exception 'lifecycle test: no ticket';
  end if;
  select dm.user_id into v_agent from public.department_memberships dm
  where dm.department_id = v_ticket.department_id and dm.status = 'active' limit 1;
  select id into v_waiting from public.ticket_statuses
  where tenant_id = v_ticket.tenant_id and key in ('waiting_customer', 'waiting')
  order by key desc limit 1;
  if v_agent is null or v_waiting is null then
    raise exception 'lifecycle test: fixtures missing (agent %, waiting %)', v_agent, v_waiting;
  end if;
  update public.tickets set assigned_agent_id = v_agent where id = v_ticket.id;
  update public.tickets set status_id = v_waiting,
    waiting_since = timezone('utc', now()) - interval '30 days', waiting_reminder_sent_at = null
  where id = v_ticket.id;
  insert into public.ticket_lifecycle_settings (tenant_id, waiting_reminder_enabled,
    waiting_reminder_days, waiting_resolve_enabled, waiting_resolve_days,
    resolved_close_enabled, resolved_close_days)
  values (v_ticket.tenant_id, true, 3, false, 7, true, 5)
  on conflict (tenant_id) do update set waiting_reminder_enabled = true,
    waiting_resolve_enabled = false, resolved_close_enabled = true;

  v_result := public.ticket_lifecycle_run();
  if (v_result ->> 'reminders')::integer < 1 or not exists (
    select 1 from public.ticket_comments where ticket_id = v_ticket.id
      and visibility = 'external' and body like '%Automatische Erinnerung%') then
    raise exception 'lifecycle test: no reminder (%)', v_result;
  end if;
  -- A second run does not remind again.
  v_result := public.ticket_lifecycle_run();
  if (select count(*) from public.ticket_comments where ticket_id = v_ticket.id
      and body like '%Automatische Erinnerung%') <> 1 then
    raise exception 'lifecycle test: reminder sent twice';
  end if;

  -- The requester answers: the ticket goes back to «In Bearbeitung».
  insert into public.ticket_comments (ticket_id, author_id, visibility, body)
  select v_ticket.id, ticket.requester_id, 'external', 'Hier die Antwort'
  from public.tickets ticket where ticket.id = v_ticket.id;
  select status.key into v_key from public.tickets ticket
  join public.ticket_statuses status on status.id = ticket.status_id where ticket.id = v_ticket.id;
  if v_key <> 'in_progress' then
    raise exception 'lifecycle test: requester reply did not end waiting, status %', v_key;
  end if;
  update public.tickets set status_id = v_waiting,
    waiting_since = timezone('utc', now()) - interval '30 days'
  where id = v_ticket.id;

  update public.ticket_lifecycle_settings set waiting_resolve_enabled = true
  where tenant_id = v_ticket.tenant_id;
  perform public.ticket_lifecycle_run();
  select status.key into v_key from public.tickets ticket
  join public.ticket_statuses status on status.id = ticket.status_id where ticket.id = v_ticket.id;
  if v_key <> 'resolved' then
    raise exception 'lifecycle test: not solved, status %', v_key;
  end if;

  update public.tickets set resolved_at = timezone('utc', now()) - interval '30 days'
  where id = v_ticket.id;
  perform public.ticket_lifecycle_run();
  select status.key into v_key from public.tickets ticket
  join public.ticket_statuses status on status.id = ticket.status_id where ticket.id = v_ticket.id;
  if v_key <> 'closed' then
    raise exception 'lifecycle test: not closed, status %', v_key;
  end if;
  raise notice 'lifecycle checks ran';
end;
$$;
rollback;
SQL

# 0206: department sub-tasks are added to new onboarding/offboarding entries.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid := '10000000-0000-4000-8000-000000000001';
  v_user uuid := '00000000-0000-4000-8000-000000000002';
  v_template uuid;
  v_department uuid;
  v_entry uuid;
  v_count integer;
begin
  select id into v_template from public.onboarding_templates
  where tenant_id = v_tenant and template_key = 'standard';
  select id into v_department from public.departments where tenant_id = v_tenant limit 1;
  insert into public.onboarding_department_tasks (tenant_id, kind, department_id, title, due_offset_days)
  values (v_tenant, 'offboarding', v_department, 'Badge zurücknehmen', 0),
         (v_tenant, 'onboarding', v_department, 'Willkommenspaket', -2);
  v_entry := public.create_onboarding_entry_with_kind(
    v_tenant, 'Austritt Test', current_date + 10, 'ICT', 'Test',
    v_user, v_user, v_template, v_user, 'offboarding');
  set constraints all immediate;
  select count(*) into v_count from public.onboarding_tasks
  where entry_id = v_entry and department_id = v_department and responsible_user_id is null;
  if v_count <> 1 then
    raise exception 'offboarding entry got % department tasks instead of 1', v_count;
  end if;
  if not exists (select 1 from public.onboarding_tasks where entry_id = v_entry
      and title = 'Badge zurücknehmen') then
    raise exception 'offboarding task missing';
  end if;
  if (select kind from public.onboarding_entries where id = v_entry) <> 'offboarding' then
    raise exception 'entry kind not stored';
  end if;
  raise notice 'onboarding department checks ran';
end;
$$;
rollback;
SQL

# 0207: ticket rules set priority and watchers on new tickets and skip
# invalid targets without blocking creation.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_template record;
  v_priority uuid;
  v_watcher uuid;
  v_new_id uuid := gen_random_uuid();
  v_ticket record;
begin
  select * into v_template from public.tickets where closed_at is null limit 1;
  select id into v_priority from public.ticket_priorities
  where tenant_id = v_template.tenant_id and id <> v_template.priority_id limit 1;
  select dm.user_id into v_watcher from public.department_memberships dm
  where dm.department_id = v_template.department_id and dm.status = 'active' limit 1;
  insert into public.ticket_rules (tenant_id, name, conditions, actions)
  values (v_template.tenant_id, 'Drucker dringend',
    jsonb_build_object('keywords', jsonb_build_array('Druckerstau'),
      'departmentIds', jsonb_build_array(v_template.department_id)),
    jsonb_build_object('priorityId', v_priority,
      'teamId', gen_random_uuid(),
      'watcherIds', jsonb_build_array(v_watcher)));
  insert into public.tickets (id, tenant_id, department_id, ticket_number, subject, description,
    status_id, priority_id, requester_id)
  values (v_new_id, v_template.tenant_id, v_template.department_id, 'RULE-TEST-1',
    'Druckerstau im 2. Stock', 'Bitte helfen', v_template.status_id,
    v_template.priority_id, v_template.requester_id);
  select * into v_ticket from public.tickets where id = v_new_id;
  if v_ticket.priority_id <> v_priority then
    raise exception 'rule test: priority not set';
  end if;
  if v_ticket.assigned_team_id is not null then
    raise exception 'rule test: invalid team was applied';
  end if;
  if v_watcher is not null and public.ticket_notification_recipient_authorized(
      v_template.tenant_id, v_new_id, v_watcher)
    and not exists (select 1 from public.ticket_watchers where ticket_id = v_new_id and user_id = v_watcher) then
    raise exception 'rule test: watcher not added';
  end if;
  if (select applied_count from public.ticket_rules where name = 'Drucker dringend') <> 1 then
    raise exception 'rule test: applied count not updated';
  end if;
  -- Not matching: other text.
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description,
    status_id, priority_id, requester_id)
  values (v_template.tenant_id, v_template.department_id, 'RULE-TEST-2',
    'Passwort vergessen', 'Bitte helfen', v_template.status_id,
    v_template.priority_id, v_template.requester_id);
  if (select applied_count from public.ticket_rules where name = 'Drucker dringend') <> 1 then
    raise exception 'rule test: rule applied without keyword';
  end if;
  raise notice 'ticket rule checks ran';
end;
$$;
rollback;
SQL

# 0211: infrastructure devices with lifecycle dates create due notices once.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_asset uuid;
  v_switch uuid;
begin
  select id into v_tenant from public.tenants order by created_at limit 1;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'Core-Switch', 'switch', 'active') returning id into v_switch;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'AP Büro 1', 'access_point', 'active') returning id into v_asset;
  insert into public.asset_infrastructure (asset_id, tenant_id, category)
  values (v_switch, v_tenant, 'switch');
  insert into public.asset_infrastructure (asset_id, tenant_id, category, ip_address,
    uplink_asset_id, uplink_port, warranty_until, maintenance_interval_months, last_maintenance_on)
  values (v_asset, v_tenant, 'access_point', '10.0.0.21', v_switch, 'Gi1/0/12',
    current_date + 10, 12, current_date - 400);
  perform public.infrastructure_send_due_notices();
  if (select count(*) from public.infrastructure_due_notices where asset_id = v_asset) <> 2 then
    raise exception 'infrastructure test: expected warranty and maintenance notices';
  end if;
  perform public.infrastructure_send_due_notices();
  if (select count(*) from public.infrastructure_due_notices where asset_id = v_asset) <> 2 then
    raise exception 'infrastructure test: notices repeated';
  end if;
  begin
    update public.asset_infrastructure set uplink_asset_id = v_asset where asset_id = v_asset;
    raise exception 'infrastructure test: own uplink accepted';
  exception when check_violation then
    null;
  end;
  raise notice 'infrastructure checks ran';
end;
$$;
rollback;
SQL

# 0213: overload warnings mark agents with a clear excess of open tickets once.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_template public.tickets;
  v_agent uuid;
  v_index integer;
begin
  select ticket.* into v_template
  from public.tickets ticket
  join public.ticket_statuses status on status.id = ticket.status_id and not status.is_closed
  where ticket.department_id is not null
  limit 1;
  select dm.user_id into v_agent from public.department_memberships dm
  where dm.department_id = v_template.department_id and dm.status = 'active' limit 1;
  if v_agent is null then
    raise exception 'overload test: no department member';
  end if;
  for v_index in 1..12 loop
    insert into public.tickets (tenant_id, department_id, ticket_number, subject, description,
      status_id, priority_id, requester_id, assigned_agent_id)
    values (v_template.tenant_id, v_template.department_id, 'LOAD-' || v_index,
      'Last ' || v_index, 'Test', v_template.status_id, v_template.priority_id,
      v_template.requester_id, v_agent);
  end loop;
  perform public.team_overload_warnings_run();
  if not exists (
    select 1 from public.team_overload_notices
    where agent_id = v_agent and department_id = v_template.department_id
  ) then
    raise exception 'overload test: no warning recorded';
  end if;
  perform public.team_overload_warnings_run();
  if (select count(*) from public.team_overload_notices
      where agent_id = v_agent and department_id = v_template.department_id) <> 1 then
    raise exception 'overload test: warning repeated';
  end if;
  insert into public.team_skills (tenant_id, name) values (v_template.tenant_id, 'Netzwerk');
  begin
    insert into public.team_skills (tenant_id, name) values (v_template.tenant_id, ' netzwerk ');
    raise exception 'overload test: duplicate skill accepted';
  exception when unique_violation then
    null;
  end;
  raise notice 'team leadership checks ran';
end;
$$;
rollback;
SQL

# 0215: maintenance windows are announced once; done device tasks log maintenance.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_service uuid;
  v_window uuid;
  v_asset uuid;
  v_template uuid;
  v_occurrence uuid;
begin
  select tenant_id into v_tenant from public.tenant_memberships
  where status = 'active' order by created_at limit 1;
  select id into v_service from public.services where tenant_id = v_tenant limit 1;
  if v_service is null then
    insert into public.services (tenant_id, name) values (v_tenant, 'Netzwerk')
    returning id into v_service;
  end if;
  insert into public.service_status_maintenances (tenant_id, title, starts_at, ends_at, public_enabled)
  values (v_tenant, 'Firmware Core-Switch', timezone('utc', now()) + interval '2 hours',
    timezone('utc', now()) + interval '4 hours', true)
  returning id into v_window;
  insert into public.service_status_maintenance_services (tenant_id, maintenance_id, service_id)
  values (v_tenant, v_window, v_service);
  perform public.maintenance_announce_run();
  if not exists (
    select 1 from public.ticket_notifications
    where kind = 'maintenance.upcoming' and payload ->> 'maintenanceId' = v_window::text
  ) then
    raise exception 'maintenance test: no announcement';
  end if;
  if (select announced_at from public.service_status_maintenances where id = v_window) is null then
    raise exception 'maintenance test: announced_at not set';
  end if;
  if public.maintenance_announce_run() <> 0 then
    raise exception 'maintenance test: announced twice';
  end if;

  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'Firewall', 'firewall', 'active') returning id into v_asset;
  insert into public.service_task_templates (tenant_id, title, recurrence, starts_on, checklist)
  values (v_tenant, 'Wartung: Firewall', '{"frequency":"monthly","interval":6}'::jsonb,
    current_date, '[{"id":"w1","label":"Firmware"}]'::jsonb)
  returning id into v_template;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, service_task_template_id,
    maintenance_checklist)
  values (v_asset, v_tenant, 'firewall', v_template, '["Firmware"]'::jsonb);
  insert into public.service_task_occurrences (tenant_id, template_id, scheduled_on, due_on, due_at,
    visible_from, checklist)
  values (v_tenant, v_template, current_date, current_date, timezone('utc', now()),
    current_date, '[{"id":"w1","label":"Firmware","done":true}]'::jsonb)
  returning id into v_occurrence;
  update public.service_task_occurrences
  set status = 'done', completed_at = timezone('utc', now()), note = 'Version 7.2'
  where id = v_occurrence;
  if not exists (
    select 1 from public.asset_maintenance_log
    where asset_id = v_asset and note like 'Wartung gemäss Checkliste erledigt%1/1 Punkte%Version 7.2'
  ) then
    raise exception 'maintenance test: service task not logged';
  end if;
  if (select last_maintenance_on from public.asset_infrastructure where asset_id = v_asset) is null then
    raise exception 'maintenance test: last maintenance not updated';
  end if;
  raise notice 'infrastructure workflow checks ran';
end;
$$;
rollback;
SQL

# 0216: completing an offboarding return task closes the device assignment
# and moves the device back to stock with a documented reason.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid := '10000000-0000-4000-8000-000000000001';
  v_user uuid := '00000000-0000-4000-8000-000000000002';
  v_template uuid;
  v_entry uuid;
  v_requester uuid;
  v_other_requester uuid;
  v_notebook uuid;
  v_phone uuid;
  v_monitor uuid;
  v_notebook_assignment uuid;
  v_phone_assignment uuid;
  v_monitor_assignment uuid;
  v_monitor_new_assignment uuid;
  v_task_notebook uuid := gen_random_uuid();
  v_task_phone uuid := gen_random_uuid();
  v_task_monitor uuid := gen_random_uuid();
  v_position integer;
begin
  select id into v_template from public.onboarding_templates
  where tenant_id = v_tenant and template_key = 'standard';
  v_entry := public.create_onboarding_entry_with_kind(
    v_tenant, 'Rückgabe Test', current_date + 5, 'ICT', 'Test',
    v_user, v_user, v_template, v_user, 'offboarding');
  set constraints all immediate;
  insert into public.ticket_requesters (tenant_id, display_name, source)
  values (v_tenant, 'Rückgabe Test', 'manual') returning id into v_requester;
  insert into public.ticket_requesters (tenant_id, display_name, source)
  values (v_tenant, 'Nachfolge Test', 'manual') returning id into v_other_requester;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'Notebook Rückgabe', 'other', 'active') returning id into v_notebook;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'Telefon Rückgabe', 'other', 'repair') returning id into v_phone;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'Monitor Rückgabe', 'other', 'active') returning id into v_monitor;
  insert into public.asset_assignments (tenant_id, asset_id, requester_id)
  values (v_tenant, v_notebook, v_requester) returning id into v_notebook_assignment;
  insert into public.asset_assignments (tenant_id, asset_id, requester_id)
  values (v_tenant, v_phone, v_requester) returning id into v_phone_assignment;
  insert into public.asset_assignments (tenant_id, asset_id, requester_id)
  values (v_tenant, v_monitor, v_requester) returning id into v_monitor_assignment;
  select max(position) into v_position from public.onboarding_tasks where entry_id = v_entry;
  insert into public.onboarding_tasks (id, tenant_id, entry_id, title, due_on, responsible_user_id, position)
  values
    (v_task_notebook, v_tenant, v_entry, 'Rückgabe: Notebook', current_date + 5, v_user, v_position + 1),
    (v_task_phone, v_tenant, v_entry, 'Rückgabe: Telefon', current_date + 5, v_user, v_position + 2),
    (v_task_monitor, v_tenant, v_entry, 'Rückgabe: Monitor', current_date + 5, v_user, v_position + 3);
  insert into public.onboarding_asset_returns (tenant_id, task_id, assignment_id, asset_id) values
    (v_tenant, v_task_notebook, v_notebook_assignment, v_notebook),
    (v_tenant, v_task_phone, v_phone_assignment, v_phone),
    (v_tenant, v_task_monitor, v_monitor_assignment, v_monitor);

  begin
    insert into public.onboarding_asset_returns (tenant_id, task_id, assignment_id, asset_id)
    values (v_tenant, v_task_phone, v_notebook_assignment, v_notebook);
    raise exception 'offboarding return test: duplicate return link accepted';
  exception when unique_violation then
    null;
  end;

  -- Status changes short of completion leave the device untouched.
  update public.onboarding_tasks set status = 'in_progress' where id = v_task_notebook;
  if (select returned_at from public.asset_assignments where id = v_notebook_assignment) is not null then
    raise exception 'offboarding return test: in-progress task returned the device';
  end if;

  update public.onboarding_tasks set status = 'completed', completed_at = now()
  where id in (v_task_notebook, v_task_phone);
  if exists (select 1 from public.asset_assignments
      where id in (v_notebook_assignment, v_phone_assignment) and returned_at is null) then
    raise exception 'offboarding return test: assignment not returned';
  end if;
  if (select lifecycle_state from public.assets where id = v_notebook) <> 'stock'
    or (select lifecycle_state from public.assets where id = v_phone) <> 'stock' then
    raise exception 'offboarding return test: device not back in stock';
  end if;
  if (select count(*) from public.asset_lifecycle_events
      where asset_id in (v_notebook, v_phone) and next_state = 'stock'
        and reason = 'Rückgabe beim Austritt') <> 2 then
    raise exception 'offboarding return test: lifecycle history without reason';
  end if;
  if (select previous_state from public.asset_lifecycle_events
      where asset_id = v_phone and next_state = 'stock') <> 'repair' then
    raise exception 'offboarding return test: lifecycle history lost previous state';
  end if;

  -- The monitor came back earlier and went to somebody else: completing the
  -- late task must not take it away from the new holder.
  update public.asset_assignments set returned_at = now() where id = v_monitor_assignment;
  insert into public.asset_assignments (tenant_id, asset_id, requester_id)
  values (v_tenant, v_monitor, v_other_requester) returning id into v_monitor_new_assignment;
  update public.onboarding_tasks set status = 'completed', completed_at = now()
  where id = v_task_monitor;
  if (select returned_at from public.asset_assignments where id = v_monitor_new_assignment) is not null
    or (select lifecycle_state from public.assets where id = v_monitor) <> 'active' then
    raise exception 'offboarding return test: reassigned device was touched';
  end if;

  -- Reopening and completing again stays idempotent.
  update public.onboarding_tasks set status = 'open', completed_at = null where id = v_task_notebook;
  update public.onboarding_tasks set status = 'completed', completed_at = now() where id = v_task_notebook;
  if (select count(*) from public.asset_lifecycle_events
      where asset_id = v_notebook and next_state = 'stock') <> 1 then
    raise exception 'offboarding return test: repeated completion changed history';
  end if;
  raise notice 'offboarding return checks ran';
end;
$$;
rollback;
SQL

# 0217: ticket templates with form fields, conditional checklist items and
# stored answers.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_ticket record;
  v_other_tenant uuid;
  v_template uuid;
  v_answers jsonb := '{"person": "Erika Muster", "modell": "Standard", "docking": true}'::jsonb;
  v_created integer;
begin
  select * into v_ticket from public.tickets limit 1;
  select id into v_other_tenant from public.tenants where id <> v_ticket.tenant_id limit 1;
  insert into public.ticket_templates (tenant_id, name, subject_template, description_template)
  values (v_ticket.tenant_id, 'Neuer Laptop (Formulartest)', 'Neuer Laptop', 'Bitte vorbereiten.')
  returning id into v_template;
  insert into public.ticket_template_fields
    (tenant_id, template_id, key, label, field_type, required, options, position, condition)
  values
    (v_ticket.tenant_id, v_template, 'person', 'Name der Person', 'text', true, '{}', 0, null),
    (v_ticket.tenant_id, v_template, 'modell', 'Modell', 'select', true,
      array['Standard', 'Entwickler'], 1, null),
    (v_ticket.tenant_id, v_template, 'docking', 'Docking-Station nötig', 'checkbox', false, '{}', 2, null),
    (v_ticket.tenant_id, v_template, 'docking_typ', 'Typ', 'text', false, '{}', 3,
      '{"fieldKey": "docking", "equals": "true"}'::jsonb);
  insert into public.ticket_template_checklist_items (tenant_id, template_id, description, position, condition)
  values
    (v_ticket.tenant_id, v_template, 'Laptop bestellen', 0, null),
    (v_ticket.tenant_id, v_template, 'Docking-Station bestellen', 1,
      '{"fieldKey": "docking", "equals": "true"}'::jsonb),
    (v_ticket.tenant_id, v_template, 'Entwicklerlizenz', 2,
      '{"fieldKey": "modell", "equals": "Entwickler"}'::jsonb);

  select count(*) into v_created from public.ticket_template_checklist_items
  where template_id = v_template and public.ticket_template_condition_holds(condition, v_answers);
  if v_created <> 2 then
    raise exception 'template form test: expected 2 applicable checklist items, got %', v_created;
  end if;
  if public.ticket_template_condition_holds('{"fieldKey": "docking", "equals": "true"}'::jsonb, '{}'::jsonb) then
    raise exception 'template form test: missing answer matched';
  end if;
  if not public.ticket_template_condition_holds('{"fieldKey": "modell", "equals": "Standard"}'::jsonb,
      '{"modell": " Standard "}'::jsonb) then
    raise exception 'template form test: trimmed text did not match';
  end if;

  begin
    insert into public.ticket_template_fields (tenant_id, template_id, key, label, field_type)
    values (v_ticket.tenant_id, v_template, 'person', 'Doppelt', 'text');
    raise exception 'template form test: duplicate key accepted';
  exception when unique_violation then null;
  end;
  begin
    insert into public.ticket_template_fields (tenant_id, template_id, key, label, field_type)
    values (v_ticket.tenant_id, v_template, 'auswahl', 'Auswahl', 'select');
    raise exception 'template form test: select without options accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.ticket_template_fields (tenant_id, template_id, key, label, field_type, condition)
    values (v_ticket.tenant_id, v_template, 'kaputt', 'Kaputt', 'text', '{"fieldKey": "x"}'::jsonb);
    raise exception 'template form test: invalid condition accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.ticket_template_fields (tenant_id, template_id, key, label, field_type, condition)
    values (v_ticket.tenant_id, v_template, 'selbst', 'Selbst', 'text',
      '{"fieldKey": "selbst", "equals": "x"}'::jsonb);
    raise exception 'template form test: self condition accepted';
  exception when check_violation then null;
  end;
  begin
    update public.ticket_template_checklist_items set condition = '[]'::jsonb
    where template_id = v_template and position = 0;
    raise exception 'template form test: invalid checklist condition accepted';
  exception when check_violation then null;
  end;
  if v_other_tenant is not null then
    begin
      insert into public.ticket_template_fields (tenant_id, template_id, key, label, field_type)
      values (v_other_tenant, v_template, 'fremd', 'Fremd', 'text');
      raise exception 'template form test: cross-tenant field accepted';
    exception when foreign_key_violation then null;
    end;
    begin
      insert into public.ticket_form_answers (ticket_id, tenant_id, template_id, answers)
      values (v_ticket.id, v_other_tenant, null, '{}'::jsonb);
      raise exception 'template form test: cross-tenant answers accepted';
    exception when foreign_key_violation then null;
    end;
  end if;

  insert into public.ticket_form_answers (ticket_id, tenant_id, template_id, answers, fields)
  values (v_ticket.id, v_ticket.tenant_id, v_template, v_answers,
    '[{"key": "person", "label": "Name der Person", "fieldType": "text"}]'::jsonb);
  begin
    insert into public.ticket_form_answers (ticket_id, tenant_id, template_id, answers)
    values (v_ticket.id, v_ticket.tenant_id, v_template, '[]'::jsonb);
    raise exception 'template form test: second or non-object answers accepted';
  exception when unique_violation or check_violation then null;
  end;

  if has_table_privilege('authenticated', 'public.ticket_template_fields', 'select')
    or has_table_privilege('anon', 'public.ticket_template_fields', 'select')
    or has_table_privilege('authenticated', 'public.ticket_form_answers', 'insert')
    or has_table_privilege('anon', 'public.ticket_form_answers', 'select')
    or not has_table_privilege('authenticated', 'public.ticket_form_answers', 'select') then
    raise exception 'template form test: unexpected browser privileges';
  end if;
  if (
    select count(*) from pg_class
    where oid in ('public.ticket_template_fields'::regclass, 'public.ticket_form_answers'::regclass)
      and relrowsecurity and relforcerowsecurity
  ) <> 2 then
    raise exception 'template form test: row level security not forced';
  end if;

  -- Deleting the template removes its fields and keeps the answers.
  delete from public.ticket_templates where id = v_template;
  if exists (select 1 from public.ticket_template_fields where template_id = v_template) then
    raise exception 'template form test: fields survived template deletion';
  end if;
  if (select template_id from public.ticket_form_answers where ticket_id = v_ticket.id) is not null then
    raise exception 'template form test: answers kept a deleted template';
  end if;
  raise notice 'ticket template form checks ran';
end;
$$;
rollback;
SQL

# 0219: time rules apply once, renewals create one ticket, triage queues tickets.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_template public.tickets;
  v_priority uuid;
  v_rule uuid;
  v_ticket uuid := gen_random_uuid();
  v_asset uuid;
  v_requester_exists boolean;
begin
  select ticket.* into v_template
  from public.tickets ticket
  join public.ticket_statuses status on status.id = ticket.status_id and not status.is_closed
  where ticket.department_id is not null
  limit 1;
  select id into v_priority from public.ticket_priorities
  where tenant_id = v_template.tenant_id and id <> v_template.priority_id limit 1;

  insert into public.ticket_rules (tenant_id, name, conditions, actions)
  values (v_template.tenant_id, 'Nicht zugewiesen nach 1 h',
    jsonb_build_object('trigger', 'time', 'time', jsonb_build_object('kind', 'unassigned', 'hours', 1),
      'departmentIds', jsonb_build_array(v_template.department_id)),
    jsonb_build_object('priorityId', v_priority, 'notify', jsonb_build_array('supervisors')))
  returning id into v_rule;

  insert into public.tickets (id, tenant_id, department_id, ticket_number, subject, description,
    status_id, priority_id, requester_id, created_at)
  values (v_ticket, v_template.tenant_id, v_template.department_id, 'TIME-1', 'Alt',
    'Test', v_template.status_id, v_template.priority_id, v_template.requester_id,
    timezone('utc', now()) - interval '2 hours');
  if (select priority_id from public.tickets where id = v_ticket) <> v_template.priority_id then
    raise exception 'time rule test: time rule applied on insert';
  end if;
  perform public.ticket_time_rules_run();
  if (select priority_id from public.tickets where id = v_ticket) <> v_priority then
    raise exception 'time rule test: priority not changed';
  end if;
  if not exists (select 1 from public.ticket_rule_time_runs where rule_id = v_rule and ticket_id = v_ticket) then
    raise exception 'time rule test: run not recorded';
  end if;
  update public.tickets set priority_id = v_template.priority_id where id = v_ticket;
  perform public.ticket_time_rules_run();
  if (select priority_id from public.tickets where id = v_ticket) <> v_template.priority_id then
    raise exception 'time rule test: rule applied twice';
  end if;
  if (select status_changed_at from public.tickets where id = v_ticket) is null then
    raise exception 'time rule test: status_changed_at not set';
  end if;

  -- Renewal tickets
  insert into public.tenant_feature_flags (tenant_id, feature_key, enabled)
  values (v_template.tenant_id, 'assets.management', true)
  on conflict (tenant_id, feature_key) do update set enabled = true;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_template.tenant_id, 'Firewall Haupt', 'firewall', 'active') returning id into v_asset;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, warranty_until, supplier)
  values (v_asset, v_template.tenant_id, 'firewall', current_date + 30, 'Muster AG');
  select exists (
    select 1 from public.user_role_assignments assignment
    join public.role_permissions permission
      on permission.role_id = assignment.role_id and permission.permission_code = 'asset.manage'
    where assignment.tenant_id = v_template.tenant_id
  ) into v_requester_exists;
  perform public.infrastructure_create_renewal_tickets();
  perform public.infrastructure_create_renewal_tickets();
  if v_requester_exists then
    if (select count(*) from public.infrastructure_renewal_tickets where asset_id = v_asset) <> 1 then
      raise exception 'renewal test: expected exactly one renewal';
    end if;
    if not exists (
      select 1 from public.ticket_assets link
      join public.infrastructure_renewal_tickets renewal on renewal.ticket_id = link.ticket_id
      where renewal.asset_id = v_asset and link.asset_id = v_asset
    ) then
      raise exception 'renewal test: ticket not linked to device';
    end if;
  end if;

  -- Triage queue
  insert into public.ticket_triage_settings (tenant_id, enabled) values (v_template.tenant_id, true);
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description,
    status_id, priority_id, requester_id)
  values (v_template.tenant_id, v_template.department_id, 'TRIAGE-1', 'Drucker', 'Test',
    v_template.status_id, v_template.priority_id, v_template.requester_id)
  returning id into v_ticket;
  if not exists (select 1 from public.ticket_ai_triage where ticket_id = v_ticket and state = 'queued') then
    raise exception 'triage test: ticket not queued';
  end if;
  raise notice 'time rule, renewal and triage checks ran (renewal requester: %)', v_requester_exists;
end;
$$;
rollback;
SQL

# 0221: knowledge suggestions are service-role only, unique per fingerprint,
# and the source tickets skip unsolved, merged, uncommented and covered tickets.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_template record;
  v_member uuid;
  v_ids uuid[] := array[gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
    gen_random_uuid(), gen_random_uuid(), gen_random_uuid()];
  v_article uuid := gen_random_uuid();
  v_index integer;
  v_found uuid[];
begin
  if has_table_privilege('authenticated', 'public.knowledge_suggestions', 'select')
    or has_table_privilege('anon', 'public.knowledge_suggestions', 'select')
    or has_table_privilege('authenticated', 'public.knowledge_suggestion_refreshes', 'select') then
    raise exception 'knowledge suggestion test: table readable by browsers';
  end if;
  if has_function_privilege('authenticated',
      'public.knowledge_suggestion_source_tickets(uuid, timestamptz, integer)', 'execute') then
    raise exception 'knowledge suggestion test: source function callable by browsers';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.knowledge_suggestions'::regclass) then
    raise exception 'knowledge suggestion test: RLS disabled';
  end if;

  select * into v_template from public.tickets limit 1;
  select user_id into v_member from public.tenant_memberships
  where tenant_id = v_template.tenant_id and status = 'active' limit 1;
  for v_index in 1..6 loop
    insert into public.tickets (id, tenant_id, department_id, ticket_number, subject, description,
      status_id, priority_id, requester_id)
    values (v_ids[v_index], v_template.tenant_id, v_template.department_id,
      'KS-TEST-' || v_index, 'VPN Verbindung bricht ab', 'Seit heute',
      v_template.status_id, v_template.priority_id, v_template.requester_id);
  end loop;
  update public.tickets set resolved_at = timezone('utc', now()) - interval '2 days'
  where id = any(v_ids[1:5]);
  update public.tickets set merged_into_ticket_id = v_ids[1] where id = v_ids[4];
  insert into public.ticket_comments (ticket_id, author_id, visibility, body)
  select ticket_id, v_member, 'external', 'Client neu installiert'
  from unnest(array[v_ids[1], v_ids[2], v_ids[3], v_ids[4], v_ids[6]]) ticket_id;
  -- Ticket 3 was solved with a published article: covered.
  insert into public.knowledge_articles (id, tenant_id, title, slug, visibility, status,
    current_revision, created_by)
  values (v_article, v_template.tenant_id, 'VPN neu verbinden', 'ks-test-vpn', 'internal',
    'published', 1, v_member);
  insert into public.ticket_knowledge_links (ticket_id, article_id, linked_by)
  values (v_ids[3], v_article, v_member);

  select array_agg(ticket_id) into v_found
  from public.knowledge_suggestion_source_tickets(
    v_template.tenant_id, timezone('utc', now()) - interval '120 days', 2000)
  where ticket_id = any(v_ids);
  -- 1 and 2 qualify; 3 covered, 4 merged, 5 without comment, 6 unsolved.
  if coalesce(array_length(v_found, 1), 0) <> 2
    or not (v_found @> array[v_ids[1], v_ids[2]]) then
    raise exception 'knowledge suggestion test: unexpected source tickets %', v_found;
  end if;

  insert into public.knowledge_suggestions (tenant_id, department_id, fingerprint, title_hint,
    ticket_ids, ticket_count)
  values (v_template.tenant_id, v_template.department_id, 'v1|-|pair:verbindung+vpn',
    'Verbindung · Vpn', v_ids[1:3], 3);
  begin
    insert into public.knowledge_suggestions (tenant_id, fingerprint, title_hint)
    values (v_template.tenant_id, 'v1|-|pair:verbindung+vpn', 'Doppelt');
    raise exception 'knowledge suggestion test: duplicate fingerprint accepted';
  exception when unique_violation then
    null;
  end;
  begin
    insert into public.knowledge_suggestions (tenant_id, fingerprint, title_hint, status)
    values (v_template.tenant_id, 'v1|-|word:vpn', 'Vpn', 'stale');
    raise exception 'knowledge suggestion test: invalid status accepted';
  exception when check_violation then
    null;
  end;
  raise notice 'knowledge suggestion checks ran';
end;
$$;
rollback;
SQL

# 0220: PRTG monitoring tables are service-role only; one open alert per object.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_integration uuid;
  v_asset uuid;
begin
  select tenant_id into v_tenant from public.tenant_memberships
  where status = 'active' order by created_at limit 1;
  if has_table_privilege('authenticated', 'public.monitoring_integrations', 'select')
     or has_table_privilege('anon', 'public.monitoring_alerts', 'select')
     or has_table_privilege('authenticated', 'public.monitoring_service_identity', 'select') then
    raise exception 'monitoring test: browser roles can read monitoring tables';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.monitoring_alerts'::regclass)
     or not (select relrowsecurity from pg_class where oid = 'public.monitoring_integrations'::regclass) then
    raise exception 'monitoring test: RLS disabled';
  end if;

  insert into public.monitoring_integrations (tenant_id, token_hash, enabled)
  values (v_tenant, repeat('a', 64), true)
  returning id into v_integration;
  begin
    insert into public.monitoring_integrations (tenant_id) values (v_tenant);
    raise exception 'monitoring test: second integration per tenant accepted';
  exception when unique_violation then
    null;
  end;
  begin
    update public.monitoring_integrations set token_hash = 'not-a-hash'
    where id = v_integration;
    raise exception 'monitoring test: invalid token hash accepted';
  exception when check_violation then
    null;
  end;
  begin
    update public.monitoring_integrations set create_on = 'always'
    where id = v_integration;
    raise exception 'monitoring test: invalid create_on accepted';
  exception when check_violation then
    null;
  end;

  insert into public.monitoring_alerts (tenant_id, integration_id, external_key, last_status)
  values (v_tenant, v_integration, 'prtg:obj:2045', 'Down');
  begin
    insert into public.monitoring_alerts (tenant_id, integration_id, external_key)
    values (v_tenant, v_integration, 'prtg:obj:2045');
    raise exception 'monitoring test: second open alert accepted';
  exception when unique_violation then
    null;
  end;
  update public.monitoring_alerts
  set state = 'resolved', resolved_at = timezone('utc', now())
  where tenant_id = v_tenant and external_key = 'prtg:obj:2045';
  insert into public.monitoring_alerts (tenant_id, integration_id, external_key)
  values (v_tenant, v_integration, 'prtg:obj:2045');
  if (select count(*) from public.monitoring_alerts
      where tenant_id = v_tenant and external_key = 'prtg:obj:2045') <> 2 then
    raise exception 'monitoring test: reopening after resolve failed';
  end if;

  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'Core-Switch PRTG', 'switch', 'active') returning id into v_asset;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, prtg_object_id)
  values (v_asset, v_tenant, 'switch', '2045');
  begin
    update public.asset_infrastructure set prtg_object_id = 'abc' where asset_id = v_asset;
    raise exception 'monitoring test: non-numeric PRTG object id accepted';
  exception when check_violation then
    null;
  end;
  raise notice 'monitoring checks ran';
end;
$$;
rollback;
SQL

# 0222: rule reminders map to the follow-up push category; draft claim columns exist.
psql -v ON_ERROR_STOP=1 <<'SQL'
do $$
begin
  if public.push_notification_category('ticket.rule_reminder') <> 'follow_up' then
    raise exception 'rule push test: wrong category';
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'knowledge_suggestions'
      and column_name = 'drafting_started_at'
  ) then
    raise exception 'draft claim test: column missing';
  end if;
  raise notice 'rule push and draft claim checks ran';
end;
$$;
SQL

# 0228: three PRTG alerts on one device within 30 days open one problem.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_asset uuid;
  v_integration uuid;
  v_has_manager boolean;
begin
  v_tenant := '10000000-0000-4000-8000-000000000001';
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'Access Point Aula', 'access_point', 'active') returning id into v_asset;
  select id into v_integration from public.monitoring_integrations where tenant_id = v_tenant;
  if v_integration is null then
    insert into public.monitoring_integrations (tenant_id, token_hash, enabled)
    values (v_tenant, repeat('b', 64), true) returning id into v_integration;
  end if;
  insert into public.monitoring_alerts (tenant_id, integration_id, external_key, asset_id, sensor_name,
    state, opened_at, resolved_at)
  select v_tenant, v_integration, 'recurring-' || n, v_asset, 'Ping', 'resolved',
    timezone('utc', now()) - make_interval(days => n), timezone('utc', now()) - make_interval(days => n)
  from generate_series(1, 3) n;
  insert into public.role_permissions (role_id, permission_code)
  values ('16500000-0000-4000-8000-000000000002', 'asset.manage')
  on conflict do nothing;
  select exists (
    select 1 from public.user_role_assignments assignment
    join public.role_permissions permission
      on permission.role_id = assignment.role_id and permission.permission_code = 'asset.manage'
    join public.tenant_memberships membership
      on membership.tenant_id = assignment.tenant_id and membership.user_id = assignment.user_id
     and membership.status = 'active'
    where assignment.tenant_id = v_tenant
  ) into v_has_manager;
  perform public.monitoring_detect_recurring_problems();
  if v_has_manager and not exists (
    select 1 from public.monitoring_recurring_problems where asset_id = v_asset
  ) then
    raise exception 'recurring outage test: no problem opened';
  end if;
  perform public.monitoring_detect_recurring_problems();
  if (select count(*) from public.monitoring_recurring_problems where asset_id = v_asset) > 1 then
    raise exception 'recurring outage test: problem opened twice';
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'ticket_triage_settings'
      and column_name = 'auto_merge_duplicates'
  ) then
    raise exception 'triage settings test: auto merge column missing';
  end if;
  raise notice 'recurring outage checks ran (manager present: %)', v_has_manager;
end;
$$;
rollback;
SQL

# 0224: shop backorders become procurement needs; goods receipts reserve them
# in order of creation and move complete orders to «Bereit zur Abholung».
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'f2240000-0000-4000-8000-000000000001';
  v_employee constant uuid := 'f2240000-0000-4000-8000-000000000002';
  v_tenant uuid;
  v_requester_role uuid;
  v_location uuid;
  v_toner uuid;
  v_cat_toner uuid;
  v_order1 uuid;
  v_order2 uuid;
  v_order3 uuid;
  v_order4 uuid;
  v_bo1 uuid;
  v_bo2 uuid;
  v_bo4 uuid;
  v_backorder public.shop_backorders%rowtype;
  v_status text;
  v_count integer;
  v_physical numeric;
  v_reserved numeric;
begin
  if has_table_privilege('authenticated', 'public.shop_backorders', 'select')
     or has_table_privilege('anon', 'public.shop_backorders', 'select') then
    raise exception 'backorder test: browser roles can read backorders';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.shop_backorders'::regclass) then
    raise exception 'backorder test: RLS disabled';
  end if;
  if has_function_privilege('authenticated',
       'public.shop_backorder_update(uuid, uuid, uuid[], text, text, date, text)', 'execute')
     or has_function_privilege('authenticated', 'public.shop_allocate_backorders(uuid, uuid, uuid)', 'execute') then
    raise exception 'backorder test: functions callable from the browser';
  end if;

  insert into auth.users (id) values (v_owner), (v_employee);
  v_tenant := public.provision_personal_workspace(v_owner, 'owner@backorder.example', 'Backorder Test');
  select id into v_requester_role from public.roles where tenant_id = v_tenant and name = 'Requester';
  insert into public.user_profiles (id, display_name) values (v_employee, 'Erika Beschaffung');
  insert into public.tenant_memberships (tenant_id, user_id, status, joined_at)
  values (v_tenant, v_employee, 'active', now());
  insert into public.user_role_assignments (tenant_id, user_id, role_id, assigned_by)
  values (v_tenant, v_employee, v_requester_role, v_owner);
  update public.tenant_feature_flags set enabled = true
  where tenant_id = v_tenant and feature_key = 'inventory.management';

  insert into public.inventory_locations (tenant_id, code, name) values (v_tenant, 'lager', 'Lager')
  returning id into v_location;
  insert into public.inventory_items (tenant_id, article_number, name, supplier)
  values (v_tenant, 'toner-sw', 'Toner schwarz', 'Office AG') returning id into v_toner;
  insert into public.shop_catalog_items (tenant_id, inventory_item_id, name, kind)
  values (v_tenant, v_toner, 'Toner schwarz', 'order') returning id into v_cat_toner;

  -- Out of stock: the approved (no approval needed) line becomes a backorder.
  v_order1 := public.shop_submit_order(v_employee, v_tenant, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_toner, 'quantity', 2)),
    'pickup', null, null, null, null, 'Drucker leer');
  v_order2 := public.shop_submit_order(v_employee, v_tenant, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_toner, 'quantity', 1)),
    'pickup', null, null, null, null, 'Reserve');
  select * into v_backorder from public.shop_backorders where order_id = v_order1;
  if not found or v_backorder.status <> 'open' or v_backorder.quantity <> 2
     or v_backorder.supplier is distinct from 'Office AG' or v_backorder.requester_id <> v_employee
     or v_backorder.inventory_item_id <> v_toner then
    raise exception 'backorder test: procurement need not created: %', row_to_json(v_backorder);
  end if;
  v_bo1 := v_backorder.id;
  select id into v_bo2 from public.shop_backorders where order_id = v_order2 and status = 'open';
  if v_bo2 is null or not exists (
    select 1 from public.shop_order_events where order_id = v_order1 and event_type = 'backordered'
  ) then
    raise exception 'backorder test: second need or backordered event missing';
  end if;
  -- Re-trying the reservation must not create a second need.
  perform public.shop_try_reserve_line(v_owner,
    (select id from public.shop_order_lines where order_id = v_order1));
  if (select count(*) from public.shop_backorders where order_id = v_order1) <> 1 then
    raise exception 'backorder test: duplicate need for one line';
  end if;

  begin
    perform public.shop_backorder_update(v_employee, v_tenant, array[v_bo1], 'order',
      'Office AG', current_date + 3, null);
    raise exception 'backorder test: an employee could order';
  exception when insufficient_privilege then null;
  end;
  v_count := public.shop_backorder_update(v_owner, v_tenant, array[v_bo1, v_bo2, v_bo1], 'order',
    'Büro Shop GmbH', current_date + 3, 'Bestellung 4711');
  select * into v_backorder from public.shop_backorders where id = v_bo1;
  if v_count <> 2 or v_backorder.status <> 'ordered' or v_backorder.expected_on <> current_date + 3
     or v_backorder.supplier <> 'Büro Shop GmbH' or v_backorder.ordered_by <> v_owner then
    raise exception 'backorder test: marking as ordered failed: %', row_to_json(v_backorder);
  end if;

  -- Receipt of 1: the older need (2) cannot be served yet, the newer one (1) can.
  perform public.inventory_apply_event(v_tenant, v_owner, gen_random_uuid(), 'movement_receipt',
    jsonb_build_array(jsonb_build_object('item_id', v_toner, 'location_id', v_location,
      'physical_delta', 1, 'reserved_delta', 0)), null, null);
  if (select status from public.shop_backorders where id = v_bo1) <> 'ordered'
     or (select status from public.shop_backorders where id = v_bo2) <> 'received'
     or (select status from public.shop_orders where id = v_order2) <> 'ready'
     or (select status from public.shop_orders where id = v_order1) <> 'submitted'
     or (select status from public.shop_order_lines where order_id = v_order2) <> 'reserved' then
    raise exception 'backorder test: first receipt allocated wrongly';
  end if;
  if not exists (
    select 1 from public.ticket_notifications
    where user_id = v_employee and kind = 'shop.order.ready' and payload ->> 'orderId' = v_order2::text
  ) then
    raise exception 'backorder test: requester was not notified';
  end if;

  -- Receipt of 2: now the older need is served as well.
  perform public.inventory_apply_event(v_tenant, v_owner, gen_random_uuid(), 'movement_receipt',
    jsonb_build_array(jsonb_build_object('item_id', v_toner, 'location_id', v_location,
      'physical_delta', 2, 'reserved_delta', 0)), null, null);
  select physical_quantity, reserved_quantity into v_physical, v_reserved
  from public.inventory_stock_balances where tenant_id = v_tenant and item_id = v_toner;
  if (select status from public.shop_backorders where id = v_bo1) <> 'received'
     or (select status from public.shop_orders where id = v_order1) <> 'ready'
     or v_physical <> 3 or v_reserved <> 3 then
    raise exception 'backorder test: second receipt failed: % / %', v_physical, v_reserved;
  end if;
  v_status := public.shop_update_order(v_owner, v_tenant, v_order1, 'issue', '{}'::jsonb);
  if v_status <> 'issued' then
    raise exception 'backorder test: received order could not be handed out: %', v_status;
  end if;

  -- Cancelling the order cancels its need.
  v_order3 := public.shop_submit_order(v_employee, v_tenant, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_toner, 'quantity', 1)),
    'pickup', null, null, null, null, 'Später');
  v_status := public.shop_update_order(v_employee, v_tenant, v_order3, 'cancel', '{}'::jsonb);
  if (select status from public.shop_backorders where order_id = v_order3) <> 'cancelled' then
    raise exception 'backorder test: cancelled order kept its need';
  end if;

  -- A cancelled need is not served by a later receipt.
  v_order4 := public.shop_submit_order(v_employee, v_tenant, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_toner, 'quantity', 1)),
    'pickup', null, null, null, null, 'Nicht beschaffen');
  select id into v_bo4 from public.shop_backorders where order_id = v_order4 and status = 'open';
  perform public.shop_backorder_update(v_owner, v_tenant, array[v_bo4], 'cancel', null, null, 'Ausverkauft');
  perform public.inventory_apply_event(v_tenant, v_owner, gen_random_uuid(), 'movement_receipt',
    jsonb_build_array(jsonb_build_object('item_id', v_toner, 'location_id', v_location,
      'physical_delta', 1, 'reserved_delta', 0)), null, null);
  if (select status from public.shop_order_lines where order_id = v_order4) <> 'backorder'
     or (select status from public.shop_orders where id = v_order4) <> 'submitted' then
    raise exception 'backorder test: cancelled need was allocated';
  end if;
  begin
    perform public.shop_backorder_update(v_owner, v_tenant, array[v_bo4], 'order', null, null, null);
    raise exception 'backorder test: closed need could be ordered';
  exception when check_violation then null;
  end;
  -- Manual allocation serves the line once a need is waiting again.
  if public.shop_allocate_backorders(v_tenant, v_toner, v_owner) <> 0 then
    raise exception 'backorder test: manual allocation served a cancelled need';
  end if;
  raise notice 'shop backorder checks ran';
end;
$$;
rollback;
SQL

# 0227: audit view search, keyset pagination, area prefixes, redacted free
# text, actor search and service_role-only execution.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := 'f2270000-0000-4000-8000-000000000001';
  v_other_tenant constant uuid := 'f2270000-0000-4000-8000-000000000002';
  v_actor constant uuid := 'f2270000-0000-4000-8000-000000000011';
  v_second constant uuid := 'f2270000-0000-4000-8000-000000000012';
  v_rows public.audit_logs[];
  v_last public.audit_logs;
  v_count integer;
begin
  insert into public.tenants (id, slug, name) values
    (v_tenant, 'audit-view-test', 'Audit View Test'),
    (v_other_tenant, 'audit-view-other', 'Audit View Other');
  insert into auth.users (id, email) values
    (v_actor, 'verantwortlich@firma.ch'), (v_second, 'zweite@firma.ch');
  insert into public.user_profiles (id, display_name) values
    (v_actor, 'Vera Verantwortlich'), (v_second, 'Zora Zweite')
    on conflict (id) do nothing;
  insert into public.tenant_memberships (tenant_id, user_id, status) values
    (v_tenant, v_actor, 'active'), (v_tenant, v_second, 'active');

  insert into public.audit_logs (tenant_id, actor_id, action, entity_type, severity, metadata, occurred_at)
  select v_tenant, case when n % 2 = 0 then v_actor else v_second end,
    case when n % 3 = 0 then 'tenant.role.assigned' when n % 3 = 1 then 'tenant.settings.updated' else 'ticket.updated' end,
    case when n % 3 = 2 then 'ticket' else 'tenant' end,
    case when n = 5 then 'security'::public.audit_severity else 'info'::public.audit_severity end,
    jsonb_build_object('note', 'Eintrag ' || n, 'api_token', 'geheimwert-' || n),
    timestamptz '2026-01-01 10:00:00+00' + (n / 2) * interval '1 minute'
  from generate_series(1, 12) n;
  insert into public.audit_logs (tenant_id, actor_id, action, entity_type, metadata)
  values (v_other_tenant, v_actor, 'tenant.settings.updated', 'tenant', '{"note":"fremd"}');

  select count(*) into v_count from public.audit_log_search(v_tenant, p_limit => 500);
  if v_count <> 12 then
    raise exception 'audit view test: expected 12 tenant rows, got %', v_count;
  end if;

  -- Keyset pagination with duplicate timestamps visits every row exactly once.
  v_count := 0;
  v_last := null;
  loop
    select array_agg(row_value) into v_rows
    from public.audit_log_search(
      v_tenant, p_cursor_at => v_last.occurred_at, p_cursor_id => v_last.id, p_limit => 5
    ) row_value;
    exit when v_rows is null;
    v_count := v_count + cardinality(v_rows);
    v_last := v_rows[cardinality(v_rows)];
  end loop;
  if v_count <> 12 then
    raise exception 'audit view test: keyset pagination returned % rows', v_count;
  end if;

  select count(*) into v_count from public.audit_log_search(v_tenant, p_actor_id => v_actor);
  if v_count <> 6 then
    raise exception 'audit view test: actor filter returned %', v_count;
  end if;
  select count(*) into v_count from public.audit_log_search(v_tenant, p_severity => 'security');
  if v_count <> 1 then
    raise exception 'audit view test: severity filter returned %', v_count;
  end if;
  -- Area «Einstellungen»: tenant. prefix, excluding tenant.role. (Benutzer).
  select count(*) into v_count from public.audit_log_search(
    v_tenant, p_action_prefixes => array['tenant.'], p_excluded_prefixes => array['tenant.role.']);
  if v_count <> 4 then
    raise exception 'audit view test: area prefix filter returned %', v_count;
  end if;
  select count(*) into v_count from public.audit_log_search(v_tenant, p_query => 'Eintrag 1');
  if v_count <> 4 then
    raise exception 'audit view test: free text returned % (expected 1, 10, 11, 12)', v_count;
  end if;
  -- Secrets in metadata are not searchable; LIKE wildcards are literal.
  select count(*) into v_count from public.audit_log_search(v_tenant, p_query => 'geheimwert');
  if v_count <> 0 then
    raise exception 'audit view test: secret metadata value is searchable';
  end if;
  select count(*) into v_count from public.audit_log_search(v_tenant, p_query => '%');
  if v_count <> 0 then
    raise exception 'audit view test: wildcard query was not escaped';
  end if;
  if public.audit_redact_jsonb('{"a":{"clientSecret":"x","list":[{"password":"y","ok":1}]},"b":2}'::jsonb)
     <> '{"a":{"clientSecret":"[verborgen]","list":[{"password":"[verborgen]","ok":1}]},"b":2}'::jsonb then
    raise exception 'audit view test: redaction failed';
  end if;

  select count(*) into v_count from public.audit_log_actor_search(v_tenant, 'zweite');
  if v_count <> 1 then
    raise exception 'audit view test: actor search returned %', v_count;
  end if;
  select count(*) into v_count from public.audit_log_actor_search(v_other_tenant, null);
  if v_count <> 0 then
    raise exception 'audit view test: actor search leaked another tenant';
  end if;
  select count(*) into v_count from public.audit_log_entity_types(v_tenant);
  if v_count <> 2 then
    raise exception 'audit view test: entity types returned %', v_count;
  end if;

  if has_function_privilege('authenticated', 'public.audit_log_search(uuid, uuid, text, text[], text[], text, uuid, text, timestamptz, timestamptz, text, timestamptz, uuid, integer)', 'execute')
     or has_function_privilege('anon', 'public.audit_log_actor_search(uuid, text, integer)', 'execute')
     or has_function_privilege('authenticated', 'public.audit_log_entity_types(uuid)', 'execute')
     or not has_function_privilege('service_role', 'public.audit_log_search(uuid, uuid, text, text[], text[], text, uuid, text, timestamptz, timestamptz, text, timestamptz, uuid, integer)', 'execute') then
    raise exception 'audit view test: function privileges are wrong';
  end if;
  raise notice 'audit view checks ran';
end;
$$;
rollback;
SQL

# 0226: Intune device actions: permission, default grant, log table and RPCs.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_entra constant uuid := '11111111-1111-4111-8111-111111111111';
  v_actor uuid;
  v_outsider uuid;
  v_ticket uuid;
  v_asset uuid;
  v_plain_asset uuid;
  v_role uuid;
  v_custom_role uuid;
  v_begin record;
  v_finish record;
  v_targets integer;
begin
  if not exists (
    select 1 from public.permissions
    where code = 'asset.intune.actions' and is_sensitive
  ) then
    raise exception 'intune action test: permission missing';
  end if;
  if exists (
    select 1
    from public.role_permissions manage
    join public.roles role on role.id = manage.role_id and role.is_system and role.active
    where manage.permission_code = 'asset.manage'
      and not exists (
        select 1 from public.role_permissions action
        where action.role_id = manage.role_id
          and action.permission_code = 'asset.intune.actions'
      )
  ) then
    raise exception 'intune action test: system role with asset.manage lacks asset.intune.actions';
  end if;

  insert into public.roles (tenant_id, name, scope, is_system)
  values (v_tenant, 'Intune-Test System', 'tenant', true) returning id into v_role;
  insert into public.role_permissions (role_id, permission_code) values (v_role, 'asset.manage');
  if not exists (
    select 1 from public.role_permissions
    where role_id = v_role and permission_code = 'asset.intune.actions'
  ) then
    raise exception 'intune action test: new system role not granted';
  end if;
  insert into public.roles (tenant_id, name, scope, is_system)
  values (v_tenant, 'Intune-Test Eigene Rolle', 'tenant', false) returning id into v_custom_role;
  insert into public.role_permissions (role_id, permission_code) values (v_custom_role, 'asset.manage');
  if exists (
    select 1 from public.role_permissions
    where role_id = v_custom_role and permission_code = 'asset.intune.actions'
  ) then
    raise exception 'intune action test: custom role granted implicitly';
  end if;

  if has_table_privilege('authenticated', 'public.intune_device_actions', 'insert')
     or has_table_privilege('authenticated', 'public.intune_device_actions', 'update')
     or has_table_privilege('anon', 'public.intune_device_actions', 'select')
     or not (select relrowsecurity from pg_class where oid = 'public.intune_device_actions'::regclass)
     or has_function_privilege('authenticated', 'public.begin_intune_device_action(uuid, uuid, uuid, uuid, text)', 'execute')
     or has_function_privilege('authenticated', 'public.finish_intune_device_action(uuid, uuid, boolean, text, integer, text)', 'execute')
     or has_function_privilege('authenticated', 'public.intune_device_action_targets(uuid, uuid, uuid[])', 'execute') then
    raise exception 'intune action test: browser roles can write the action log or call the RPCs';
  end if;

  v_actor := '00000000-0000-4000-8000-000000000002';
  insert into public.user_role_assignments (tenant_id, user_id, role_id)
  values (v_tenant, v_actor, v_role);
  if not public.user_has_tenant_permission(v_actor, v_tenant, 'asset.intune.actions') then
    raise exception 'intune action test: member of the system role lacks asset.intune.actions';
  end if;
  select membership.user_id into v_outsider
  from public.tenant_memberships membership
  where membership.tenant_id = v_tenant and membership.status = 'active'
    and not public.user_has_tenant_permission(membership.user_id, v_tenant, 'asset.intune.actions')
  limit 1;
  select id into v_ticket from public.tickets where tenant_id = v_tenant limit 1;

  insert into public.tenant_feature_flags (tenant_id, feature_key, enabled)
  values (v_tenant, 'assets.management', true)
  on conflict (tenant_id, feature_key) do update set enabled = true, pilot_ends_at = null;

  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'NB-INTUNE-ACTION', 'laptop', 'active') returning id into v_asset;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'NB-OHNE-INTUNE', 'laptop', 'active') returning id into v_plain_asset;
  insert into public.asset_intune_asset_links (tenant_id, asset_id, canonical_external_device_id)
  values (v_tenant, v_asset, 'aaaaaaaa-1111-4222-8333-444444444444');
  insert into public.asset_intune_devices (tenant_id, asset_id, external_device_id, operating_system)
  values (v_tenant, v_asset, 'AAAAAAAA-1111-4222-8333-444444444444', 'Windows')
  on conflict (tenant_id, external_device_id) do update
  set asset_id = excluded.asset_id, operating_system = excluded.operating_system;

  -- Without an active, SSO-bound connection the action is refused.
  update public.asset_intune_connections set enabled = false, sync_enabled = false
  where tenant_id = v_tenant;
  select count(*) into v_targets
  from public.intune_device_action_targets(v_actor, v_tenant, array[v_asset, v_plain_asset])
  where not connection_ready and operating_system = 'Windows';
  if v_targets <> 1 then
    raise exception 'intune action test: targets wrong (%)', v_targets;
  end if;
  begin
    perform public.begin_intune_device_action(v_actor, v_tenant, v_asset, v_ticket, 'syncDevice');
    raise exception 'intune action test: disabled connection accepted';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'Intune connection is not ready' then
      raise;
    end if;
  end;

  update public.tenant_sso_configurations
  set provider = 'azure_ad', enabled = true,
      issuer_url = 'https://login.microsoftonline.com/' || v_entra::text || '/v2.0'
  where tenant_id = v_tenant;
  insert into public.asset_intune_connections (tenant_id, enabled, directory_tenant_id)
  values (v_tenant, true, v_entra)
  on conflict (tenant_id) do update set enabled = true, directory_tenant_id = v_entra;
  if public.intune_device_action_entra_tenant(v_tenant) is distinct from v_entra then
    raise exception 'intune action test: connection not ready';
  end if;

  begin
    perform public.begin_intune_device_action(v_actor, v_tenant, v_plain_asset, v_ticket, 'syncDevice');
    raise exception 'intune action test: asset without Intune link accepted';
  exception when sqlstate 'P0002' then
    null;
  end;
  begin
    perform public.begin_intune_device_action(v_actor, v_tenant, v_asset, v_ticket, 'wipe');
    raise exception 'intune action test: unknown action accepted';
  exception when sqlstate '22023' then
    null;
  end;
  if v_outsider is not null then
    begin
      perform public.begin_intune_device_action(v_outsider, v_tenant, v_asset, v_ticket, 'syncDevice');
      raise exception 'intune action test: member without permission accepted';
    exception when insufficient_privilege then
      null;
    end;
  end if;

  select * into v_begin
  from public.begin_intune_device_action(v_actor, v_tenant, v_asset, v_ticket, 'windowsDefenderScan');
  if v_begin.managed_device_id <> 'aaaaaaaa-1111-4222-8333-444444444444'
     or v_begin.entra_tenant_id <> v_entra
     or v_begin.operating_system <> 'Windows' then
    raise exception 'intune action test: begin returned wrong target';
  end if;
  if not exists (
    select 1 from public.intune_device_actions
    where id = v_begin.action_id and status = 'pending' and requested_by = v_actor
      and ticket_id is not distinct from v_ticket
  ) then
    raise exception 'intune action test: pending log row missing';
  end if;
  begin
    perform public.finish_intune_device_action(v_tenant, v_begin.action_id, true, 'v1.0', 204, 'provider_unavailable');
    raise exception 'intune action test: success with error code accepted';
  exception when sqlstate '22023' then
    null;
  end;
  select * into v_finish
  from public.finish_intune_device_action(v_tenant, v_begin.action_id, false, 'v1.0', 403, 'permission_missing');
  if v_finish.status <> 'failed' or v_finish.graph_status <> 403
     or v_finish.error_code <> 'permission_missing' then
    raise exception 'intune action test: finish did not record the result';
  end if;
  begin
    perform public.finish_intune_device_action(v_tenant, v_begin.action_id, true, 'v1.0', 204, null);
    raise exception 'intune action test: finished action finished twice';
  exception when sqlstate 'P0002' then
    null;
  end;
  if v_ticket is not null and not exists (
    select 1 from public.ticket_events
    where ticket_id = v_ticket and event_type = 'asset.intune_action'
      and payload ->> 'actionId' = v_begin.action_id::text
      and payload ->> 'status' = 'failed'
      and payload ->> 'errorCode' = 'permission_missing'
  ) then
    raise exception 'intune action test: ticket history entry missing';
  end if;
  if not exists (
    select 1 from public.audit_logs
    where tenant_id = v_tenant and action = 'asset.intune_action.failed'
      and entity_id = v_asset
  ) then
    raise exception 'intune action test: audit entry missing';
  end if;

  update public.tenant_feature_flags set enabled = false
  where tenant_id = v_tenant and feature_key = 'assets.management';
  begin
    perform public.begin_intune_device_action(v_actor, v_tenant, v_asset, null, 'syncDevice');
    raise exception 'intune action test: disabled module accepted';
  exception when insufficient_privilege then
    null;
  end;
  raise notice 'intune action checks ran';
end;
$$;
rollback;
SQL

# 0223: ticket split (children block resolving the parent, last child adds an
# event), vendor cases (waiting status, reminders, closing) are service-role only.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_template record;
  v_member uuid;
  v_in_progress uuid;
  v_resolved uuid;
  v_waiting_vendor uuid;
  v_parent uuid := gen_random_uuid();
  v_ticket uuid := gen_random_uuid();
  v_children jsonb;
  v_child_ids uuid[];
  v_hint text;
  v_vendor uuid;
  v_result jsonb;
  v_case uuid;
  v_status uuid;
  v_count integer;
begin
  if has_table_privilege('authenticated', 'public.ticket_vendors', 'select')
    or has_table_privilege('anon', 'public.ticket_vendor_cases', 'select')
    or has_table_privilege('authenticated', 'public.ticket_vendor_cases', 'insert') then
    raise exception 'split vendor test: vendor tables readable by browsers';
  end if;
  if has_function_privilege('authenticated',
      'public.ticket_split_create_children(uuid, uuid, uuid, jsonb)', 'execute')
    or has_function_privilege('authenticated',
      'public.ticket_vendor_case_open(uuid, uuid, uuid, uuid, text, text)', 'execute')
    or has_function_privilege('authenticated', 'public.ticket_vendor_send_reminders()', 'execute') then
    raise exception 'split vendor test: service functions callable by browsers';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.ticket_vendor_cases'::regclass) then
    raise exception 'split vendor test: RLS disabled';
  end if;
  if public.push_notification_category('ticket.vendor_reminder') <> 'follow_up'
    or public.push_notification_category('ticket.children_done') <> 'follow_up' then
    raise exception 'split vendor test: wrong push category';
  end if;

  select * into v_template from public.tickets limit 1;
  select user_id into v_member from public.tenant_memberships
  where tenant_id = v_template.tenant_id and status = 'active' limit 1;
  select id into v_in_progress from public.ticket_statuses
  where tenant_id = v_template.tenant_id and key = 'in_progress';
  select id into v_resolved from public.ticket_statuses
  where tenant_id = v_template.tenant_id and key = 'resolved';
  select id into v_waiting_vendor from public.ticket_statuses
  where tenant_id = v_template.tenant_id and key = 'waiting_vendor';
  insert into public.tickets (id, tenant_id, department_id, ticket_number, subject, description,
    status_id, priority_id, requester_id)
  values
    (v_parent, v_template.tenant_id, v_template.department_id, 'SPLIT-TEST-1',
      'Neue Mitarbeiterin', 'Arbeitsplatz einrichten', v_in_progress,
      v_template.priority_id, v_template.requester_id),
    (v_ticket, v_template.tenant_id, v_template.department_id, 'VENDOR-TEST-1',
      'Glasfaser gestört', 'Leitung tot', v_in_progress,
      v_template.priority_id, v_template.requester_id);

  -- Split into two children.
  v_children := public.ticket_split_create_children(v_template.tenant_id, v_parent, v_member,
    jsonb_build_array(
      jsonb_build_object('subject', 'Notebook bereitstellen', 'description', 'Teil 1',
        'departmentId', v_template.department_id),
      jsonb_build_object('subject', 'Badge erstellen', 'description', 'Teil 2',
        'departmentId', v_template.department_id)
    ));
  select array_agg((child ->> 'id')::uuid) into v_child_ids
  from jsonb_array_elements(v_children) child;
  if coalesce(array_length(v_child_ids, 1), 0) <> 2
    or (select count(*) from public.tickets
        where parent_ticket_id = v_parent and requester_id = v_member
          and affected_user_id = v_template.requester_id) <> 2
    or (select count(*) from public.ticket_relations
        where related_ticket_id = v_parent and relation_type = 'parent') <> 2
    or not exists (select 1 from public.ticket_events
                   where ticket_id = v_parent and event_type = 'ticket.split') then
    raise exception 'split vendor test: children not created as expected';
  end if;
  begin
    perform public.ticket_split_create_children(v_template.tenant_id, v_parent, v_member, '[]'::jsonb);
    raise exception 'split vendor test: empty split accepted';
  exception when invalid_parameter_value then
    null;
  end;

  -- The parent cannot be resolved while a child is open.
  v_hint := null;
  begin
    update public.tickets set status_id = v_resolved where id = v_parent;
  exception when check_violation then
    get stacked diagnostics v_hint = pg_exception_hint;
  end;
  if v_hint is distinct from 'ticket_children_open' then
    raise exception 'split vendor test: open children did not block resolving (hint %)', v_hint;
  end if;
  update public.tickets set assigned_agent_id = v_member, status_id = v_resolved
  where id = v_child_ids[1];
  if exists (select 1 from public.ticket_events
             where ticket_id = v_parent and event_type = 'ticket.children_done') then
    raise exception 'split vendor test: children_done before the last child';
  end if;
  update public.tickets set assigned_agent_id = v_member, status_id = v_resolved
  where id = v_child_ids[2];
  if not exists (select 1 from public.ticket_events
                 where ticket_id = v_parent and event_type = 'ticket.children_done') then
    raise exception 'split vendor test: children_done event missing';
  end if;
  update public.tickets set status_id = v_resolved where id = v_parent;

  -- Vendors and vendor cases.
  begin
    insert into public.ticket_vendors (tenant_id, name) values (v_template.tenant_id, 'X');
    raise exception 'split vendor test: too short vendor name accepted';
  exception when check_violation then
    null;
  end;
  insert into public.ticket_vendors (tenant_id, name, contact_email)
  values (v_template.tenant_id, 'Swisscom', 'support@swisscom.example')
  returning id into v_vendor;
  begin
    insert into public.ticket_vendors (tenant_id, name) values (v_template.tenant_id, ' swisscom ');
    raise exception 'split vendor test: duplicate vendor name accepted';
  exception when unique_violation then
    null;
  end;
  if (select reminder_after_hours from public.ticket_vendors where id = v_vendor) <> 48 then
    raise exception 'split vendor test: reminder default is not 48 hours';
  end if;

  v_result := public.ticket_vendor_case_open(v_template.tenant_id, v_ticket, v_vendor, v_member,
    'SC-12345', 'Störung gemeldet');
  v_case := (v_result ->> 'caseId')::uuid;
  select status_id into v_status from public.tickets where id = v_ticket;
  if v_waiting_vendor is not null and (v_status <> v_waiting_vendor
      or (v_result ->> 'statusChanged')::boolean is not true) then
    raise exception 'split vendor test: ticket not waiting for vendor';
  end if;
  begin
    perform public.ticket_vendor_case_open(v_template.tenant_id, v_ticket, v_vendor, v_member, null, null);
    raise exception 'split vendor test: second open case accepted';
  exception when unique_violation then
    null;
  end;

  update public.ticket_vendor_cases
  set opened_at = timezone('utc', now()) - interval '50 hours'
  where id = v_case;
  v_count := public.ticket_vendor_send_reminders();
  if v_count < 1 or (select reminder_sent_at from public.ticket_vendor_cases where id = v_case) is null
    or not exists (select 1 from public.ticket_events
                   where ticket_id = v_ticket and event_type = 'ticket.vendor_reminder') then
    raise exception 'split vendor test: reminder not sent';
  end if;
  perform public.ticket_vendor_send_reminders();
  if (select count(*) from public.ticket_events
      where ticket_id = v_ticket and event_type = 'ticket.vendor_reminder') <> 1 then
    raise exception 'split vendor test: reminder repeated too early';
  end if;

  perform public.ticket_vendor_case_record_update(v_template.tenant_id, v_ticket, v_case, v_member,
    'Techniker kommt morgen');
  if (select last_vendor_update_at from public.ticket_vendor_cases where id = v_case) is null then
    raise exception 'split vendor test: vendor update not recorded';
  end if;
  v_result := public.ticket_vendor_case_close(v_template.tenant_id, v_ticket, v_case, v_member, null);
  if (select closed_at from public.ticket_vendor_cases where id = v_case) is null then
    raise exception 'split vendor test: case not closed';
  end if;
  if v_waiting_vendor is not null
    and (select status_id from public.tickets where id = v_ticket) <> v_in_progress then
    raise exception 'split vendor test: ticket not back in progress';
  end if;
  raise notice 'ticket split and vendor case checks ran';
end;
$$;
rollback;
SQL

# 0225: reply snippets and portal assistant tables are service-role only;
# shortcuts are unique per scope; the assistant is off by default.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_user uuid;
  v_session uuid;
  v_summary record;
begin
  select tenant_id, user_id into v_tenant, v_user from public.tenant_memberships
  where status = 'active' order by created_at limit 1;
  if has_table_privilege('authenticated', 'public.reply_snippets', 'select')
     or has_table_privilege('anon', 'public.reply_snippets', 'select')
     or has_table_privilege('authenticated', 'public.portal_assistant_settings', 'select')
     or has_table_privilege('authenticated', 'public.portal_assistant_sessions', 'select') then
    raise exception 'snippet test: browser roles can read the new tables';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.reply_snippets'::regclass)
     or not (select relrowsecurity from pg_class where oid = 'public.portal_assistant_sessions'::regclass)
     or not (select relrowsecurity from pg_class where oid = 'public.portal_assistant_settings'::regclass) then
    raise exception 'snippet test: RLS disabled';
  end if;
  if has_function_privilege('authenticated',
       'public.portal_assistant_outcome_summary(uuid, timestamptz)', 'execute') then
    raise exception 'assistant test: browser roles can run the summary';
  end if;

  insert into public.reply_snippets (tenant_id, owner_id, name, shortcut, body, created_by)
  values (v_tenant, null, 'Begrüssung', 'hallo', 'Guten Tag {Vorname}', v_user);
  -- A personal snippet may use the same shortcut as a shared one.
  insert into public.reply_snippets (tenant_id, owner_id, name, shortcut, body, created_by)
  values (v_tenant, v_user, 'Meine Begrüssung', 'hallo', 'Hoi {Vorname}', v_user);
  begin
    insert into public.reply_snippets (tenant_id, owner_id, name, shortcut, body)
    values (v_tenant, null, 'Doppelt', 'hallo', 'Text');
    raise exception 'snippet test: duplicate shared shortcut accepted';
  exception when unique_violation then
    null;
  end;
  begin
    insert into public.reply_snippets (tenant_id, name, shortcut, body)
    values (v_tenant, 'Ungültig', 'Mit Leerzeichen', 'Text');
    raise exception 'snippet test: invalid shortcut accepted';
  exception when check_violation then
    null;
  end;
  begin
    insert into public.reply_snippets (tenant_id, name, body)
    values (v_tenant, 'Leer', '   ');
    raise exception 'snippet test: empty body accepted';
  exception when check_violation then
    null;
  end;
  -- An archived snippet frees its shortcut.
  update public.reply_snippets set active = false
  where tenant_id = v_tenant and owner_id is null and shortcut = 'hallo';
  insert into public.reply_snippets (tenant_id, owner_id, name, shortcut, body)
  values (v_tenant, null, 'Neue Begrüssung', 'hallo', 'Grüezi {Name}');

  if exists (select 1 from public.portal_assistant_settings where tenant_id = v_tenant and enabled) then
    raise exception 'assistant test: enabled without opt-in';
  end if;
  insert into public.portal_assistant_settings (tenant_id) values (v_tenant);
  if (select enabled from public.portal_assistant_settings where tenant_id = v_tenant) then
    raise exception 'assistant test: default is not off';
  end if;

  insert into public.portal_assistant_sessions (tenant_id, user_id, mode)
  values (v_tenant, v_user, 'ai') returning id into v_session;
  begin
    update public.portal_assistant_sessions set question_count = 3 where id = v_session;
    raise exception 'assistant test: more than two questions accepted';
  exception when check_violation then
    null;
  end;
  begin
    update public.portal_assistant_sessions set outcome = 'ticket_created' where id = v_session;
    raise exception 'assistant test: finished session without finished_at accepted';
  exception when check_violation then
    null;
  end;
  update public.portal_assistant_sessions
  set outcome = 'solved_by_article', finished_at = timezone('utc', now())
  where id = v_session;
  insert into public.portal_assistant_sessions (tenant_id, user_id) values (v_tenant, v_user);
  select * into v_summary
  from public.portal_assistant_outcome_summary(v_tenant, timezone('utc', now()) - interval '1 day');
  if v_summary.total < 2 or v_summary.solved_by_article < 1 or v_summary.open < 1
     or v_summary.ai_sessions < 1 then
    raise exception 'assistant test: wrong outcome summary';
  end if;
  raise notice 'reply snippet and portal assistant checks ran';
end;
$$;
rollback;
SQL

psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_template record;
  v_agent uuid;
  v_resolved uuid;
  v_ticket uuid := gen_random_uuid();
  v_ticket_two uuid := gen_random_uuid();
  v_count integer;
  v_payload jsonb;
begin
  if has_table_privilege('authenticated', 'public.ticket_sla_breach_reasons', 'select')
    or has_table_privilege('anon', 'public.ticket_sla_breach_reasons', 'select')
    or has_table_privilege('authenticated', 'public.ticket_kudos', 'select')
    or has_table_privilege('authenticated', 'public.ticket_kudos', 'insert') then
    raise exception 'sla reason kudos test: tables readable by browsers';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.ticket_sla_breach_reasons'::regclass)
    or not (select relrowsecurity from pg_class where oid = 'public.ticket_kudos'::regclass) then
    raise exception 'sla reason kudos test: RLS disabled';
  end if;
  if has_function_privilege('authenticated', 'public.record_ticket_kudos()', 'execute') then
    raise exception 'sla reason kudos test: trigger function callable by browsers';
  end if;
  if public.push_notification_category('ticket.kudos') <> 'resolved'
    or public.push_notification_category('ticket.vendor_reminder') <> 'follow_up'
    or public.push_notification_category('infrastructure.due') <> 'infrastructure' then
    raise exception 'sla reason kudos test: wrong push category';
  end if;
  if not public.ticket_satisfaction_is_praise(5::smallint, null)
    or public.ticket_satisfaction_is_praise(4::smallint, '  ')
    or not public.ticket_satisfaction_is_praise(4::smallint, 'Danke!')
    or public.ticket_satisfaction_is_praise(3::smallint, 'Super') then
    raise exception 'sla reason kudos test: wrong praise band';
  end if;

  select * into v_template from public.tickets
  where tenant_id = '10000000-0000-4000-8000-000000000001'
  order by created_at limit 1;
  if v_template.id is null then
    select * into v_template from public.tickets order by created_at limit 1;
  end if;
  v_agent := gen_random_uuid();
  insert into auth.users (id) values (v_agent);
  insert into public.user_profiles (id, display_name) values (v_agent, 'Kudos Agentin')
  on conflict (id) do update set display_name = excluded.display_name;
  insert into public.tenant_memberships (tenant_id, user_id, status, joined_at)
  values (v_template.tenant_id, v_agent, 'active', timezone('utc', now()));
  -- The agent must be allowed to read the ticket, otherwise notifications are suppressed.
  insert into public.roles (id, tenant_id, name, scope)
  values ('f2290000-0000-4000-8000-0000000000aa', v_template.tenant_id, 'Kudos Testrolle', 'tenant');
  insert into public.role_permissions (role_id, permission_code)
  values ('f2290000-0000-4000-8000-0000000000aa', 'ticket.read.assigned'),
         ('f2290000-0000-4000-8000-0000000000aa', 'ticket.read.department');
  insert into public.user_role_assignments (tenant_id, user_id, role_id)
  values (v_template.tenant_id, v_agent, 'f2290000-0000-4000-8000-0000000000aa');
  insert into public.department_memberships (tenant_id, user_id, department_id, status)
  values (v_template.tenant_id, v_agent, v_template.department_id, 'active');
  select id into v_resolved from public.ticket_statuses
  where tenant_id = v_template.tenant_id and is_closed
  order by (key = 'resolved') desc, sort_order limit 1;
  insert into public.tickets (id, tenant_id, department_id, ticket_number, subject, description,
    status_id, priority_id, requester_id, assigned_agent_id)
  values
    (v_ticket, v_template.tenant_id, v_template.department_id, 'KUDOS-TEST-1',
      'Drucker', 'Druckt nicht', v_resolved, v_template.priority_id,
      v_template.requester_id, v_agent),
    (v_ticket_two, v_template.tenant_id, v_template.department_id, 'KUDOS-TEST-2',
      'Mail', 'Kein Empfang', v_resolved, v_template.priority_id,
      v_template.requester_id, v_agent);
  update public.user_profiles set display_name = 'Beat Muster'
  where id = v_template.requester_id;

  -- SLA breach reasons: validation.
  begin
    insert into public.ticket_sla_breach_reasons (ticket_id, tenant_id, breach_kind, reason_code)
    values (v_ticket, v_template.tenant_id, 'resolution', 'other');
    raise exception 'sla reason kudos test: other without note accepted';
  exception when check_violation then
    null;
  end;
  begin
    insert into public.ticket_sla_breach_reasons (ticket_id, tenant_id, breach_kind, reason_code)
    values (v_ticket, v_template.tenant_id, 'lunch', 'capacity');
    raise exception 'sla reason kudos test: invalid breach kind accepted';
  exception when check_violation then
    null;
  end;
  begin
    insert into public.ticket_sla_breach_reasons (ticket_id, tenant_id, breach_kind, reason_code)
    values (v_ticket, v_template.tenant_id, 'response', 'bored');
    raise exception 'sla reason kudos test: invalid reason accepted';
  exception when check_violation then
    null;
  end;
  insert into public.ticket_sla_breach_reasons (ticket_id, tenant_id, breach_kind, reason_code, note, recorded_by)
  values (v_ticket, v_template.tenant_id, 'resolution', 'third_party', 'Lieferant langsam', v_agent);
  insert into public.ticket_sla_breach_reasons (ticket_id, tenant_id, breach_kind, reason_code, note)
  values (v_ticket, v_template.tenant_id, 'response', 'other', 'Stromausfall');
  begin
    insert into public.ticket_sla_breach_reasons (ticket_id, tenant_id, breach_kind, reason_code)
    values (v_ticket, v_template.tenant_id, 'resolution', 'capacity');
    raise exception 'sla reason kudos test: second reason for same breach accepted';
  exception when unique_violation then
    null;
  end;

  -- Kudos: top rating creates praise and notifies the agent once.
  insert into public.ticket_satisfaction (ticket_id, score, comment, submitted_by)
  values (v_ticket, 5, 'Super schnell, vielen Dank!', v_template.requester_id);
  if not exists (
    select 1 from public.ticket_kudos
    where ticket_id = v_ticket and agent_id = v_agent and score = 5
      and has_comment and withdrawn_at is null and notified_at is not null
  ) then
    raise exception 'sla reason kudos test: praise not recorded';
  end if;
  select count(*), max(payload::text)::jsonb into v_count, v_payload
  from public.ticket_notifications
  where ticket_id = v_ticket and user_id = v_agent and kind = 'ticket.kudos';
  if v_count <> 1 or v_payload ->> 'requesterName' <> 'Beat Muster'
     or (v_payload ->> 'score')::int <> 5 or v_payload ->> 'excerpt' is null
     or v_payload::text like '%@%' then
    raise exception 'sla reason kudos test: wrong kudos notification %', v_payload;
  end if;

  -- Lowered rating withdraws the praise; raising it again does not notify twice.
  update public.ticket_satisfaction set score = 2 where ticket_id = v_ticket;
  if not exists (select 1 from public.ticket_kudos where ticket_id = v_ticket and withdrawn_at is not null) then
    raise exception 'sla reason kudos test: praise not withdrawn';
  end if;
  update public.ticket_satisfaction set score = 5 where ticket_id = v_ticket;
  if not exists (select 1 from public.ticket_kudos where ticket_id = v_ticket and withdrawn_at is null)
     or (select count(*) from public.ticket_notifications
         where ticket_id = v_ticket and kind = 'ticket.kudos') <> 1 then
    raise exception 'sla reason kudos test: praise restore wrong';
  end if;

  -- A 4 without comment is not praise.
  insert into public.ticket_satisfaction (ticket_id, score, comment, submitted_by)
  values (v_ticket_two, 4, null, v_template.requester_id);
  if exists (select 1 from public.ticket_kudos where ticket_id = v_ticket_two)
     or exists (select 1 from public.ticket_notifications
                where ticket_id = v_ticket_two and kind = 'ticket.kudos') then
    raise exception 'sla reason kudos test: 4 without comment counted as praise';
  end if;
  -- Display names that are e-mail addresses are never passed on.
  update public.user_profiles set display_name = 'beat@example.ch'
  where id = v_template.requester_id;
  update public.ticket_satisfaction set comment = 'Danke' where ticket_id = v_ticket_two;
  select payload into v_payload from public.ticket_notifications
  where ticket_id = v_ticket_two and kind = 'ticket.kudos';
  if v_payload is null or v_payload ? 'requesterName' then
    raise exception 'sla reason kudos test: e-mail display name leaked %', v_payload;
  end if;
  raise notice 'sla breach reason and kudos checks ran';
end;
$$;
rollback;
SQL

# 0234: certificate/domain expiry and backup monitoring tables are
# service-role only; targets and jobs are unique per tenant; the cron wake-up
# is not callable by browser roles.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_job uuid;
begin
  select tenant_id into v_tenant from public.tenant_memberships
  where status = 'active' order by created_at limit 1;
  if has_table_privilege('authenticated', 'public.monitoring_expiry_targets', 'select')
     or has_table_privilege('anon', 'public.monitoring_expiry_settings', 'select')
     or has_table_privilege('authenticated', 'public.monitoring_backup_settings', 'select')
     or has_table_privilege('authenticated', 'public.monitoring_backup_jobs', 'select')
     or has_table_privilege('anon', 'public.monitoring_backup_reports', 'select') then
    raise exception 'expiry/backup test: browser roles can read the new tables';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.monitoring_expiry_targets'::regclass)
     or not (select relrowsecurity from pg_class where oid = 'public.monitoring_backup_jobs'::regclass)
     or not (select relrowsecurity from pg_class where oid = 'public.monitoring_backup_reports'::regclass) then
    raise exception 'expiry/backup test: RLS disabled';
  end if;
  if has_function_privilege('authenticated', 'public.monitoring_automation_wake(text)', 'execute')
     or has_function_privilege('anon', 'public.monitoring_automation_verify_dispatch_secret(text)', 'execute') then
    raise exception 'expiry/backup test: browser roles can call the dispatch functions';
  end if;
  if public.monitoring_automation_verify_dispatch_secret('wrong-secret-wrong-secret-wrong-secret') then
    raise exception 'expiry/backup test: wrong dispatch secret accepted';
  end if;
  -- No enabled tenant: the wake-up returns without calling out.
  perform public.monitoring_automation_wake('expiry-monitoring');
  perform public.monitoring_automation_wake('backup-monitoring');
  perform public.monitoring_automation_wake('unknown');

  insert into public.monitoring_expiry_settings (tenant_id, enabled) values (v_tenant, true);
  begin
    update public.monitoring_expiry_settings set reminder_days = 30 where tenant_id = v_tenant;
    raise exception 'expiry test: reminder not before warning accepted';
  exception when check_violation then
    null;
  end;

  insert into public.monitoring_expiry_targets (tenant_id, kind, host, port)
  values (v_tenant, 'certificate', 'mail.example.ch', 443);
  insert into public.monitoring_expiry_targets (tenant_id, kind, host, port)
  values (v_tenant, 'certificate', 'mail.example.ch', 993);
  insert into public.monitoring_expiry_targets (tenant_id, kind, host)
  values (v_tenant, 'domain', 'example.ch');
  begin
    insert into public.monitoring_expiry_targets (tenant_id, kind, host, port)
    values (v_tenant, 'certificate', 'mail.example.ch', 443);
    raise exception 'expiry test: duplicate target accepted';
  exception when unique_violation then
    null;
  end;
  begin
    insert into public.monitoring_expiry_targets (tenant_id, kind, host)
    values (v_tenant, 'domain', 'example.ch');
    raise exception 'expiry test: duplicate domain accepted';
  exception when unique_violation then
    null;
  end;
  begin
    insert into public.monitoring_expiry_targets (tenant_id, kind, host, port)
    values (v_tenant, 'domain', 'example.org', 443);
    raise exception 'expiry test: domain with port accepted';
  exception when check_violation then
    null;
  end;
  begin
    insert into public.monitoring_expiry_targets (tenant_id, kind, host, port)
    values (v_tenant, 'certificate', 'Mail.Example.ch', 443);
    raise exception 'expiry test: uppercase host accepted';
  exception when check_violation then
    null;
  end;
  begin
    update public.monitoring_expiry_targets set status = 'unknown'
    where tenant_id = v_tenant and kind = 'domain';
    raise exception 'expiry test: invalid status accepted';
  exception when check_violation then
    null;
  end;
  update public.monitoring_expiry_targets
  set status = 'expiring', expires_at = timezone('utc', now()) + interval '20 days',
      ticket_stage = 'warned', ticket_expires_at = timezone('utc', now()) + interval '20 days',
      san = array['mail.example.ch', 'autodiscover.example.ch'], check_method = 'tls'
  where tenant_id = v_tenant and port = 443;

  insert into public.monitoring_backup_settings (tenant_id, enabled, sender_patterns, token_hash)
  values (v_tenant, true, array['veeam@example.ch'], repeat('b', 64));
  begin
    update public.monitoring_backup_settings set warning_action = 'comment' where tenant_id = v_tenant;
    raise exception 'backup test: invalid warning action accepted';
  exception when check_violation then
    null;
  end;
  begin
    update public.monitoring_backup_settings set token_hash = 'plain' where tenant_id = v_tenant;
    raise exception 'backup test: invalid token hash accepted';
  exception when check_violation then
    null;
  end;
  insert into public.monitoring_backup_jobs (tenant_id, name, name_key, expected_interval_hours)
  values (v_tenant, 'Daily VMs', 'daily vms', 24)
  returning id into v_job;
  begin
    insert into public.monitoring_backup_jobs (tenant_id, name, name_key)
    values (v_tenant, 'DAILY VMs', 'daily vms');
    raise exception 'backup test: duplicate job accepted';
  exception when unique_violation then
    null;
  end;
  begin
    insert into public.monitoring_backup_jobs (tenant_id, name, name_key)
    values (v_tenant, 'Other', 'Other');
    raise exception 'backup test: uppercase job key accepted';
  exception when check_violation then
    null;
  end;
  insert into public.monitoring_backup_reports (tenant_id, job_id, result, source, dedupe_key)
  values (v_tenant, v_job, 'failed', 'email', 'email:<abc@example.ch>');
  begin
    insert into public.monitoring_backup_reports (tenant_id, job_id, result, source, dedupe_key)
    values (v_tenant, v_job, 'failed', 'email', 'email:<abc@example.ch>');
    raise exception 'backup test: duplicate report accepted';
  exception when unique_violation then
    null;
  end;
  begin
    insert into public.monitoring_backup_reports (tenant_id, job_id, result, source)
    values (v_tenant, v_job, 'unknown', 'email');
    raise exception 'backup test: invalid result accepted';
  exception when check_violation then
    null;
  end;
  insert into public.monitoring_backup_reports (tenant_id, job_id, result, source)
  values (v_tenant, v_job, 'success', 'webhook');
  update public.monitoring_backup_jobs
  set last_result = 'success', last_report_at = timezone('utc', now()), report_count = 2,
      ticket_reason = 'missing'
  where id = v_job;
  begin
    update public.monitoring_backup_jobs set ticket_reason = 'other' where id = v_job;
    raise exception 'backup test: invalid ticket reason accepted';
  exception when check_violation then
    null;
  end;
  raise notice 'expiry and backup monitoring checks ran';
end;
$$;
rollback;
SQL


# 0230: support levels (1st/2nd/3rd Level) on teams, level history from the
# assigned team, handover RPC with mandatory note, level queue list function.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_template record;
  v_member uuid;
  v_in_progress uuid;
  v_ticket uuid := gen_random_uuid();
  v_l1 uuid := gen_random_uuid();
  v_l2 uuid := gen_random_uuid();
  v_l3 uuid := gen_random_uuid();
  v_plain uuid := gen_random_uuid();
  v_result jsonb;
  v_hint text;
  v_change record;
begin
  if not (select relrowsecurity from pg_class where oid = 'public.ticket_support_level_changes'::regclass) then
    raise exception 'support level test: RLS disabled';
  end if;
  if has_table_privilege('authenticated', 'public.ticket_support_level_changes', 'select')
    or has_function_privilege('authenticated',
      'public.ticket_support_level_handover(uuid, uuid, uuid, uuid, uuid, text, smallint)', 'execute')
    or has_function_privilege('anon',
      'public.list_authorized_ticket_list_page_by_level(uuid, uuid[], uuid[], uuid[], uuid, boolean, text, text, integer, integer, text, text, text[], text[], text[], text[], text[], text, text[], uuid[], uuid[], smallint)', 'execute') then
    raise exception 'support level test: browser roles have too much access';
  end if;
  if not has_function_privilege('authenticated',
      'public.list_authorized_ticket_list_page_by_level(uuid, uuid[], uuid[], uuid[], uuid, boolean, text, text, integer, integer, text, text, text[], text[], text[], text[], text[], text, text[], uuid[], uuid[], smallint)', 'execute') then
    raise exception 'support level test: level queue not callable by agents';
  end if;

  select * into v_template from public.tickets limit 1;
  select membership.user_id into v_member
  from public.department_memberships membership
  join public.tenant_memberships tenant_membership
    on tenant_membership.tenant_id = membership.tenant_id
   and tenant_membership.user_id = membership.user_id
   and tenant_membership.status = 'active'
  where membership.tenant_id = v_template.tenant_id
    and membership.department_id = v_template.department_id
    and membership.status = 'active'
  limit 1;
  select id into v_in_progress from public.ticket_statuses
  where tenant_id = v_template.tenant_id and key = 'in_progress';

  begin
    insert into public.teams (id, tenant_id, department_id, name, active, support_level)
    values (gen_random_uuid(), v_template.tenant_id, v_template.department_id, 'Level 4', true, 4);
    raise exception 'support level test: level 4 accepted';
  exception when check_violation then
    null;
  end;
  insert into public.teams (id, tenant_id, department_id, name, active, support_level)
  values
    (v_l1, v_template.tenant_id, v_template.department_id, 'Service Desk L1', true, 1),
    (v_l2, v_template.tenant_id, v_template.department_id, 'Systemtechnik L2', true, 2),
    (v_l3, v_template.tenant_id, v_template.department_id, 'Spezialisten L3', true, 3),
    (v_plain, v_template.tenant_id, v_template.department_id, 'Projektteam', true, null);
  insert into public.team_memberships (team_id, user_id) values (v_l2, v_member);

  insert into public.tickets (id, tenant_id, department_id, ticket_number, subject, description,
    status_id, priority_id, requester_id, assigned_team_id)
  values (v_ticket, v_template.tenant_id, v_template.department_id, 'LEVEL-TEST-1',
    'VPN bricht ab', 'Seit heute Morgen', v_in_progress, v_template.priority_id,
    v_template.requester_id, v_l1);
  if not exists (select 1 from public.ticket_support_level_changes
                 where ticket_id = v_ticket and kind = 'initial' and to_level = 1 and from_level is null) then
    raise exception 'support level test: initial level not recorded';
  end if;

  v_hint := null;
  begin
    perform public.ticket_support_level_handover(v_template.tenant_id, v_ticket, v_member, v_l2, null, 'kurz', 1::smallint);
  exception when invalid_parameter_value then
    get stacked diagnostics v_hint = pg_exception_hint;
  end;
  if v_hint is distinct from 'support_level_handover_invalid' then
    raise exception 'support level test: short note accepted (hint %)', v_hint;
  end if;
  v_hint := null;
  begin
    perform public.ticket_support_level_handover(v_template.tenant_id, v_ticket, v_member, v_l3, null,
      'Neustart und Treiber geprüft, Problem bleibt.', 1::smallint);
  exception when invalid_parameter_value then
    get stacked diagnostics v_hint = pg_exception_hint;
  end;
  if v_hint is distinct from 'support_level_target_invalid' then
    raise exception 'support level test: level skipped (hint %)', v_hint;
  end if;
  v_hint := null;
  begin
    perform public.ticket_support_level_handover(v_template.tenant_id, v_ticket, v_member, v_l2, null,
      'Neustart und Treiber geprüft, Problem bleibt.', 2::smallint);
  exception when serialization_failure then
    get stacked diagnostics v_hint = pg_exception_hint;
  end;
  if v_hint is distinct from 'support_level_changed' then
    raise exception 'support level test: stale level accepted (hint %)', v_hint;
  end if;

  v_result := public.ticket_support_level_handover(v_template.tenant_id, v_ticket, v_member, v_l2, v_member,
    'Neustart und Treiber geprüft, Problem bleibt.', 1::smallint);
  if v_result ->> 'direction' <> 'escalated' or (v_result ->> 'toLevel')::int <> 2 then
    raise exception 'support level test: wrong handover result %', v_result;
  end if;
  select * into v_change from public.ticket_support_level_changes
  where ticket_id = v_ticket order by seq desc limit 1;
  if v_change.kind <> 'escalated' or v_change.from_level <> 1 or v_change.to_level <> 2
    or v_change.handover_note is null or v_change.comment_id is null
    or v_change.actor_id is distinct from v_member
    or v_change.id::text <> v_result ->> 'changeId' then
    raise exception 'support level test: escalation not recorded with note';
  end if;
  if not exists (select 1 from public.ticket_comments
                 where id = v_change.comment_id and visibility = 'internal'
                   and body like 'Übergabe an 2nd Level%')
    or not exists (select 1 from public.ticket_events
                   where ticket_id = v_ticket and event_type = 'ticket.support_level_changed')
    or (select assigned_team_id from public.tickets where id = v_ticket) <> v_l2
    or (select assigned_agent_id from public.tickets where id = v_ticket) <> v_member then
    raise exception 'support level test: handover side effects missing';
  end if;
  if current_setting('nextdesk.support_level_handover', true) <> '' then
    raise exception 'support level test: handover context leaked';
  end if;

  v_result := public.ticket_support_level_handover(v_template.tenant_id, v_ticket, v_member, v_l1, null,
    'Benutzerkonto war gesperrt, bitte Rückmeldung an Kundin.', 2::smallint);
  if v_result ->> 'direction' <> 'returned' then
    raise exception 'support level test: return not accepted';
  end if;

  -- A plain team change without a level clears the level (no note needed).
  update public.tickets set assigned_team_id = v_plain where id = v_ticket;
  select * into v_change from public.ticket_support_level_changes
  where ticket_id = v_ticket order by seq desc limit 1;
  if v_change.kind <> 'cleared' or v_change.from_level <> 1 or v_change.to_level is not null
    or v_change.handover_note is not null then
    raise exception 'support level test: cleared level not recorded';
  end if;
  if (select count(*) from public.ticket_support_level_changes where ticket_id = v_ticket) <> 4 then
    raise exception 'support level test: unexpected history length';
  end if;
  v_hint := null;
  begin
    perform public.ticket_support_level_handover(v_template.tenant_id, v_ticket, v_member, v_l2, null,
      'Neustart und Treiber geprüft, Problem bleibt.', null);
  exception when invalid_parameter_value then
    get stacked diagnostics v_hint = pg_exception_hint;
  end;
  if v_hint is distinct from 'support_level_current_missing' then
    raise exception 'support level test: handover without current level (hint %)', v_hint;
  end if;

  perform * from public.list_authorized_ticket_list_page_by_level(
    p_tenant_id => v_template.tenant_id, p_support_level => 2::smallint);
  begin
    perform * from public.list_authorized_ticket_list_page_by_level(
      p_tenant_id => v_template.tenant_id, p_support_level => 5::smallint);
    raise exception 'support level test: invalid level queue accepted';
  exception when invalid_parameter_value then
    null;
  end;
  raise notice 'support level checks ran';
end;
$$;
rollback;
SQL

# 0233: repeated reminders with push, one-click answers, resolution median.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_ticket record;
  v_agent uuid;
  v_waiting uuid;
  v_result jsonb;
  v_key text;
  v_reminder uuid;
  v_count integer;
  v_median jsonb;
begin
  select ticket.id, ticket.tenant_id, ticket.department_id, ticket.requester_id,
         ticket.priority_id
  into v_ticket
  from public.tickets ticket
  where ticket.closed_at is null
    and exists (select 1 from public.department_memberships dm
      where dm.department_id = ticket.department_id and dm.status = 'active')
  order by (ticket.tenant_id = '10000000-0000-4000-8000-000000000001') desc, ticket.created_at
  limit 1;
  select dm.user_id into v_agent from public.department_memberships dm
  where dm.department_id = v_ticket.department_id and dm.status = 'active'
  limit 1;
  select id into v_waiting from public.ticket_statuses
  where tenant_id = v_ticket.tenant_id and key = 'waiting_customer';
  if v_ticket.id is null or v_agent is null or v_waiting is null then
    raise exception 'reminder action test: fixtures missing (%, %, %)',
      v_ticket.id, v_agent, v_waiting;
  end if;
  -- The requester must be another active member than the agent.
  if v_ticket.requester_id = v_agent then
    select membership.user_id into v_ticket.requester_id
    from public.tenant_memberships membership
    where membership.tenant_id = v_ticket.tenant_id and membership.status = 'active'
      and membership.user_id <> v_agent
    limit 1;
    if v_ticket.requester_id is null then
      insert into auth.users (id) values ('02330000-0000-4000-8000-000000000001');
      insert into public.user_profiles (id, display_name)
      values ('02330000-0000-4000-8000-000000000001', 'Erinnerung Anfragende');
      insert into public.tenant_memberships (tenant_id, user_id, status, joined_at)
      values (v_ticket.tenant_id, '02330000-0000-4000-8000-000000000001', 'active', now());
      v_ticket.requester_id := '02330000-0000-4000-8000-000000000001';
    end if;
  end if;
  update public.tickets set requester_id = v_ticket.requester_id, affected_user_id = null
  where id = v_ticket.id;
  update public.tickets set assigned_agent_id = v_agent where id = v_ticket.id;
  update public.tickets set status_id = v_waiting,
    waiting_since = timezone('utc', now()) - interval '30 days',
    waiting_reminder_sent_at = null, waiting_reminder_count = 0
  where id = v_ticket.id;
  insert into public.ticket_lifecycle_settings (tenant_id, waiting_reminder_enabled,
    waiting_reminder_days, waiting_reminder_max_count, waiting_resolve_enabled,
    resolved_close_enabled)
  values (v_ticket.tenant_id, true, 3, 2, false, false)
  on conflict (tenant_id) do update set waiting_reminder_enabled = true,
    waiting_reminder_days = 3, waiting_reminder_max_count = 2,
    waiting_reminder_actions_enabled = true,
    waiting_resolve_enabled = false, resolved_close_enabled = false;

  begin
    update public.ticket_lifecycle_settings set waiting_reminder_max_count = 9
    where tenant_id = v_ticket.tenant_id;
    raise exception 'reminder action test: max count 9 accepted';
  exception when check_violation then
    null;
  end;

  -- First reminder: recorded, with push but without a second support_reply push.
  select count(*) into v_count from public.ticket_notifications
  where ticket_id = v_ticket.id and kind = 'ticket.support_reply';
  v_result := public.ticket_lifecycle_run();
  select id into v_reminder from public.ticket_requester_reminders
  where ticket_id = v_ticket.id and reminder_number = 1;
  if v_reminder is null then
    raise exception 'reminder action test: no reminder record (%)', v_result;
  end if;
  if public.push_notification_category('ticket.requester_reminder') <> 'support_reply' then
    raise exception 'reminder action test: no push category';
  end if;
  if not exists (select 1 from public.ticket_notifications
      where ticket_id = v_ticket.id and kind = 'ticket.requester_reminder'
        and user_id = v_ticket.requester_id) then
    raise exception 'reminder action test: no reminder push';
  end if;
  if (select count(*) from public.ticket_notifications
      where ticket_id = v_ticket.id and kind = 'ticket.support_reply') <> v_count then
    raise exception 'reminder action test: reminder created a support_reply push';
  end if;
  if public.ticket_requester_reminder_for_comment(
       (select comment_id from public.ticket_requester_reminders where id = v_reminder)) is null then
    raise exception 'reminder action test: no e-mail actions for the reminder';
  end if;
  if (public.ticket_requester_reminder_preview(v_reminder, v_ticket.id) ->> 'state') <> 'open' then
    raise exception 'reminder action test: preview not open';
  end if;

  -- Not again right away; a second reminder after another interval; never a third.
  perform public.ticket_lifecycle_run();
  if (select count(*) from public.ticket_requester_reminders where ticket_id = v_ticket.id) <> 1 then
    raise exception 'reminder action test: reminded again too early';
  end if;
  update public.tickets set waiting_reminder_sent_at = timezone('utc', now()) - interval '14 days'
  where id = v_ticket.id;
  perform public.ticket_lifecycle_run();
  update public.tickets set waiting_reminder_sent_at = timezone('utc', now()) - interval '14 days'
  where id = v_ticket.id;
  perform public.ticket_lifecycle_run();
  if (select count(*) from public.ticket_requester_reminders where ticket_id = v_ticket.id) <> 2
     or (select waiting_reminder_count from public.tickets where id = v_ticket.id) <> 2 then
    raise exception 'reminder action test: max count not respected';
  end if;

  -- Someone else cannot answer for the requester.
  begin
    perform public.ticket_requester_respond(v_ticket.tenant_id, v_ticket.id, v_agent,
      'resolved', 'portal', null, null);
    raise exception 'reminder action test: agent answered as requester';
  exception when no_data_found then
    null;
  end;

  -- One click: resolved by the requester, event recorded, link used up.
  v_result := public.ticket_requester_respond(v_ticket.tenant_id, v_ticket.id, null,
    'resolved', 'email', v_reminder, null);
  select status.key into v_key from public.tickets ticket
  join public.ticket_statuses status on status.id = ticket.status_id where ticket.id = v_ticket.id;
  if v_key <> 'resolved' or (select resolved_at from public.tickets where id = v_ticket.id) is null then
    raise exception 'reminder action test: not resolved (%)', v_key;
  end if;
  if not exists (select 1 from public.ticket_events where ticket_id = v_ticket.id
      and event_type = 'ticket.resolved_by_requester' and actor_id = v_ticket.requester_id) then
    raise exception 'reminder action test: event missing';
  end if;
  begin
    perform public.ticket_requester_respond(v_ticket.tenant_id, v_ticket.id, null,
      'resolved', 'email', v_reminder, null);
    raise exception 'reminder action test: token used twice';
  exception when invalid_parameter_value then
    if sqlerrm <> 'token_used' then raise; end if;
  end;
  if (public.ticket_requester_reminder_preview(v_reminder, v_ticket.id) ->> 'state') <> 'used' then
    raise exception 'reminder action test: preview not used';
  end if;

  -- «Ich brauche noch Hilfe» in the portal: back to «In Bearbeitung» with a reply.
  update public.tickets set status_id = v_waiting, resolved_at = null,
    waiting_since = timezone('utc', now())
  where id = v_ticket.id;
  perform public.ticket_requester_respond(v_ticket.tenant_id, v_ticket.id,
    v_ticket.requester_id, 'need_help', 'portal', null, 'Es geht immer noch nicht.');
  select status.key into v_key from public.tickets ticket
  join public.ticket_statuses status on status.id = ticket.status_id where ticket.id = v_ticket.id;
  if v_key <> 'in_progress' or not exists (
      select 1 from public.ticket_comments where ticket_id = v_ticket.id
        and author_id = v_ticket.requester_id and body = 'Es geht immer noch nicht.') then
    raise exception 'reminder action test: need help not applied (%)', v_key;
  end if;
  begin
    perform public.ticket_requester_respond(v_ticket.tenant_id, v_ticket.id,
      v_ticket.requester_id, 'resolved', 'portal', null, null);
    raise exception 'reminder action test: answered a ticket that is not waiting';
  exception when invalid_parameter_value then
    if sqlerrm <> 'ticket_not_waiting' then raise; end if;
  end;

  -- Expired links are refused.
  update public.tickets set status_id = v_waiting, waiting_since = timezone('utc', now())
  where id = v_ticket.id;
  insert into public.ticket_requester_reminders (tenant_id, ticket_id, recipient_id,
    reminder_number, sent_at, actions_expire_at)
  values (v_ticket.tenant_id, v_ticket.id, v_ticket.requester_id, 1,
    timezone('utc', now()) - interval '20 days', timezone('utc', now()) - interval '6 days')
  returning id into v_reminder;
  begin
    perform public.ticket_requester_respond(v_ticket.tenant_id, v_ticket.id, null,
      'resolved', 'email', v_reminder, null);
    raise exception 'reminder action test: expired token accepted';
  exception when invalid_parameter_value then
    if sqlerrm <> 'token_expired' then raise; end if;
  end;

  -- Median of similar tickets (five or more) solved in the last 90 days.
  select count(*) into v_count from public.tickets
  where tenant_id = v_ticket.tenant_id and id <> v_ticket.id;
  if v_count >= 5 then
    update public.tickets
    set priority_id = v_ticket.priority_id,
        created_at = timezone('utc', now()) - interval '1 day 2 hours',
        resolved_at = timezone('utc', now()) - interval '1 day'
    where id in (
      select id from public.tickets
      where tenant_id = v_ticket.tenant_id and id <> v_ticket.id
      order by id limit 5
    );
    update public.tickets set resolved_at = null
    where tenant_id = v_ticket.tenant_id and priority_id = v_ticket.priority_id
      and resolved_at is not null
      and resolved_at <> timezone('utc', now()) - interval '1 day';
    v_median := public.ticket_resolution_median(v_ticket.tenant_id, v_ticket.priority_id, null);
    if v_median is null or (v_median ->> 'seconds')::numeric <> 7200
       or v_median ->> 'basis' <> 'priority' then
      raise exception 'reminder action test: wrong median %', v_median;
    end if;
  end if;
  if public.ticket_requester_action_secret() is null
     or char_length(public.ticket_requester_action_secret()) < 64 then
    raise exception 'reminder action test: no signing secret';
  end if;
  raise notice 'requester progress and reminder action checks ran';
end;
$$;
rollback;
SQL

psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid := '10000000-0000-4000-8000-000000000001';
  v_ticket uuid;
  v_user uuid;
  v_count integer;
  v_kept uuid;
  i integer;
begin
  -- Storage of «Zuletzt angesehen» is service_role only.
  if has_table_privilege('authenticated', 'public.user_recent_items', 'select')
     or has_table_privilege('anon', 'public.user_recent_items', 'select')
     or has_table_privilege('authenticated', 'public.user_recent_items', 'insert') then
    raise exception 'recent items test: browser roles can access the table';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.user_recent_items'::regclass) then
    raise exception 'recent items test: RLS disabled';
  end if;
  if has_function_privilege('authenticated',
       'public.record_user_recent_item(uuid, uuid, text, uuid, integer)', 'execute')
     or has_function_privilege('authenticated',
       'public.purge_stale_personal_workspace_state()', 'execute') then
    raise exception 'recent items test: browser roles can run service functions';
  end if;
  if not has_function_privilege('authenticated',
       'public.list_authorized_ticket_list_page_v2(uuid, uuid[], uuid[], uuid[], uuid, boolean, text, text, integer, integer, text, text, text[], text[], text[], text[], text[], text, text[], uuid[], uuid[], uuid[], uuid[], timestamptz, timestamptz, timestamptz, timestamptz, boolean, smallint)',
       'execute') then
    raise exception 'drilldown test: list v2 not executable for authenticated';
  end if;

  select ticket.id, ticket.requester_id into v_ticket, v_user
  from public.tickets ticket
  where ticket.tenant_id = v_tenant
  order by ticket.created_at
  limit 1;

  -- Recording keeps the newest p_keep entries and refreshes repeated views.
  for i in 1..35 loop
    perform public.record_user_recent_item(v_user, v_tenant, 'asset', gen_random_uuid(), 30);
  end loop;
  perform public.record_user_recent_item(v_user, v_tenant, 'ticket', v_ticket, 30);
  perform public.record_user_recent_item(v_user, v_tenant, 'ticket', v_ticket, 30);
  select count(*) into v_count from public.user_recent_items
  where user_id = v_user and tenant_id = v_tenant;
  if v_count <> 30 then
    raise exception 'recent items test: expected 30 kept entries, got %', v_count;
  end if;
  select item_id into v_kept from public.user_recent_items
  where user_id = v_user and tenant_id = v_tenant
  order by viewed_at desc limit 1;
  if v_kept <> v_ticket then
    raise exception 'recent items test: newest view not first';
  end if;
  begin
    perform public.record_user_recent_item(v_user, v_tenant, 'user', v_ticket, 30);
    raise exception 'recent items test: invalid item type accepted';
  exception when invalid_parameter_value then
    null;
  end;

  -- A posted comment removes the author's matching draft only.
  insert into public.ticket_drafts (ticket_id, author_id, visibility, body)
  values (v_ticket, v_user, 'internal', 'Notiz-Entwurf'),
         (v_ticket, v_user, 'external', 'Antwort-Entwurf')
  on conflict (ticket_id, author_id, visibility) do update set body = excluded.body;
  insert into public.ticket_comments (ticket_id, author_id, visibility, body)
  values (v_ticket, v_user, 'external', 'Antwort gesendet');
  if exists (select 1 from public.ticket_drafts
             where ticket_id = v_ticket and author_id = v_user and visibility = 'external') then
    raise exception 'draft test: draft kept after sending';
  end if;
  if not exists (select 1 from public.ticket_drafts
                 where ticket_id = v_ticket and author_id = v_user and visibility = 'internal') then
    raise exception 'draft test: other visibility draft removed';
  end if;

  -- Retention: drafts older than 30 days and empty drafts expire.
  update public.ticket_drafts set updated_at = timezone('utc', now()) - interval '31 days'
  where ticket_id = v_ticket and author_id = v_user;
  insert into public.ticket_drafts (ticket_id, author_id, visibility, body)
  values (v_ticket, v_user, 'external', 'Frischer Entwurf');
  perform public.purge_stale_personal_workspace_state();
  if exists (select 1 from public.ticket_drafts
             where ticket_id = v_ticket and author_id = v_user and visibility = 'internal') then
    raise exception 'draft test: stale draft not purged';
  end if;
  if not exists (select 1 from public.ticket_drafts
                 where ticket_id = v_ticket and author_id = v_user and visibility = 'external') then
    raise exception 'draft test: fresh draft purged';
  end if;

  if public.ticket_resolution_sla_breached(null, null, null)
     or public.ticket_resolution_sla_breached(timezone('utc', now()) + interval '1 day', null, null)
     or not public.ticket_resolution_sla_breached(timezone('utc', now()) - interval '1 hour', null, null)
     or not public.ticket_resolution_sla_breached('2026-01-01T10:00:00Z', '2026-01-01T11:00:00Z', null)
     or public.ticket_resolution_sla_breached('2026-01-01T10:00:00Z', '2026-01-01T09:00:00Z', null) then
    raise exception 'drilldown test: wrong SLA breach rule';
  end if;
end;
$$;
rollback;

begin;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
do $$
declare
  v_tenant uuid := '10000000-0000-4000-8000-000000000001';
  v_all bigint;
  v_v2 bigint;
  v_expected bigint;
  v_found bigint;
begin
  select count(*) into v_all
  from public.list_authorized_ticket_list_page(v_tenant, p_limit => 100);
  select count(*) into v_v2
  from public.list_authorized_ticket_list_page_v2(v_tenant, p_limit => 100);
  if v_all <> v_v2 then
    raise exception 'drilldown test: v2 without filters differs (% vs %)', v_all, v_v2;
  end if;

  select count(*) into v_found
  from public.list_authorized_ticket_list_page_v2(
    v_tenant, p_limit => 100, p_created_from => '2999-01-01T00:00:00Z');
  if v_found <> 0 then
    raise exception 'drilldown test: created range not applied';
  end if;

  select count(*) into v_found
  from public.list_authorized_ticket_list_page_v2(
    v_tenant, p_limit => 100, p_team_ids => array[gen_random_uuid()]);
  if v_found <> 0 then
    raise exception 'drilldown test: team filter not applied';
  end if;

  select count(*) into v_expected
  from public.tickets ticket
  where ticket.tenant_id = v_tenant
    and public.can_read_ticket(ticket.id)
    and public.ticket_resolution_sla_breached(ticket.resolution_due_at, ticket.resolved_at, ticket.closed_at);
  select count(*) into v_found
  from public.list_authorized_ticket_list_page_v2(v_tenant, p_limit => 100, p_sla_breached => true);
  if v_found <> least(v_expected, 100) then
    raise exception 'drilldown test: SLA filter returned % instead of %', v_found, v_expected;
  end if;

  begin
    perform public.list_authorized_ticket_list_page_v2(
      v_tenant,
      p_created_from => '2026-02-01T00:00:00Z',
      p_created_to => '2026-01-01T00:00:00Z');
    raise exception 'drilldown test: reversed range accepted';
  exception when invalid_parameter_value then
    null;
  end;
  raise notice 'report drilldown, recent items and reply draft checks ran';
end;
$$;
rollback;
SQL

# 0231: software articles are assigned through Intune after approval; license
# seats of people who left or stopped signing in become reclaim candidates.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'f2310000-0000-4000-8000-000000000001';
  v_employee constant uuid := 'f2310000-0000-4000-8000-000000000002';
  v_leaver constant uuid := 'f2310000-0000-4000-8000-000000000003';
  v_entra_employee constant uuid := 'f2310000-0000-4000-8000-0000000000e2';
  v_entra_leaver constant uuid := 'f2310000-0000-4000-8000-0000000000e3';
  v_tenant uuid;
  v_requester_role uuid;
  v_software uuid;
  v_other uuid;
  v_order uuid;
  v_mixed uuid;
  v_claim record;
  v_count integer;
  v_status text;
  v_license uuid;
  v_seat_employee uuid;
  v_seat_leaver uuid;
  v_seat_external uuid;
  v_candidate record;
begin
  if has_table_privilege('authenticated', 'public.shop_software_deployments', 'select')
     or has_table_privilege('anon', 'public.shop_software_deployments', 'select')
     or has_table_privilege('authenticated', 'public.license_assignments', 'select')
     or has_table_privilege('authenticated', 'public.license_reclaim_settings', 'select') then
    raise exception 'software test: browser roles can read the new tables';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.shop_software_deployments'::regclass)
     or not (select relrowsecurity from pg_class where oid = 'public.license_assignments'::regclass)
     or not (select relrowsecurity from pg_class where oid = 'public.license_reclaim_settings'::regclass) then
    raise exception 'software test: RLS disabled';
  end if;
  if has_function_privilege('authenticated', 'public.shop_software_deployments_claim(uuid, uuid)', 'execute')
     or has_function_privilege('authenticated',
       'public.shop_software_deployment_record(uuid, uuid, boolean, uuid, integer, text, text)', 'execute')
     or has_function_privilege('authenticated', 'public.license_reclaim_candidates(uuid, integer)', 'execute')
     or has_function_privilege('authenticated', 'public.license_reclaim_notify_new_candidates()', 'execute') then
    raise exception 'software test: functions callable from the browser';
  end if;

  insert into auth.users (id) values (v_owner), (v_employee), (v_leaver);
  v_tenant := public.provision_personal_workspace(v_owner, 'owner@software.example', 'Software Test');
  select id into v_requester_role from public.roles where tenant_id = v_tenant and name = 'Requester';
  insert into public.user_profiles (id, display_name)
  values (v_employee, 'Erika Software'), (v_leaver, 'Max Austritt');
  insert into public.tenant_memberships (tenant_id, user_id, status, joined_at)
  values (v_tenant, v_employee, 'active', now()), (v_tenant, v_leaver, 'active', now());
  insert into public.user_role_assignments (tenant_id, user_id, role_id, assigned_by)
  values (v_tenant, v_employee, v_requester_role, v_owner);
  insert into public.tenant_entra_directory_people (tenant_id, entra_object_id, email, display_name, local_user_id)
  values (v_tenant, v_entra_employee, 'erika@software.example', 'Erika Software', v_employee),
         (v_tenant, v_entra_leaver, 'max@software.example', 'Max Austritt', v_leaver);

  -- A software article needs app, mode and group, and must be an order article.
  begin
    insert into public.shop_catalog_items (tenant_id, name, kind, intune_app_id)
    values (v_tenant, 'Halbe Software', 'order', gen_random_uuid());
    raise exception 'software test: incomplete Intune link accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.shop_catalog_items (tenant_id, name, kind, intune_app_id,
      intune_assignment_mode, intune_target_group_id)
    values (v_tenant, 'Leih-Software', 'loan', gen_random_uuid(), 'user_group', gen_random_uuid());
    raise exception 'software test: loan software accepted';
  exception when check_violation then null;
  end;
  insert into public.shop_catalog_items (tenant_id, name, kind, intune_app_id, intune_app_name,
    intune_assignment_mode, intune_target_group_id)
  values (v_tenant, 'Visio', 'order', gen_random_uuid(), 'Microsoft Visio', 'user_group', gen_random_uuid())
  returning id into v_software;
  insert into public.shop_catalog_items (tenant_id, name, kind)
  values (v_tenant, 'Headset', 'order') returning id into v_other;

  -- Software only: claim creates the deployment with the Entra object id.
  v_order := public.shop_submit_order(v_employee, v_tenant, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_software, 'quantity', 1)),
    'pickup', null, null, null, null, 'Diagramme zeichnen');
  select * into v_claim from public.shop_software_deployments_claim(v_tenant, v_order);
  if v_claim.deployment_id is null or v_claim.entra_object_id <> v_entra_employee
     or v_claim.app_name <> 'Microsoft Visio' or v_claim.attempts <> 1
     or v_claim.assignment_mode <> 'user_group' then
    raise exception 'software test: claim wrong: %', row_to_json(v_claim);
  end if;
  -- A second claim does not hand out the running deployment again.
  select count(*) into v_count from public.shop_software_deployments_claim(v_tenant, v_order);
  if v_count <> 0 or (select count(*) from public.shop_software_deployments where order_id = v_order) <> 1 then
    raise exception 'software test: deployment claimed twice';
  end if;

  v_status := public.shop_software_deployment_record(v_tenant, v_claim.deployment_id, false,
    v_entra_employee, 0, 'permission_missing', 'Berechtigung fehlt');
  if v_status <> 'failed' or not exists (
    select 1 from public.shop_order_events where order_id = v_order and event_type = 'software_failed'
  ) then
    raise exception 'software test: failure not logged';
  end if;
  begin
    perform public.shop_software_deployment_retry(v_employee, v_tenant, v_claim.deployment_id);
    raise exception 'software test: employee could retry';
  exception when insufficient_privilege then null;
  end;
  perform public.shop_software_deployment_retry(v_owner, v_tenant, v_claim.deployment_id);
  select * into v_claim from public.shop_software_deployments_claim(v_tenant, v_order);
  if v_claim.attempts <> 2 then
    raise exception 'software test: retry not claimed';
  end if;
  v_status := public.shop_software_deployment_record(v_tenant, v_claim.deployment_id, true,
    v_entra_employee, 1, null, null);
  if v_status <> 'assigned'
     or (select status from public.shop_orders where id = v_order) <> 'issued'
     or (select status from public.shop_order_lines where order_id = v_order) <> 'issued'
     or not exists (select 1 from public.shop_order_events where order_id = v_order and event_type = 'software_assigned')
     or not exists (select 1 from public.ticket_notifications
                    where user_id = v_employee and kind = 'shop.order.software_assigned') then
    raise exception 'software test: success did not complete the order';
  end if;

  -- Mixed order: the hardware line keeps the order open for the agents.
  v_mixed := public.shop_submit_order(v_employee, v_tenant, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_software, 'quantity', 1),
                      jsonb_build_object('catalog_item_id', v_other, 'quantity', 1)),
    'pickup', null, null, null, null, 'Neuer Arbeitsplatz');
  select * into v_claim from public.shop_software_deployments_claim(v_tenant, v_mixed);
  perform public.shop_software_deployment_record(v_tenant, v_claim.deployment_id, true, null, 1, null, null);
  if (select status from public.shop_orders where id = v_mixed) <> 'submitted' then
    raise exception 'software test: mixed order closed too early';
  end if;

  -- Licenses: seat cost and reclaim candidates.
  update public.tenant_feature_flags set enabled = true
  where tenant_id = v_tenant and feature_key = 'contracts.management';
  begin
    insert into public.licenses (tenant_id, title, vendor_name, status, seat_cost_amount, created_by, updated_by)
    values (v_tenant, 'Ohne Periode', 'Hersteller AG', 'active', 10, v_owner, v_owner);
    raise exception 'license test: cost without period accepted';
  exception when check_violation then null;
  end;
  insert into public.licenses (tenant_id, title, vendor_name, status, seat_cost_amount, seat_cost_period,
    created_by, updated_by)
  values (v_tenant, 'Microsoft 365 E3', 'Microsoft', 'active', 360, 'yearly', v_owner, v_owner)
  returning id into v_license;
  insert into public.license_assignments (tenant_id, license_id, user_id, assignee_label, assigned_by)
  values (v_tenant, v_license, v_employee, 'Erika Software', v_owner) returning id into v_seat_employee;
  insert into public.license_assignments (tenant_id, license_id, user_id, assignee_label, assigned_by)
  values (v_tenant, v_license, v_leaver, 'Max Austritt', v_owner) returning id into v_seat_leaver;
  insert into public.license_assignments (tenant_id, license_id, entra_object_id, assignee_label, assigned_by)
  values (v_tenant, v_license, gen_random_uuid(), 'Extern', v_owner)
  returning id into v_seat_external;
  begin
    insert into public.license_assignments (tenant_id, license_id, user_id, assignee_label)
    values (v_tenant, v_license, v_employee, 'Doppelt');
    raise exception 'license test: duplicate active seat accepted';
  exception when unique_violation then null;
  end;

  -- Nobody is a candidate yet (recent assignments, active people).
  if exists (select 1 from public.license_reclaim_candidates(v_tenant, 60) where cardinality(reasons) > 0) then
    raise exception 'license test: candidates without reason';
  end if;
  update public.tenant_memberships set status = 'suspended' where tenant_id = v_tenant and user_id = v_leaver;
  perform public.apply_entra_sign_in_activity(v_tenant, jsonb_build_array(
    jsonb_build_object('entra_object_id', v_entra_employee,
      'last_sign_in_at', (now() - interval '90 days')::text, 'account_enabled', true)));
  select * into v_candidate from public.license_reclaim_candidates(v_tenant, 60)
  where assignment_id = v_seat_leaver;
  if not ('membership_inactive' = any(v_candidate.reasons)) or v_candidate.monthly_saving <> 30 then
    raise exception 'license test: leaver not detected: %', row_to_json(v_candidate);
  end if;
  select * into v_candidate from public.license_reclaim_candidates(v_tenant, 60)
  where assignment_id = v_seat_employee;
  if v_candidate.reasons <> array['inactive'] or v_candidate.sign_in_source <> 'entra'
     or v_candidate.entra_object_id <> v_entra_employee then
    raise exception 'license test: inactive employee not detected: %', row_to_json(v_candidate);
  end if;
  if exists (select 1 from public.license_reclaim_candidates(v_tenant, 120)
             where assignment_id = v_seat_employee and cardinality(reasons) > 0) then
    raise exception 'license test: threshold ignored';
  end if;
  update public.tenant_entra_directory_people set account_enabled = false
  where tenant_id = v_tenant and entra_object_id = v_entra_leaver;
  select * into v_candidate from public.license_reclaim_candidates(v_tenant, 60)
  where assignment_id = v_seat_leaver;
  if not ('entra_disabled' = any(v_candidate.reasons)) then
    raise exception 'license test: disabled Entra account not detected';
  end if;
  if public.license_seat_monthly_cost(90, 'quarterly') <> 30
     or public.license_seat_monthly_cost(5, 'one_time') <> 0 then
    raise exception 'license test: monthly cost wrong';
  end if;

  -- Weekly notification: once per seat.
  v_count := public.license_reclaim_notify_new_candidates();
  if v_count < 1 or not exists (
    select 1 from public.ticket_notifications
    where tenant_id = v_tenant and user_id = v_owner and kind = 'license.reclaim_candidates'
      and (payload ->> 'count')::integer = 2
  ) then
    raise exception 'license test: managers not notified (%)', v_count;
  end if;
  select count(*) into v_count from public.ticket_notifications
  where tenant_id = v_tenant and kind = 'license.reclaim_candidates';
  perform public.license_reclaim_notify_new_candidates();
  if (select count(*) from public.ticket_notifications
      where tenant_id = v_tenant and kind = 'license.reclaim_candidates') <> v_count then
    raise exception 'license test: candidates notified twice';
  end if;
  -- Returned seats are no candidates.
  update public.license_assignments set released_at = now(), released_by = v_owner where id = v_seat_leaver;
  if exists (select 1 from public.license_reclaim_candidates(v_tenant, 60) where assignment_id = v_seat_leaver) then
    raise exception 'license test: returned seat still listed';
  end if;
  raise notice 'software deployment and license reclaim checks ran';
end;
$$;
rollback;
SQL

psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_template record;
  v_ticket uuid := gen_random_uuid();
  v_pending record;
  v_count integer;
  v_team uuid;
begin
  if has_table_privilege('authenticated', 'public.feedback_comment_themes', 'select')
    or has_table_privilege('anon', 'public.feedback_theme_monthly', 'select')
    or has_table_privilege('authenticated', 'public.phishing_reports', 'select')
    or has_table_privilege('authenticated', 'public.phishing_report_settings', 'insert') then
    raise exception 'feedback phishing test: tables readable by browsers';
  end if;
  if has_function_privilege('authenticated', 'public.feedback_theme_pending(uuid, integer)', 'execute')
    or has_function_privilege('authenticated', 'public.feedback_theme_refresh_monthly(uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.feedback_insights_verify_dispatch_secret(text)', 'execute')
    or has_function_privilege('authenticated', 'public.phishing_report_notify(uuid, uuid, jsonb)', 'execute') then
    raise exception 'feedback phishing test: service functions callable by browsers';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.feedback_comment_themes'::regclass)
    or not (select relrowsecurity from pg_class where oid = 'public.feedback_theme_monthly'::regclass)
    or not (select relrowsecurity from pg_class where oid = 'public.phishing_reports'::regclass)
    or not (select relrowsecurity from pg_class where oid = 'public.phishing_report_settings'::regclass) then
    raise exception 'feedback phishing test: RLS disabled';
  end if;
  if public.push_notification_category('ticket.security_report') <> 'escalation'
    or public.push_notification_category('ticket.vendor_reminder') <> 'follow_up' then
    raise exception 'feedback phishing test: wrong push category';
  end if;

  select * into v_template from public.tickets limit 1;
  insert into public.tickets (id, tenant_id, department_id, ticket_number, subject, description,
    status_id, priority_id, requester_id)
  values (v_ticket, v_template.tenant_id, v_template.department_id, 'FEEDBACK-TEST-1',
    'Drucker', 'Druckt nicht', v_template.status_id, v_template.priority_id, v_template.requester_id);
  insert into public.ticket_satisfaction (ticket_id, score, comment, submitted_by, submitted_at)
  values (v_ticket, 2, 'Ich musste sehr lange warten.', v_template.requester_id,
    timezone('utc', now()) - interval '2 hours');

  select * into v_pending from public.feedback_theme_pending(v_template.tenant_id, 50)
  where ticket_id = v_ticket;
  if v_pending.ticket_id is null or v_pending.comment_hash !~ '^[0-9a-f]{64}$'
    or v_pending.actor_id is null then
    raise exception 'feedback phishing test: new comment not pending';
  end if;
  if not exists (select 1 from public.feedback_theme_pending_tenants(500) tenant_id
                 where tenant_id = v_template.tenant_id) then
    raise exception 'feedback phishing test: tenant not pending';
  end if;

  begin
    insert into public.feedback_comment_themes (ticket_id, tenant_id, comment_hash, state, themes, sentiment)
    values (v_ticket, v_template.tenant_id, v_pending.comment_hash, 'analyzed', array['erfunden'], 'negative');
    raise exception 'feedback phishing test: unknown theme accepted';
  exception when check_violation then
    null;
  end;
  begin
    insert into public.feedback_comment_themes (ticket_id, tenant_id, comment_hash, state, themes)
    values (v_ticket, v_template.tenant_id, v_pending.comment_hash, 'analyzed', '{}');
    raise exception 'feedback phishing test: analyzed without theme accepted';
  exception when check_violation then
    null;
  end;
  insert into public.feedback_comment_themes (ticket_id, tenant_id, comment_hash, state, themes, sentiment, quote)
  values (v_ticket, v_template.tenant_id, v_pending.comment_hash, 'analyzed',
    array['long_wait', 'communication'], 'negative', 'Ich musste sehr lange warten.');
  if exists (select 1 from public.feedback_theme_pending(v_template.tenant_id, 200) where ticket_id = v_ticket) then
    raise exception 'feedback phishing test: analysed comment still pending';
  end if;

  perform public.feedback_theme_refresh_monthly(v_template.tenant_id);
  select coalesce(sum(comment_count), 0) into v_count from public.feedback_theme_monthly
  where tenant_id = v_template.tenant_id and department_id = v_template.department_id
    and theme_key in ('long_wait', 'communication') and sentiment = 'negative';
  if v_count < 2 then
    raise exception 'feedback phishing test: monthly aggregate missing (%)', v_count;
  end if;

  -- A changed comment is analysed again and leaves the aggregates.
  update public.ticket_satisfaction set comment = 'Doch alles gut, sehr freundlich.' where ticket_id = v_ticket;
  if not exists (select 1 from public.feedback_theme_pending(v_template.tenant_id, 200) where ticket_id = v_ticket) then
    raise exception 'feedback phishing test: changed comment not pending';
  end if;
  perform public.feedback_theme_refresh_monthly(v_template.tenant_id);
  if exists (select 1 from public.feedback_theme_monthly
             where tenant_id = v_template.tenant_id and theme_key = 'communication' and comment_count > 0) then
    raise exception 'feedback phishing test: stale aggregate kept';
  end if;
  -- Failed analyses are retried at most three times.
  update public.feedback_comment_themes
  set state = 'failed', themes = '{}', sentiment = null, attempts = 3,
      comment_hash = encode(sha256(convert_to('Doch alles gut, sehr freundlich.', 'UTF8')), 'hex'),
      analyzed_at = timezone('utc', now()) - interval '2 hours'
  where ticket_id = v_ticket;
  if exists (select 1 from public.feedback_theme_pending(v_template.tenant_id, 200) where ticket_id = v_ticket) then
    raise exception 'feedback phishing test: exhausted retry still pending';
  end if;

  -- Phishing settings and reports.
  begin
    insert into public.phishing_report_settings (tenant_id, enabled, report_address)
    values (v_template.tenant_id, true, 'Phishing@Example.CH');
    raise exception 'feedback phishing test: mixed-case report address accepted';
  exception when check_violation then
    null;
  end;
  insert into public.teams (tenant_id, department_id, name)
  values (v_template.tenant_id, v_template.department_id, 'Security Test Team') returning id into v_team;
  insert into public.phishing_report_settings (tenant_id, enabled, report_address, department_id, notify_team_id)
  values (v_template.tenant_id, true, 'phishing@example.ch', v_template.department_id, v_team);
  if (select priority_key from public.phishing_report_settings where tenant_id = v_template.tenant_id) <> 'high' then
    raise exception 'feedback phishing test: default priority is not high';
  end if;
  insert into public.phishing_reports (tenant_id, ticket_id, reporter_id, channel, source, risk_score,
    risk_level, fingerprint, analysis)
  values (v_template.tenant_id, v_ticket, v_template.requester_id, 'portal', 'eml', 75, 'high',
    repeat('a', 64), '{"findings": []}'::jsonb);
  begin
    insert into public.phishing_reports (tenant_id, channel, source, risk_score, risk_level, fingerprint)
    values (v_template.tenant_id, 'fax', 'eml', 10, 'low', repeat('b', 64));
    raise exception 'feedback phishing test: unknown channel accepted';
  exception when check_violation then
    null;
  end;
  -- Notification: an empty team falls back to department readers; never fails.
  v_count := public.phishing_report_notify(v_template.tenant_id, v_ticket, '{"riskLevel": "high"}'::jsonb);
  if v_count < 0 then
    raise exception 'feedback phishing test: negative notification count';
  end if;
  begin
    perform public.phishing_report_notify(v_template.tenant_id, gen_random_uuid(), '{}'::jsonb);
    raise exception 'feedback phishing test: foreign ticket accepted';
  exception when no_data_found then
    null;
  end;
  raise notice 'feedback theme and phishing report checks ran';
end;
$$;
rollback;
SQL

# After all migrations: every push kind added in 0223-0235 keeps its category.
psql -v ON_ERROR_STOP=1 <<'SQL'
do $$
begin
  if public.push_notification_category('ticket.kudos') is distinct from 'resolved'
     or public.push_notification_category('ticket.requester_reminder') is distinct from 'support_reply'
     or public.push_notification_category('ticket.security_report') is distinct from 'security_report'
     or not public.push_delivery_modes_valid('{"security_report":"summary"}'::jsonb)
     or public.push_notification_category('ticket.escalation_opened') is distinct from 'escalation'
     or public.push_notification_category('ticket.vendor_reminder') is distinct from 'follow_up'
     or public.push_notification_category('ticket.rule_reminder') is distinct from 'follow_up'
     or public.push_notification_category('infrastructure.due') is distinct from 'infrastructure' then
    raise exception 'push category test: a category got lost';
  end if;
  raise notice 'combined push category checks ran';
end;
$$;
SQL

# 0252: Shop-Artikel nach Kaderstufe.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'f2510000-0000-4000-8000-000000000001';
  v_plain constant uuid := 'f2510000-0000-4000-8000-000000000002';
  v_lead constant uuid := 'f2510000-0000-4000-8000-000000000003';
  v_boss constant uuid := 'f2510000-0000-4000-8000-000000000004';
  v_tenant uuid;
  v_role uuid;
  v_ceo_item uuid;
  v_lead_item uuid;
  v_open_item uuid;
  v_order uuid;
begin
  insert into auth.users (id) values (v_owner), (v_plain), (v_lead), (v_boss);
  v_tenant := public.provision_personal_workspace(v_owner, 'owner@cadre.example', 'Kader Test');
  select id into v_role from public.roles where tenant_id = v_tenant and name = 'Requester';
  insert into public.user_profiles (id, display_name)
  values (v_plain, 'Paula Plain'), (v_lead, 'Lea Lead'), (v_boss, 'Bruno Boss');
  insert into public.tenant_memberships (tenant_id, user_id, status, joined_at)
  values (v_tenant, v_plain, 'active', now()), (v_tenant, v_lead, 'active', now()),
         (v_tenant, v_boss, 'active', now());
  insert into public.user_role_assignments (tenant_id, user_id, role_id, assigned_by)
  values (v_tenant, v_plain, v_role, v_owner), (v_tenant, v_lead, v_role, v_owner),
         (v_tenant, v_boss, v_role, v_owner);
  -- Lea: Funktion aus Entra; Bruno: Funktion im Personenverzeichnis.
  insert into public.tenant_entra_directory_people
    (tenant_id, entra_object_id, email, display_name, job_title, local_user_id)
  values (v_tenant, gen_random_uuid(), 'lea@cadre.example', 'Lea Lead', ' teamleitung ', v_lead);
  insert into public.tenant_member_directory (tenant_id, user_id, job_title)
  values (v_tenant, v_boss, 'Geschäftsleitung'), (v_tenant, v_lead, 'Lehrperson');
  insert into public.tenant_cadre_title_rules (tenant_id, job_title, cadre_level)
  values (v_tenant, 'Geschäftsleitung', 1), (v_tenant, 'Teamleitung', 3);

  if public.tenant_member_cadre_level(v_tenant, v_plain) <> 0
     or public.tenant_member_cadre_level(v_tenant, v_lead) <> 3
     or public.tenant_member_cadre_level(v_tenant, v_boss) <> 1 then
    raise exception 'cadre test: wrong level from job title';
  end if;
  insert into public.tenant_member_cadre_overrides (tenant_id, user_id, cadre_level)
  values (v_tenant, v_plain, 2);
  if public.tenant_member_cadre_level(v_tenant, v_plain) <> 2 then
    raise exception 'cadre test: manual level ignored';
  end if;
  update public.tenant_member_cadre_overrides set cadre_level = 0
  where tenant_id = v_tenant and user_id = v_plain;

  insert into public.shop_catalog_items (tenant_id, name, kind, visible_cadre_levels)
  values (v_tenant, 'GL-Handy', 'order', array[1]::smallint[]) returning id into v_ceo_item;
  insert into public.shop_catalog_items (tenant_id, name, kind, visible_cadre_levels)
  values (v_tenant, 'Teamleitungs-Tablet', 'order', array[3]::smallint[]) returning id into v_lead_item;
  insert into public.shop_catalog_items (tenant_id, name, kind)
  values (v_tenant, 'Maus', 'order') returning id into v_open_item;

  begin
    update public.shop_catalog_items set visible_cadre_levels = array[4]::smallint[]
    where id = v_open_item;
    raise exception 'cadre test: level 4 accepted';
  exception when check_violation then
    null;
  end;

  -- Eigene Bestellung: freigegeben bzw. für alle.
  v_order := public.shop_submit_order_for(v_lead, v_tenant, v_lead, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_lead_item, 'quantity', 1),
                      jsonb_build_object('catalog_item_id', v_open_item, 'quantity', 1)),
    'pickup', null, null, null, null, null);
  v_order := public.shop_submit_order_for(v_boss, v_tenant, v_boss, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_ceo_item, 'quantity', 1)),
    'pickup', null, null, null, null, null);

  -- Keine Vererbung: Stufe 1 bestellt keinen Artikel nur für Stufe 3.
  begin
    v_order := public.shop_submit_order_for(v_boss, v_tenant, v_boss, gen_random_uuid(),
      jsonb_build_array(jsonb_build_object('catalog_item_id', v_lead_item, 'quantity', 1)),
      'pickup', null, null, null, null, null);
    raise exception 'cadre test: level 1 ordered a level 3 article';
  exception when insufficient_privilege then
    if sqlerrm <> 'shop_item_not_for_cadre' then raise; end if;
  end;
  -- Kein Kader (manuell 0 trotz Regel): gesperrt.
  begin
    v_order := public.shop_submit_order_for(v_plain, v_tenant, v_plain, gen_random_uuid(),
      jsonb_build_array(jsonb_build_object('catalog_item_id', v_ceo_item, 'quantity', 1)),
      'pickup', null, null, null, null, null);
    raise exception 'cadre test: employee without cadre ordered a cadre article';
  exception when insufficient_privilege then
    if sqlerrm <> 'shop_item_not_for_cadre' then raise; end if;
  end;

  -- Agent: für sich selbst und für andere Personen erlaubt.
  v_order := public.shop_submit_order_for(v_owner, v_tenant, v_owner, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_ceo_item, 'quantity', 1)),
    'pickup', null, null, null, null, null);
  v_order := public.shop_submit_order_for(v_owner, v_tenant, v_plain, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_ceo_item, 'quantity', 1)),
    'pickup', null, null, null, null, null);

  if public.shop_item_visible_for_cadre('{}'::smallint[], 0) is not true
     or public.shop_item_visible_for_cadre(array[2, 3]::smallint[], 3) is not true
     or public.shop_item_visible_for_cadre(array[2]::smallint[], 1) is not false then
    raise exception 'cadre test: visibility helper wrong';
  end if;
  raise notice 'shop cadre visibility checks ran';
end;
$$;
rollback;
SQL

# 0262/0263: Papierkorb für Tickets.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_agent constant uuid := '00000000-0000-4000-8000-000000000002';
  v_ticket uuid;
  v_result jsonb;
begin
  select ticket.id into v_ticket
  from public.tickets ticket
  where ticket.tenant_id = v_tenant
    and ticket.deleted_at is null
    and public.ticket_trash_allowed(v_agent, v_tenant, ticket.department_id)
  order by ticket.created_at
  limit 1;
  if v_ticket is null then
    raise exception 'trash test: no deletable fixture ticket';
  end if;

  perform set_config('request.jwt.claim.sub', v_agent::text, true);
  if not public.can_read_ticket(v_ticket) then
    raise exception 'trash test: agent cannot read the fixture ticket';
  end if;

  v_result := public.bulk_delete_tickets(v_agent, v_tenant, array[v_ticket], true);
  if (v_result->>'deleted')::integer <> 1 then
    raise exception 'trash test: ticket not moved to trash';
  end if;
  if public.can_read_ticket(v_ticket) then
    raise exception 'trash test: deleted ticket still readable';
  end if;
  if not exists (
    select 1 from public.list_deleted_tickets(v_agent, v_tenant, 50) trash
    where trash.id = v_ticket and trash.purge_at > timezone('utc', now()) + interval '89 days'
  ) then
    raise exception 'trash test: deleted ticket missing from trash list';
  end if;
  -- Zweimal löschen geht nicht.
  begin
    perform public.bulk_delete_tickets(v_agent, v_tenant, array[v_ticket], true);
    raise exception 'trash test: deleted twice';
  exception when no_data_found then
    null;
  end;

  -- Keine Benachrichtigungen zu Tickets im Papierkorb.
  insert into public.ticket_notifications (tenant_id, user_id, ticket_id, kind, payload)
  values (v_tenant, v_agent, v_ticket, 'ticket.assigned', '{}'::jsonb);
  if exists (
    select 1 from public.ticket_notifications
    where ticket_id = v_ticket and kind = 'ticket.assigned' and user_id = v_agent
      and created_at >= timezone('utc', now()) - interval '1 minute'
  ) then
    raise exception 'trash test: notification for a deleted ticket was stored';
  end if;

  -- Fremde ohne Recht dürfen nicht wiederherstellen.
  begin
    perform public.restore_deleted_tickets(
      '00000000-0000-4000-8000-000000000005', v_tenant, array[v_ticket]);
    raise exception 'trash test: restore without permission';
  exception when insufficient_privilege then
    null;
  end;

  v_result := public.restore_deleted_tickets(v_agent, v_tenant, array[v_ticket]);
  if (v_result->>'restored')::integer <> 1 or not public.can_read_ticket(v_ticket) then
    raise exception 'trash test: restore failed';
  end if;
  if not exists (
    select 1 from public.audit_logs
    where entity_id = v_ticket and action = 'ticket.restored'
  ) then
    raise exception 'trash test: restore not audited';
  end if;
  -- Frisch gelöschte Tickets werden nicht vorzeitig entfernt.
  perform public.bulk_delete_tickets(v_agent, v_tenant, array[v_ticket], true);
  perform public.purge_expired_deleted_tickets(500);
  if not exists (select 1 from public.tickets where id = v_ticket) then
    raise exception 'trash test: ticket purged before 90 days';
  end if;
  raise notice 'ticket trash checks ran';
end;
$$;
rollback;
SQL

# 0272: Systemstatus per E-Mail abonnieren.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_service uuid;
  v_confirmed uuid;
  v_pending uuid;
  v_channel uuid;
begin
  update public.tenant_feature_flags set enabled = true, pilot_ends_at = null
  where tenant_id = v_tenant and feature_key = 'integrations.email';
  if not found then
    insert into public.tenant_feature_flags (tenant_id, feature_key, enabled)
    values (v_tenant, 'integrations.email', true);
  end if;
  update public.exchange_mail_channels
     set status = 'active', deleted_at = null
   where id = '1c000000-0000-4000-8000-000000000003';
  insert into public.services (tenant_id, name, active, status_public, status)
  values (v_tenant, 'Statusabo-Testdienst', true, true, 'operational')
  returning id into v_service;
  insert into public.service_status_pages (tenant_id, public_enabled)
  values (v_tenant, true)
  on conflict (tenant_id) do update set public_enabled = true;
  insert into public.service_status_subscriptions (tenant_id, email, confirmed_at)
  values (v_tenant, 'abo@example.ch', timezone('utc', now()))
  returning id into v_confirmed;
  insert into public.service_status_subscriptions (tenant_id, email)
  values (v_tenant, 'offen@example.ch')
  returning id into v_pending;

  begin
    insert into public.service_status_subscriptions (tenant_id, email)
    values (v_tenant, 'Gross@Example.ch');
    raise exception 'status subscription test: unnormalised e-mail accepted';
  exception when check_violation then
    null;
  end;

  update public.services set status = 'major_outage' where id = v_service;

  select channel.id into v_channel from public.service_status_mail_channel(v_tenant) channel;
  if v_channel is null then
    if exists (select 1 from public.mail_messages where kind = 'status_change') then
      raise exception 'status subscription test: mail queued without a mailbox';
    end if;
    raise notice 'status subscription checks ran (no active mailbox in fixture)';
    return;
  end if;

  if (select count(*) from public.mail_messages
      where kind = 'status_change' and status_subscription_id = v_confirmed) <> 1 then
    raise exception 'status subscription test: confirmed subscriber not notified';
  end if;
  if exists (select 1 from public.mail_messages
             where kind = 'status_change' and status_subscription_id = v_pending) then
    raise exception 'status subscription test: unconfirmed subscriber notified';
  end if;

  -- Nicht-öffentliche Dienste lösen nichts aus.
  update public.services set status_public = false, status = 'operational' where id = v_service;
  if (select count(*) from public.mail_messages
      where kind = 'status_change' and status_subscription_id = v_confirmed) <> 1 then
    raise exception 'status subscription test: private service notified';
  end if;

  if not public.enqueue_service_status_confirmation(v_pending) then
    raise exception 'status subscription test: confirmation not enqueued';
  end if;
  if not exists (select 1 from public.mail_messages
                    where kind = 'status_confirmation' and status_subscription_id = v_pending
                      and to_addresses = array['offen@example.ch']) then
    raise exception 'status subscription test: confirmation mail not queued';
  end if;
  raise notice 'status subscription checks ran';
end;
$$;
rollback;
SQL

# 0274: Home-Layout der App pro Person (nur die eigene Zeile).
psql -v ON_ERROR_STOP=1 <<'SQL'
do $$
begin
  if not (select relrowsecurity from pg_class where oid = 'public.mobile_home_layouts'::regclass) then
    raise exception 'home layout test: RLS disabled';
  end if;
  if (select count(*) from pg_policies
       where schemaname = 'public' and tablename = 'mobile_home_layouts'
         and 'authenticated' = any(roles)) <> 4 then
    raise exception 'home layout test: expected four owner policies';
  end if;
  if has_table_privilege('anon', 'public.mobile_home_layouts', 'select') then
    raise exception 'home layout test: anon may read layouts';
  end if;
  begin
    insert into public.mobile_home_layouts (user_id, layout)
    values ('00000000-0000-4000-8000-0000000000ff', '{"order": "falsch", "hidden": []}'::jsonb);
    raise exception 'home layout test: invalid layout accepted';
  exception when check_violation or foreign_key_violation then
    null;
  end;
  raise notice 'home layout checks ran';
end;
$$;
SQL

# 0300: IP-Adressverwaltung (Grundlage).
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_vrf uuid;
  v_super uuid;
  v_net uuid;
  v_addr uuid;
  v_next inet;
  v_free cidr;
begin
  insert into public.ipam_vrfs (tenant_id, name) values (v_tenant, 'Gäste') returning id into v_vrf;
  insert into public.ipam_prefixes (tenant_id, prefix, status, description)
  values (v_tenant, '172.16.64.0/18', 'container', 'Campus Baar') returning id into v_super;
  insert into public.ipam_prefixes (tenant_id, prefix, gateway, dhcp_start, dhcp_end, description)
  values (v_tenant, '172.16.67.0/24', '172.16.67.1', '172.16.67.100', '172.16.67.199', 'Drucker')
  returning id into v_net;

  -- Adresse wird dem spezifischsten Prefix zugeordnet.
  insert into public.ipam_addresses (tenant_id, address, hostname, status)
  values (v_tenant, '172.16.67.2', 'DRU-01', 'active') returning id into v_addr;
  if (select prefix_id from public.ipam_addresses where id = v_addr) <> v_net then
    raise exception 'ipam test: address not assigned to most specific prefix';
  end if;
  -- Gleiche Adresse in anderem VRF ist erlaubt.
  insert into public.ipam_addresses (tenant_id, vrf_id, address) values (v_tenant, v_vrf, '172.16.67.2');
  begin
    insert into public.ipam_addresses (tenant_id, address) values (v_tenant, '172.16.67.2');
    raise exception 'ipam test: duplicate address accepted';
  exception when unique_violation then null;
  end;

  -- Nächste freie: .1 Gateway, .2 belegt -> .3
  v_next := public.ipam_next_free_address(v_tenant, v_net);
  if host(v_next) <> '172.16.67.3' then
    raise exception 'ipam test: next free address wrong: %', v_next;
  end if;
  v_next := public.ipam_next_free_address(v_tenant, v_net, '172.16.67.99');
  if host(v_next) <> '172.16.67.200' then
    raise exception 'ipam test: DHCP range not skipped: %', v_next;
  end if;

  -- Nächstes freies /24 im /18: .64 und .67 sind belegt? Nur .67 -> .64 frei
  v_free := public.ipam_next_free_prefix(v_tenant, v_super, 24);
  if v_free <> '172.16.64.0/24'::cidr then
    raise exception 'ipam test: next free prefix wrong: %', v_free;
  end if;
  insert into public.ipam_prefixes (tenant_id, prefix) values (v_tenant, '172.16.64.0/22');
  v_free := public.ipam_next_free_prefix(v_tenant, v_super, 24);
  if v_free <> '172.16.68.0/24'::cidr then
    raise exception 'ipam test: next free prefix after /22 wrong: %', v_free;
  end if;

  -- Neues, spezifischeres Prefix übernimmt bestehende Adressen.
  insert into public.ipam_prefixes (tenant_id, prefix) values (v_tenant, '172.16.67.0/28');
  if (select masklen(p.prefix) from public.ipam_addresses a join public.ipam_prefixes p on p.id = a.prefix_id where a.id = v_addr) <> 28 then
    raise exception 'ipam test: addresses not reassigned to new prefix';
  end if;

  if (select used from public.ipam_prefix_usage(v_tenant) where prefix_id = v_net) <> 1
     or (select capacity from public.ipam_prefix_usage(v_tenant) where prefix_id = v_net) <> 254 then
    raise exception 'ipam test: usage wrong';
  end if;
  if public.ipam_record_utilization() < 1 then
    raise exception 'ipam test: utilization not recorded';
  end if;
  begin
    insert into public.ipam_prefixes (tenant_id, prefix, gateway) values (v_tenant, '10.9.9.0/24', '10.9.8.1');
    raise exception 'ipam test: gateway outside prefix accepted';
  exception when check_violation then null;
  end;
  raise notice 'ipam foundation checks ran';
end;
$$;
rollback;
SQL

# 0301: IPAM Kern – freigegebene Adressen werden wieder angeboten.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_net uuid;
  v_next inet;
begin
  insert into public.ipam_prefixes (tenant_id, prefix, gateway)
  values (v_tenant, '198.51.100.0/29', '198.51.100.1') returning id into v_net;
  insert into public.ipam_addresses (tenant_id, address, status) values
    (v_tenant, '198.51.100.2', 'active'),
    (v_tenant, '198.51.100.3', 'deprecated');
  v_next := public.ipam_next_free_address(v_tenant, v_net);
  if host(v_next) <> '198.51.100.3' then
    raise exception 'ipam core test: released address not offered again: %', v_next;
  end if;
  update public.ipam_addresses set status = 'reserved'
   where tenant_id = v_tenant and address = '198.51.100.3';
  v_next := public.ipam_next_free_address(v_tenant, v_net);
  if host(v_next) <> '198.51.100.4' then
    raise exception 'ipam core test: reserved address offered: %', v_next;
  end if;
  if (select used from public.ipam_prefix_usage(v_tenant) where prefix_id = v_net) <> 2 then
    raise exception 'ipam core test: usage wrong';
  end if;
  raise notice 'ipam core checks ran';
end;
$$;
rollback;
SQL

# 0303: IPAM-Integrationen (Intune/PRTG-Abgleich, Nachschlagen, API, Webhooks).
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_net uuid;
  v_pc uuid;
  v_srv uuid;
  v_asset uuid;
  v_result jsonb;
  v_key uuid;
  v_hook uuid;
  v_outbox bigint;
  v_state text;
begin
  insert into public.ipam_prefixes (tenant_id, prefix, gateway, description)
  values (v_tenant, '10.77.30.0/24', '10.77.30.1', 'Testnetz') returning id into v_net;
  insert into public.ipam_addresses (tenant_id, address, mac_address, status)
  values (v_tenant, '10.77.30.20', 'aa:bb:cc:00:00:01', 'active') returning id into v_pc;
  insert into public.ipam_addresses (tenant_id, address, hostname, device_type, status)
  values (v_tenant, '10.77.30.5', 'SRV-TEST-01', 'server', 'active') returning id into v_srv;
  insert into public.ipam_findings (tenant_id, address, kind, details)
  values (v_tenant, '10.77.30.99', 'ghost', '{"mac": "aa:bb:cc:00:00:02"}');

  -- Intune: MAC-Treffer, Ghost erklärt, ausgemustert -> Vorschlag «veraltet».
  perform public.ipam_intune_store(v_tenant, '[
    {"id": "DEV-1", "device_name": "PC-T-001", "wifi_mac": "AA-BB-CC-00-00-01", "user_principal_name": "anna@example.test", "management_state": "retirePending"},
    {"id": "dev-2", "device_name": "NB-T-002", "ethernet_mac": "aa:bb:cc:00:00:02"},
    {"id": "dev-3", "device_name": "NB-T-003", "wifi_mac": "kaputt"}
  ]'::jsonb);
  if (select count(*) from public.ipam_intune_devices where tenant_id = v_tenant and present) <> 3 then
    raise exception 'ipam integrations test: intune devices not stored';
  end if;
  v_result := public.ipam_reconcile_intune(v_tenant, null, 'manual');
  if v_result ? 'error' then
    raise exception 'ipam integrations test: intune reconcile failed: %', v_result;
  end if;
  if (select intune_device_id || '|' || hostname || '|' || (custom_fields ->> 'intune_user')
        from public.ipam_addresses where id = v_pc) <> 'dev-1|PC-T-001|anna@example.test' then
    raise exception 'ipam integrations test: MAC match not applied';
  end if;
  if (select status from public.ipam_findings where tenant_id = v_tenant and address = '10.77.30.99' and kind = 'ghost') <> 'resolved' then
    raise exception 'ipam integrations test: ghost not explained';
  end if;
  if not exists (select 1 from public.ipam_findings where address_id = v_pc and kind = 'stale' and status = 'open') then
    raise exception 'ipam integrations test: stale suggestion missing';
  end if;
  -- Zweiter Lauf: idempotent, kein zweiter offener Fund.
  perform public.ipam_reconcile_intune(v_tenant);
  if (select count(*) from public.ipam_findings where address_id = v_pc and kind = 'stale') <> 1 then
    raise exception 'ipam integrations test: stale finding duplicated';
  end if;

  -- PRTG: Gerät mit Objekt-ID wird dokumentiert, Server ohne Sensor ist eine Lücke.
  insert into public.assets (tenant_id, name, kind) values (v_tenant, 'SW-T-01', 'switch') returning id into v_asset;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, hostname, ip_address, prtg_object_id)
  values (v_asset, v_tenant, 'switch', 'SW-T-01', '10.77.30.2', '4711');
  v_result := public.ipam_reconcile_prtg(v_tenant, null, 'manual');
  if v_result ? 'error' or (v_result ->> 'documented')::integer <> 1 then
    raise exception 'ipam integrations test: prtg reconcile wrong: %', v_result;
  end if;
  if (select prtg_device_id from public.ipam_addresses where tenant_id = v_tenant and address = '10.77.30.2') <> '4711' then
    raise exception 'ipam integrations test: prtg device not documented';
  end if;
  if not exists (select 1 from public.ipam_prtg_coverage(v_tenant) where address_id = v_srv) then
    raise exception 'ipam integrations test: coverage gap missing';
  end if;
  if (select count(*) from public.ipam_sync_runs where tenant_id = v_tenant and status = 'succeeded') < 3 then
    raise exception 'ipam integrations test: sync runs not logged';
  end if;

  -- Nachschlagen über IP, MAC, Hostname und Asset.
  v_result := public.ipam_network_lookup(v_tenant, array['10.77.30.5', '10.77.30.200', '10.77.30.0/24'],
                                          array['aa-bb-cc-00-00-01'], array['sw-t-01.example.local'], null);
  if jsonb_array_length(v_result -> 'addresses') <> 3 then
    raise exception 'ipam integrations test: lookup addresses wrong: %', v_result -> 'addresses';
  end if;
  if not exists (select 1 from jsonb_array_elements(v_result -> 'prefixes') item
                 where item ->> 'matched' = '10.77.30.200' and item ->> 'id' = v_net::text) then
    raise exception 'ipam integrations test: containing prefix missing';
  end if;
  v_result := public.ipam_network_lookup(v_tenant, '{}', '{}', '{}', v_asset);
  if jsonb_array_length(v_result -> 'addresses') <> 1 then
    raise exception 'ipam integrations test: asset lookup wrong';
  end if;

  -- Reservieren: nächste freie bzw. bestimmte Adresse.
  v_result := public.ipam_reserve_address(v_tenant, v_net, null, 'DRU-T-01', null, null, null, null, 'test');
  if v_result ->> 'address' <> '10.77.30.3' then
    raise exception 'ipam integrations test: next reservation wrong: %', v_result;
  end if;
  begin
    perform public.ipam_reserve_address(v_tenant, v_net, '10.77.30.1');
    raise exception 'ipam integrations test: gateway reserved';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.ipam_reserve_address(v_tenant, v_net, '10.77.30.3');
    raise exception 'ipam integrations test: duplicate reserved';
  exception when unique_violation then null;
  end;
  -- Freigegebene (veraltete) Adresse wird wiederverwendet (Update statt Insert).
  insert into public.ipam_addresses (tenant_id, address, hostname, status)
  values (v_tenant, '10.77.30.60', 'ALT-01', 'deprecated');
  v_result := public.ipam_reserve_address(v_tenant, v_net, '10.77.30.60', 'NEU-01');
  if (select status || '|' || hostname from public.ipam_addresses where tenant_id = v_tenant and address = '10.77.30.60')
     <> 'reserved|NEU-01' then
    raise exception 'ipam integrations test: deprecated address not reused';
  end if;

  -- API-Schlüssel und Ratenbegrenzung.
  insert into public.ipam_api_keys (tenant_id, name, key_prefix, key_hash, scopes)
  values (v_tenant, 'Ansible', 'ndk_ipam_abcd1234', repeat('a', 64), '{read,write}') returning id into v_key;
  if not public.ipam_api_consume(v_key, 2) or not public.ipam_api_consume(v_key, 2)
     or public.ipam_api_consume(v_key, 2) then
    raise exception 'ipam integrations test: rate limit wrong';
  end if;
  begin
    insert into public.ipam_api_keys (tenant_id, name, key_prefix, key_hash, scopes)
    values (v_tenant, 'x', 'ndk_ipam_abcd', repeat('b', 64), '{admin}');
    raise exception 'ipam integrations test: invalid scope accepted';
  exception when check_violation then null;
  end;

  -- Webhooks: Ereignisse landen in der Outbox, Wiederholung und Zustellung.
  begin
    insert into public.ipam_webhooks (tenant_id, name, url, events, secret)
    values (v_tenant, 'x', 'http://example.test/hook', '{address.reserved}', repeat('s', 40));
    raise exception 'ipam integrations test: http webhook accepted';
  exception when check_violation then null;
  end;
  insert into public.ipam_webhooks (tenant_id, name, url, events, secret)
  values (v_tenant, 'Automation', 'https://example.test/hook', '{address.reserved,address.released,prefix.created}', repeat('s', 40))
  returning id into v_hook;
  perform public.ipam_reserve_address(v_tenant, v_net, '10.77.30.40', 'AP-T-40');
  delete from public.ipam_addresses where tenant_id = v_tenant and address = '10.77.30.40';
  insert into public.ipam_prefixes (tenant_id, prefix) values (v_tenant, '10.77.31.0/24');
  update public.ipam_addresses set hostname = 'PC-T-NEU' where id = v_pc; -- address.updated: nicht abonniert
  if (select string_agg(event, ',' order by id) from public.ipam_webhook_outbox where webhook_id = v_hook)
     <> 'address.reserved,address.released,prefix.created' then
    raise exception 'ipam integrations test: outbox events wrong: %',
      (select string_agg(event, ',' order by id) from public.ipam_webhook_outbox where webhook_id = v_hook);
  end if;
  select claimed.id into v_outbox from public.ipam_webhook_claim(10) claimed order by claimed.id limit 1;
  if v_outbox is null then
    raise exception 'ipam integrations test: nothing claimed';
  end if;
  v_state := public.ipam_webhook_complete(v_outbox, false, 500, 'Serverfehler');
  if v_state <> 'pending' or (select next_attempt_at <= timezone('utc', now()) from public.ipam_webhook_outbox where id = v_outbox) then
    raise exception 'ipam integrations test: retry not scheduled';
  end if;
  v_state := public.ipam_webhook_complete(v_outbox, true, 200, null);
  if v_state <> 'delivered' or (select last_status from public.ipam_webhooks where id = v_hook) <> 200 then
    raise exception 'ipam integrations test: delivery not recorded';
  end if;

  if has_table_privilege('authenticated', 'public.ipam_api_keys', 'select')
     or has_table_privilege('authenticated', 'public.ipam_webhooks', 'select')
     or has_function_privilege('authenticated', 'public.ipam_network_lookup(uuid, text[], text[], text[], uuid)', 'execute') then
    raise exception 'ipam integrations test: authenticated may access integration data';
  end if;
  raise notice 'ipam integrations checks ran';
end;
$$;
rollback;
SQL

# 0302: IPAM Discovery (Agenten, Aufträge, DHCP/DNS, Beobachtungen, Funde).
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_manager constant uuid := '00000000-0000-4000-8000-000000000002';
  v_requester constant uuid := '00000000-0000-4000-8000-000000000001';
  v_agent uuid;
  v_net uuid;
  v_addr uuid;
  v_scope uuid;
  v_job uuid;
  v_context jsonb;
  v_result jsonb;
  v_count integer;
begin
  insert into public.role_permissions (role_id, permission_code)
  values ('16500000-0000-4000-8000-000000000002', 'ipam.manage') on conflict do nothing;
  if not exists (select 1 from public.user_role_assignments
                  where tenant_id = v_tenant and user_id = v_manager
                    and role_id = '16500000-0000-4000-8000-000000000002') then
    insert into public.user_role_assignments (tenant_id, user_id, role_id)
    values (v_tenant, v_manager, '16500000-0000-4000-8000-000000000002');
  end if;

  if has_table_privilege('authenticated', 'public.ipam_agents', 'select')
     or has_table_privilege('anon', 'public.ipam_observations', 'select')
     or has_function_privilege('authenticated', 'public.ipam_discovery_apply(uuid, uuid, jsonb)', 'execute') then
    raise exception 'ipam discovery test: tables or functions exposed to clients';
  end if;

  insert into public.ipam_agents (tenant_id, name, token_hash, created_by)
  values (v_tenant, 'Agent Baar', repeat('a', 64), v_manager) returning id into v_agent;
  begin
    insert into public.ipam_agents (tenant_id, name, token_hash) values (v_tenant, 'agent baar', repeat('b', 64));
    raise exception 'ipam discovery test: duplicate agent name accepted';
  exception when unique_violation then null;
  end;
  begin
    insert into public.ipam_agents (tenant_id, name, token_hash) values (v_tenant, 'Klartext', 'geheim');
    raise exception 'ipam discovery test: token stored without hash';
  exception when check_violation then null;
  end;

  -- Ratenbegrenzung
  if not public.ipam_agent_touch(v_agent, 2) or not public.ipam_agent_touch(v_agent, 2)
     or public.ipam_agent_touch(v_agent, 2) then
    raise exception 'ipam discovery test: rate limit not applied';
  end if;

  -- Aufträge: Scan ohne Freigabe, DHCP/DNS nur mit ipam.manage-Freigabe
  insert into public.ipam_agent_jobs (tenant_id, agent_id, kind, created_by)
  values (v_tenant, v_agent, 'scan_now', v_requester);
  begin
    insert into public.ipam_agent_jobs (tenant_id, agent_id, kind, payload, created_by)
    values (v_tenant, v_agent, 'dhcp_reserve', '{"address":"192.0.2.10"}', v_manager);
    raise exception 'ipam discovery test: write job without approval accepted';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.ipam_agent_jobs (tenant_id, agent_id, kind, payload, created_by, approved_by)
    values (v_tenant, v_agent, 'dns_upsert_a', '{}', v_requester, v_requester);
    raise exception 'ipam discovery test: approval without ipam.manage accepted';
  exception when insufficient_privilege then null;
  end;
  insert into public.ipam_agent_jobs (tenant_id, agent_id, kind, payload, created_by, status)
  values (v_tenant, v_agent, 'dns_upsert_ptr', '{}', v_requester, 'pending_approval') returning id into v_job;
  update public.ipam_agent_jobs set status = 'queued', approved_by = v_manager where id = v_job;
  if (select approved_at from public.ipam_agent_jobs where id = v_job) is null then
    raise exception 'ipam discovery test: approval time not set';
  end if;
  select count(*) into v_count from public.ipam_agent_claim_jobs(v_agent, 10);
  if v_count <> 2 or exists (select 1 from public.ipam_agent_jobs where agent_id = v_agent and status = 'queued') then
    raise exception 'ipam discovery test: jobs not claimed (%)', v_count;
  end if;

  -- Beobachtungen und Funde
  insert into public.ipam_prefixes (tenant_id, prefix, dhcp_start, dhcp_end)
  values (v_tenant, '192.0.2.0/24', '192.0.2.100', '192.0.2.199') returning id into v_net;
  insert into public.ipam_addresses (tenant_id, address, status, hostname, mac_address)
  values (v_tenant, '192.0.2.22', 'reserved', 'AP-A2-02', '00:1a:1e:00:00:01') returning id into v_addr;
  v_context := public.ipam_discovery_context(v_tenant, null,
    array['192.0.2.22', '192.0.2.23', '198.51.100.9'], array['f0:9f:c2:11:08:3a']);
  if jsonb_array_length(v_context->'addresses') <> 3
     or not exists (select 1 from jsonb_array_elements(v_context->'addresses') item
                     where item->>'address' = '192.0.2.22' and item->>'addressId' = v_addr::text
                       and item->>'prefixId' = v_net::text and item->>'mac' = '00:1a:1e:00:00:01')
     or not exists (select 1 from jsonb_array_elements(v_context->'addresses') item
                     where item->>'address' = '198.51.100.9' and item->'prefixId' = 'null'::jsonb) then
    raise exception 'ipam discovery test: context wrong: %', v_context;
  end if;

  v_result := public.ipam_discovery_apply(v_tenant, v_agent, jsonb_build_object(
    'runKey', 'run-1',
    'observations', jsonb_build_array(
      jsonb_build_object('address', '192.0.2.22', 'mac', 'f0:9f:c2:11:08:3a', 'source', 'arp',
                         'sources', jsonb_build_array('ping', 'arp'), 'run_macs', jsonb_build_array('f0:9f:c2:11:08:3a'),
                         'switch_name', 'SW-A2-01', 'switch_port', '1/1/22', 'vendor', 'Ubiquiti'),
      jsonb_build_object('address', '192.0.2.23', 'mac', 'f0:9f:c2:11:08:3b', 'source', 'ping',
                         'run_macs', jsonb_build_array('f0:9f:c2:11:08:3b'))),
    'addressUpdates', jsonb_build_array(jsonb_build_object('addressId', v_addr, 'source', 'arp',
      'event', jsonb_build_object('kind', 'seen', 'details', jsonb_build_object('first', true)))),
    'open', jsonb_build_array(
      jsonb_build_object('address', '192.0.2.22', 'kind', 'foreign_mac', 'severity', 'critical',
                         'addressId', v_addr, 'prefixId', v_net,
                         'details', jsonb_build_object('expectedMac', '00:1a:1e:00:00:01')),
      jsonb_build_object('address', '192.0.2.23', 'kind', 'ghost', 'severity', 'warning', 'prefixId', v_net)),
    'resolve', jsonb_build_array(jsonb_build_object('address', '192.0.2.22', 'kinds', jsonb_build_array('ghost')))
  ));
  if (v_result->>'opened')::integer <> 2 or (v_result->>'notified')::integer < 2 then
    raise exception 'ipam discovery test: findings not opened/notified: %', v_result;
  end if;
  if not exists (select 1 from public.ticket_notifications
                  where tenant_id = v_tenant and user_id = v_manager and kind = 'ipam.finding'
                    and payload->>'number' = '192.0.2.22') then
    raise exception 'ipam discovery test: critical finding not notified';
  end if;
  if (select last_seen_source from public.ipam_addresses where id = v_addr) <> 'arp'
     or not exists (select 1 from public.ipam_address_events where address_id = v_addr and kind = 'seen')
     or (select switch_port from public.ipam_observations where tenant_id = v_tenant and address = '192.0.2.22') <> '1/1/22' then
    raise exception 'ipam discovery test: address/observation not updated';
  end if;
  -- Gleicher Fund erneut: kein neuer Fund, keine neue Meldung
  v_result := public.ipam_discovery_apply(v_tenant, v_agent, jsonb_build_object(
    'runKey', 'run-2',
    'open', jsonb_build_array(jsonb_build_object('address', '192.0.2.22', 'kind', 'foreign_mac', 'severity', 'critical'))));
  if (v_result->>'opened')::integer <> 0 then
    raise exception 'ipam discovery test: duplicate finding opened';
  end if;
  -- Ignorierter Fund bleibt ignoriert
  update public.ipam_findings set status = 'ignored' where tenant_id = v_tenant and address = '192.0.2.23' and kind = 'ghost';
  v_result := public.ipam_discovery_apply(v_tenant, v_agent, jsonb_build_object(
    'open', jsonb_build_array(jsonb_build_object('address', '192.0.2.23', 'kind', 'ghost'))));
  if (v_result->>'opened')::integer <> 0 then
    raise exception 'ipam discovery test: ignored finding reopened';
  end if;
  v_result := public.ipam_discovery_apply(v_tenant, v_agent, jsonb_build_object(
    'resolve', jsonb_build_array(jsonb_build_object('address', '192.0.2.22', 'kinds', jsonb_build_array('foreign_mac')))));
  if (v_result->>'resolved')::integer <> 1
     or exists (select 1 from public.ipam_findings where tenant_id = v_tenant and kind = 'foreign_mac' and status = 'open') then
    raise exception 'ipam discovery test: finding not resolved';
  end if;

  -- DHCP: Bereich wird dem Prefix zugeordnet, Lease erklärt Ghost-IP
  insert into public.ipam_dhcp_scopes (tenant_id, agent_id, server, scope_id, start_range, end_range)
  values (v_tenant, v_agent, 'dhcp01', '192.0.2.0', '192.0.2.100', '192.0.2.199') returning id into v_scope;
  if (select prefix_id from public.ipam_dhcp_scopes where id = v_scope) is distinct from v_net then
    raise exception 'ipam discovery test: scope not linked to prefix';
  end if;
  perform public.ipam_discovery_apply(v_tenant, v_agent, jsonb_build_object(
    'open', jsonb_build_array(jsonb_build_object('address', '192.0.2.150', 'kind', 'ghost'))));
  insert into public.ipam_dhcp_leases (tenant_id, scope_ref, server, address, mac, expires_at)
  values (v_tenant, v_scope, 'dhcp01', '192.0.2.150', 'aa:bb:cc:00:00:01', now() + interval '1 day');
  -- Stale: aktive Adresse seit 100 Tagen nicht gesehen
  insert into public.ipam_addresses (tenant_id, address, status, hostname, last_seen_at)
  values (v_tenant, '192.0.2.24', 'active', 'PC-A2-009', now() - interval '100 days');
  v_result := public.ipam_discovery_housekeeping(v_tenant);
  if (v_result->>'opened')::integer <> 1
     or not exists (select 1 from public.ipam_findings where tenant_id = v_tenant and address = '192.0.2.24' and kind = 'stale' and status = 'open')
     or exists (select 1 from public.ipam_findings where tenant_id = v_tenant and address = '192.0.2.150' and status = 'open') then
    raise exception 'ipam discovery test: housekeeping wrong: %', v_result;
  end if;
  update public.ipam_addresses set last_seen_at = now() where tenant_id = v_tenant and address = '192.0.2.24';
  perform public.ipam_discovery_housekeeping(v_tenant);
  if exists (select 1 from public.ipam_findings where tenant_id = v_tenant and kind = 'stale' and status = 'open') then
    raise exception 'ipam discovery test: stale not resolved after sighting';
  end if;

  -- DNS-Kontext
  insert into public.ipam_dns_records (tenant_id, server, zone, name, type, value, address) values
    (v_tenant, 'dns01', 'example.test', 'ap-a2-02.example.test', 'A', '192.0.2.99', '192.0.2.99'),
    (v_tenant, 'dns01', '2.0.192.in-addr.arpa', '22.2.0.192.in-addr.arpa', 'PTR', 'srv-alt-01.example.test', '192.0.2.22');
  v_context := public.ipam_dns_context(v_tenant);
  if not exists (select 1 from jsonb_array_elements(v_context) item
                  where item->>'addressId' = v_addr::text
                    and item->'nameTargets' = '["192.0.2.99"]'::jsonb
                    and item->'ptrTargets' = '["srv-alt-01.example.test"]'::jsonb) then
    raise exception 'ipam discovery test: dns context wrong: %', v_context;
  end if;
  if jsonb_array_length(public.ipam_dns_zones(v_tenant)) <> 2 then
    raise exception 'ipam discovery test: dns zones wrong';
  end if;
  raise notice 'ipam discovery checks ran';
end;
$$;
rollback;
SQL

# 0310: IPAM-Redesign (Änderungsprotokoll, Rücknahme, Layout, Vorlagen, Asset-Standort).
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_manager constant uuid := '00000000-0000-4000-8000-000000000002';
  v_site uuid;
  v_site2 uuid;
  v_vlan uuid;
  v_super uuid;
  v_net uuid;
  v_addr uuid;
  v_location uuid;
  v_template uuid;
  v_entry bigint;
  v_old_entry bigint;
  v_count integer;
  v_result jsonb;
  v_text text;
  v_row public.ipam_change_log;
begin
  if has_table_privilege('authenticated', 'public.ipam_change_log', 'select')
     or has_table_privilege('anon', 'public.ipam_site_templates', 'select')
     or has_function_privilege('authenticated', 'public.ipam_change_undo(uuid, bigint, uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.ipam_apply_layout(uuid, uuid, text, jsonb)', 'execute') then
    raise exception 'ipam redesign test: tables or functions exposed to clients';
  end if;

  -- Anlegen mit Herkunft: protokolliert, change_* danach wieder leer.
  insert into public.ipam_sites (tenant_id, name, code, change_actor, change_source)
  values (v_tenant, 'Redesign Baar', 'RBAAR', v_manager, 'user') returning id into v_site;
  select * into v_row from public.ipam_change_log
   where tenant_id = v_tenant and object_id = v_site order by id desc limit 1;
  if v_row.action <> 'create' or v_row.source <> 'user' or v_row.actor_id is distinct from v_manager
     or v_row.object_type <> 'site' or v_row.object_label <> 'Redesign Baar' then
    raise exception 'ipam redesign test: site create not logged: %', to_jsonb(v_row);
  end if;
  if (select change_source from public.ipam_sites where id = v_site) is not null
     or (select change_actor from public.ipam_sites where id = v_site) is not null then
    raise exception 'ipam redesign test: change columns not reset';
  end if;

  insert into public.ipam_prefixes (tenant_id, prefix, status, description, site_id, change_source, change_actor)
  values (v_tenant, '198.18.0.0/16', 'active', 'Redesign Campus', v_site, 'user', v_manager)
  returning id into v_super;

  -- Ohne Angabe: «system»; nur updated_at: kein Eintrag.
  update public.ipam_prefixes set description = 'Redesign Campus Baar' where id = v_super;
  if (select source from public.ipam_change_log where object_id = v_super order by id desc limit 1) <> 'system' then
    raise exception 'ipam redesign test: write without source not attributed to system';
  end if;
  select count(*) into v_count from public.ipam_change_log where object_id = v_super;
  update public.ipam_prefixes set updated_at = timezone('utc', now()) + interval '1 minute' where id = v_super;
  if (select count(*) from public.ipam_change_log where object_id = v_super) <> v_count then
    raise exception 'ipam redesign test: updated_at alone logged';
  end if;

  -- Änderung durch eine Person, danach Rücknahme.
  update public.ipam_prefixes set status = 'container', change_source = 'cleanup', change_actor = v_manager
   where id = v_super;
  select * into v_row from public.ipam_change_log where object_id = v_super order by id desc limit 1;
  if v_row.source <> 'cleanup' or v_row.changes <> '["status"]'::jsonb
     or v_row.before <> '{"status": "active"}'::jsonb or v_row.after <> '{"status": "container"}'::jsonb then
    raise exception 'ipam redesign test: status change wrong: %', to_jsonb(v_row);
  end if;
  v_entry := v_row.id;
  select id into v_old_entry from public.ipam_change_log
   where object_id = v_super and action = 'update' and source = 'system' order by id limit 1;
  if public.ipam_change_undo(v_tenant, v_old_entry, v_manager) <> 'changed_since' then
    raise exception 'ipam redesign test: older entry undoable';
  end if;
  if public.ipam_change_undo(v_tenant, (select id from public.ipam_change_log where object_id = v_super and action = 'create'), v_manager)
     <> 'not_undoable' then
    raise exception 'ipam redesign test: create undoable';
  end if;
  if (select is_latest from public.ipam_change_log_page(v_tenant, null, 'prefix', v_super) where id = v_entry) is not true
     or (select is_latest from public.ipam_change_log_page(v_tenant, null, 'prefix', v_super) where id = v_old_entry) then
    raise exception 'ipam redesign test: is_latest wrong';
  end if;
  v_text := public.ipam_change_undo(v_tenant, v_entry, v_manager);
  if v_text <> 'ok' or (select status from public.ipam_prefixes where id = v_super) <> 'active' then
    raise exception 'ipam redesign test: undo failed (%)', v_text;
  end if;
  select * into v_row from public.ipam_change_log where object_id = v_super order by id desc limit 1;
  if v_row.source <> 'user' or v_row.actor_id is distinct from v_manager or v_row.after <> '{"status": "active"}'::jsonb then
    raise exception 'ipam redesign test: undo not logged as user change: %', to_jsonb(v_row);
  end if;
  if public.ipam_change_undo(v_tenant, v_entry, v_manager) <> 'changed_since' then
    raise exception 'ipam redesign test: undo twice accepted';
  end if;
  -- Abteilungsfilter: fremde Abteilung ausgeblendet, ohne Abteilung sichtbar.
  if exists (select 1 from public.ipam_change_log_page(v_tenant, array[gen_random_uuid()], 'prefix', v_super)) is not true then
    raise exception 'ipam redesign test: entries without department hidden';
  end if;

  -- Adressen: «gesehen» allein wird nicht protokolliert, Discovery-Änderung schon.
  insert into public.ipam_addresses (tenant_id, address, hostname, status, change_source)
  values (v_tenant, '198.18.1.10', 'RD-01', 'active', 'import') returning id into v_addr;
  if (select source from public.ipam_change_log where object_id = v_addr and action = 'create') <> 'import'
     or (select object_label from public.ipam_change_log where object_id = v_addr and action = 'create') <> '198.18.1.10 · RD-01' then
    raise exception 'ipam redesign test: address create wrong';
  end if;
  select count(*) into v_count from public.ipam_change_log where object_id = v_addr;
  update public.ipam_addresses set last_seen_at = timezone('utc', now()), last_seen_source = 'arp' where id = v_addr;
  if (select count(*) from public.ipam_change_log where object_id = v_addr) <> v_count then
    raise exception 'ipam redesign test: last_seen update logged';
  end if;
  update public.ipam_addresses set last_seen_at = timezone('utc', now()) + interval '1 hour',
         mac_address = '00:1a:1e:00:00:42' where id = v_addr;
  select * into v_row from public.ipam_change_log where object_id = v_addr order by id desc limit 1;
  if v_row.source <> 'discovery' or v_row.changes <> '["mac_address"]'::jsonb then
    raise exception 'ipam redesign test: discovery change wrong: %', to_jsonb(v_row);
  end if;
  update public.ipam_addresses set intune_device_id = 'abc' where id = v_addr;
  if (select source from public.ipam_change_log where object_id = v_addr order by id desc limit 1) <> 'intune' then
    raise exception 'ipam redesign test: intune change not attributed';
  end if;

  -- Layout (Planer/Vorlage): VLANs und Subnetze atomar, Überschneidung abgelehnt.
  v_result := public.ipam_apply_layout(v_tenant, v_manager, 'planner', jsonb_build_object(
    'siteId', v_site,
    'vlans', jsonb_build_array(jsonb_build_object('vlanNumber', 110, 'name', 'Clients', 'zone', 'LAN')),
    'prefixes', jsonb_build_array(
      jsonb_build_object('prefix', '198.18.4.0/22', 'description', 'Clients', 'gateway', '198.18.4.1', 'vlanNumber', 110),
      jsonb_build_object('prefix', '198.18.8.0/24', 'description', 'Server'))));
  if jsonb_array_length(v_result -> 'prefixIds') <> 2 or jsonb_array_length(v_result -> 'vlanIds') <> 1 then
    raise exception 'ipam redesign test: layout result wrong: %', v_result;
  end if;
  select id into v_vlan from public.ipam_vlans where tenant_id = v_tenant and site_id = v_site and vlan_number = 110;
  if (select vlan_id from public.ipam_prefixes where tenant_id = v_tenant and prefix = '198.18.4.0/22') is distinct from v_vlan
     or (select site_id from public.ipam_prefixes where tenant_id = v_tenant and prefix = '198.18.8.0/24') is distinct from v_site
     or (select count(*) from public.ipam_change_log where tenant_id = v_tenant and source = 'planner' and actor_id = v_manager) <> 3
     or (select prefix_id from public.ipam_addresses where id = v_addr) is distinct from v_super then
    raise exception 'ipam redesign test: layout rows wrong';
  end if;
  begin
    perform public.ipam_apply_layout(v_tenant, v_manager, 'planner', jsonb_build_object(
      'parentPrefix', '198.18.0.0/16',
      'prefixes', jsonb_build_array(
        jsonb_build_object('prefix', '198.18.9.0/24'),
        jsonb_build_object('prefix', '198.18.4.0/23'))));
    raise exception 'ipam redesign test: overlapping layout accepted';
  exception when raise_exception then
    if sqlerrm not like 'ipam_layout_conflict: 198.18.4.0/22%' then raise; end if;
  end;
  if exists (select 1 from public.ipam_prefixes where tenant_id = v_tenant and prefix = '198.18.9.0/24') then
    raise exception 'ipam redesign test: layout not atomic';
  end if;

  -- Vorlagen, Asset-Standort, Supernetz.
  insert into public.ipam_site_templates (tenant_id, name, prefix_length, entries, change_source, change_actor)
  values (v_tenant, 'Schulhaus', 19, '[{"function":"Clients","vlanOffset":0,"offset24":0,"length":22,"dhcp":true}]',
          'user', v_manager) returning id into v_template;
  begin
    insert into public.ipam_site_templates (tenant_id, name, prefix_length) values (v_tenant, 'Schulhaus', 20);
    raise exception 'ipam redesign test: duplicate template name accepted';
  exception when unique_violation then null;
  end;
  begin
    insert into public.ipam_site_templates (tenant_id, name, prefix_length, entries) values (v_tenant, 'Kaputt', 19, '{}');
    raise exception 'ipam redesign test: template entries object accepted';
  exception when check_violation then null;
  end;
  insert into public.asset_locations (tenant_id, name) values (v_tenant, 'Redesign Baar Gebäude') returning id into v_location;
  update public.ipam_sites
     set asset_location_id = v_location, vlan_base = 100, supernet_prefix_id = v_super, template_id = v_template,
         change_source = 'template', change_actor = v_manager
   where id = v_site;
  select * into v_row from public.ipam_change_log where object_id = v_site order by id desc limit 1;
  if v_row.source <> 'template' or jsonb_array_length(v_row.changes) <> 4 then
    raise exception 'ipam redesign test: site layout change wrong: %', to_jsonb(v_row);
  end if;
  insert into public.ipam_sites (tenant_id, name) values (v_tenant, 'Redesign Zug') returning id into v_site2;
  begin
    update public.ipam_sites set asset_location_id = v_location where id = v_site2;
    raise exception 'ipam redesign test: asset location linked twice';
  exception when unique_violation then null;
  end;
  begin
    update public.ipam_sites set asset_location_id = gen_random_uuid() where id = v_site2;
    raise exception 'ipam redesign test: unknown asset location accepted';
  exception when foreign_key_violation then null;
  end;
  begin
    update public.ipam_sites set vlan_base = 5000 where id = v_site2;
    raise exception 'ipam redesign test: vlan base out of range accepted';
  exception when check_violation then null;
  end;
  begin
    update public.ipam_vlans set status = 'old' where id = v_vlan;
    raise exception 'ipam redesign test: invalid vlan status accepted';
  exception when check_violation then null;
  end;
  delete from public.asset_locations where id = v_location;
  if (select asset_location_id from public.ipam_sites where id = v_site) is not null then
    raise exception 'ipam redesign test: asset location not cleared';
  end if;
  if not public.ipam_delete_logged(v_tenant, 'template', v_template, v_manager, 'user') then
    raise exception 'ipam redesign test: template not deleted';
  end if;
  if (select template_id from public.ipam_sites where id = v_site) is not null then
    raise exception 'ipam redesign test: template delete wrong';
  end if;

  -- Löschen mit Herkunft, Folgeänderungen mit derselben Herkunft.
  if not public.ipam_delete_logged(v_tenant, 'site', v_site, v_manager, 'user') then
    raise exception 'ipam redesign test: site not deleted';
  end if;
  select * into v_row from public.ipam_change_log where object_id = v_site order by id desc limit 1;
  if v_row.action <> 'delete' or v_row.source <> 'user' or v_row.actor_id is distinct from v_manager
     or v_row.before ->> 'name' <> 'Redesign Baar' then
    raise exception 'ipam redesign test: site delete not logged: %', to_jsonb(v_row);
  end if;
  select * into v_row from public.ipam_change_log where object_id = v_vlan order by id desc limit 1;
  if v_row.action <> 'update' or v_row.source <> 'user' or v_row.changes <> '["site_id"]'::jsonb then
    raise exception 'ipam redesign test: cascaded change not attributed: %', to_jsonb(v_row);
  end if;
  raise notice 'ipam redesign checks ran';
end;
$$;
rollback;
SQL

# 0313: Sicherheitsfälle – Kampagnen, IOC, «geklickt», Eskalation, Suche.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_agent constant uuid := '00000000-0000-4000-8000-000000000002';
  v_ticket uuid;
  v_ticket2 uuid;
  v_department uuid;
  v_team uuid;
  v_report uuid;
  v_result jsonb;
  v_hits jsonb;
  v_count integer;
  v_low uuid;
  v_found boolean;
begin
  -- Browsers never read the new tables or call the service functions.
  if has_table_privilege('authenticated', 'public.security_campaigns', 'select')
    or has_table_privilege('authenticated', 'public.security_iocs', 'select')
    or has_table_privilege('authenticated', 'public.security_case_measures', 'insert') then
    raise exception 'security 0313 test: tables readable by browsers';
  end if;
  if has_function_privilege('authenticated', 'public.security_case_notify(uuid, uuid, text, jsonb, text)', 'execute')
    or has_function_privilege('authenticated', 'public.security_case_mark_clicked(uuid, uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.security_case_escalate()', 'execute')
    or has_function_privilege('authenticated', 'public.security_campaign_assign(uuid, uuid, text, text, text[])', 'execute')
    or has_function_privilege('authenticated', 'public.security_iocs_record(uuid, uuid, text, jsonb)', 'execute')
    or has_function_privilege('authenticated', 'public.security_ioc_match(uuid, uuid, jsonb)', 'execute')
    or has_function_privilege('authenticated', 'public.security_ipam_matches(uuid, text[], text[])', 'execute')
    or has_function_privilege('authenticated', 'public.security_notification_forced(uuid, uuid, text)', 'execute')
    or has_function_privilege('anon', 'public.search_operations(uuid, text, integer)', 'execute') then
    raise exception 'security 0313 test: service functions callable by browsers';
  end if;
  if not has_function_privilege('authenticated', 'public.search_operations(uuid, text, integer)', 'execute')
    or not has_function_privilege('authenticated', 'public.my_operation_priorities(uuid)', 'execute')
    or not has_function_privilege('authenticated', 'public.person_overview_operations(uuid, uuid, text, uuid[])', 'execute') then
    raise exception 'security 0313 test: agent functions not granted';
  end if;

  select ticket.id, ticket.department_id into v_ticket, v_department
    from public.tickets ticket
   where ticket.tenant_id = v_tenant and ticket.deleted_at is null
     and exists (
       select 1 from public.department_memberships membership
        where membership.tenant_id = v_tenant and membership.department_id = ticket.department_id
          and membership.user_id = v_agent and membership.status = 'active'
     )
   order by ticket.created_at limit 1;
  select ticket.id into v_ticket2
    from public.tickets ticket
   where ticket.tenant_id = v_tenant and ticket.deleted_at is null and ticket.id <> v_ticket
     and ticket.department_id = v_department
   order by ticket.created_at limit 1;
  if v_ticket2 is null then
    raise exception 'security 0313 test: fixture tickets missing';
  end if;
  update public.tickets set is_security_case = true where id in (v_ticket, v_ticket2);
  insert into public.security_cases (ticket_id, tenant_id, fingerprint, state, decision_due_at)
  values (v_ticket, v_tenant, repeat('c', 64), 'triage', timezone('utc', now()) - interval '1 hour'),
         (v_ticket2, v_tenant, repeat('d', 64), 'triage', timezone('utc', now()) + interval '1 hour')
  on conflict (ticket_id) do update set state = 'triage', decision_due_at = excluded.decision_due_at;

  insert into public.teams (tenant_id, department_id, name)
  values (v_tenant, v_department, 'Phishing 0313') returning id into v_team;
  insert into public.team_memberships (team_id, user_id, tenant_id) values (v_team, v_agent, v_tenant);
  insert into public.phishing_report_settings (tenant_id, enabled, notify_team_id)
  values (v_tenant, true, v_team)
  on conflict (tenant_id) do update set notify_team_id = excluded.notify_team_id;

  if not public.security_notification_forced(v_tenant, v_agent, 'security.case_clicked')
    or not public.security_notification_forced(v_tenant, v_agent, 'ticket.security_report')
    or public.security_notification_forced(v_tenant, v_agent, 'ticket.assigned')
    or public.security_notification_forced(v_tenant, gen_random_uuid(), 'security.campaign') then
    raise exception 'security 0313 test: forced delivery wrong';
  end if;
  begin
    perform public.security_case_notify(v_tenant, v_ticket, 'ticket.assigned', '{}'::jsonb, 'team');
    raise exception 'security 0313 test: foreign kind accepted';
  exception when invalid_parameter_value then null;
  end;

  -- Campaign: three people report similar mails → security.campaign once.
  for v_count in 1..3 loop
    insert into public.phishing_reports (tenant_id, ticket_id, reporter_email, channel, source,
      risk_score, risk_level, original_subject, fingerprint, analysis)
    -- One report row per ticket (phishing_reports.ticket_id is unique).
    values (v_tenant, case v_count when 1 then v_ticket when 3 then v_ticket2 end,
      'melder' || v_count || '@example.ch', 'email', 'eml', 60, 'medium',
      'Ihre Rechnung', repeat(case when v_count = 3 then 'd' else 'c' end, 64), '{}'::jsonb)
    returning id into v_report;
    v_result := public.security_campaign_assign(v_tenant, v_report, 'Rechnung-Post.example',
      'ihre rechnung # ist fällig', array['evil.example']);
  end loop;
  if (v_result ->> 'reporters')::integer <> 3 or (v_result ->> 'cases')::integer <> 2
    or (v_result ->> 'created')::boolean or not (v_result ->> 'caseLinked')::boolean
    or (v_result ->> 'notified')::integer < 1 then
    raise exception 'security 0313 test: campaign wrong: %', v_result;
  end if;
  if (select count(*) from public.ticket_notifications
       where ticket_id = v_ticket2 and kind = 'security.campaign' and user_id = v_agent) <> 1 then
    raise exception 'security 0313 test: campaign notification missing';
  end if;
  -- Different subject and links: a new campaign.
  insert into public.phishing_reports (tenant_id, ticket_id, reporter_email, channel, source,
    risk_score, risk_level, fingerprint, analysis)
  values (v_tenant, null, 'melder4@example.ch', 'email', 'eml', 10, 'low', repeat('e', 64), '{}')
  returning id into v_report;
  v_result := public.security_campaign_assign(v_tenant, v_report, 'rechnung-post.example',
    'paket wartet', array['other.example']);
  if not (v_result ->> 'created')::boolean then
    raise exception 'security 0313 test: unrelated mail joined the campaign';
  end if;
  if (select count(*) from public.ticket_notifications
       where kind = 'security.campaign' and user_id = v_agent) <> 1 then
    raise exception 'security 0313 test: campaign notified twice';
  end if;

  -- IOC: recorded from a verdict, matched in another case, also as subdomain.
  v_count := public.security_iocs_record(v_tenant, v_ticket, 'phishing', jsonb_build_array(
    jsonb_build_object('kind', 'domain', 'value', 'Evil.Example'),
    jsonb_build_object('kind', 'domain', 'value', 'evil.example '),
    jsonb_build_object('kind', 'ip', 'value', '203.0.113.25'),
    jsonb_build_object('kind', 'virus', 'value', 'x')));
  if v_count <> 2 then
    raise exception 'security 0313 test: IOC record count %', v_count;
  end if;
  if public.security_iocs_record(v_tenant, v_ticket, 'harmless', '[]'::jsonb) <> 0 then
    raise exception 'security 0313 test: harmless verdict recorded';
  end if;
  v_hits := public.security_ioc_match(v_tenant, v_ticket2, jsonb_build_array(
    jsonb_build_object('kind', 'domain', 'value', 'login.evil.example'),
    jsonb_build_object('kind', 'domain', 'value', 'notevil.example'),
    jsonb_build_object('kind', 'ip', 'value', '203.0.113.25')));
  if jsonb_array_length(v_hits) <> 2 then
    raise exception 'security 0313 test: IOC hits wrong: %', v_hits;
  end if;
  if jsonb_array_length((select ioc_hits from public.security_cases where ticket_id = v_ticket2)) <> 2 then
    raise exception 'security 0313 test: IOC hits not stored on the case';
  end if;
  -- The source case does not match itself; harmless entries never match.
  if jsonb_array_length(public.security_ioc_match(v_tenant, v_ticket,
       '[{"kind": "ip", "value": "203.0.113.25"}]'::jsonb)) <> 0 then
    raise exception 'security 0313 test: source case matched itself';
  end if;
  update public.security_iocs set status = 'harmless' where tenant_id = v_tenant and kind = 'ip';
  if jsonb_array_length(public.security_ioc_match(v_tenant, v_ticket2,
       '[{"kind": "ip", "value": "203.0.113.25"}]'::jsonb)) <> 0 then
    raise exception 'security 0313 test: harmless IOC matched';
  end if;
  if (select hit_count from public.security_iocs where tenant_id = v_tenant and kind = 'domain') <> 1 then
    raise exception 'security 0313 test: hit not counted';
  end if;

  -- «Ja, ich habe geklickt»: priority high, team notified.
  select priority.id into v_low from public.ticket_priorities priority
   where priority.tenant_id = v_tenant and priority.key = 'low';
  if v_low is not null then
    update public.tickets set priority_id = v_low where id = v_ticket;
  end if;
  v_result := public.security_case_mark_clicked(v_tenant, v_ticket);
  if (select priority.key from public.tickets ticket
        join public.ticket_priorities priority on priority.id = ticket.priority_id
       where ticket.id = v_ticket) not in ('high', 'urgent')
    or (select clicked_at from public.security_cases where ticket_id = v_ticket) is null
    or not exists (select 1 from public.ticket_notifications
                    where ticket_id = v_ticket and kind = 'security.case_clicked' and user_id = v_agent) then
    raise exception 'security 0313 test: clicked flow wrong: %', v_result;
  end if;

  -- Escalation: team first, supervisors after another 24 hours, each once.
  perform public.security_case_escalate();
  if (select overdue_notified_at from public.security_cases where ticket_id = v_ticket) is null
    or (select overdue_notified_at from public.security_cases where ticket_id = v_ticket2) is not null
    or (select count(*) from public.ticket_notifications
         where ticket_id = v_ticket and kind = 'security.case_overdue') < 1 then
    raise exception 'security 0313 test: overdue not notified';
  end if;
  select count(*) into v_count from public.ticket_notifications where kind = 'security.case_overdue';
  perform public.security_case_escalate();
  if (select count(*) from public.ticket_notifications where kind = 'security.case_overdue') <> v_count then
    raise exception 'security 0313 test: overdue notified twice';
  end if;
  update public.security_cases set overdue_notified_at = timezone('utc', now()) - interval '25 hours'
   where ticket_id = v_ticket;
  perform public.security_case_escalate();
  if (select escalated_at from public.security_cases where ticket_id = v_ticket) is null then
    raise exception 'security 0313 test: supervisor stage not reached';
  end if;

  -- IPAM: an IP of a known subnet is internal.
  insert into public.ipam_prefixes (tenant_id, prefix, description)
  values (v_tenant, '10.99.0.0/24', 'Test 0313');
  v_result := public.security_ipam_matches(v_tenant, array['10.99.0.5', 'kein-ip', '198.51.100.1'], array[]::text[]);
  if jsonb_array_length(v_result) <> 1 or v_result -> 0 ->> 'match' <> 'prefix'
    or v_result -> 0 ->> 'prefix' <> '10.99.0.0/24' then
    raise exception 'security 0313 test: IPAM match wrong: %', v_result;
  end if;

  -- Search, priorities and person overview under the agent.
  perform set_config('request.jwt.claim.sub', v_agent::text, true);
  update public.tickets set assigned_agent_id = v_agent where id = v_ticket;
  select exists (
    select 1 from public.search_operations(v_tenant, 'rechnung', 10) result
     where result.result_type = 'security_case' and result.entity_id = v_ticket
  ) into v_found;
  if public.can_read_ticket(v_ticket) and not v_found then
    raise exception 'security 0313 test: case not found by search';
  end if;
  if exists (select 1 from public.search_operations(v_tenant, 'r', 10)) then
    raise exception 'security 0313 test: one-letter search accepted';
  end if;
  v_result := public.my_operation_priorities(v_tenant);
  if public.can_read_ticket(v_ticket)
    and not exists (select 1 from jsonb_array_elements(v_result -> 'securityCases') item
                     where item ->> 'id' = v_ticket::text and (item ->> 'clicked')::boolean) then
    raise exception 'security 0313 test: case missing in priorities: %', v_result;
  end if;
  v_result := public.person_overview_operations(v_tenant, null, 'Melder1@Example.ch', array[]::uuid[]);
  if public.can_read_ticket(v_ticket)
    and jsonb_array_length(coalesce(v_result -> 'securityCases', '[]'::jsonb)) <> 1 then
    raise exception 'security 0313 test: person cases wrong: %', v_result;
  end if;
  -- Without team membership the phishing data stays hidden.
  delete from public.team_memberships where team_id = v_team and user_id = v_agent;
  if exists (select 1 from public.search_operations(v_tenant, 'rechnung', 10) where result_type = 'security_case')
    or jsonb_array_length(public.my_operation_priorities(v_tenant) -> 'securityCases') <> 0
    or (public.person_overview_operations(v_tenant, null, 'melder1@example.ch', null) -> 'securityCases') <> 'null'::jsonb then
    raise exception 'security 0313 test: security cases visible outside the phishing team';
  end if;
  perform set_config('request.jwt.claim.sub', '', true);
  raise notice 'security context, campaign and escalation checks ran';
end;
$$;
rollback;
SQL

# 0314: Lager, Shop, Assets: Zuweisung bei Ausgabe, Rücknahme ins Lager,
# Austritt (Ausleihen, Lizenzen), Shop-Erinnerungen, Lager-Automatik und
# Bestellung ohne Genehmigung.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'f3140000-0000-4000-8000-000000000001';
  v_employee constant uuid := 'f3140000-0000-4000-8000-000000000002';
  v_manager constant uuid := 'f3140000-0000-4000-8000-000000000003';
  v_deputy constant uuid := 'f3140000-0000-4000-8000-000000000004';
  v_tenant uuid;
  v_requester_role uuid;
  v_lager uuid;
  v_rueck uuid;
  v_notebook_item uuid;
  v_cable uuid;
  v_asset uuid;
  v_asset2 uuid;
  v_serial uuid;
  v_serial2 uuid;
  v_cat_notebook uuid;
  v_cat_headset uuid;
  v_cat_loan uuid;
  v_order uuid;
  v_line uuid;
  v_status text;
  v_contact uuid;
  v_assignment uuid;
  v_template uuid;
  v_entry uuid;
  v_task_asset uuid := gen_random_uuid();
  v_task_loan uuid := gen_random_uuid();
  v_task_license uuid := gen_random_uuid();
  v_license uuid;
  v_seat uuid;
  v_reservation uuid;
  v_count integer;
  v_result jsonb;
begin
  insert into auth.users (id) values (v_owner), (v_employee), (v_manager), (v_deputy);
  v_tenant := public.provision_personal_workspace(v_owner, 'owner@lager.example', 'Lager Test');
  select id into v_requester_role from public.roles where tenant_id = v_tenant and name = 'Requester';
  insert into public.user_profiles (id, display_name)
  values (v_employee, 'Erika Lager'), (v_manager, 'Chef Lager'), (v_deputy, 'Vertretung Lager');
  insert into public.tenant_memberships (tenant_id, user_id, status, joined_at)
  values (v_tenant, v_employee, 'active', now()), (v_tenant, v_manager, 'active', now()),
         (v_tenant, v_deputy, 'active', now());
  insert into public.user_role_assignments (tenant_id, user_id, role_id, assigned_by)
  values (v_tenant, v_employee, v_requester_role, v_owner), (v_tenant, v_manager, v_requester_role, v_owner),
         (v_tenant, v_deputy, v_requester_role, v_owner);
  insert into public.tenant_member_directory (tenant_id, user_id, manager_user_id)
  values (v_tenant, v_employee, v_manager);
  update public.tenant_feature_flags set enabled = true
  where tenant_id = v_tenant and feature_key in ('inventory.management', 'notifications.push');
  insert into public.tenant_feature_flags (tenant_id, feature_key, enabled, configuration)
  values (v_tenant, 'notifications.push', true, '{"contentLevel":"minimal","checkInRequired":false}'::jsonb)
  on conflict (tenant_id, feature_key) do update
    set enabled = true, configuration = excluded.configuration, pilot_ends_at = null;

  -- Arbeitstage: Freitag → Dienstag = 2 Arbeitstage.
  if public.shop_working_days_between('2026-11-06 10:00+01', '2026-11-10 10:00+01') <> 2 then
    raise exception 'automation test: working days wrong';
  end if;

  insert into public.inventory_locations (tenant_id, code, name) values (v_tenant, 'lager', 'Lager')
  returning id into v_lager;
  insert into public.inventory_locations (tenant_id, code, name) values (v_tenant, 'ruecknahme', 'Rücknahme')
  returning id into v_rueck;
  insert into public.inventory_automation_settings (tenant_id, default_return_location_id, reorder_create_task)
  values (v_tenant, v_rueck, true);
  if public.inventory_default_return_location(v_tenant, null) is distinct from v_rueck then
    raise exception 'automation test: default return location not resolved';
  end if;

  insert into public.inventory_items (tenant_id, article_number, name, tracking_mode)
  values (v_tenant, 'notebook', 'Notebook', 'serial') returning id into v_notebook_item;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'Notebook 1', 'other', 'stock') returning id into v_asset;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'Notebook 2', 'other', 'stock') returning id into v_asset2;
  insert into public.inventory_serial_units (tenant_id, item_id, serial_number, asset_id)
  values (v_tenant, v_notebook_item, 'nb-0001', v_asset) returning id into v_serial;
  insert into public.inventory_serial_units (tenant_id, item_id, serial_number, asset_id)
  values (v_tenant, v_notebook_item, 'nb-0002', v_asset2) returning id into v_serial2;
  perform public.inventory_apply_event(v_tenant, v_owner, gen_random_uuid(), 'movement_receipt',
    jsonb_build_array(
      jsonb_build_object('item_id', v_notebook_item, 'location_id', v_lager, 'serial_unit_id', v_serial,
        'physical_delta', 1, 'reserved_delta', 0),
      jsonb_build_object('item_id', v_notebook_item, 'location_id', v_lager, 'serial_unit_id', v_serial2,
        'physical_delta', 1, 'reserved_delta', 0)
    ), null, null);
  insert into public.shop_catalog_items (tenant_id, inventory_item_id, name, kind, requires_approval)
  values (v_tenant, v_notebook_item, 'Notebook', 'order', true) returning id into v_cat_notebook;
  insert into public.shop_catalog_items (tenant_id, name, kind, requires_approval)
  values (v_tenant, 'Headset', 'order', true) returning id into v_cat_headset;
  insert into public.shop_catalog_items (tenant_id, inventory_item_id, name, kind, max_loan_days)
  values (v_tenant, v_notebook_item, 'Leihnotebook', 'loan', 30) returning id into v_cat_loan;

  -- 1. Ersatzgerät ohne Genehmigung (Sicherheitsfall); nur Agenten.
  begin
    perform public.shop_submit_order_direct(v_employee, v_tenant, v_employee, gen_random_uuid(),
      jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_notebook, 'quantity', 1)),
      'pickup', null, null, 'Ersatzgerät', null, 'security_case', gen_random_uuid(), 'SEC-1');
    raise exception 'automation test: employee ordered without approval';
  exception when insufficient_privilege then null;
  end;
  v_order := public.shop_submit_order_direct(v_owner, v_tenant, v_employee, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_notebook, 'quantity', 1)),
    'desk', 'Büro 1', null, 'Ersatzgerät nach Phishing', null, 'security_case', gen_random_uuid(), 'SEC-2026-000001');
  if not exists (select 1 from public.shop_orders where id = v_order and status = 'submitted'
      and requester_id = v_employee and placed_by = v_owner and approved_by = v_owner
      and source_type = 'security_case' and source_reference = 'SEC-2026-000001'
      and reason = 'Ersatzgerät nach Phishing') then
    raise exception 'automation test: direct order not stored';
  end if;
  if not exists (select 1 from public.shop_order_events where order_id = v_order and event_type = 'approval_skipped'
      and note like 'Ersatzgerät aus Sicherheitsfall SEC-2026-000001%') then
    raise exception 'automation test: approval skip not logged';
  end if;
  if exists (select 1 from public.ticket_notifications where kind = 'shop.order.approval_requested'
      and payload ->> 'orderId' = v_order::text) then
    raise exception 'automation test: direct order requested approval';
  end if;

  -- 2. Ausgabe einer Serieneinheit → Zuweisung an die Person.
  select id into v_line from public.shop_order_lines where order_id = v_order;
  v_status := public.shop_update_order(v_owner, v_tenant, v_order, 'issue',
    jsonb_build_object('lines', jsonb_build_array(jsonb_build_object(
      'line_id', v_line, 'location_id', v_lager, 'serial_unit_id', v_serial))));
  v_contact := public.ensure_ticket_user_requester(v_tenant, v_employee, 'manual');
  select id into v_assignment from public.asset_assignments
  where asset_id = v_asset and returned_at is null and requester_id = v_contact and shop_order_line_id = v_line;
  if v_assignment is null or (select lifecycle_state from public.assets where id = v_asset) <> 'active' then
    raise exception 'automation test: hand-out did not assign the device';
  end if;
  if public.inventory_serial_unit_on_hand(v_tenant, v_serial) <> 0 then
    raise exception 'automation test: serial unit still on hand';
  end if;

  -- 3. Ausleihe: Ausgabe, Erinnerungen, Rückgabe über den Austritt.
  v_order := public.shop_submit_order(v_employee, v_tenant, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_loan, 'quantity', 1)),
    'pickup', null, null, (timezone('Europe/Zurich', now()))::date,
    (timezone('Europe/Zurich', now()))::date + 1, null);
  select id into v_line from public.shop_order_lines where order_id = v_order;
  v_status := public.shop_update_order(v_owner, v_tenant, v_order, 'issue',
    jsonb_build_object('lines', jsonb_build_array(jsonb_build_object(
      'line_id', v_line, 'location_id', v_lager, 'serial_unit_id', v_serial2))));
  if v_status <> 'loaned' or not exists (select 1 from public.asset_assignments
      where asset_id = v_asset2 and returned_at is null and shop_order_line_id = v_line) then
    raise exception 'automation test: loan hand-out not assigned';
  end if;
  v_result := public.shop_send_reminders();
  if not exists (select 1 from public.ticket_notifications where user_id = v_employee
      and kind = 'shop.order.loan_due' and payload ->> 'lineId' = v_line::text) then
    raise exception 'automation test: loan due reminder missing: %', v_result;
  end if;
  perform public.shop_send_reminders();
  if (select count(*) from public.ticket_notifications where kind = 'shop.order.loan_due'
      and payload ->> 'lineId' = v_line::text) <> 1 then
    raise exception 'automation test: loan due reminder repeated';
  end if;
  update public.shop_order_lines set loan_until = (timezone('Europe/Zurich', now()))::date - 4,
    loan_from = (timezone('Europe/Zurich', now()))::date - 6 where id = v_line;
  perform public.shop_send_reminders();
  if not exists (select 1 from public.ticket_notifications where user_id = v_employee
      and kind = 'shop.order.loan_overdue' and payload ->> 'lineId' = v_line::text)
     or not exists (select 1 from public.ticket_notifications where user_id = v_manager
      and kind = 'shop.order.loan_overdue' and payload ->> 'audience' = 'manager') then
    raise exception 'automation test: overdue reminders missing';
  end if;

  -- 4. Genehmigung offen: Erinnerung, dann Stellvertretung.
  v_order := public.shop_submit_order(v_employee, v_tenant, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('catalog_item_id', v_cat_headset, 'quantity', 1)),
    'pickup', null, null, null, null, 'Headset');
  insert into public.agent_delegations (tenant_id, agent_id, delegate_id, starts_at, ends_at, created_by)
  values (v_tenant, v_manager, v_deputy, now() - interval '1 day', now() + interval '5 days', v_owner);
  update public.shop_orders set created_at = now() - interval '3 days' where id = v_order;
  perform public.shop_send_reminders(now() + interval '1 day');
  if not exists (select 1 from public.ticket_notifications where user_id = v_manager
      and kind = 'shop.order.approval_reminder' and payload ->> 'orderId' = v_order::text) then
    raise exception 'automation test: approval reminder missing';
  end if;
  if exists (select 1 from public.ticket_notifications where user_id = v_deputy
      and kind = 'shop.order.approval_reminder') then
    raise exception 'automation test: deputy reminded too early';
  end if;
  update public.shop_orders set created_at = now() - interval '10 days' where id = v_order;
  perform public.shop_send_reminders();
  if not exists (select 1 from public.ticket_notifications where user_id = v_deputy
      and kind = 'shop.order.approval_reminder' and payload ->> 'audience' = 'deputy') then
    raise exception 'automation test: deputy not reminded';
  end if;

  -- 5. Austritt: Gerät, Ausleihe und Lizenz.
  insert into public.onboarding_templates (tenant_id, template_key, name)
  values (v_tenant, 'standard', 'Standard') on conflict (tenant_id, template_key) do nothing;
  select id into v_template from public.onboarding_templates where tenant_id = v_tenant and template_key = 'standard';
  insert into public.onboarding_entries (tenant_id, employee_name, starts_on, organisation_unit, location,
    manager_user_id, ict_responsible_user_id, template_id, created_by, kind)
  values (v_tenant, 'Erika Lager', current_date + 3, 'ICT', 'Bern', v_manager, v_owner, v_template, v_owner, 'offboarding')
  returning id into v_entry;
  insert into public.onboarding_tasks (id, tenant_id, entry_id, title, due_on, responsible_user_id, position) values
    (v_task_asset, v_tenant, v_entry, 'Rückgabe: Notebook 1', current_date + 3, v_owner, 91),
    (v_task_loan, v_tenant, v_entry, 'Rückgabe Ausleihe: Leihnotebook', current_date + 3, v_owner, 92),
    (v_task_license, v_tenant, v_entry, 'Lizenz entziehen: Office', current_date + 3, v_owner, 93);
  insert into public.onboarding_asset_returns (tenant_id, task_id, assignment_id, asset_id)
  values (v_tenant, v_task_asset, v_assignment, v_asset);
  insert into public.onboarding_loan_returns (tenant_id, task_id, order_line_id, return_location_id)
  values (v_tenant, v_task_loan, v_line, v_rueck);
  insert into public.licenses (tenant_id, title, vendor_name, status, created_by, updated_by)
  values (v_tenant, 'Office Paket', 'Hersteller AG', 'active', v_owner, v_owner) returning id into v_license;
  insert into public.license_assignments (tenant_id, license_id, user_id, assignee_label, assigned_by)
  values (v_tenant, v_license, v_employee, 'Erika Lager', v_owner) returning id into v_seat;
  insert into public.onboarding_license_revocations (tenant_id, task_id, license_assignment_id)
  values (v_tenant, v_task_license, v_seat);

  update public.onboarding_tasks set status = 'completed', completed_at = now(), completed_by = v_owner
  where id in (v_task_asset, v_task_loan, v_task_license);
  if (select returned_at from public.asset_assignments where id = v_assignment) is null
     or (select lifecycle_state from public.assets where id = v_asset) <> 'stock'
     or (select stock_result from public.onboarding_asset_returns where task_id = v_task_asset) <> 'booked'
     or public.inventory_serial_unit_on_hand(v_tenant, v_serial) <> 1
     or not exists (select 1 from public.inventory_event_lines where serial_unit_id = v_serial
                    and location_id = v_rueck and physical_delta = 1) then
    raise exception 'automation test: offboarding device not booked into stock';
  end if;
  if (select status from public.shop_order_lines where id = v_line) <> 'returned'
     or (select status from public.shop_orders where id = (select order_id from public.shop_order_lines where id = v_line)) <> 'returned'
     or (select result from public.onboarding_loan_returns where task_id = v_task_loan) <> 'returned'
     or exists (select 1 from public.asset_assignments where asset_id = v_asset2 and returned_at is null)
     or public.inventory_serial_unit_on_hand(v_tenant, v_serial2) <> 1 then
    raise exception 'automation test: loan not returned by offboarding';
  end if;
  if (select released_at from public.license_assignments where id = v_seat) is null
     or (select release_reason from public.license_assignments where id = v_seat) <> 'Austritt' then
    raise exception 'automation test: license not revoked';
  end if;

  -- 6. Reservation mit Haltefrist wird freigegeben.
  insert into public.inventory_items (tenant_id, article_number, name, minimum_quantity, target_quantity)
  values (v_tenant, 'kabel', 'Kabel', 5, 10) returning id into v_cable;
  perform public.inventory_apply_event(v_tenant, v_owner, gen_random_uuid(), 'movement_receipt',
    jsonb_build_array(jsonb_build_object('item_id', v_cable, 'location_id', v_lager,
      'physical_delta', 3, 'reserved_delta', 0)), null, null);
  insert into public.inventory_reservations (tenant_id, item_id, location_id, quantity, created_by, expires_at)
  values (v_tenant, v_cable, v_lager, 2, v_owner, now() - interval '1 minute') returning id into v_reservation;
  perform public.inventory_apply_event(v_tenant, v_owner, gen_random_uuid(), 'reservation_hold',
    jsonb_build_array(jsonb_build_object('item_id', v_cable, 'location_id', v_lager,
      'physical_delta', 0, 'reserved_delta', 2)), 'reservation', v_reservation);
  v_count := public.inventory_release_expired_reservations();
  if v_count < 1
     or (select status from public.inventory_reservations where id = v_reservation) <> 'released'
     or (select reserved_quantity from public.inventory_stock_balances
         where tenant_id = v_tenant and item_id = v_cable and location_id = v_lager) <> 0 then
    raise exception 'automation test: expired reservation not released: % %', v_count,
      (select to_jsonb(r) from public.inventory_reservations r where id = v_reservation);
  end if;

  -- 7. Mindestbestand → Nachbestellung (Aufgabe + inventory.reorder), einmalig.
  if not exists (select 1 from public.inventory_low_stock_episodes where item_id = v_cable and recovered_at is null) then
    raise exception 'automation test: low stock episode missing';
  end if;
  perform public.inventory_process_reorders();
  perform public.inventory_process_reorders();
  if (select count(*) from public.inventory_reorder_requests where item_id = v_cable and status = 'open') <> 1
     or (select suggested_quantity from public.inventory_reorder_requests where item_id = v_cable) <> 7 then
    raise exception 'automation test: reorder request wrong';
  end if;
  if (select count(*) from public.ticket_notifications where user_id = v_owner and kind = 'inventory.reorder'
      and payload ->> 'inventoryItemId' = v_cable::text) <> 1 then
    raise exception 'automation test: reorder notification wrong';
  end if;

  -- 8. Inventur-Erinnerung pro Lager nach Intervall, nicht doppelt.
  insert into public.inventory_warehouses (tenant_id, name, count_interval_days)
  values (v_tenant, 'Lager Test', 30);
  -- Ein Intervall am Lagerort selbst löst nichts mehr aus (nur Lager erinnern).
  update public.inventory_locations set count_interval_days = 30, created_at = now() - interval '40 days'
  where id = v_lager;
  if public.inventory_send_count_reminders() <> 0 then
    raise exception 'automation test: a location interval must not remind any more';
  end if;
  -- Ein Lager ohne Lagerplätze erinnert nicht.
  if public.inventory_send_count_reminders() <> 0 then
    raise exception 'automation test: a warehouse without places must not remind';
  end if;
  update public.inventory_locations
  set warehouse_id = (select id from public.inventory_warehouses where tenant_id = v_tenant and name = 'Lager Test')
  where id = v_lager;
  v_count := public.inventory_send_count_reminders();
  if v_count < 1 or not exists (select 1 from public.ticket_notifications where user_id = v_owner
      and kind = 'inventory.count_due'
      and payload ->> 'inventoryWarehouseId' = (select id::text from public.inventory_warehouses
                                                 where tenant_id = v_tenant and name = 'Lager Test')
      and payload ->> 'locationName' = 'Lager Test') then
    raise exception 'automation test: count reminder missing';
  end if;
  perform public.inventory_send_count_reminders();
  if (select count(*) from public.ticket_notifications where user_id = v_owner and kind = 'inventory.count_due') <> 1 then
    raise exception 'automation test: count reminder repeated';
  end if;
  v_result := public.inventory_shop_daily_automation();
  if not (v_result ? 'shop') then
    raise exception 'automation test: daily automation incomplete: %', v_result;
  end if;

  -- 9. Täglicher Intune-Abgleich: Ziele lesbar, Wecker ohne Dispatch still.
  insert into public.asset_intune_connections (tenant_id, enabled, manual_sync_enabled, directory_tenant_id, updated_by)
  values (v_tenant, true, true, gen_random_uuid(), v_owner)
  on conflict (tenant_id) do update
    set enabled = true, manual_sync_enabled = true,
        directory_tenant_id = excluded.directory_tenant_id, updated_by = v_owner;
  if not exists (select 1 from public.intune_scheduled_sync_targets() target
                 where target.tenant_id = v_tenant) then
    raise exception 'automation test: intune target missing';
  end if;
  if (select target.actor_id from public.intune_scheduled_sync_targets() target
      where target.tenant_id = v_tenant) is distinct from v_owner
     and public.user_has_tenant_permission(v_owner, v_tenant, 'asset.integration.manage') then
    raise exception 'automation test: intune actor wrong';
  end if;
  perform public.intune_scheduled_sync_wake();

  if has_function_privilege('authenticated', 'public.shop_submit_order_direct(uuid, uuid, uuid, uuid, jsonb, text, text, date, text, text, text, uuid, text)', 'execute')
     or has_table_privilege('authenticated', 'public.inventory_automation_settings', 'select') then
    raise exception 'automation test: browser access to automation';
  end if;
  raise notice 'inventory shop automation checks ran';
end;
$$;
rollback;
SQL


# 0311: monitoring incidents – ticket links, resolver, lifecycle, SQL list/report, network context.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid := '10000000-0000-4000-8000-000000000001';
  v_switch uuid;
  v_ap uuid;
  v_other uuid;
  v_service uuid;
  v_integration uuid;
  v_incident uuid;
  v_child uuid;
  v_template public.tickets%rowtype;
  v_status uuid;
  v_ticket_text uuid := gen_random_uuid();
  v_ticket_plain uuid := gen_random_uuid();
  v_ticket_asset uuid := gen_random_uuid();
  v_device jsonb;
  v_result jsonb;
  v_prefix uuid;
  v_vlan uuid;
begin
  -- Text matching.
  if not public.monitoring_text_mentions('Problem mit srv-mon-01.corp.local seit heute.', array['srv-mon-01'])
     or not public.monitoring_text_mentions('Ping auf 10.31.0.5: keine Antwort', array['10.31.0.5'])
     or public.monitoring_text_mentions('Ping auf 10.31.0.55 klappt', array['10.31.0.5'])
     or not public.monitoring_text_mentions('Der Core   Switch Haus A ist weg', array['Core Switch Haus A'])
     or public.monitoring_text_mentions('Drucker druckt nicht', array['dr']) then
    raise exception 'incident workflow test: text matching wrong';
  end if;

  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'SW-MON-CORE', 'switch', 'active') returning id into v_switch;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'AP Mon Aula', 'access_point', 'active') returning id into v_ap;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'Firewall', 'firewall', 'active') returning id into v_other;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, hostname, ip_address, prtg_object_id, mac_address)
  values (v_switch, v_tenant, 'switch', 'sw-mon-core.corp.local', '10.31.0.2', '73101', '00:11:22:33:44:55');
  insert into public.asset_infrastructure (asset_id, tenant_id, category, hostname, ip_address, uplink_asset_id)
  values (v_ap, v_tenant, 'access_point', 'ap-mon-aula', '10.31.0.20', v_switch);
  insert into public.asset_infrastructure (asset_id, tenant_id, category, hostname, uplink_asset_id)
  values (v_other, v_tenant, 'firewall', 'fw-mon-01', v_ap);
  insert into public.services (tenant_id, name, status)
  values (v_tenant, 'Mon WLAN', 'operational') returning id into v_service;
  insert into public.asset_services (tenant_id, asset_id, service_id) values (v_tenant, v_switch, v_service);

  -- Resolver: object id, short hostname, name, ambiguity, chain.
  v_device := public.monitoring_resolve_device(v_tenant, array['999999', '73101'], null, null);
  if (v_device ->> 'assetId')::uuid is distinct from v_switch
     or not (v_device -> 'serviceIds') ? v_service::text then
    raise exception 'incident workflow test: object id not resolved: %', v_device;
  end if;
  if (public.monitoring_resolve_device(v_tenant, '{}', 'ap-mon-aula.corp.local', null) ->> 'assetId')::uuid
       is distinct from v_ap
     or (public.monitoring_resolve_device(v_tenant, '{}', '10.31.0.20', null) ->> 'assetId')::uuid is distinct from v_ap
     or (public.monitoring_resolve_device(v_tenant, '{}', null, 'ap mon aula') ->> 'assetId')::uuid is distinct from v_ap then
    raise exception 'incident workflow test: host or name not resolved';
  end if;
  update public.asset_infrastructure set prtg_object_id = '73101' where asset_id = v_ap;
  if public.monitoring_resolve_device(v_tenant, array['73101'], 'ap-mon-aula', null) is not null then
    raise exception 'incident workflow test: ambiguous object id resolved';
  end if;
  update public.asset_infrastructure set prtg_object_id = null where asset_id = v_ap;
  v_device := public.monitoring_resolve_device(v_tenant, '{}', 'fw-mon-01', null);
  if v_device -> 'uplinks' <> jsonb_build_array(v_ap, v_switch) then
    raise exception 'incident workflow test: uplink chain wrong: %', v_device -> 'uplinks';
  end if;
  if not public.monitoring_downstream_assets(v_tenant, v_switch) @> array[v_ap, v_other]
     or cardinality(public.monitoring_downstream_assets(v_tenant, v_switch)) <> 2 then
    raise exception 'incident workflow test: downstream devices wrong';
  end if;
  -- A cycle in the uplinks does not loop.
  update public.asset_infrastructure set uplink_asset_id = v_other where asset_id = v_switch;
  if cardinality(public.monitoring_uplink_chain(v_tenant, v_switch)) <> 2 then
    raise exception 'incident workflow test: cycle not handled';
  end if;
  update public.asset_infrastructure set uplink_asset_id = null where asset_id = v_switch;

  select id into v_integration from public.monitoring_integrations where tenant_id = v_tenant;
  if v_integration is null then
    insert into public.monitoring_integrations (tenant_id, token_hash, enabled)
    values (v_tenant, repeat('c', 64), true) returning id into v_integration;
  end if;

  select * into v_template from public.tickets where tenant_id = v_tenant limit 1;
  select id into v_status from public.ticket_statuses
   where tenant_id = v_tenant and not is_closed order by sort_order limit 1;
  -- A ticket from shortly before the incident is linked when it opens.
  insert into public.tickets (id, tenant_id, department_id, ticket_number, subject, description,
    status_id, priority_id, requester_id)
  values (v_ticket_text, v_tenant, v_template.department_id, 'STO-TEST-1',
    'WLAN weg', 'Seit 10 Minuten keine Verbindung über sw-mon-core.', v_status,
    v_template.priority_id, v_template.requester_id);

  insert into public.monitoring_incidents (tenant_id, number, incident_key, asset_id, device_name,
    title, severity, state, service_ids)
  values (v_tenant, public.monitoring_next_incident_number(v_tenant), 'asset:' || v_switch, v_switch,
    'SW-MON-CORE', 'SW-MON-CORE – Ping', 'down', 'active', array[v_service])
  returning id into v_incident;
  if not exists (select 1 from public.monitoring_incident_tickets
                 where incident_id = v_incident and ticket_id = v_ticket_text and source = 'text') then
    raise exception 'incident workflow test: recent ticket not linked';
  end if;
  insert into public.monitoring_incidents (tenant_id, number, incident_key, asset_id, device_name,
    title, severity, state, parent_incident_id)
  values (v_tenant, public.monitoring_next_incident_number(v_tenant), 'asset:' || v_ap, v_ap,
    'AP Mon Aula', 'AP Mon Aula – Ping', 'down', 'active', v_incident)
  returning id into v_child;

  -- New tickets: generic words do not link, the child device links to the root.
  insert into public.tickets (id, tenant_id, department_id, ticket_number, subject, description,
    status_id, priority_id, requester_id)
  values (v_ticket_plain, v_tenant, v_template.department_id, 'STO-TEST-2',
    'Firewall', 'Unsere Firewall meldet etwas.', v_status, v_template.priority_id, v_template.requester_id),
    (v_ticket_asset, v_tenant, v_template.department_id, 'STO-TEST-3',
    'Beamer', 'Beamer im Raum 3 geht nicht.', v_status, v_template.priority_id, v_template.requester_id);
  if exists (select 1 from public.monitoring_incident_tickets where ticket_id in (v_ticket_plain, v_ticket_asset)) then
    raise exception 'incident workflow test: unrelated ticket linked';
  end if;
  insert into public.ticket_assets (tenant_id, ticket_id, asset_id) values (v_tenant, v_ticket_asset, v_ap);
  if not exists (select 1 from public.monitoring_incident_tickets
                 where incident_id = v_incident and ticket_id = v_ticket_asset and source = 'asset') then
    raise exception 'incident workflow test: asset ticket not linked to the root incident';
  end if;
  -- Removed by an agent: not linked again.
  update public.monitoring_incident_tickets set removed_at = timezone('utc', now())
   where incident_id = v_incident and ticket_id = v_ticket_asset;
  perform public.monitoring_link_ticket(v_ticket_asset);
  if (select removed_at from public.monitoring_incident_tickets
      where incident_id = v_incident and ticket_id = v_ticket_asset) is null then
    raise exception 'incident workflow test: removed link restored';
  end if;
  insert into public.ticket_services (tenant_id, ticket_id, service_id) values (v_tenant, v_ticket_plain, v_service);
  if not exists (select 1 from public.monitoring_incident_tickets
                 where incident_id = v_incident and ticket_id = v_ticket_plain and source = 'service') then
    raise exception 'incident workflow test: service ticket not linked';
  end if;

  -- List, tiles, report.
  if not exists (select 1 from public.monitoring_incident_page(v_tenant, 'active', null, null, null, 50)
                 where id = v_incident)
     or exists (select 1 from public.monitoring_incident_page(v_tenant, 'active', null, null, null, 50)
                where id = v_child)
     or not exists (select 1 from public.monitoring_incident_page(v_tenant, 'all', 'mon-core', null, null, 50)
                    where id = v_incident)
     or exists (select 1 from public.monitoring_incident_page(v_tenant, 'all', 'kein%treffer', null, null, 50)) then
    raise exception 'incident workflow test: page wrong';
  end if;
  v_result := public.monitoring_incident_stats(v_tenant);
  if (v_result ->> 'active')::integer < 1 or not (v_result -> 'affectedServices') ? 'Mon WLAN' then
    raise exception 'incident workflow test: stats wrong: %', v_result;
  end if;
  v_result := public.monitoring_incident_report(v_tenant, 90);
  if (v_result ->> 'days')::integer <> 90 or (v_result ->> 'total')::integer < 1 then
    raise exception 'incident workflow test: report wrong: %', v_result;
  end if;

  -- Network context from the IP address management.
  insert into public.ipam_vlans (tenant_id, vlan_number, name) values (v_tenant, 3101, 'Mon-Netz')
  returning id into v_vlan;
  insert into public.ipam_prefixes (tenant_id, prefix, vlan_id) values (v_tenant, '10.31.0.0/24', v_vlan)
  returning id into v_prefix;
  insert into public.ipam_addresses (tenant_id, address, asset_id, prefix_id, switch_name, switch_port)
  values (v_tenant, '10.31.0.2', v_switch, v_prefix, 'sw-dist-01', 'Gi1/0/1'),
         (v_tenant, '10.31.0.20', v_ap, v_prefix, null, null);
  v_result := public.monitoring_incident_network(v_tenant, v_switch);
  if v_result -> 'addresses' -> 0 ->> 'prefix' <> '10.31.0.0/24'
     or (v_result -> 'addresses' -> 0 ->> 'vlanNumber')::integer <> 3101
     or v_result -> 'addresses' -> 0 ->> 'switchPort' <> 'Gi1/0/1'
     or v_result -> 'subnetNeighbours' -> 0 ->> 'state' <> 'down' then
    raise exception 'incident workflow test: network context wrong: %', v_result;
  end if;

  -- Lifecycle: no open sensors → resolved, not closed.
  update public.monitoring_incidents set state = 'resolved', resolved_at = timezone('utc', now())
   where id = v_child;
  update public.monitoring_incidents set last_event_at = timezone('utc', now()) - interval '10 minutes'
   where id = v_incident;
  perform public.monitoring_reconcile_incidents();
  if (select state from public.monitoring_incidents where id = v_incident) <> 'resolved'
     or (select closed_at from public.monitoring_incidents where id = v_incident) is not null then
    raise exception 'incident workflow test: reconcile closed instead of resolved';
  end if;
  v_result := public.monitoring_incident_recurrence(v_incident);
  if (v_result ->> 'sameDevice30d')::integer <> 1 then
    raise exception 'incident workflow test: recurrence wrong: %', v_result;
  end if;

  -- Privileges and realtime.
  if has_table_privilege('authenticated', 'public.monitoring_incident_tickets', 'select')
     or has_table_privilege('authenticated', 'public.problem_monitoring_incidents', 'select')
     or has_function_privilege('authenticated', 'public.monitoring_resolve_device(uuid, text[], text, text)', 'execute')
     or has_function_privilege('authenticated', 'public.monitoring_incident_network(uuid, uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.monitoring_link_ticket(uuid, uuid)', 'execute') then
    raise exception 'incident workflow test: browser roles reach service data';
  end if;
  if not exists (select 1 from pg_policies where tablename = 'monitoring_incidents'
                 and policyname = 'monitoring_incidents_select_incident_team')
     or not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
                    and tablename = 'monitoring_incidents') then
    raise exception 'incident workflow test: realtime not prepared';
  end if;
  raise notice 'monitoring incident workflow checks ran';
end;
$$;
rollback;
SQL


# 0312: Statusseite, Dienste, Wartung (Meldungen, Wartungsautomatik, Dienst-Zuordnung, Verfügbarkeit).
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_agent constant uuid := '00000000-0000-4000-8000-000000000002';
  v_service uuid;
  v_service2 uuid;
  v_service3 uuid;
  v_asset uuid;
  v_notice uuid;
  v_incident uuid;
  v_window uuid;
  v_window2 uuid;
  v_subscription uuid;
  v_channel uuid;
  v_result jsonb;
  v_row record;
begin
  update public.tenant_feature_flags set enabled = true, pilot_ends_at = null
  where tenant_id = v_tenant and feature_key = 'integrations.email';
  if not found then
    insert into public.tenant_feature_flags (tenant_id, feature_key, enabled)
    values (v_tenant, 'integrations.email', true);
  end if;
  update public.exchange_mail_channels
     set status = 'active', deleted_at = null
   where id = '1c000000-0000-4000-8000-000000000003';
  insert into public.service_status_pages (tenant_id, public_enabled)
  values (v_tenant, true)
  on conflict (tenant_id) do update set public_enabled = true;
  insert into public.service_status_subscriptions (tenant_id, email, confirmed_at)
  values (v_tenant, 'b-abo@example.ch', timezone('utc', now()))
  returning id into v_subscription;
  select channel.id into v_channel from public.service_status_mail_channel(v_tenant) channel;

  insert into public.services (tenant_id, name, active, status_public, status)
  values (v_tenant, 'B-Mail', true, true, 'operational') returning id into v_service;
  insert into public.services (tenant_id, name, active, status_public, status)
  values (v_tenant, 'B-VPN', true, true, 'degraded') returning id into v_service2;
  insert into public.services (tenant_id, name, active, status_public, status)
  values (v_tenant, 'B-Drucker', true, false, 'operational') returning id into v_service3;

  -- 1. Störungsmeldung: Verlauf, resolved_at, Mail je Update.
  insert into public.monitoring_incidents (tenant_id, number, incident_key, title)
  values (v_tenant, 'STO-B-1', 'b-key', 'Mailserver down') returning id into v_incident;
  insert into public.service_incident_notices (tenant_id, title, description, status, created_by,
    monitoring_incident_id, public_enabled)
  values (v_tenant, 'Mail gestört', 'Wir untersuchen das Problem.', 'investigating', v_agent,
    v_incident, true) returning id into v_notice;
  insert into public.service_incident_notice_services (tenant_id, notice_id, service_id)
  values (v_tenant, v_notice, v_service);
  update public.service_incident_notices
     set status = 'resolved', description = 'Behoben.', updated_by = v_agent
   where id = v_notice;
  if (select count(*) from public.service_incident_notice_updates where notice_id = v_notice) <> 2 then
    raise exception 'status b test: update history wrong';
  end if;
  if (select resolved_at from public.service_incident_notices where id = v_notice) is null then
    raise exception 'status b test: resolved_at not set';
  end if;
  update public.service_incident_notices set status = 'monitoring' where id = v_notice;
  if (select resolved_at from public.service_incident_notices where id = v_notice) is not null then
    raise exception 'status b test: resolved_at not cleared';
  end if;
  -- Unveränderte Speicherung erzeugt kein Update.
  update public.service_incident_notices set category_id = null where id = v_notice;
  if (select count(*) from public.service_incident_notice_updates where notice_id = v_notice) <> 3 then
    raise exception 'status b test: no-op created an update';
  end if;
  if v_channel is not null and (
    select count(*) from public.mail_messages
    where service_incident_update_id is not null and status_subscription_id = v_subscription
  ) <> 3 then
    raise exception 'status b test: incident mails not queued per update';
  end if;
  -- Interne Banner gehen nicht an Abonnenten.
  insert into public.service_incident_notices (tenant_id, title, description, status, created_by)
  values (v_tenant, 'Intern', 'Nur im Portal.', 'investigating', v_agent);
  if v_channel is not null and (
    select count(*) from public.mail_messages
    where service_incident_update_id is not null and status_subscription_id = v_subscription
  ) <> 3 then
    raise exception 'status b test: internal notice mailed';
  end if;
  -- RPC: Meldung mit Diensten anlegen und aktualisieren.
  v_notice := public.save_service_incident_notice(v_agent, v_tenant, null, 'VPN gestört',
    'VPN-Anmeldung schlägt fehl.', 'identified', true, array[v_service2, v_service], v_incident);
  if (select count(*) from public.service_incident_notice_services where notice_id = v_notice) <> 2
     or (select monitoring_incident_id from public.service_incident_notices where id = v_notice) is distinct from v_incident then
    raise exception 'status b test: rpc create wrong';
  end if;
  perform public.save_service_incident_notice(v_agent, v_tenant, v_notice, null,
    'VPN läuft wieder.', 'resolved', null, array[v_service2], null);
  if (select count(*) from public.service_incident_notice_services where notice_id = v_notice) <> 1
     or (select title from public.service_incident_notices where id = v_notice) <> 'VPN gestört'
     or (select count(*) from public.service_incident_notice_updates where notice_id = v_notice) <> 2 then
    raise exception 'status b test: rpc update wrong';
  end if;
  begin
    perform public.save_service_incident_notice(v_agent, v_tenant, null, 'Fremd', 'Fremder Dienst.',
      'investigating', true, array[gen_random_uuid()], null);
    raise exception 'status b test: rpc accepted unknown service';
  exception when foreign_key_violation then null;
  end;
  -- Unbekannte Monitoring-Störung wird abgelehnt.
  begin
    update public.service_incident_notices set monitoring_incident_id = gen_random_uuid() where id = v_notice;
    raise exception 'status b test: unknown monitoring incident accepted';
  exception when foreign_key_violation then null;
  end;

  -- 36. asset_services ist die Quelle, assets.service_id der erste Dienst.
  insert into public.assets (tenant_id, name, kind, service_id)
  values (v_tenant, 'B-Server', 'server', v_service) returning id into v_asset;
  if (select count(*) from public.asset_services where asset_id = v_asset and service_id = v_service) <> 1 then
    raise exception 'status b test: legacy service_id not mirrored';
  end if;
  perform public.set_asset_services(v_tenant, v_asset, array[v_service2, v_service]);
  if (select service_id from public.assets where id = v_asset) is distinct from v_service2 then
    raise exception 'status b test: primary service not synced';
  end if;
  update public.assets set service_id = v_service3 where id = v_asset;
  if (select array_agg(service_id order by position, created_at, service_id) from public.asset_services where asset_id = v_asset)
     <> array[v_service3, v_service] then
    raise exception 'status b test: legacy primary replacement wrong';
  end if;
  perform public.set_asset_services(v_tenant, v_asset, array[]::uuid[]);
  if (select service_id from public.assets where id = v_asset) is not null then
    raise exception 'status b test: cleared services left primary';
  end if;
  begin
    perform public.set_asset_services(v_tenant, v_asset, array[gen_random_uuid()]);
    raise exception 'status b test: unknown service accepted';
  exception when foreign_key_violation then null;
  end;
  perform public.set_asset_services(v_tenant, v_asset, array[v_service]);

  -- 18./45. Wartungsfenster automatisch.
  insert into public.service_status_maintenances (tenant_id, title, starts_at, ends_at, state, public_enabled)
  values (v_tenant, 'B-Wartung', timezone('utc', now()) - interval '10 minutes',
    timezone('utc', now()) + interval '1 hour', 'scheduled', true) returning id into v_window;
  insert into public.service_status_maintenance_services (tenant_id, maintenance_id, service_id)
  values (v_tenant, v_window, v_service), (v_tenant, v_window, v_service2);
  insert into public.service_status_maintenance_assets (tenant_id, maintenance_id, asset_id)
  values (v_tenant, v_window, v_asset);
  -- Zweites Fenster überlappt B-VPN und endet später.
  insert into public.service_status_maintenances (tenant_id, title, starts_at, ends_at, state, public_enabled)
  values (v_tenant, 'B-Wartung 2', timezone('utc', now()) - interval '5 minutes',
    timezone('utc', now()) + interval '3 hours', 'scheduled', false) returning id into v_window2;
  insert into public.service_status_maintenance_services (tenant_id, maintenance_id, service_id)
  values (v_tenant, v_window2, v_service2);

  v_result := public.service_status_maintenance_run();
  if (v_result ->> 'started')::integer <> 2 then
    raise exception 'status b test: windows not started: %', v_result;
  end if;
  if (select status from public.services where id = v_service) <> 'maintenance'
     or (select status from public.services where id = v_service2) <> 'maintenance'
     or (select state from public.service_status_maintenances where id = v_window) <> 'active' then
    raise exception 'status b test: services not in maintenance';
  end if;
  if (select previous_status from public.service_status_maintenance_services
      where maintenance_id = v_window and service_id = v_service2) <> 'degraded' then
    raise exception 'status b test: previous status not stored';
  end if;
  if current_setting('nextdesk.suppress_status_mail', true) = 'on' then
    raise exception 'status b test: mail suppression leaked';
  end if;
  if v_channel is not null and (
    exists (
      select 1 from public.mail_messages message
      join public.service_status_events event on event.id = message.service_status_event_id
      where event.service_id in (v_service, v_service2) and event.status = 'maintenance'
    )
    or (select count(*) from public.mail_messages where service_status_maintenance_id = v_window
          and maintenance_phase = 'start') <> 1
  ) then
    raise exception 'status b test: start mail wrong';
  end if;
  if (public.service_status_maintenance_run() ->> 'started')::integer <> 0 then
    raise exception 'status b test: window started twice';
  end if;

  -- Ende des ersten Fensters: B-Mail zurück, B-VPN bleibt (zweites Fenster).
  v_result := public.service_status_maintenance_run(timezone('utc', now()) + interval '2 hours');
  if (v_result ->> 'ended')::integer <> 1 or (v_result ->> 'logged')::integer <> 1 then
    raise exception 'status b test: end run wrong: %', v_result;
  end if;
  if (select status from public.services where id = v_service) <> 'operational'
     or (select status from public.services where id = v_service2) <> 'maintenance'
     or (select state from public.service_status_maintenances where id = v_window) <> 'completed' then
    raise exception 'status b test: restore wrong';
  end if;
  if not exists (select 1 from public.asset_maintenance_log where asset_id = v_asset and maintenance_id = v_window) then
    raise exception 'status b test: maintenance log missing';
  end if;
  if v_channel is not null and (select count(*) from public.mail_messages
      where service_status_maintenance_id = v_window and maintenance_phase = 'end') <> 1 then
    raise exception 'status b test: end mail missing';
  end if;
  perform public.service_status_maintenance_run(timezone('utc', now()) + interval '4 hours');
  if (select status from public.services where id = v_service2) <> 'degraded' then
    raise exception 'status b test: overlapping window did not restore previous status';
  end if;
  if (select count(*) from public.asset_maintenance_log where maintenance_id = v_window) <> 1 then
    raise exception 'status b test: maintenance logged twice';
  end if;
  -- Manuell geänderter Status bleibt nach dem Ende; Absage protokolliert nichts.
  insert into public.service_status_maintenances (tenant_id, title, starts_at, ends_at, state)
  values (v_tenant, 'B-Wartung 3', timezone('utc', now()) - interval '1 minute',
    timezone('utc', now()) + interval '1 hour', 'scheduled') returning id into v_window;
  insert into public.service_status_maintenance_services (tenant_id, maintenance_id, service_id)
  values (v_tenant, v_window, v_service);
  insert into public.service_status_maintenance_assets (tenant_id, maintenance_id, asset_id)
  values (v_tenant, v_window, v_asset);
  perform public.service_status_maintenance_run();
  update public.services set status = 'major_outage' where id = v_service;
  update public.service_status_maintenances set state = 'cancelled' where id = v_window;
  perform public.service_status_maintenance_run();
  if (select status from public.services where id = v_service) <> 'major_outage' then
    raise exception 'status b test: manual status overwritten';
  end if;
  if exists (select 1 from public.asset_maintenance_log where maintenance_id = v_window) then
    raise exception 'status b test: cancelled window logged';
  end if;

  -- 42. Verfügbarkeit.
  insert into public.service_status_events (tenant_id, service_id, status, changed_at)
  values (v_tenant, v_service3, 'operational', timezone('utc', now()) - interval '10 days'),
         (v_tenant, v_service3, 'major_outage', timezone('utc', now()) - interval '2 days'),
         (v_tenant, v_service3, 'operational', timezone('utc', now()) - interval '1 day');
  select * into v_row from public.service_status_availability(
    v_tenant, array[v_service3], timezone('utc', now()) - interval '30 days') availability;
  if v_row.availability_percent is null or v_row.availability_percent > 92
     or v_row.availability_percent < 88 then
    raise exception 'status b test: availability wrong: %', to_jsonb(v_row);
  end if;
  if (select count(*) from public.service_status_availability(v_tenant, array[gen_random_uuid()],
      timezone('utc', now()) - interval '30 days')) <> 0 then
    raise exception 'status b test: unknown service returned';
  end if;

  -- 16. Netzwerk-Abhängigkeiten.
  v_result := public.service_network_dependencies(v_tenant, v_service);
  if jsonb_array_length(v_result -> 'devices') <> 1
     or v_result -> 'devices' -> 0 ->> 'name' <> 'B-Server' then
    raise exception 'status b test: dependencies wrong: %', v_result;
  end if;
  raise notice 'status page services maintenance checks ran';
end;
$$;
rollback;
SQL


# 0316: mehrere Phishing-Meldungen pro Sicherheitsfall.
psql -v ON_ERROR_STOP=1 <<'SQL'
do $$
begin
  if exists (
    select 1 from pg_constraint
    where conrelid = 'public.phishing_reports'::regclass
      and contype = 'u'
      and conkey = array[(select attnum from pg_attribute where attrelid = 'public.phishing_reports'::regclass and attname = 'ticket_id')]::smallint[]
  ) then
    raise exception 'phishing reports test: ticket_id must not be unique';
  end if;
  raise notice 'phishing multiple reports checks ran';
end;
$$;
SQL

# 0315: IP-Adressen & Querschnitt (Benachrichtigungsarten, IPAM-Automatik, Gerät-IP, Gruppierung, Aufbewahrung).
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_manager constant uuid := '00000000-0000-4000-8000-000000000002';
  v_requester constant uuid := '00000000-0000-4000-8000-000000000001';
  v_net uuid;
  v_small uuid;
  v_addr uuid;
  v_gone uuid;
  v_agent uuid;
  v_asset uuid;
  v_service uuid;
  v_team uuid := gen_random_uuid();
  v_notification uuid;
  v_report uuid;
  v_result jsonb;
  v_count integer;
  v_kind text;
begin
  -- Categories: every kind of the parts A–E.
  for v_kind, v_result in
    select item.key, to_jsonb(item.value)
      from jsonb_each_text(jsonb_build_object(
        'monitoring.incident', 'incident',
        'monitoring.incident.reopened', 'incident',
        'security.case_overdue', 'security_report',
        'security.case_clicked', 'security_report',
        'security.campaign', 'security_report',
        'ticket.security_report', 'security_report',
        'shop.order.loan_due', 'shop',
        'shop.order.loan_overdue', 'shop',
        'shop.order.approval_reminder', 'shop',
        'inventory.low_stock', 'inventory_low_stock',
        'inventory.reorder', 'inventory_low_stock',
        'inventory.count_due', 'inventory_low_stock',
        'ipam.finding', 'ipam',
        'ipam.agent_offline', 'ipam',
        'ipam.reservation_expiring', 'ipam',
        'monitoring.ipam_finding', 'ipam',
        'infrastructure.due', 'infrastructure',
        'ticket.assigned', 'assigned')) as item
  loop
    if public.push_notification_category(v_kind) is distinct from (v_result #>> '{}') then
      raise exception '0315 test: % maps to % instead of %', v_kind,
        public.push_notification_category(v_kind), v_result #>> '{}';
    end if;
  end loop;
  if public.push_notification_category('ipam.unknown') is not null
     or not public.push_delivery_modes_valid('{"ipam": "summary"}'::jsonb)
     or public.push_delivery_modes_valid('{"ipam": "loud"}'::jsonb) then
    raise exception '0315 test: ipam category not accepted as expected';
  end if;
  insert into public.push_preferences (tenant_id, user_id, email_categories, category_modes)
  values (v_tenant, v_requester, array['ipam', 'incident'], '{"ipam": "off"}')
  on conflict (tenant_id, user_id) do update
    set email_categories = excluded.email_categories, category_modes = excluded.category_modes;

  if has_function_privilege('authenticated', 'public.ipam_notify(uuid, text, jsonb, uuid, uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.push_non_ticket_recipient_authorized(uuid, uuid, text)', 'execute')
     or has_function_privilege('authenticated', 'public.operational_data_prune(uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.ipam_automation_hourly()', 'execute')
     or has_table_privilege('authenticated', 'public.ipam_reservation_reminders', 'select')
     or not has_function_privilege('authenticated', 'public.ipam_ticket_mentions(uuid, text, text, integer)', 'execute')
     or has_function_privilege('anon', 'public.ticket_similarity_clusters(uuid, timestamptz, integer, integer, boolean)', 'execute')
     or not has_function_privilege('authenticated', 'public.ticket_similarity_clusters(uuid, timestamptz, integer, integer, boolean)', 'execute') then
    raise exception '0315 test: grants wrong';
  end if;

  -- IPAM switched on, the manager may manage it.
  insert into public.tenant_feature_flags (tenant_id, feature_key, enabled)
  values (v_tenant, 'ipam.management', true)
  on conflict (tenant_id, feature_key) do update set enabled = true, pilot_ends_at = null;
  insert into public.role_permissions (role_id, permission_code)
  values ('16500000-0000-4000-8000-000000000002', 'ipam.manage'),
         ('16500000-0000-4000-8000-000000000002', 'ipam.read')
  on conflict do nothing;

  -- Recipient rule without a ticket.
  if not public.push_non_ticket_recipient_authorized(v_tenant, v_manager, 'ipam.finding')
     or public.push_non_ticket_recipient_authorized(v_tenant, v_requester, 'ipam.finding')
     or public.push_non_ticket_recipient_authorized(v_tenant, v_manager, 'unknown.kind')
     or not public.push_non_ticket_recipient_authorized(v_tenant, v_requester, 'shop.order.loan_due')
     or public.push_non_ticket_recipient_authorized(v_tenant, gen_random_uuid(), 'shop.order.loan_due') then
    raise exception '0315 test: non-ticket recipient rule wrong';
  end if;
  -- The sweep no longer skips authorized notifications without a ticket.
  insert into public.ticket_notifications (tenant_id, user_id, ticket_id, kind, payload)
  values (v_tenant, v_manager, null, 'ipam.finding', '{"number": "test-sweep"}')
  returning id into v_notification;
  insert into public.push_outbox (tenant_id, user_id, notification_id)
  values (v_tenant, v_manager, v_notification) on conflict (notification_id) do nothing;
  insert into public.ticket_notifications (tenant_id, user_id, ticket_id, kind, payload)
  values (v_tenant, v_requester, null, 'ipam.finding', '{"number": "test-sweep-denied"}')
  returning id into v_notification;
  insert into public.push_outbox (tenant_id, user_id, notification_id)
  values (v_tenant, v_requester, v_notification) on conflict (notification_id) do nothing;
  perform public.push_skip_unauthorized_ticket_outbox();
  if exists (select 1 from public.push_outbox outbox
               join public.ticket_notifications notification on notification.id = outbox.notification_id
              where notification.payload ->> 'number' = 'test-sweep' and outbox.status = 'skipped')
     or not exists (select 1 from public.push_outbox outbox
               join public.ticket_notifications notification on notification.id = outbox.notification_id
              where notification.payload ->> 'number' = 'test-sweep-denied' and outbox.status = 'skipped') then
    raise exception '0315 test: sweep handled notifications without ticket wrongly';
  end if;

  -- Phishing team members always count as recipients of security notifications.
  insert into public.teams (id, tenant_id, department_id, name, active)
  values (v_team, v_tenant, '11000000-0000-4000-8000-000000000001', 'Phishing 0315', true);
  insert into public.team_memberships (team_id, user_id) values (v_team, v_manager);
  insert into public.phishing_report_settings (tenant_id, notify_team_id)
  values (v_tenant, v_team)
  on conflict (tenant_id) do update set notify_team_id = excluded.notify_team_id;
  if not public.phishing_team_member(v_tenant, v_manager)
     or public.phishing_team_member(v_tenant, v_requester) then
    raise exception '0315 test: phishing team membership wrong';
  end if;
  if not public.push_security_delivery_forced(v_tenant, v_manager, 'security.case_clicked')
     or public.push_security_delivery_forced(v_tenant, v_requester, 'security.case_clicked')
     or public.push_security_delivery_forced(v_tenant, v_manager, 'ipam.finding')
     or has_function_privilege('authenticated', 'public.push_security_delivery_forced(uuid, uuid, text)', 'execute') then
    raise exception '0315 test: forced security delivery wrong';
  end if;

  -- 25: subnet over its threshold and a full DHCP scope.
  insert into public.ipam_prefixes (tenant_id, prefix, description, utilization_warning_percent)
  values (v_tenant, '10.231.1.0/29', 'Klein', 50) returning id into v_small;
  insert into public.ipam_addresses (tenant_id, address, status)
  select v_tenant, ('10.231.1.' || n)::inet, 'active' from generate_series(1, 4) n;
  insert into public.ipam_prefixes (tenant_id, prefix, description)
  values (v_tenant, '10.231.2.0/24', 'Clients') returning id into v_net;
  insert into public.ipam_dhcp_scopes (tenant_id, server, scope_id, name, addresses_in_use, addresses_free, prefix_id)
  values (v_tenant, 'DHCP01', '10.231.2.0', 'Clients', 95, 5, v_net);
  v_result := public.ipam_utilization_findings(v_tenant);
  if (v_result ->> 'opened')::integer <> 2
     or not exists (select 1 from public.ipam_findings where tenant_id = v_tenant and kind = 'utilization'
                     and prefix_id = v_small and status = 'open' and (details ->> 'percent')::integer = 66)
     or not exists (select 1 from public.ipam_findings where tenant_id = v_tenant and kind = 'utilization'
                     and address = '10.231.2.0' and (details ->> 'dhcpPercent')::integer = 95)
     or not exists (select 1 from public.ticket_notifications where tenant_id = v_tenant
                     and user_id = v_manager and kind = 'ipam.finding' and payload ->> 'number' = '10.231.1.0/29') then
    raise exception '0315 test: utilization findings wrong: %', v_result;
  end if;
  v_result := public.ipam_utilization_findings(v_tenant);
  if (v_result ->> 'opened')::integer <> 0 or (v_result ->> 'updated')::integer <> 2 then
    raise exception '0315 test: utilization findings duplicated: %', v_result;
  end if;
  update public.ipam_dhcp_scopes set addresses_in_use = 10, addresses_free = 90 where tenant_id = v_tenant and server = 'DHCP01';
  delete from public.ipam_addresses where tenant_id = v_tenant and address in ('10.231.1.3', '10.231.1.4');
  v_result := public.ipam_utilization_findings(v_tenant);
  if (v_result ->> 'resolved')::integer <> 2
     or exists (select 1 from public.ipam_findings where tenant_id = v_tenant and kind = 'utilization' and status = 'open') then
    raise exception '0315 test: utilization findings not resolved: %', v_result;
  end if;

  -- 27: server without PRTG → finding «coverage», ignoring sticks.
  insert into public.ipam_addresses (tenant_id, address, hostname, device_type, status)
  values (v_tenant, '10.231.2.10', 'SRV-0315', 'server', 'active') returning id into v_addr;
  v_result := public.ipam_coverage_findings(v_tenant);
  if not exists (select 1 from public.ipam_findings where address_id = v_addr and kind = 'coverage' and status = 'open') then
    raise exception '0315 test: coverage finding missing: %', v_result;
  end if;
  update public.ipam_findings set status = 'ignored' where address_id = v_addr and kind = 'coverage';
  perform public.ipam_coverage_findings(v_tenant);
  if exists (select 1 from public.ipam_findings where address_id = v_addr and kind = 'coverage' and status = 'open') then
    raise exception '0315 test: ignored coverage finding reopened';
  end if;
  insert into public.ipam_addresses (tenant_id, address, hostname, device_type, status)
  values (v_tenant, '10.231.2.11', 'SW-0315', 'switch', 'active') returning id into v_gone;
  perform public.ipam_coverage_findings(v_tenant);
  update public.ipam_addresses set prtg_device_id = '9001' where id = v_gone;
  perform public.ipam_coverage_findings(v_tenant);
  if (select status from public.ipam_findings where address_id = v_gone and kind = 'coverage') <> 'resolved' then
    raise exception '0315 test: covered device not resolved';
  end if;

  -- 26: agent offline once per outage.
  insert into public.ipam_agents (tenant_id, name, token_hash, last_seen_at)
  values (v_tenant, 'Agent 0315', repeat('c', 64), timezone('utc', now()) - interval '3 hours')
  returning id into v_agent;
  v_count := public.ipam_agents_offline_check(v_tenant);
  if v_count <> 1 then
    raise exception '0315 test: offline agent not announced (%)', v_count;
  end if;
  v_count := public.ipam_agents_offline_check(v_tenant);
  if v_count <> 0
     or not exists (select 1 from public.ticket_notifications where tenant_id = v_tenant and user_id = v_manager
                     and kind = 'ipam.agent_offline' and payload ->> 'agentId' = v_agent::text) then
    raise exception '0315 test: offline agent not announced exactly once';
  end if;
  update public.ipam_agents set last_seen_at = timezone('utc', now()) where id = v_agent;
  if (select offline_notified_at from public.ipam_agents where id = v_agent) is not null then
    raise exception '0315 test: offline marker not reset';
  end if;

  -- 24: reminder before reserved_until, then release.
  update public.ipam_addresses
     set status = 'reserved', owner_user_id = v_manager,
         reserved_until = (timezone('Europe/Zurich', now()))::date + 2
   where id = v_addr;
  update public.ipam_addresses
     set status = 'reserved', reserved_until = (timezone('Europe/Zurich', now()))::date - 1
   where id = v_gone;
  v_result := public.ipam_reservations_due(v_tenant);
  if (v_result ->> 'reminded')::integer <> 1 or (v_result ->> 'released')::integer <> 1
     or not exists (select 1 from public.ticket_notifications where tenant_id = v_tenant and user_id = v_manager
                     and kind = 'ipam.reservation_expiring' and payload ->> 'address' = '10.231.2.10')
     or (select status from public.ipam_addresses where id = v_gone) <> 'deprecated'
     or not exists (select 1 from public.ipam_address_events where address_id = v_gone and kind = 'released'
                     and details ->> 'reason' = 'reservation_expired')
     or not exists (select 1 from public.ipam_change_log where object_id = v_gone and source = 'system') then
    raise exception '0315 test: reservations wrong: %', v_result;
  end if;
  v_result := public.ipam_reservations_due(v_tenant);
  if (v_result ->> 'reminded')::integer <> 0 then
    raise exception '0315 test: reservation reminded twice';
  end if;
  perform public.ipam_automation_hourly();
  perform public.ipam_automation_daily();

  -- 40: foreign keys.
  insert into public.services (tenant_id, name) values (v_tenant, 'Dienst 0315') returning id into v_service;
  update public.ipam_addresses set service_id = v_service where id = v_addr;
  begin
    update public.ipam_addresses set service_id = gen_random_uuid() where id = v_addr;
    raise exception '0315 test: unknown service accepted';
  exception when foreign_key_violation then null;
  end;
  begin
    update public.ipam_findings set ticket_id = gen_random_uuid() where address_id = v_addr;
    raise exception '0315 test: unknown ticket accepted';
  exception when foreign_key_violation then null;
  end;

  -- 37: device IP validated and synchronized.
  insert into public.assets (tenant_id, name, kind) values (v_tenant, 'SRV-IP-0315', 'server') returning id into v_asset;
  begin
    insert into public.asset_infrastructure (asset_id, tenant_id, category, ip_address)
    values (v_asset, v_tenant, 'server', 'kein-ip');
    raise exception '0315 test: invalid device IP accepted';
  exception when invalid_parameter_value then null;
  end;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, hostname, ip_address)
  values (v_asset, v_tenant, 'server', 'SRV-IP-0315', ' 10.231.2.40/24 ');
  if (select ip_inet from public.asset_infrastructure where asset_id = v_asset) <> '10.231.2.40'::inet
     or not exists (select 1 from public.ipam_addresses where tenant_id = v_tenant
                     and address = '10.231.2.40' and asset_id = v_asset and hostname = 'SRV-IP-0315') then
    raise exception '0315 test: device IP not documented in IPAM';
  end if;
  insert into public.assets (tenant_id, name, kind) values (v_tenant, 'SW-IP-0315', 'switch') returning id into v_asset;
  insert into public.asset_infrastructure (asset_id, tenant_id, category) values (v_asset, v_tenant, 'switch');
  update public.ipam_addresses set asset_id = v_asset where id = v_addr;
  if (select ip_address from public.asset_infrastructure where asset_id = v_asset) <> '10.231.2.10' then
    raise exception '0315 test: address link did not fill the device IP';
  end if;

  -- 33: ticket search by IP (trigram index, caller's rights).
  select id into v_notification from public.tickets
   where tenant_id = v_tenant and deleted_at is null order by created_at limit 1;
  update public.tickets set subject = 'Drucker 10.231.2.99 offline' where id = v_notification;
  if not exists (select 1 from public.ipam_ticket_mentions(v_tenant, '10.231.2.99', null, 10)
                  where id = v_notification and matched = 'ip')
     or exists (select 1 from public.ipam_ticket_mentions(v_tenant, '%', 'x', 10)) then
    raise exception '0315 test: ticket mentions wrong';
  end if;
  if not exists (select 1 from pg_indexes where indexname = 'tickets_description_trgm_idx') then
    raise notice '0315 test: pg_trgm not available, trigram index skipped';
  end if;

  -- 41: retention.
  if (select monitoring_retention_months from public.tenant_data_retention_policies where tenant_id = v_tenant) <> 24
     or (select phishing_retention_months from public.tenant_data_retention_policies where tenant_id = v_tenant) <> 12 then
    raise exception '0315 test: retention defaults wrong';
  end if;
  insert into public.ipam_change_log (tenant_id, at, source, object_type, object_id, action)
  values (v_tenant, timezone('utc', now()) - interval '30 months', 'user', 'address', v_addr, 'update');
  insert into public.phishing_reports (tenant_id, reporter_email, channel, source, risk_score, risk_level,
                                       fingerprint, analysis, original_from, created_at)
  values (v_tenant, 'person@example.test', 'email', 'eml', 10, 'low', repeat('d', 64),
          '{"headers": {"to": "person@example.test"}, "score": 10}', 'boese@example.test',
          timezone('utc', now()) - interval '13 months')
  returning id into v_report;
  update public.tenant_data_retention_policies set legal_hold = true where tenant_id = v_tenant;
  perform public.operational_data_prune(v_tenant);
  if not exists (select 1 from public.ipam_change_log where tenant_id = v_tenant and at < timezone('utc', now()) - interval '29 months') then
    raise exception '0315 test: prune ignored the legal hold';
  end if;
  update public.tenant_data_retention_policies set legal_hold = false where tenant_id = v_tenant;
  v_result := public.operational_data_prune(v_tenant);
  if exists (select 1 from public.ipam_change_log where tenant_id = v_tenant and at < timezone('utc', now()) - interval '29 months')
     or (select reporter_email from public.phishing_reports where id = v_report) is not null
     or (select analysis ? 'headers' from public.phishing_reports where id = v_report)
     or (select original_from from public.phishing_reports where id = v_report) <> 'boese@example.test' then
    raise exception '0315 test: prune wrong: %', v_result;
  end if;

  raise notice 'ipam automation and notification checks ran';
end;
$$;
rollback;
SQL

# 0324: SLA pause for waiting statuses.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_department constant uuid := '11000000-0000-4000-8000-000000000001';
  v_priority constant uuid := '14000000-0000-4000-8000-000000000001';
  v_requester constant uuid := '00000000-0000-4000-8000-000000000001';
  v_hours constant jsonb := '{"mode":"business","weekdays":[1,2,3,4,5],"start":"08:00","end":"17:00"}';
  v_now timestamptz := timezone('utc', now());
  v_profile uuid;
  v_open uuid;
  v_wait_a uuid;
  v_wait_b uuid;
  v_closed uuid;
  v_t1 uuid;
  v_t2 uuid;
  v_t3 uuid;
  v_t4 uuid;
  v_t5 uuid;
  v_minutes numeric;
  v_row public.tickets;
  v_priority_key text;
begin
  -- Defaults: waiting statuses pause, others do not; new tenants get it too.
  if exists (select 1 from public.ticket_statuses
              where key in ('waiting', 'waiting_customer', 'waiting_vendor')
                and not is_closed and not pauses_sla)
     or exists (select 1 from public.ticket_statuses
                 where key not in ('waiting', 'waiting_customer', 'waiting_vendor') and pauses_sla) then
    raise exception '0324 test: default pauses_sla flags wrong';
  end if;
  if position('pauses_sla' in pg_get_functiondef('public.initialize_tenant_ticket_reference_data()'::regprocedure)) = 0 then
    raise exception '0324 test: tenant defaults do not seed pauses_sla';
  end if;

  -- Service-time arithmetic (Mon 2026-11-09 16:00 -> Tue 09:00 Zurich = 2 h;
  -- Fri 16:00 -> Mon 09:00 = 2 h; weekend = 0; calendar mode = elapsed).
  if public.sla_service_minutes_between('2026-11-09 16:00 Europe/Zurich', '2026-11-10 09:00 Europe/Zurich', v_hours, 'Europe/Zurich') <> 120
     or public.sla_service_minutes_between('2026-11-13 16:00 Europe/Zurich', '2026-11-16 09:00 Europe/Zurich', v_hours, 'Europe/Zurich') <> 120
     or public.sla_service_minutes_between('2026-11-14 10:00 Europe/Zurich', '2026-11-15 10:00 Europe/Zurich', v_hours, 'Europe/Zurich') <> 0
     or public.sla_service_minutes_between('2026-11-14 10:00Z', '2026-11-14 12:30Z', '{"mode":"always"}', 'UTC') <> 150 then
    raise exception '0324 test: sla_service_minutes_between wrong';
  end if;
  if public.sla_extend_due_by_pause('2026-11-10 16:00 Europe/Zurich', '2026-11-09 16:00 Europe/Zurich',
       '2026-11-10 09:00 Europe/Zurich', 120, v_hours, 'Europe/Zurich') <> '2026-11-11 09:00 Europe/Zurich'::timestamptz
     or public.sla_extend_due_by_pause('2026-11-10 17:00 Europe/Zurich', '2026-11-14 10:00 Europe/Zurich',
       '2026-11-15 10:00 Europe/Zurich', 0, v_hours, 'Europe/Zurich') <> '2026-11-10 17:00 Europe/Zurich'::timestamptz then
    raise exception '0324 test: sla_extend_due_by_pause wrong';
  end if;

  update public.tenant_feature_flags set enabled = true, pilot_ends_at = null
   where tenant_id = v_tenant and feature_key = 'automation.sla';

  insert into public.ticket_statuses (tenant_id, key, label, is_closed, sort_order, pauses_sla) values
    (v_tenant, 'sla_t_open', 'SLA-Test offen', false, 901, false),
    (v_tenant, 'sla_t_wait_a', 'SLA-Test wartet A', false, 902, true),
    (v_tenant, 'sla_t_wait_b', 'SLA-Test wartet B', false, 903, true),
    (v_tenant, 'sla_t_closed', 'SLA-Test zu', true, 904, true);
  select id into v_open from public.ticket_statuses where tenant_id = v_tenant and key = 'sla_t_open';
  select id into v_wait_a from public.ticket_statuses where tenant_id = v_tenant and key = 'sla_t_wait_a';
  select id into v_wait_b from public.ticket_statuses where tenant_id = v_tenant and key = 'sla_t_wait_b';
  select id into v_closed from public.ticket_statuses where tenant_id = v_tenant and key = 'sla_t_closed';

  -- Tenant-wide business-hours profile with a rule for the fixture priority:
  -- the newest tenant-wide profile is chosen on insert.
  select key into v_priority_key from public.ticket_priorities where id = v_priority;
  insert into public.ticket_sla_profiles (tenant_id, name, timezone, service_hours, active, updated_at)
  values (v_tenant, 'SLA-Pause-Test', 'Europe/Zurich', v_hours, true, v_now + interval '1 day')
  returning id into v_profile;
  insert into public.ticket_sla_rules (sla_profile_id, priority_key, response_minutes, resolution_minutes)
  values (v_profile, v_priority_key, 120, 2400);

  -- Created directly in a pausing status: paused from creation.
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
  values (v_tenant, v_department, 'SLA-PAUSE-0001', 'Pause', 'Direkt wartend', v_wait_a, v_priority, v_requester)
  returning * into v_row;
  if v_row.resolution_due_at is null or v_row.sla_paused_at is distinct from v_row.created_at
     or not exists (select 1 from public.ticket_sla_events where ticket_id = v_row.id and event_type = 'paused')
     or not exists (select 1 from public.ticket_events where ticket_id = v_row.id and event_type = 'ticket.sla.paused') then
    raise exception '0324 test: insert into waiting status did not pause (%)', v_row;
  end if;
  if not exists (select 1 from public.ticket_sla_events where ticket_id = v_row.id and event_type = 'started'
                   and metadata #>> '{profile,id}' = v_profile::text) then
    raise exception '0324 test: test SLA profile not chosen';
  end if;

  -- T1: open -> wait A (pause started three days ago) -> wait B -> open.
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
  values (v_tenant, v_department, 'SLA-PAUSE-0002', 'Pause', 'Lauf', v_open, v_priority, v_requester)
  returning id into v_t1;
  if (select sla_paused_at from public.tickets where id = v_t1) is not null then
    raise exception '0324 test: open ticket paused';
  end if;
  update public.tickets set status_id = v_wait_a, sla_paused_at = v_now - interval '3 days' where id = v_t1;
  -- Due dates that passed during the pause (not breached: after pause start).
  update public.tickets set response_due_at = v_now - interval '2 days',
                            resolution_due_at = v_now - interval '1 day'
   where id = v_t1;
  if (select sla_paused_at from public.tickets where id = v_t1) <> v_now - interval '3 days' then
    raise exception '0324 test: pause start not kept';
  end if;
  if exists (select 1 from public.list_pending_sla_breaches('response', 100) where id = v_t1)
     or exists (select 1 from public.list_pending_sla_breaches('resolution', 100) where id = v_t1)
     or public.apply_sla_breach(v_t1, 'resolution_breached', gen_random_uuid()) then
    raise exception '0324 test: paused ticket listed or breached';
  end if;
  select * into v_row from public.tickets where id = v_t1;
  if public.ticket_time_condition_holds('{"kind":"sla_due","minutes":600000}', v_row, 'sla_t_wait_a') then
    raise exception '0324 test: sla_due time rule holds while paused';
  end if;
  update public.tickets set resolution_due_at = v_now + interval '30 minutes' where id = v_t1;
  perform public.supervisor_send_ticket_alerts();
  if exists (select 1 from public.supervisor_ticket_alerts where ticket_id = v_t1) then
    raise exception '0324 test: supervisor alert for paused ticket';
  end if;
  update public.tickets set resolution_due_at = v_now - interval '1 day' where id = v_t1;

  update public.tickets set status_id = v_wait_b where id = v_t1;
  if (select sla_paused_at from public.tickets where id = v_t1) <> v_now - interval '3 days'
     or (select count(*) from public.ticket_sla_events where ticket_id = v_t1 and event_type = 'paused') <> 1 then
    raise exception '0324 test: waiting -> waiting did not keep the pause';
  end if;

  v_minutes := public.sla_service_minutes_between(v_now - interval '3 days', v_now, v_hours, 'Europe/Zurich');
  update public.tickets set status_id = v_open where id = v_t1;
  select * into v_row from public.tickets where id = v_t1;
  if v_row.sla_paused_at is not null
     or v_minutes <= 0
     or v_row.response_due_at <> public.sla_add_service_minutes(v_now - interval '2 days', round(v_minutes)::integer, v_hours, 'Europe/Zurich')
     or v_row.resolution_due_at <> public.sla_add_service_minutes(v_now - interval '1 day', round(v_minutes)::integer, v_hours, 'Europe/Zurich')
     or v_row.sla_paused_service_minutes <> round(v_minutes, 2) then
    raise exception '0324 test: resume did not extend by service minutes (%, %)', v_minutes, v_row;
  end if;
  if not exists (select 1 from public.ticket_sla_events where ticket_id = v_t1 and event_type = 'resumed'
                   and metadata ->> 'reason' = 'status' and (metadata ->> 'pause')::boolean)
     or not exists (select 1 from public.ticket_events where ticket_id = v_t1 and event_type = 'ticket.sla.resumed') then
    raise exception '0324 test: resume not logged';
  end if;
  -- Running again: the extended due date is in the breach list once due.
  update public.tickets set resolution_due_at = v_now - interval '1 minute' where id = v_t1;
  if not exists (select 1 from public.list_pending_sla_breaches('resolution', 100) where id = v_t1) then
    raise exception '0324 test: resumed ticket missing from breach list';
  end if;

  -- T2: already breached targets stay as they are.
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
  values (v_tenant, v_department, 'SLA-PAUSE-0003', 'Pause', 'Verletzt', v_open, v_priority, v_requester)
  returning id into v_t2;
  update public.tickets set response_due_at = v_now - interval '5 days',
                            resolution_due_at = v_now - interval '1 day'
   where id = v_t2;
  insert into public.ticket_sla_events (ticket_id, event_type, occurred_at, metadata)
  values (v_t2, 'resolution_breached', v_now - interval '1 day', '{}');
  update public.tickets set status_id = v_wait_a, sla_paused_at = v_now - interval '3 days' where id = v_t2;
  update public.tickets set status_id = v_open where id = v_t2;
  select * into v_row from public.tickets where id = v_t2;
  if v_row.response_due_at <> v_now - interval '5 days'
     or v_row.resolution_due_at <> v_now - interval '1 day' or v_row.sla_paused_at is not null then
    raise exception '0324 test: breached SLA was moved';
  end if;

  -- T3: answered response stays; closing while paused ends the pause.
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
  values (v_tenant, v_department, 'SLA-PAUSE-0004', 'Pause', 'Beantwortet', v_open, v_priority, v_requester)
  returning id into v_t3;
  update public.tickets set first_responded_at = v_now - interval '4 days',
                            response_due_at = v_now - interval '2 days',
                            resolution_due_at = v_now + interval '1 day'
   where id = v_t3;
  update public.tickets set status_id = v_wait_a, sla_paused_at = v_now - interval '3 days' where id = v_t3;
  update public.tickets set status_id = v_closed where id = v_t3;
  select * into v_row from public.tickets where id = v_t3;
  if v_row.sla_paused_at is not null
     or v_row.response_due_at <> v_now - interval '2 days'
     or v_row.resolution_due_at <= v_now + interval '1 day'
     or not exists (select 1 from public.ticket_sla_events where ticket_id = v_t3 and event_type = 'resumed'
                     and metadata ->> 'reason' = 'closed') then
    raise exception '0324 test: closing while paused wrong (%)', v_row;
  end if;
  -- Reopening into a pausing status pauses again.
  update public.tickets set status_id = v_wait_b where id = v_t3;
  if (select sla_paused_at from public.tickets where id = v_t3) is null then
    raise exception '0324 test: reopen into waiting did not pause';
  end if;

  -- Status flag switched off/on: open tickets in it resume/pause.
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
  values (v_tenant, v_department, 'SLA-PAUSE-0005', 'Pause', 'Schalter', v_wait_a, v_priority, v_requester)
  returning id into v_t4;
  update public.ticket_statuses set pauses_sla = false where id = v_wait_a;
  if (select sla_paused_at from public.tickets where id = v_t4) is not null
     or not exists (select 1 from public.ticket_sla_events where ticket_id = v_t4 and event_type = 'resumed'
                     and metadata ->> 'reason' = 'setting') then
    raise exception '0324 test: switching the flag off did not resume';
  end if;
  update public.ticket_statuses set pauses_sla = true where id = v_wait_a;
  if (select sla_paused_at from public.tickets where id = v_t4) is null then
    raise exception '0324 test: switching the flag on did not pause';
  end if;

  -- A ticket without SLA due dates is never paused.
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
  values (v_tenant, v_department, 'SLA-PAUSE-0006', 'Pause', 'Ohne SLA', v_open, v_priority, v_requester)
  returning id into v_t5;
  update public.tickets set response_due_at = null, resolution_due_at = null where id = v_t5;
  update public.tickets set status_id = v_wait_a where id = v_t5;
  if (select sla_paused_at from public.tickets where id = v_t5) is not null then
    raise exception '0324 test: ticket without SLA paused';
  end if;

  raise notice 'sla pause checks ran';
end;
$$;
rollback;
SQL

# 0328: SLA pause in list filters, drilldown and first response.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_department constant uuid := '11000000-0000-4000-8000-000000000001';
  v_priority constant uuid := '14000000-0000-4000-8000-000000000001';
  v_requester constant uuid := '00000000-0000-4000-8000-000000000001';
  v_now timestamptz := timezone('utc', now());
  v_open uuid;
  v_wait uuid;
  v_profile uuid;
  v_priority_key text;
  v_id uuid;
  v_due timestamptz;
  v_spec record;
begin
  -- Breach rule with pause: an open paused ticket is never breached; resolved
  -- or closed tickets are judged against their stored due date.
  if public.ticket_resolution_sla_breached(v_now - interval '1 hour', null, null, v_now - interval '2 hours')
     or public.ticket_resolution_sla_breached(v_now - interval '3 hours', null, null, v_now - interval '2 hours')
     or not public.ticket_resolution_sla_breached(v_now - interval '1 hour', null, null, null)
     or public.ticket_resolution_sla_breached(v_now + interval '1 hour', null, null, null)
     or not public.ticket_resolution_sla_breached('2026-01-01T10:00:00Z', '2026-01-01T11:00:00Z', null, null)
     or public.ticket_resolution_sla_breached('2026-01-01T10:00:00Z', '2026-01-01T09:00:00Z', null, null)
     or public.ticket_resolution_sla_breached(null, null, null, null) then
    raise exception '0325 test: wrong pause-aware SLA breach rule';
  end if;
  if position('sla_paused_at' in pg_get_functiondef(
       'public.list_authorized_ticket_list_page_by_level(uuid, uuid[], uuid[], uuid[], uuid, boolean, text, text, integer, integer, text, text, text[], text[], text[], text[], text[], text, text[], uuid[], uuid[], smallint)'::regprocedure)) = 0 then
    raise exception '0325 test: list by level not pause-aware';
  end if;

  insert into public.ticket_statuses (tenant_id, key, label, is_closed, sort_order, pauses_sla) values
    (v_tenant, 'sla_0325_open', 'SLA-0325 offen', false, 911, false),
    (v_tenant, 'sla_0325_wait', 'SLA-0325 wartet', false, 912, true);
  select id into v_open from public.ticket_statuses where tenant_id = v_tenant and key = 'sla_0325_open';
  select id into v_wait from public.ticket_statuses where tenant_id = v_tenant and key = 'sla_0325_wait';

  -- Calendar-time profile, chosen as newest tenant-wide profile.
  select key into v_priority_key from public.ticket_priorities where id = v_priority;
  insert into public.ticket_sla_profiles (tenant_id, name, timezone, service_hours, active, updated_at)
  values (v_tenant, 'SLA-0325', 'UTC', '{"mode":"always"}', true, v_now + interval '2 days')
  returning id into v_profile;
  insert into public.ticket_sla_rules (sla_profile_id, priority_key, response_minutes, resolution_minutes)
  values (v_profile, v_priority_key, 120, 2400);

  -- List fixtures: key, resolution due offset, paused since (null = running).
  for v_spec in
    select * from (values
      ('kritisch', interval '30 minutes', null::interval),
      ('warnung', interval '2 hours', null),
      ('ok', interval '10 hours', null),
      ('overdue', interval '-1 hour', null),
      ('paused_frozen', interval '-1 hour', interval '2 hours'),
      ('paused_later', interval '10 hours', interval '1 hour')
    ) as spec(key, due, paused)
  loop
    insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
    values (v_tenant, v_department, 'SLA-0325-' || v_spec.key, 'SLA 0325', v_spec.key, v_open, v_priority, v_requester)
    returning id into v_id;
    update public.tickets set resolution_due_at = v_now + v_spec.due where id = v_id;
    if v_spec.paused is not null then
      update public.tickets set status_id = v_wait, sla_paused_at = v_now - v_spec.paused where id = v_id;
      if (select sla_paused_at from public.tickets where id = v_id) is null then
        raise exception '0325 test: fixture % not paused', v_spec.key;
      end if;
    end if;
  end loop;

  -- First response during a running pause: response target moves by the
  -- paused time up to the reply (calendar profile: elapsed time).
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
  values (v_tenant, v_department, 'SLA-0325-R1', 'SLA 0325', 'Antwort', v_open, v_priority, v_requester)
  returning id into v_id;
  update public.tickets set response_due_at = v_now + interval '1 hour' where id = v_id;
  update public.tickets set status_id = v_wait, sla_paused_at = v_now - interval '3 hours' where id = v_id;
  update public.tickets set first_responded_at = v_now - interval '1 hour' where id = v_id;
  select response_due_at into v_due from public.tickets where id = v_id;
  if v_due <> v_now + interval '3 hours' then
    raise exception '0325 test: response during pause not extended (%)', v_due;
  end if;
  -- Resuming afterwards does not move the answered target again.
  update public.tickets set status_id = v_open where id = v_id;
  if (select response_due_at from public.tickets where id = v_id) <> v_now + interval '3 hours'
     or (select sla_paused_at from public.tickets where id = v_id) is not null then
    raise exception '0325 test: answered response target moved at resume';
  end if;

  -- Reply and resume in one update.
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
  values (v_tenant, v_department, 'SLA-0325-R2', 'SLA 0325', 'Antwort', v_open, v_priority, v_requester)
  returning id into v_id;
  update public.tickets set response_due_at = v_now + interval '1 hour' where id = v_id;
  update public.tickets set status_id = v_wait, sla_paused_at = v_now - interval '2 hours' where id = v_id;
  update public.tickets set status_id = v_open, first_responded_at = v_now where id = v_id;
  select response_due_at into v_due from public.tickets where id = v_id;
  if v_due < v_now + interval '3 hours' - interval '1 second'
     or v_due > v_now + interval '3 hours' + interval '1 second' then
    raise exception '0325 test: reply with resume not extended (%)', v_due;
  end if;

  -- Response target already missed before the pause stays.
  insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
  values (v_tenant, v_department, 'SLA-0325-R3', 'SLA 0325', 'Antwort', v_open, v_priority, v_requester)
  returning id into v_id;
  update public.tickets set response_due_at = v_now - interval '4 hours' where id = v_id;
  update public.tickets set status_id = v_wait, sla_paused_at = v_now - interval '2 hours' where id = v_id;
  update public.tickets set first_responded_at = v_now where id = v_id;
  if (select response_due_at from public.tickets where id = v_id) <> v_now - interval '4 hours' then
    raise exception '0325 test: response target breached before the pause moved';
  end if;
end;
$$;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_keys text[];
  v_term text;
  v_expected text[];
begin
  foreach v_term in array array['kritisch', 'warnung', 'ok', 'pausiert'] loop
    v_expected := case v_term
      when 'kritisch' then array['SLA-0325-kritisch', 'SLA-0325-overdue']
      when 'warnung' then array['SLA-0325-warnung']
      when 'ok' then array['SLA-0325-ok']
      else array['SLA-0325-paused_frozen', 'SLA-0325-paused_later']
    end;
    select coalesce(array_agg(page.ticket_number order by page.ticket_number), '{}') into v_keys
      from public.list_authorized_ticket_list_page_v2(
        v_tenant, p_limit => 100,
        p_search_ticket_numbers => array['SLA-0325-'],
        p_search_risks => array[v_term]) page
     where page.ticket_number not like 'SLA-0325-R%';
    if v_keys is distinct from v_expected then
      raise exception '0325 test: v2 sla:% returned %', v_term, v_keys;
    end if;
    select coalesce(array_agg(page.ticket_number order by page.ticket_number), '{}') into v_keys
      from public.list_authorized_ticket_list_page(
        v_tenant, p_limit => 100,
        p_search_ticket_numbers => array['SLA-0325-'],
        p_search_risks => array[v_term]) page
     where page.ticket_number not like 'SLA-0325-R%';
    if v_keys is distinct from v_expected then
      raise exception '0325 test: list sla:% returned %', v_term, v_keys;
    end if;
  end loop;
  perform public.list_authorized_ticket_list_page_by_level(
    v_tenant, p_limit => 10, p_search_risks => array['pausiert'], p_support_level => 1::smallint);

  -- Report drilldown «SLA überschritten»: paused tickets are not breached.
  select coalesce(array_agg(page.ticket_number order by page.ticket_number), '{}') into v_keys
    from public.list_authorized_ticket_list_page_v2(
      v_tenant, p_limit => 100,
      p_search_ticket_numbers => array['SLA-0325-'],
      p_sla_breached => true) page
   where page.ticket_number not like 'SLA-0325-R%';
  if v_keys is distinct from array['SLA-0325-overdue'] then
    raise exception '0325 test: drilldown breached returned %', v_keys;
  end if;
  raise notice 'sla pause consumers checks ran';
end;
$$;
rollback;
SQL

# 0347: IPAM Verlauf – Aufschlüsselung statisch / DHCP-Pool / gesamt.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_net uuid;
  v_vrf uuid;
  v_vrf_net uuid;
  v_v6 uuid;
  v_scope uuid;
  v_row record;
begin
  insert into public.ipam_prefixes (tenant_id, prefix, dhcp_start, dhcp_end)
  values (v_tenant, '10.247.0.0/24', '10.247.0.100', '10.247.0.149') returning id into v_net;
  insert into public.ipam_addresses (tenant_id, address, status) values
    (v_tenant, '10.247.0.10', 'active'),
    (v_tenant, '10.247.0.11', 'reserved'),
    (v_tenant, '10.247.0.12', 'deprecated'),
    (v_tenant, '10.247.0.120', 'dhcp');
  insert into public.ipam_dhcp_scopes (tenant_id, server, scope_id, start_range, end_range)
  values (v_tenant, 'dhcp-0347', '10.247.0.0', '10.247.0.100', '10.247.0.149') returning id into v_scope;
  insert into public.ipam_dhcp_leases (tenant_id, scope_ref, server, address, expires_at, reservation) values
    (v_tenant, v_scope, 'dhcp-0347', '10.247.0.120', now() + interval '1 day', false),
    (v_tenant, v_scope, 'dhcp-0347', '10.247.0.121', now() + interval '1 day', false),
    (v_tenant, v_scope, 'dhcp-0347', '10.247.0.122', now() - interval '1 day', false),
    (v_tenant, v_scope, 'dhcp-0347', '10.247.0.123', now() - interval '1 day', true),
    (v_tenant, v_scope, 'dhcp-0347', '10.247.0.200', now() + interval '1 day', false);

  select * into v_row from public.ipam_prefix_utilization_breakdown(v_tenant, v_net);
  if v_row.used <> 3 or v_row.dhcp_size <> 50 or v_row.capacity <> 254
     or v_row.static_used <> 2 or v_row.static_total <> 204
     or v_row.pool_used <> 3 or v_row.pool_size <> 50 or v_row.occupied_total <> 5 then
    raise exception '0347 test: breakdown wrong: %', row_to_json(v_row);
  end if;
  -- Since 0348 ipam_prefix_usage uses the same counting (occupied, pool not added).
  if (select used from public.ipam_prefix_usage(v_tenant) where prefix_id = v_net) <> 5
     or (select dhcp_size from public.ipam_prefix_usage(v_tenant) where prefix_id = v_net) <> 0 then
    raise exception '0347 test: usage not on the single counting';
  end if;

  -- Leases do not count in another VRF.
  insert into public.ipam_vrfs (tenant_id, name) values (v_tenant, 'VRF-0347') returning id into v_vrf;
  insert into public.ipam_prefixes (tenant_id, vrf_id, prefix, dhcp_start, dhcp_end)
  values (v_tenant, v_vrf, '10.247.0.0/24', '10.247.0.100', '10.247.0.109') returning id into v_vrf_net;
  if (select pool_used from public.ipam_prefix_utilization_breakdown(v_tenant, v_vrf_net)) <> 0
     or (select pool_size from public.ipam_prefix_utilization_breakdown(v_tenant, v_vrf_net)) <> 10 then
    raise exception '0347 test: VRF prefix counted global leases';
  end if;

  -- IPv6: no pool, everything static.
  insert into public.ipam_prefixes (tenant_id, prefix, dhcp_start, dhcp_end)
  values (v_tenant, '2001:db8:347::/120', '2001:db8:347::10', '2001:db8:347::1f') returning id into v_v6;
  insert into public.ipam_addresses (tenant_id, address) values (v_tenant, '2001:db8:347::11');
  select * into v_row from public.ipam_prefix_utilization_breakdown(v_tenant, v_v6);
  if v_row.pool_size <> 0 or v_row.pool_used <> 0 or v_row.static_used <> 1
     or v_row.static_total <> 256 or v_row.occupied_total <> 1 then
    raise exception '0347 test: IPv6 breakdown wrong: %', row_to_json(v_row);
  end if;

  if public.ipam_record_utilization() < 1 then
    raise exception '0347 test: nothing recorded';
  end if;
  select * into v_row from public.ipam_utilization_daily
   where prefix_id = v_net and day = (timezone('Europe/Zurich', now()))::date;
  if v_row.used <> 3 or v_row.dhcp_used <> 50 or v_row.total <> 254
     or v_row.static_used <> 2 or v_row.static_total <> 204 or v_row.pool_used <> 3
     or v_row.pool_size <> 50 or v_row.occupied_total <> 5 then
    raise exception '0347 test: daily row wrong: %', row_to_json(v_row);
  end if;
  -- Second run updates the same row.
  insert into public.ipam_addresses (tenant_id, address) values (v_tenant, '10.247.0.130');
  perform public.ipam_record_utilization();
  if (select pool_used from public.ipam_utilization_daily
       where prefix_id = v_net and day = (timezone('Europe/Zurich', now()))::date) <> 4 then
    raise exception '0347 test: daily row not updated';
  end if;
  if has_function_privilege('authenticated', 'public.ipam_prefix_utilization_breakdown(uuid, uuid)', 'execute') then
    raise exception '0347 test: breakdown executable by authenticated';
  end if;
  raise notice 'ipam utilization breakdown checks ran';
end;
$$;
rollback;
SQL


# 0348: IPAM – eine Zählung (belegt = statisch + Pool belegt, Pool nie voll).
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant constant uuid := '10000000-0000-4000-8000-000000000001';
  v_net uuid;
  v_plain uuid;
  v_row record;
  v_result jsonb;
  v_lookup jsonb;
begin
  -- Customer case: /24, pool .101–.239 (139), 59 addresses outside the pool.
  insert into public.ipam_prefixes (tenant_id, prefix, dhcp_start, dhcp_end, utilization_warning_percent)
  values (v_tenant, '10.248.66.0/24', '10.248.66.101', '10.248.66.239', 70) returning id into v_net;
  insert into public.ipam_addresses (tenant_id, address, status)
  select v_tenant, ('10.248.66.' || n)::inet, 'active' from generate_series(1, 59) n;

  select * into v_row from public.ipam_prefix_usage(v_tenant) where prefix_id = v_net;
  if v_row.used <> 59 or v_row.dhcp_size <> 0 or v_row.capacity <> 254 then
    raise exception '0348 test: usage wrong (pool counted?): %', row_to_json(v_row);
  end if;
  select * into v_row from public.ipam_prefix_utilization_breakdown(v_tenant, v_net);
  if v_row.occupied_total <> 59 or v_row.pool_used <> 0 or v_row.pool_size <> 139 then
    raise exception '0348 test: breakdown wrong: %', row_to_json(v_row);
  end if;

  -- An address inside the pool is counted once (not address + pool).
  insert into public.ipam_addresses (tenant_id, address, status) values (v_tenant, '10.248.66.150', 'dhcp');
  if (select used from public.ipam_prefix_usage(v_tenant) where prefix_id = v_net) <> 60 then
    raise exception '0348 test: pool address double counted';
  end if;

  -- Utilization findings (0315) follow: 60/254 = 23 % stays below 70 %.
  v_result := public.ipam_utilization_findings(v_tenant);
  if exists (select 1 from public.ipam_findings where tenant_id = v_tenant and kind = 'utilization'
              and prefix_id = v_net and status = 'open') then
    raise exception '0348 test: utilization finding from pool size: %', v_result;
  end if;
  -- A small prefix over its threshold still opens a finding with the new percent.
  insert into public.ipam_prefixes (tenant_id, prefix, utilization_warning_percent)
  values (v_tenant, '10.248.67.0/29', 50) returning id into v_plain;
  insert into public.ipam_addresses (tenant_id, address, status)
  select v_tenant, ('10.248.67.' || n)::inet, 'active' from generate_series(1, 4) n;
  v_result := public.ipam_utilization_findings(v_tenant);
  if not exists (select 1 from public.ipam_findings where tenant_id = v_tenant and kind = 'utilization'
                  and prefix_id = v_plain and status = 'open' and (details ->> 'percent')::integer = 66) then
    raise exception '0348 test: utilization finding missing: %', v_result;
  end if;

  -- Network lookup (0303) passes the same counting (dhcp_size 0).
  v_lookup := public.ipam_network_lookup(v_tenant, array['10.248.66.10']::text[]);
  if not exists (select 1 from jsonb_array_elements(v_lookup -> 'prefixes') item
                  where item ->> 'id' = v_net::text and (item ->> 'used')::integer = 60
                    and (item ->> 'dhcp_size')::numeric = 0) then
    raise exception '0348 test: lookup usage wrong: %', v_lookup -> 'prefixes';
  end if;

  -- Backfill of old daily rows: occupied_total = used (approximation), split stays null.
  insert into public.ipam_utilization_daily (tenant_id, prefix_id, day, used, dhcp_used, total)
  values (v_tenant, v_net, date '2026-11-12', 59, 139, 254);
  update public.ipam_utilization_daily set occupied_total = used
   where occupied_total is null and used is not null and prefix_id = v_net;
  select * into v_row from public.ipam_utilization_daily where prefix_id = v_net and day = date '2026-11-12';
  if v_row.occupied_total <> 59 or v_row.static_used is not null or v_row.pool_used is not null then
    raise exception '0348 test: backfill wrong: %', row_to_json(v_row);
  end if;
  if exists (select 1 from public.ipam_utilization_daily where occupied_total is null and used is not null
              and prefix_id <> v_net) then
    raise exception '0348 test: old rows not backfilled by the migration';
  end if;

  if has_function_privilege('authenticated', 'public.ipam_prefix_usage(uuid)', 'execute') then
    raise exception '0348 test: usage executable by authenticated';
  end if;
  raise notice 'ipam single counting checks ran';
end;
$$;
rollback;
SQL

# 0349: eigene Überwachung – Resultate einer Sonde, Zustandswechsel, Verdichtung.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_other uuid;
  v_asset uuid;
  v_agent uuid;
  v_sensor uuid;
  v_paused uuid;
  v_result jsonb;
  v_status record;
  v_count integer;
  v_base timestamptz := date_trunc('hour', timezone('utc', now())) - interval '2 hours';
begin
  select id into v_tenant from public.tenants order by created_at limit 1;
  select id into v_other from public.tenants where id <> v_tenant order by created_at limit 1;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'SW-0349', 'switch', 'active') returning id into v_asset;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, ip_address, hostname)
  values (v_asset, v_tenant, 'switch', '10.48.0.2', 'sw-0349.local');
  insert into public.ipam_agents (tenant_id, name, token_hash)
  values (v_tenant, 'Sonde 0349', repeat('c', 64)) returning id into v_agent;

  begin
    insert into public.monitoring_sensors (tenant_id, asset_id, agent_id, kind, name)
    values (v_tenant, v_asset, v_agent, 'tcp', 'Port ohne Nummer');
    raise exception '0349 test: tcp sensor without port accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.monitoring_sensors (tenant_id, asset_id, agent_id, kind, name, url)
    values (v_tenant, v_asset, v_agent, 'http', 'Datei', 'file:///etc/passwd');
    raise exception '0349 test: non-http url accepted';
  exception when check_violation then null;
  end;

  insert into public.monitoring_sensors (tenant_id, asset_id, agent_id, kind, name, warning_above)
  values (v_tenant, v_asset, v_agent, 'ping', 'Ping', 100) returning id into v_sensor;
  insert into public.monitoring_sensors (tenant_id, asset_id, agent_id, kind, name, port, paused)
  values (v_tenant, v_asset, v_agent, 'tcp', 'RDP', 3389, true) returning id into v_paused;

  v_result := public.monitoring_agent_checks(v_tenant, v_agent);
  if jsonb_array_length(v_result) <> 1 or v_result->0->>'host' <> '10.48.0.2'
     or v_result->0->>'kind' <> 'ping' then
    raise exception '0349 test: checks wrong: %', v_result;
  end if;

  -- Erste Messung OK: unknown → up.
  v_result := public.monitoring_ingest_results(v_tenant, v_agent, jsonb_build_array(
    jsonb_build_object('id', v_sensor, 'at', v_base, 'ok', true, 'value', 2.5),
    jsonb_build_object('id', v_paused, 'at', v_base, 'ok', false),
    jsonb_build_object('id', gen_random_uuid(), 'at', v_base, 'ok', false)
  ));
  if (v_result->>'accepted')::integer <> 1 or jsonb_array_length(v_result->'transitions') <> 1
     or v_result->'transitions'->0->>'to' <> 'up' then
    raise exception '0349 test: first result wrong: %', v_result;
  end if;

  -- Ein Fehlversuch ist noch kein Ausfall, der zweite schon (failures_to_down = 2).
  v_result := public.monitoring_ingest_results(v_tenant, v_agent, jsonb_build_array(
    jsonb_build_object('id', v_sensor, 'at', v_base + interval '1 minute', 'ok', false, 'message', 'Keine Antwort')
  ));
  if jsonb_array_length(v_result->'transitions') <> 0 then
    raise exception '0349 test: one failure changed the state: %', v_result;
  end if;
  v_result := public.monitoring_ingest_results(v_tenant, v_agent, jsonb_build_array(
    jsonb_build_object('id', v_sensor, 'at', v_base + interval '2 minutes', 'ok', false, 'message', 'Keine Antwort'),
    -- Verspätete ältere Meldung: wird nicht gewertet.
    jsonb_build_object('id', v_sensor, 'at', v_base + interval '30 seconds', 'ok', true, 'value', 1)
  ));
  if jsonb_array_length(v_result->'transitions') <> 1
     or v_result->'transitions'->0->>'from' <> 'up'
     or v_result->'transitions'->0->>'to' <> 'down'
     or v_result->'transitions'->0->>'message' <> 'Keine Antwort' then
    raise exception '0349 test: outage not detected: %', v_result;
  end if;
  select * into v_status from public.monitoring_sensor_status where sensor_id = v_sensor;
  if v_status.state <> 'down' or v_status.consecutive_failures <> 2
     or v_status.since <> v_base + interval '2 minutes' then
    raise exception '0349 test: status wrong: %', row_to_json(v_status);
  end if;

  -- Wieder da, aber langsam: down → warning; danach schnell: warning → up.
  v_result := public.monitoring_ingest_results(v_tenant, v_agent, jsonb_build_array(
    jsonb_build_object('id', v_sensor, 'at', v_base + interval '3 minutes', 'ok', true, 'value', 250),
    jsonb_build_object('id', v_sensor, 'at', v_base + interval '4 minutes', 'ok', true, 'value', 3)
  ));
  if jsonb_array_length(v_result->'transitions') <> 2
     or v_result->'transitions'->0->>'to' <> 'warning'
     or v_result->'transitions'->1->>'to' <> 'up' then
    raise exception '0349 test: recovery wrong: %', v_result;
  end if;

  -- Eine fremde Sonde oder ein fremder Mandant kann nichts melden.
  if v_other is not null then
    v_result := public.monitoring_ingest_results(v_other, v_agent, jsonb_build_array(
      jsonb_build_object('id', v_sensor, 'at', v_base + interval '5 minutes', 'ok', false)
    ));
    if (v_result->>'accepted')::integer <> 0 then
      raise exception '0349 test: foreign tenant accepted';
    end if;
  end if;
  v_result := public.monitoring_ingest_results(v_tenant, gen_random_uuid(), jsonb_build_array(
    jsonb_build_object('id', v_sensor, 'at', v_base + interval '5 minutes', 'ok', false)
  ));
  if (v_result->>'accepted')::integer <> 0 then
    raise exception '0349 test: foreign agent accepted';
  end if;
  if (public.monitoring_ingest_results(v_tenant, v_agent, '{}'::jsonb)->>'accepted')::integer <> 0 then
    raise exception '0349 test: non-array accepted';
  end if;

  -- Verdichtung: fünf gewertete Messungen in der Stunde, drei davon OK mit Wert.
  select count(*) into v_count from public.monitoring_samples where sensor_id = v_sensor;
  if v_count <> 5 then
    raise exception '0349 test: % samples', v_count;
  end if;
  perform public.monitoring_rollup_samples();
  perform public.monitoring_rollup_samples();
  select checks, checks_ok, value_min, value_max into v_status
    from public.monitoring_samples_hourly where sensor_id = v_sensor and bucket = v_base;
  if v_status.checks <> 5 or v_status.checks_ok <> 3
     or v_status.value_min <> 2.5 or v_status.value_max <> 250 then
    raise exception '0349 test: hourly wrong: %', row_to_json(v_status);
  end if;

  -- Aufbewahrung: alte Rohwerte verschwinden, der Sensor nimmt seine Werte mit.
  insert into public.monitoring_samples (sensor_id, at, ok, value)
  values (v_sensor, timezone('utc', now()) - interval '8 days', true, 1);
  perform public.monitoring_rollup_samples();
  if exists (select 1 from public.monitoring_samples
              where sensor_id = v_sensor and at < timezone('utc', now()) - interval '7 days 2 hours') then
    raise exception '0349 test: old samples kept';
  end if;
  delete from public.monitoring_sensors where id = v_sensor;
  if exists (select 1 from public.monitoring_samples_hourly where sensor_id = v_sensor) then
    raise exception '0349 test: samples survived their sensor';
  end if;

  if has_function_privilege('authenticated', 'public.monitoring_ingest_results(uuid, uuid, jsonb)', 'execute')
     or has_table_privilege('authenticated', 'public.monitoring_samples', 'select')
     or has_table_privilege('authenticated', 'public.monitoring_sensors', 'select') then
    raise exception '0349 test: monitoring reachable for authenticated';
  end if;
  if not exists (select 1 from public.feature_catalog where key = 'monitoring.native') then
    raise exception '0349 test: feature missing';
  end if;
  raise notice 'native monitoring checks ran';
end;
$$;
rollback;
SQL

# 0351: SNMP-Sensoren (Schwellen, zweiter Messwert) und Wächter für Sonden.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_asset uuid;
  v_agent uuid;
  v_battery uuid;
  v_port uuid;
  v_result jsonb;
  v_row record;
  v_base timestamptz := date_trunc('hour', timezone('utc', now())) - interval '2 hours';
begin
  select id into v_tenant from public.tenants order by created_at limit 1;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'USV-0351', 'ups', 'active') returning id into v_asset;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, ip_address)
  values (v_asset, v_tenant, 'ups', '10.51.0.2');
  insert into public.ipam_agents (tenant_id, name, token_hash, last_seen_at)
  values (v_tenant, 'Sonde 0351', repeat('d', 64), timezone('utc', now())) returning id into v_agent;

  begin
    insert into public.monitoring_sensors (tenant_id, asset_id, agent_id, kind, name, snmp_metric)
    values (v_tenant, v_asset, v_agent, 'snmp', 'Port ohne Index', 'traffic');
    raise exception '0351 test: traffic sensor without port accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.monitoring_sensors (tenant_id, asset_id, agent_id, kind, name, snmp_metric, snmp_oid)
    values (v_tenant, v_asset, v_agent, 'snmp', 'OID', 'value', 'sysUpTime.0');
    raise exception '0351 test: textual oid accepted';
  exception when check_violation then null;
  end;

  insert into public.monitoring_sensors (
    tenant_id, asset_id, agent_id, kind, name, snmp_metric, snmp_oid, scale, unit,
    warning_below, down_below, failures_to_down
  )
  values (v_tenant, v_asset, v_agent, 'snmp', 'Akku', 'value', '1.3.6.1.4.1.318.1.1.1.2.2.1.0',
          1, '%', 50, 20, 1)
  returning id into v_battery;
  insert into public.monitoring_sensors (tenant_id, asset_id, agent_id, kind, name, snmp_metric, snmp_index, unit)
  values (v_tenant, v_asset, v_agent, 'snmp', 'Port 3 Traffic', 'traffic', 3, 'bit/s')
  returning id into v_port;

  v_result := public.monitoring_agent_checks(v_tenant, v_agent);
  if jsonb_array_length(v_result) <> 2
     or not exists (select 1 from jsonb_array_elements(v_result) item
                     where item->>'snmpMetric' = 'traffic' and (item->>'snmpIndex')::integer = 3)
     or not exists (select 1 from jsonb_array_elements(v_result) item
                     where item->>'snmpOid' = '1.3.6.1.4.1.318.1.1.1.2.2.1.0') then
    raise exception '0351 test: checks wrong: %', v_result;
  end if;

  -- Akku 100 % → up, 40 % → Warnung, 15 % → Ausfall (Schwelle), 80 % → up.
  v_result := public.monitoring_ingest_results(v_tenant, v_agent, jsonb_build_array(
    jsonb_build_object('id', v_battery, 'at', v_base, 'ok', true, 'value', 100),
    jsonb_build_object('id', v_battery, 'at', v_base + interval '1 minute', 'ok', true, 'value', 40),
    jsonb_build_object('id', v_battery, 'at', v_base + interval '2 minutes', 'ok', true, 'value', 15),
    jsonb_build_object('id', v_battery, 'at', v_base + interval '3 minutes', 'ok', true, 'value', 80),
    jsonb_build_object('id', v_port, 'at', v_base, 'ok', true, 'value', 4000000, 'value2', 1000000)
  ));
  if (select array_agg(item->>'to' order by item->>'at')
        from jsonb_array_elements(v_result->'transitions') item
       where item->>'sensorId' = v_battery::text)
     is distinct from array['up', 'warning', 'down', 'up'] then
    raise exception '0351 test: threshold transitions wrong: %', v_result;
  end if;
  if not exists (select 1 from jsonb_array_elements(v_result->'transitions') item
                  where item->>'to' = 'down' and item->>'unit' = '%'
                    and item->>'message' = 'Wert unter der Ausfall-Schwelle') then
    raise exception '0351 test: threshold message missing: %', v_result;
  end if;
  select last_value, last_value2 into v_row from public.monitoring_sensor_status where sensor_id = v_port;
  if v_row.last_value <> 4000000 or v_row.last_value2 <> 1000000 then
    raise exception '0351 test: second value not stored: %', row_to_json(v_row);
  end if;
  perform public.monitoring_rollup_samples();
  select value_avg, value2_avg into v_row
    from public.monitoring_samples_hourly where sensor_id = v_port and bucket = v_base;
  if v_row.value2_avg <> 1000000 then
    raise exception '0351 test: second value not rolled up: %', row_to_json(v_row);
  end if;

  -- Wächter: Sonde meldet sich → nichts; schweigt → down; mit offenem Alarm und wieder da → up.
  if exists (select 1 from jsonb_array_elements(public.monitoring_probe_watchdog_due()) item
              where item->>'agentId' = v_agent::text) then
    raise exception '0351 test: reporting probe is due';
  end if;
  update public.ipam_agents set last_seen_at = timezone('utc', now()) - interval '6 minutes' where id = v_agent;
  if not exists (select 1 from jsonb_array_elements(public.monitoring_probe_watchdog_due()) item
                  where item->>'agentId' = v_agent::text and item->>'action' = 'down'
                    and (item->>'sensors')::integer = 2) then
    raise exception '0351 test: silent probe not due: %', public.monitoring_probe_watchdog_due();
  end if;
  insert into public.monitoring_integrations (tenant_id) values (v_tenant) on conflict (tenant_id) do nothing;
  insert into public.monitoring_alerts (tenant_id, integration_id, external_key, state)
  select v_tenant, integration.id, 'nd:probe:' || v_agent::text, 'open'
    from public.monitoring_integrations integration where integration.tenant_id = v_tenant;
  if exists (select 1 from jsonb_array_elements(public.monitoring_probe_watchdog_due()) item
              where item->>'agentId' = v_agent::text) then
    raise exception '0351 test: alarmed silent probe is due again';
  end if;
  update public.ipam_agents set last_seen_at = timezone('utc', now()) where id = v_agent;
  if not exists (select 1 from jsonb_array_elements(public.monitoring_probe_watchdog_due()) item
                  where item->>'agentId' = v_agent::text and item->>'action' = 'up') then
    raise exception '0351 test: returning probe not due';
  end if;

  -- Cloud: nur HTTP, Zertifikat und DNS, nie zusammen mit einer Sonde; Resultate
  -- ohne Sonde gelten nur für Cloud-Sensoren.
  begin
    insert into public.monitoring_sensors (tenant_id, asset_id, kind, name, cloud)
    values (v_tenant, v_asset, 'ping', 'Ping aus der Cloud', true);
    raise exception '0351 test: cloud ping accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.monitoring_sensors (tenant_id, asset_id, agent_id, kind, name, target, cloud)
    values (v_tenant, v_asset, v_agent, 'cert', 'Zertifikat', 'www.example.ch', true);
    raise exception '0351 test: cloud sensor with probe accepted';
  exception when check_violation then null;
  end;
  insert into public.monitoring_sensors (
    tenant_id, asset_id, kind, name, target, port, unit, warning_below, down_below, cloud, failures_to_down
  )
  values (v_tenant, v_asset, 'cert', 'Zertifikat', 'www.example.ch', 443, 'Tg.', 30, 7, true, 1)
  returning id into v_port;
  if not exists (select 1 from jsonb_array_elements(public.monitoring_cloud_checks_due(10)) item
                  where item->>'id' = v_port::text and item->>'host' = 'www.example.ch'
                    and item->>'tenantId' = v_tenant::text) then
    raise exception '0351 test: cloud sensor not due: %', public.monitoring_cloud_checks_due(10);
  end if;
  v_result := public.monitoring_ingest_results(v_tenant, null, jsonb_build_array(
    jsonb_build_object('id', v_port, 'at', timezone('utc', now()), 'ok', true, 'value', 12),
    jsonb_build_object('id', v_battery, 'at', timezone('utc', now()), 'ok', false)
  ));
  if (v_result->>'accepted')::integer <> 1
     or v_result->'transitions'->0->>'to' <> 'warning' then
    raise exception '0351 test: cloud result wrong: %', v_result;
  end if;
  if exists (select 1 from jsonb_array_elements(public.monitoring_cloud_checks_due(10)) item
              where item->>'id' = v_port::text) then
    raise exception '0351 test: measured cloud sensor is due again at once';
  end if;
  if (public.monitoring_ingest_results(v_tenant, v_agent, jsonb_build_array(
        jsonb_build_object('id', v_port, 'at', timezone('utc', now()) + interval '1 second', 'ok', false)
      ))->>'accepted')::integer <> 0 then
    raise exception '0351 test: probe reported for a cloud sensor';
  end if;

  insert into public.ipam_agent_jobs (tenant_id, agent_id, kind, payload)
  values (v_tenant, v_agent, 'snmp_interfaces', '{"host":"10.51.0.2"}'::jsonb);
  -- Schreibende Aufträge brauchen weiterhin eine Freigabe.
  begin
    insert into public.ipam_agent_jobs (tenant_id, agent_id, kind, payload, status)
    values (v_tenant, v_agent, 'dns_delete', '{}'::jsonb, 'queued');
    raise exception '0351 test: write job without approval accepted';
  exception when insufficient_privilege or check_violation then null;
  end;
  if not exists (select 1 from public.tenant_feature_flags
                  where tenant_id = v_tenant and feature_key = 'monitoring.native') then
    raise exception '0351 test: feature switch missing for tenant';
  end if;
  if has_function_privilege('authenticated', 'public.monitoring_probe_watchdog_due()', 'execute') then
    raise exception '0351 test: watchdog executable by authenticated';
  end if;
  raise notice 'monitoring snmp and watchdog checks ran';
end;
$$;
rollback;
SQL

# 0352: Verbindungen eines Geräts (Ports, LLDP-Nachbarn, MAC-Tabelle).
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_switch uuid;
  v_server uuid;
  v_agent uuid;
  v_count integer;
  v_row record;
begin
  select id into v_tenant from public.tenants order by created_at limit 1;
  insert into public.tenant_feature_flags (tenant_id, feature_key, enabled)
  values (v_tenant, 'monitoring.native', true)
  on conflict (tenant_id, feature_key) do update set enabled = true;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'SW-0352', 'switch', 'active') returning id into v_switch;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, ip_address)
  values (v_switch, v_tenant, 'switch', '10.52.0.2');
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'SRV-0352', 'server', 'active') returning id into v_server;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, ip_address)
  values (v_server, v_tenant, 'server', '10.52.0.9');
  insert into public.ipam_agents (tenant_id, name, token_hash, last_seen_at)
  values (v_tenant, 'Sonde 0352', repeat('e', 64), timezone('utc', now())) returning id into v_agent;
  insert into public.monitoring_sensors (tenant_id, asset_id, agent_id, kind, name)
  values (v_tenant, v_switch, v_agent, 'ping', 'Ping'), (v_tenant, v_server, v_agent, 'ping', 'Ping');

  -- Nur der Switch ist fällig (der Server hat keinen SNMP-Sensor).
  v_count := public.monitoring_topology_enqueue();
  if v_count <> 1 or not exists (
    select 1 from public.ipam_agent_jobs
     where kind = 'snmp_topology' and status = 'queued' and agent_id = v_agent
       and payload = jsonb_build_object('host', '10.52.0.2', 'assetId', v_switch)
  ) then
    raise exception '0352 test: enqueue wrong: % jobs', v_count;
  end if;
  if public.monitoring_topology_enqueue() <> 0 then
    raise exception '0352 test: device requested twice within six hours';
  end if;

  v_count := public.monitoring_store_topology(v_tenant, v_switch, v_agent, 'sw-0352', jsonb_build_array(
    jsonb_build_object('port', '1/1/1', 'index', 1, 'up', true, 'speedMbps', 10000,
      'lldpName', 'core', 'lldpPort', '1/1/24', 'lldpAddress', '10.52.0.1', 'lldpMac', 'aa:bb:cc:00:00:01',
      'macs', jsonb_build_array(), 'macCount', 0),
    jsonb_build_object('port', '1/1/2', 'index', 2, 'up', true, 'speedMbps', 1000,
      'macs', jsonb_build_array('aa:bb:cc:00:00:09'), 'macCount', 1),
    jsonb_build_object('port', '1/1/2', 'index', 99),
    jsonb_build_object('port', '  ')
  ));
  if v_count <> 2 then
    raise exception '0352 test: stored % ports', v_count;
  end if;
  select * into v_row from public.monitoring_device_ports where asset_id = v_switch and port = '1/1/2';
  if v_row.if_index <> 2 or v_row.macs <> array['aa:bb:cc:00:00:09'] or v_row.mac_count <> 1 then
    raise exception '0352 test: port wrong: %', row_to_json(v_row);
  end if;
  select * into v_row from public.monitoring_topology_status where asset_id = v_switch;
  if v_row.scanned_at is null or v_row.sys_name <> 'sw-0352' or v_row.error is not null then
    raise exception '0352 test: status wrong: %', row_to_json(v_row);
  end if;
  -- Ein neuer Stand ersetzt den alten.
  perform public.monitoring_store_topology(v_tenant, v_switch, v_agent, 'sw-0352',
    jsonb_build_array(jsonb_build_object('port', '1/1/3')));
  if (select count(*) from public.monitoring_device_ports where asset_id = v_switch) <> 1 then
    raise exception '0352 test: old ports kept';
  end if;
  -- Fremder Mandant: nichts gespeichert.
  if public.monitoring_store_topology(gen_random_uuid(), v_switch, v_agent, 'x',
       jsonb_build_array(jsonb_build_object('port', 'x'))) <> 0 then
    raise exception '0352 test: stored for a foreign tenant';
  end if;
  if has_function_privilege('authenticated', 'public.monitoring_topology_enqueue(integer)', 'execute')
     or has_table_privilege('authenticated', 'public.monitoring_device_ports', 'select') then
    raise exception '0352 test: reachable for authenticated';
  end if;
  -- Schreibende Aufträge brauchen weiterhin eine Freigabe.
  begin
    insert into public.ipam_agent_jobs (tenant_id, agent_id, kind, payload, status)
    values (v_tenant, v_agent, 'dns_delete', '{}'::jsonb, 'queued');
    raise exception '0352 test: write job without approval accepted';
  exception when insufficient_privilege or check_violation then null;
  end;
end;
$$;
rollback;
SQL

# 0353: eigene Gerätearten in der Infrastruktur.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_asset uuid;
begin
  select id into v_tenant from public.tenants order by created_at limit 1;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'ILO-0353', 'other', 'active') returning id into v_asset;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, category_label, ip_address)
  values (v_asset, v_tenant, 'other', 'iLO', '10.53.0.2');
  if (select category_label from public.asset_infrastructure where asset_id = v_asset) <> 'iLO' then
    raise exception '0353 test: own kind not stored';
  end if;
  begin
    update public.asset_infrastructure set category_label = '   ' where asset_id = v_asset;
    raise exception '0353 test: empty own kind accepted';
  exception when check_violation then null;
  end;
  begin
    update public.asset_infrastructure set category_label = repeat('x', 61) where asset_id = v_asset;
    raise exception '0353 test: overlong own kind accepted';
  exception when check_violation then null;
  end;
end;
$$;
rollback;
SQL

# 0357: Dienste je Sensor und automatische öffentliche Meldung.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_user uuid := gen_random_uuid();
  v_service uuid;
  v_service2 uuid;
  v_incident uuid;
  v_notice uuid;
  v_second uuid;
  v_asset uuid;
begin
  select id into v_tenant from public.tenants order by created_at limit 1;
  insert into auth.users (id) values (v_user);
  insert into public.user_profiles (id, display_name) values (v_user, 'Admin 0357')
  on conflict (id) do nothing;
  insert into public.tenant_memberships (tenant_id, user_id, status, joined_at)
  values (v_tenant, v_user, 'active', timezone('utc', now()))
  on conflict do nothing;
  insert into public.services (tenant_id, name, active, status_public, status)
  values (v_tenant, 'Abacus 0357', true, true, 'operational') returning id into v_service;
  insert into public.services (tenant_id, name, active, status_public, status)
  values (v_tenant, 'Lohn 0357', true, true, 'operational') returning id into v_service2;
  insert into public.monitoring_incidents (tenant_id, number, incident_key, title)
  values (v_tenant, 'STO-0357-1', 'k-0357', 'S181 – Port 443') returning id into v_incident;

  insert into public.monitoring_integrations (tenant_id) values (v_tenant)
  on conflict (tenant_id) do nothing;
  update public.monitoring_integrations
     set publish_incidents = false, publish_actor_id = null where tenant_id = v_tenant;

  -- Ausgeschaltet: keine Meldung.
  if public.monitoring_incident_publish(v_incident, array[v_service], 'Ausfall') is not null then
    raise exception '0357 test: published although switched off';
  end if;
  update public.monitoring_integrations
     set publish_incidents = true, publish_actor_id = v_user where tenant_id = v_tenant;
  -- Ohne Dienste: keine Meldung.
  if public.monitoring_incident_publish(v_incident, '{}'::uuid[], 'Ausfall') is not null then
    raise exception '0357 test: published without services';
  end if;

  v_notice := public.monitoring_incident_publish(v_incident, array[v_service], 'Die Überwachung meldet einen Ausfall.');
  if v_notice is null or not exists (
    select 1 from public.service_incident_notices notice
     where notice.id = v_notice and notice.monitoring_incident_id = v_incident
       and notice.public_enabled and notice.status = 'investigating' and notice.created_by = v_user
  ) then
    raise exception '0357 test: notice missing or wrong';
  end if;
  -- Zweiter Sensor mit weiterem Dienst: dieselbe Meldung, Dienst kommt dazu.
  v_second := public.monitoring_incident_publish(v_incident, array[v_service2], 'x');
  if v_second is distinct from v_notice
     or (select count(*) from public.service_incident_notice_services where notice_id = v_notice) <> 2
     or (select count(*) from public.service_incident_notices where monitoring_incident_id = v_incident) <> 1 then
    raise exception '0357 test: second publish did not extend the notice';
  end if;
  -- Behobene Störung: nichts mehr.
  update public.monitoring_incidents
     set state = 'closed', resolved_at = timezone('utc', now()), closed_at = timezone('utc', now())
   where id = v_incident;
  if public.monitoring_incident_publish(v_incident, array[v_service], 'x') is not null then
    raise exception '0357 test: published for a closed incident';
  end if;
  if (select status from public.service_incident_notices where id = v_notice) <> 'resolved' then
    raise exception '0357 test: notice not resolved with the incident';
  end if;

  -- Dienste je Sensor.
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'S-0357', 'server', 'active') returning id into v_asset;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, ip_address)
  values (v_asset, v_tenant, 'server', '10.57.0.2');
  insert into public.monitoring_sensors (tenant_id, asset_id, kind, name, port, service_ids)
  values (v_tenant, v_asset, 'tcp', 'Port 443', 443, array[v_service]);
  if has_function_privilege('authenticated', 'public.monitoring_incident_publish(uuid, uuid[], text)', 'execute') then
    raise exception '0357 test: publish executable by authenticated';
  end if;
end;
$$;
rollback;
SQL

# 0358: Ausfall simulieren.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_asset uuid;
  v_sensor uuid;
begin
  select id into v_tenant from public.tenants order by created_at limit 1;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'S-0358', 'server', 'active') returning id into v_asset;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, ip_address)
  values (v_asset, v_tenant, 'server', '10.58.0.2');
  insert into public.monitoring_sensors (tenant_id, asset_id, kind, name)
  values (v_tenant, v_asset, 'ping', 'Ping') returning id into v_sensor;
  if (select simulate_until from public.monitoring_sensors where id = v_sensor) is not null then
    raise exception '0358 test: new sensor starts simulated';
  end if;
  update public.monitoring_sensors set simulate_until = timezone('utc', now()) + interval '10 minutes'
   where id = v_sensor;
end;
$$;
rollback;
SQL

# 0359: Alarme merken sich Ausfall und Simulation (Verfügbarkeit).
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_integration uuid;
  v_row record;
begin
  select id into v_tenant from public.tenants order by created_at limit 1;
  insert into public.monitoring_integrations (tenant_id) values (v_tenant)
  on conflict (tenant_id) do nothing;
  select id into v_integration from public.monitoring_integrations where tenant_id = v_tenant;
  insert into public.monitoring_alerts (tenant_id, integration_id, external_key, sensor_name)
  values (v_tenant, v_integration, 'nd:sensor:0359', 'Ping')
  returning was_down, simulated into v_row;
  if v_row.was_down or v_row.simulated then
    raise exception '0359 test: new alert starts flagged';
  end if;
  update public.monitoring_alerts set was_down = true, simulated = true
   where tenant_id = v_tenant and external_key = 'nd:sensor:0359';
end;
$$;
rollback;
SQL

# Handbuch-Anleitungen («Wie mache ich …?») werden pro Organisationsmandant als
# Wissensartikel in dessen Anrede angelegt, bei Änderungen versioniert, bei
# Entfernung archiviert, folgen einem Wechsel der Anrede und lassen eigene
# Artikel sowie persönliche Arbeitsbereiche unberührt.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
insert into public.tenants (id, slug, name) values
  ('a5500000-0000-4000-8000-000000000001', 'handbook-articles-a', 'Handbook Articles A');
insert into public.tenant_settings (tenant_id, portal_name)
values ('a5500000-0000-4000-8000-000000000001', 'Handbook A');
insert into public.knowledge_articles (tenant_id, title, slug, visibility, status)
values ('a5500000-0000-4000-8000-000000000001', 'Eigener Artikel', 'eigener-artikel', 'internal', 'published');
insert into public.handbook_articles (
  slug, handbook_id, visibility, title, body, body_sie, sort_order, source_ref
) values
  ('hb-mitarbeitende-test', 'mitarbeitende', 'external', 'Wie teste ich extern?', 'Du klickst hier', 'Sie klicken hier', 0, repeat('a', 40)),
  ('hb-agenten-test', 'agenten', 'internal', 'Wie teste ich intern?', 'Schritt zwei', null, 1, repeat('a', 40));
do $$
declare
  v_tenant constant uuid := 'a5500000-0000-4000-8000-000000000001';
  v_new constant uuid := 'a5500000-0000-4000-8000-000000000002';
  v_personal constant uuid := 'a5500000-0000-4000-8000-000000000003';
  v_count integer;
begin
  if public.sync_handbook_articles(v_tenant) <> 2 then
    raise exception 'handbook articles: first sync must create two articles';
  end if;
  if (select count(*) from public.knowledge_articles
      where tenant_id = v_tenant and handbook_slug is not null
        and status = 'published' and published_revision = 1
        and ((handbook_slug = 'hb-mitarbeitende-test' and visibility = 'external')
          or (handbook_slug = 'hb-agenten-test' and visibility = 'internal'))) <> 2 then
    raise exception 'handbook articles: wrong visibility or status';
  end if;
  if not exists (
    select 1 from public.knowledge_article_revisions revision
    join public.knowledge_articles article on article.id = revision.article_id
    where article.tenant_id = v_tenant and article.handbook_slug = 'hb-mitarbeitende-test'
      and revision.revision = 1 and revision.body = 'Du klickst hier'
  ) then
    raise exception 'handbook articles: du wording missing in revision 1';
  end if;

  -- Unverändert: nichts passiert.
  if public.sync_handbook_articles(v_tenant) <> 0 then
    raise exception 'handbook articles: unchanged sync must not write';
  end if;

  -- Wechsel auf «Sie»: nur der Artikel mit Sie-Fassung bekommt eine Revision.
  update public.tenant_settings set formality = 'sie' where tenant_id = v_tenant;
  if not exists (
    select 1 from public.knowledge_article_revisions revision
    join public.knowledge_articles article on article.id = revision.article_id
    where article.tenant_id = v_tenant and article.handbook_slug = 'hb-mitarbeitende-test'
      and revision.revision = 2 and revision.body = 'Sie klicken hier'
      and article.current_revision = 2 and article.published_revision = 2
  ) then
    raise exception 'handbook articles: switch to Sie did not publish the Sie wording';
  end if;
  if (select current_revision from public.knowledge_articles
      where tenant_id = v_tenant and handbook_slug = 'hb-agenten-test') <> 1 then
    raise exception 'handbook articles: article without Sie wording must stay unchanged';
  end if;
  update public.tenant_settings set formality = 'du' where tenant_id = v_tenant;
  if (select current_revision from public.knowledge_articles
      where tenant_id = v_tenant and handbook_slug = 'hb-mitarbeitende-test') <> 3 then
    raise exception 'handbook articles: switch back to du must create revision 3';
  end if;

  -- Inhaltsänderung: neue veröffentlichte Revision.
  update public.handbook_articles set body = 'Du klickst dort' where slug = 'hb-mitarbeitende-test';
  if public.sync_handbook_articles(v_tenant) <> 1 then
    raise exception 'handbook articles: changed content must create one revision';
  end if;

  -- Aus dem Handbuch entfernt: archiviert; eigener Mandantenartikel bleibt.
  delete from public.handbook_articles where slug = 'hb-agenten-test';
  perform public.sync_handbook_articles(v_tenant);
  if (select status from public.knowledge_articles
      where tenant_id = v_tenant and handbook_slug = 'hb-agenten-test') <> 'archived' then
    raise exception 'handbook articles: removed article must be archived';
  end if;
  if (select status from public.knowledge_articles
      where tenant_id = v_tenant and slug = 'eigener-artikel') <> 'published' then
    raise exception 'handbook articles: tenant article must stay untouched';
  end if;

  -- Wieder aufgenommen: erneut veröffentlicht.
  insert into public.handbook_articles (
    slug, handbook_id, visibility, title, body, body_sie, sort_order, source_ref
  ) values ('hb-agenten-test', 'agenten', 'internal', 'Wie teste ich intern?', 'Schritt zwei', null, 1, repeat('a', 40));
  perform public.sync_handbook_articles(v_tenant);
  if (select status from public.knowledge_articles
      where tenant_id = v_tenant and handbook_slug = 'hb-agenten-test') <> 'published' then
    raise exception 'handbook articles: returning article must be published again';
  end if;

  -- Neue Organisationsmandanten erhalten die Artikel automatisch.
  insert into public.tenants (id, slug, name)
  values (v_new, 'handbook-articles-b', 'Handbook Articles B');
  select count(*) into v_count from public.knowledge_articles
  where tenant_id = v_new and handbook_slug is not null and status = 'published';
  if v_count <> 2 then
    raise exception 'handbook articles: new tenant got % articles instead of 2', v_count;
  end if;

  -- Persönliche Arbeitsbereiche bleiben ausgenommen (eigene Beispielartikel).
  insert into auth.users (id, email) values (v_personal, 'handbook-personal@example.test');
  insert into public.user_profiles (id, display_name) values (v_personal, 'Handbook Personal Owner');
  insert into public.tenants (id, slug, name, workspace_kind, owner_user_id)
  values (v_personal, 'handbook-personal', 'Handbook Personal', 'personal', v_personal);
  perform public.sync_handbook_articles();
  if exists (select 1 from public.knowledge_articles
             where tenant_id = v_personal and handbook_slug is not null) then
    raise exception 'handbook articles: personal workspace must not receive handbook articles';
  end if;
  raise notice 'handbook knowledge article sync checks ran';
end;
$$;
rollback;
SQL

# Lagerbereiche (z. B. G10.2.1 bis G10.2.4): ein Bereich ist ein Lagerplatz mit
# einmal gebuchter Menge; solange Bestand liegt, sind alle Plätze belegt.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'a6800000-0000-4000-8000-000000000001';
  v_tenant uuid;
  v_x uuid;
  v_y uuid;
  v_a1 uuid; v_a2 uuid; v_a3 uuid; v_a4 uuid; v_b1 uuid; v_inactive uuid;
  v_event uuid;
  v_again uuid;
  v_state text;
  v_qty numeric;
begin
  insert into auth.users (id) values (v_owner);
  v_tenant := public.provision_personal_workspace(v_owner, 'lagerbereich@example.ch', 'Lagerbereich');
  insert into public.inventory_locations (tenant_id, code, name) values (v_tenant, 'g10-2-1', 'G10.2.1') returning id into v_a1;
  insert into public.inventory_locations (tenant_id, code, name) values (v_tenant, 'g10-2-2', 'G10.2.2') returning id into v_a2;
  insert into public.inventory_locations (tenant_id, code, name) values (v_tenant, 'g10-2-3', 'G10.2.3') returning id into v_a3;
  insert into public.inventory_locations (tenant_id, code, name) values (v_tenant, 'g10-2-4', 'G10.2.4') returning id into v_a4;
  insert into public.inventory_locations (tenant_id, code, name) values (v_tenant, 'g10-2-5', 'G10.2.5') returning id into v_b1;
  insert into public.inventory_locations (tenant_id, code, name, active) values (v_tenant, 'g10-2-6', 'G10.2.6', false) returning id into v_inactive;
  insert into public.inventory_items (tenant_id, article_number, name) values (v_tenant, 'bereich-x', 'Artikel X') returning id into v_x;
  insert into public.inventory_items (tenant_id, article_number, name) values (v_tenant, 'bereich-y', 'Artikel Y') returning id into v_y;

  -- 1. Der Bereich bucht die Menge einmal auf den ersten Platz.
  v_event := public.post_inventory_range_receipt(v_owner, v_tenant, gen_random_uuid(), v_x,
    array[v_a1, v_a2, v_a3, v_a4], 5);
  select sum(physical_quantity) into v_qty from public.inventory_stock_balances
  where tenant_id = v_tenant and item_id = v_x;
  if v_qty <> 5
     or (select count(*) from public.inventory_stock_balances
         where tenant_id = v_tenant and item_id = v_x and location_id = v_a1 and physical_quantity = 5) <> 1
     or (select count(*) from public.inventory_placement_slots where tenant_id = v_tenant) <> 4 then
    raise exception 'range receipt: total quantity or slots wrong (%)', v_qty;
  end if;

  -- 2. Ein Wiederholen derselben Anfrage bucht nicht doppelt.
  v_again := public.post_inventory_range_receipt(v_owner, v_tenant,
    (select client_request_id from public.inventory_events where id = v_event), v_x,
    array[v_a1, v_a2, v_a3, v_a4], 5);
  if v_again <> v_event
     or (select count(*) from public.inventory_placements where tenant_id = v_tenant) <> 1
     or (select sum(physical_quantity) from public.inventory_stock_balances
         where tenant_id = v_tenant and item_id = v_x) <> 5 then
    raise exception 'range receipt: retry changed the stock';
  end if;

  -- 3. Etwas anderes auf einen Platz des belegten Bereichs: nicht möglich.
  begin
    perform public.post_inventory_movement(v_owner, v_tenant, gen_random_uuid(), 'receipt',
      jsonb_build_array(jsonb_build_object('item_id', v_y, 'location_id', v_a3, 'quantity', 1)), null);
    raise exception 'range receipt: another item was booked into an occupied area';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    if v_state <> 'ND411' then raise; end if;
  end;
  -- ... auch derselbe Artikel nicht auf einen Platz ausser dem Anker.
  begin
    perform public.post_inventory_movement(v_owner, v_tenant, gen_random_uuid(), 'receipt',
      jsonb_build_array(jsonb_build_object('item_id', v_x, 'location_id', v_a2, 'quantity', 1)), null);
    raise exception 'range receipt: a non-anchor place of the area accepted stock';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    if v_state <> 'ND411' then raise; end if;
  end;
  -- ... und ein überlappender neuer Bereich auch nicht.
  begin
    perform public.post_inventory_range_receipt(v_owner, v_tenant, gen_random_uuid(), v_y,
      array[v_a4, v_b1], 2);
    raise exception 'range receipt: an overlapping area was accepted';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    if v_state <> 'ND411' then raise; end if;
  end;
  if exists (select 1 from public.inventory_stock_balances
             where tenant_id = v_tenant and item_id = v_y and physical_quantity > 0) then
    raise exception 'range receipt: a rejected booking left stock behind';
  end if;

  -- 4. Ein Platz ausserhalb des Bereichs bleibt frei buchbar.
  perform public.post_inventory_movement(v_owner, v_tenant, gen_random_uuid(), 'receipt',
    jsonb_build_array(jsonb_build_object('item_id', v_y, 'location_id', v_b1, 'quantity', 2)), null);

  -- 5. Mehr vom selben Artikel auf denselben Bereich: gleicher Bereich, höhere Menge.
  perform public.post_inventory_range_receipt(v_owner, v_tenant, gen_random_uuid(), v_x,
    array[v_a1, v_a2, v_a3, v_a4], 3);
  if (select count(*) from public.inventory_placements where tenant_id = v_tenant) <> 1
     or (select physical_quantity from public.inventory_stock_balances
         where tenant_id = v_tenant and item_id = v_x and location_id = v_a1) <> 8 then
    raise exception 'range receipt: adding to the same area failed';
  end if;

  -- 6. Teilweise ausbuchen: der Bereich bleibt belegt.
  perform public.post_inventory_movement(v_owner, v_tenant, gen_random_uuid(), 'issue',
    jsonb_build_array(jsonb_build_object('item_id', v_x, 'location_id', v_a1, 'quantity', 3)), null);
  begin
    perform public.post_inventory_movement(v_owner, v_tenant, gen_random_uuid(), 'receipt',
      jsonb_build_array(jsonb_build_object('item_id', v_y, 'location_id', v_a4, 'quantity', 1)), null);
    raise exception 'range receipt: area was released with stock left';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    if v_state <> 'ND411' then raise; end if;
  end;

  -- 7. Ganz ausbuchen: alle vier Plätze sind wieder frei.
  perform public.post_inventory_movement(v_owner, v_tenant, gen_random_uuid(), 'issue',
    jsonb_build_array(jsonb_build_object('item_id', v_x, 'location_id', v_a1, 'quantity', 5)), null);
  perform public.post_inventory_movement(v_owner, v_tenant, gen_random_uuid(), 'receipt',
    jsonb_build_array(jsonb_build_object('item_id', v_y, 'location_id', v_a3, 'quantity', 1)), null);
  -- Ein neuer Bereich auf noch freien Plätzen räumt den leeren alten Bereich auf.
  perform public.post_inventory_range_receipt(v_owner, v_tenant, gen_random_uuid(), v_y,
    array[v_a1, v_a2], 4);
  if exists (select 1 from public.inventory_placements where tenant_id = v_tenant and item_id = v_x) then
    raise exception 'range receipt: finished area was not cleaned up';
  end if;

  -- 8. Plätze, die es nicht gibt oder die inaktiv sind, lehnen alles ab.
  begin
    perform public.post_inventory_range_receipt(v_owner, v_tenant, gen_random_uuid(), v_x,
      array[v_b1, v_inactive], 1);
    raise exception 'range receipt: inactive place accepted';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    if v_state <> 'P0002' then raise; end if;
  end;
  begin
    perform public.post_inventory_range_receipt(v_owner, v_tenant, gen_random_uuid(), v_x,
      array[v_b1, gen_random_uuid()], 1);
    raise exception 'range receipt: unknown place accepted';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    if v_state <> 'P0002' then raise; end if;
  end;
  begin
    perform public.post_inventory_range_receipt(v_owner, v_tenant, gen_random_uuid(), v_x,
      array[v_b1], 1);
    raise exception 'range receipt: a single place counted as an area';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    if v_state <> '22023' then raise; end if;
  end;
  raise notice 'inventory location range checks ran';
end;
$$;
rollback;
SQL

# Lagerort-Codes mit Punkt («WSICT.01.01») werden gespeichert (Tabelle und
# Funktion), ungültige Codes bleiben abgelehnt.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'a6900000-0000-4000-8000-000000000001';
  v_tenant uuid;
  v_location uuid;
  v_code text;
  v_state text;
begin
  insert into auth.users (id) values (v_owner);
  v_tenant := public.provision_personal_workspace(v_owner, 'ortscode@example.ch', 'Ortscode');
  v_location := public.upsert_inventory_location(v_owner, v_tenant, gen_random_uuid(), null,
    'h-01', 'Wandschrank ICT', true);
  -- Ändern auf einen Code mit Punkt und Grossbuchstaben: klein gespeichert.
  perform public.upsert_inventory_location(v_owner, v_tenant, gen_random_uuid(), v_location,
    'WSICT.01.01', 'Wandschrank ICT', true);
  select code into v_code from public.inventory_locations where id = v_location;
  if v_code <> 'wsict.01.01' then
    raise exception 'location code with dots was stored as %', v_code;
  end if;
  -- Direkter Zugriff: derselbe Constraint.
  update public.inventory_locations set code = 'g10.2.1' where id = v_location;
  -- Abgelehnt: Punkt am Anfang, Leerzeichen, Sonderzeichen.
  foreach v_code in array array['.abc', 'a b', 'a/b'] loop
    begin
      perform public.upsert_inventory_location(v_owner, v_tenant, gen_random_uuid(), v_location,
        v_code, 'Wandschrank ICT', true);
      raise exception 'location code % was accepted', v_code;
    exception when others then
      get stacked diagnostics v_state = returned_sqlstate;
      if v_state <> '22023' then raise; end if;
    end;
  end loop;
  begin
    update public.inventory_locations set code = '.abc' where id = v_location;
    raise exception 'table accepted a code starting with a dot';
  exception when check_violation then null;
  end;
  raise notice 'inventory location code checks ran';
end;
$$;
rollback;
SQL

# Lager mit Standort (Migration 0371): Lagerplätze gehören optional zu einem
# Lager, ein Lager gehört genau einem Mandanten; aus der Bezeichnung wird die
# Bemerkung, der Lagerort heisst wie sein Code.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_a constant uuid := 'a7100000-0000-4000-8000-000000000001';
  v_b constant uuid := 'a7100000-0000-4000-8000-000000000002';
  v_tenant_a uuid;
  v_tenant_b uuid;
  v_warehouse uuid;
  v_foreign uuid;
  v_location uuid;
  v_old uuid;
  v_name text;
  v_note text;
begin
  insert into auth.users (id) values (v_a), (v_b);
  v_tenant_a := public.provision_personal_workspace(v_a, 'lager-a@example.ch', 'Lager A');
  v_tenant_b := public.provision_personal_workspace(v_b, 'lager-b@example.ch', 'Lager B');
  insert into public.inventory_warehouses (tenant_id, name, site)
  values (v_tenant_a, 'Lager Bern', 'Bern, Hauptstrasse 1') returning id into v_warehouse;
  insert into public.inventory_warehouses (tenant_id, name)
  values (v_tenant_b, 'Fremdes Lager') returning id into v_foreign;

  -- Der Name des Lagers ist je Mandant eindeutig (ohne Gross-/Kleinschreibung).
  begin
    insert into public.inventory_warehouses (tenant_id, name) values (v_tenant_a, 'LAGER BERN');
    raise exception 'duplicate warehouse name accepted';
  exception when unique_violation then null;
  end;

  -- Ein Lagerplatz kann dem eigenen Lager zugeordnet werden, einem fremden nicht.
  insert into public.inventory_locations (tenant_id, code, name, warehouse_id)
  values (v_tenant_a, 'wsict.01.01', 'WSICT.01.01', v_warehouse) returning id into v_location;
  begin
    update public.inventory_locations set warehouse_id = v_foreign where id = v_location;
    raise exception 'a place was assigned to the warehouse of another tenant';
  exception when foreign_key_violation then null;
  end;

  -- Wird ein Lager gelöscht, bleiben die Plätze (ohne Lager).
  delete from public.inventory_warehouses where id = v_warehouse;
  if (select warehouse_id from public.inventory_locations where id = v_location) is not null then
    raise exception 'deleting a warehouse must only detach its places';
  end if;

  -- Die Bemerkung ist optional und begrenzt.
  update public.inventory_locations set note = 'Wandschrank im Flur' where id = v_location;
  begin
    update public.inventory_locations set note = repeat('x', 501) where id = v_location;
    raise exception 'an over-long remark was accepted';
  exception when check_violation then null;
  end;

  -- Bestehende Bezeichnungen werden zu Bemerkungen (Daten der Migration, erneut ausgeführt).
  insert into public.inventory_locations (tenant_id, code, name)
  values (v_tenant_a, 'wsict.01.02', 'Wandschrank ICT') returning id into v_old;
  insert into public.inventory_locations (tenant_id, code, name)
  values (v_tenant_a, 'h-01', 'H-01') returning id into v_location;
  update public.inventory_locations
  set note = case when lower(name) = code then null else name end,
      name = upper(code)
  where note is null and name <> upper(code) and tenant_id = v_tenant_a;
  select name, note into v_name, v_note from public.inventory_locations where id = v_old;
  if v_name <> 'WSICT.01.02' or v_note <> 'Wandschrank ICT' then
    raise exception 'former designation was not turned into a remark (%, %)', v_name, v_note;
  end if;
  select name, note into v_name, v_note from public.inventory_locations where id = v_location;
  if v_name <> 'H-01' or v_note is not null then
    raise exception 'a designation equal to the code must not become a remark';
  end if;
  raise notice 'inventory warehouse checks ran';
end;
$$;
rollback;
SQL

# Inventur-Erinnerung pro Lager (Migration 0371): fällig, sobald der am längsten
# nicht gezählte Lagerplatz überfällig ist; keine Erinnerung während einer
# laufenden Inventur an einem Platz des Lagers; nicht doppelt.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'a7200000-0000-4000-8000-000000000001';
  v_tenant uuid;
  v_warehouse uuid;
  v_old uuid;
  v_new uuid;
  v_count integer;
begin
  insert into auth.users (id) values (v_owner);
  v_tenant := public.provision_personal_workspace(v_owner, 'inventur-lager@example.ch', 'Inventur Lager');
  update public.tenant_feature_flags set enabled = true
  where tenant_id = v_tenant and feature_key = 'inventory.management';
  insert into public.inventory_warehouses (tenant_id, name, count_interval_days)
  values (v_tenant, 'Lager Bern', 30) returning id into v_warehouse;
  insert into public.inventory_locations (tenant_id, code, name, warehouse_id, created_at)
  values (v_tenant, 'a1', 'A1', v_warehouse, now() - interval '40 days') returning id into v_old;
  insert into public.inventory_locations (tenant_id, code, name, warehouse_id)
  values (v_tenant, 'a2', 'A2', v_warehouse) returning id into v_new;

  -- Ein Intervall am Lagerplatz selbst löst nichts mehr aus.
  update public.inventory_locations set count_interval_days = 7 where id in (v_old, v_new);
  update public.inventory_warehouses set count_interval_days = null where id = v_warehouse;
  if public.inventory_send_count_reminders() <> 0 then
    raise exception 'warehouse reminder: a location interval must not remind';
  end if;

  -- Ein Lager mit Intervall erinnert, weil sein ältester Platz überfällig ist,
  -- auch wenn ein anderer Platz neu ist.
  update public.inventory_warehouses set count_interval_days = 30 where id = v_warehouse;
  v_count := public.inventory_send_count_reminders();
  if v_count <> 1 or not exists (
    select 1 from public.ticket_notifications
    where tenant_id = v_tenant and kind = 'inventory.count_due'
      and payload ->> 'inventoryWarehouseId' = v_warehouse::text
      and payload ->> 'locationName' = 'Lager Bern'
      and (payload ->> 'intervalDays')::integer = 30
  ) then
    raise exception 'warehouse reminder: warehouse was not reminded (%)', v_count;
  end if;
  -- Nicht doppelt.
  if public.inventory_send_count_reminders() <> 0 then
    raise exception 'warehouse reminder: reminded twice';
  end if;

  -- Läuft an einem Platz des Lagers eine Inventur, wird nicht erinnert.
  update public.inventory_warehouses set count_reminded_at = null where id = v_warehouse;
  insert into public.inventory_counts (tenant_id, location_id, status, client_request_id, started_by)
  values (v_tenant, v_new, 'counting', gen_random_uuid(), v_owner);
  if public.inventory_send_count_reminders() <> 0 then
    raise exception 'warehouse reminder: reminded during a running count';
  end if;
  delete from public.inventory_counts where tenant_id = v_tenant;

  -- Ein Lager ohne aktive Lagerplätze erinnert nicht.
  update public.inventory_locations set active = false where warehouse_id = v_warehouse;
  update public.inventory_warehouses set count_reminded_at = null where id = v_warehouse;
  if public.inventory_send_count_reminders() <> 0 then
    raise exception 'warehouse reminder: a warehouse without places reminded';
  end if;
  raise notice 'inventory warehouse reminder checks ran';
end;
$$;
rollback;
SQL

# 0373: Kategorien für überwachte Geräte – eine Ebene, gleicher Mandant, eindeutige Namen.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_other uuid;
  v_asset uuid;
  v_top uuid;
  v_sub uuid;
  v_top2 uuid;
  v_level3 uuid;
  v_level4 uuid;
  v_failed boolean;
begin
  select id into v_tenant from public.tenants order by created_at limit 1;
  select id into v_other from public.tenants where id <> v_tenant order by created_at limit 1;
  insert into public.monitoring_device_groups (tenant_id, name) values (v_tenant, 'Standort Baar') returning id into v_top;
  insert into public.monitoring_device_groups (tenant_id, name) values (v_tenant, 'Aussenstelle') returning id into v_top2;
  insert into public.monitoring_device_groups (tenant_id, parent_id, name)
  values (v_tenant, v_top, 'Verteiler 2. OG') returning id into v_sub;

  -- Gleicher Name auf derselben Ebene ist nicht erlaubt, unter anderer Kategorie schon.
  v_failed := false;
  begin
    insert into public.monitoring_device_groups (tenant_id, name) values (v_tenant, ' standort baar ');
  exception when unique_violation then v_failed := true;
  end;
  if not v_failed then raise exception 'device groups: duplicate name accepted'; end if;
  insert into public.monitoring_device_groups (tenant_id, parent_id, name) values (v_tenant, v_top2, 'Verteiler 2. OG');

  -- Bis zu vier Ebenen (Migration 0376); eine fünfte wird abgelehnt.
  insert into public.monitoring_device_groups (tenant_id, parent_id, name)
  values (v_tenant, v_sub, 'Ebene 3') returning id into v_level3;
  insert into public.monitoring_device_groups (tenant_id, parent_id, name)
  values (v_tenant, v_level3, 'Ebene 4') returning id into v_level4;
  v_failed := false;
  begin
    insert into public.monitoring_device_groups (tenant_id, parent_id, name) values (v_tenant, v_level4, 'Zu tief');
  exception when check_violation then v_failed := true;
  end;
  if not v_failed then raise exception 'device groups: fifth level accepted'; end if;
  -- Eine Kategorie hängt nicht unter sich selbst, auch nicht über Umwege.
  v_failed := false;
  begin
    update public.monitoring_device_groups set parent_id = v_level4 where id = v_top;
  exception when check_violation then v_failed := true;
  end;
  if not v_failed then raise exception 'device groups: cycle accepted'; end if;
  -- Beim Verschieben zählen die Ebenen darunter mit.
  v_failed := false;
  begin
    update public.monitoring_device_groups set parent_id = v_top2 where id = v_top;
  exception when check_violation then v_failed := true;
  end;
  if not v_failed then raise exception 'device groups: moved tree became too deep'; end if;
  update public.monitoring_device_groups set parent_id = v_top2 where id = v_level4;
  update public.monitoring_device_groups set parent_id = v_sub where id = v_level4;

  -- Übergeordnete Kategorie muss zum selben Mandanten gehören.
  if v_other is not null then
    v_failed := false;
    begin
      insert into public.monitoring_device_groups (tenant_id, parent_id, name) values (v_other, v_top, 'Fremd');
    exception when foreign_key_violation then v_failed := true;
    end;
    if not v_failed then raise exception 'device groups: parent of another tenant accepted'; end if;
  end if;

  -- Löschen einer Kategorie entfernt die Unterkategorien; Geräte bleiben, ohne Kategorie.
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'S-0373', 'server', 'active') returning id into v_asset;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, ip_address, monitoring_group_id)
  values (v_asset, v_tenant, 'server', '10.73.0.2', v_sub);
  delete from public.monitoring_device_groups where id = v_top;
  if exists (select 1 from public.monitoring_device_groups where id = v_sub) then
    raise exception 'device groups: subcategory survived';
  end if;
  if (select monitoring_group_id from public.asset_infrastructure where asset_id = v_asset) is not null
     or not exists (select 1 from public.assets where id = v_asset) then
    raise exception 'device groups: device not released';
  end if;

  if has_table_privilege('authenticated', 'public.monitoring_device_groups', 'select') then
    raise exception 'device groups: readable for authenticated';
  end if;
  raise notice 'monitoring device group checks ran';
end;
$$;
rollback;
SQL

# 0374: Dienste intern/extern und Push «Störungen» für Mitarbeitende.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_tenant uuid;
  v_all uuid := gen_random_uuid();
  v_some uuid := gen_random_uuid();
  v_off uuid := gen_random_uuid();
  v_external uuid;
  v_other uuid;
  v_internal uuid;
  v_notice uuid;
  v_users uuid[];
  v_claim jsonb;
begin
  select id into v_tenant from public.tenants order by created_at limit 1;
  insert into auth.users (id) values (v_all), (v_some), (v_off);
  insert into public.user_profiles (id, display_name)
  values (v_all, 'Alle Dienste'), (v_some, 'Ein Dienst'), (v_off, 'Aus');
  insert into public.tenant_memberships (tenant_id, user_id, status, joined_at)
  values (v_tenant, v_all, 'active', now()), (v_tenant, v_some, 'active', now()),
         (v_tenant, v_off, 'active', now());
  insert into public.services (tenant_id, name) values (v_tenant, 'E-Mail 0374') returning id into v_external;
  insert into public.services (tenant_id, name) values (v_tenant, 'Telefonie 0374') returning id into v_other;
  insert into public.services (tenant_id, name, audience)
  values (v_tenant, 'Backup 0374', 'internal') returning id into v_internal;
  if (select audience from public.services where id = v_external) <> 'external' then
    raise exception 'incident push: services are not external by default';
  end if;
  insert into public.service_incident_push_subscriptions (tenant_id, user_id, enabled, service_ids)
  values (v_tenant, v_all, true, null), (v_tenant, v_some, true, array[v_other]),
         (v_tenant, v_off, false, null);

  -- Externer Dienst: «alle» bekommt die Meldung, die Auswahl «Telefonie» nicht.
  insert into public.service_incident_notices (tenant_id, title, description, created_by)
  values (v_tenant, 'E-Mail gestört', 'Untersuchung läuft.', v_all) returning id into v_notice;
  insert into public.service_incident_notice_services (tenant_id, notice_id, service_id)
  values (v_tenant, v_notice, v_external), (v_tenant, v_notice, v_internal);
  if not exists (select 1 from public.service_incident_push_queue where notice_id = v_notice) then
    raise exception 'incident push: notice was not queued';
  end if;
  select coalesce(array_agg(u), '{}') into v_users from public.service_incident_push_recipients(v_notice) u;
  if v_users <> array[v_all] then
    raise exception 'incident push: wrong recipients for an external service (%)', v_users;
  end if;
  if public.service_incident_notice_internal_only(v_notice) then
    raise exception 'incident push: mixed notice counted as internal';
  end if;

  -- Noch nicht fällig (15 Sekunden Wartezeit), danach genau einmal.
  if public.service_incident_push_due()
     or jsonb_array_length(public.service_incident_push_claim(20)) <> 0 then
    raise exception 'incident push: claimed too early';
  end if;
  update public.service_incident_push_queue set created_at = created_at - interval '1 minute'
   where notice_id = v_notice;
  if not public.service_incident_push_due() then
    raise exception 'incident push: not due';
  end if;
  v_claim := public.service_incident_push_claim(20);
  if jsonb_array_length(v_claim) <> 1
     or v_claim -> 0 ->> 'title' <> 'E-Mail gestört'
     or v_claim -> 0 -> 'services' <> '["E-Mail 0374"]'::jsonb
     or v_claim -> 0 -> 'userIds' <> to_jsonb(array[v_all]) then
    raise exception 'incident push: wrong claim (%)', v_claim;
  end if;
  if jsonb_array_length(public.service_incident_push_claim(20)) <> 0 then
    raise exception 'incident push: claimed twice';
  end if;

  -- Nur interner Dienst: niemand, und für Mitarbeitende unsichtbar.
  insert into public.service_incident_notices (tenant_id, title, description, created_by)
  values (v_tenant, 'Backup gestört', 'Untersuchung läuft.', v_all) returning id into v_notice;
  insert into public.service_incident_notice_services (tenant_id, notice_id, service_id)
  values (v_tenant, v_notice, v_internal);
  if exists (select 1 from public.service_incident_push_recipients(v_notice))
     or not public.service_incident_notice_internal_only(v_notice) then
    raise exception 'incident push: internal notice reached employees';
  end if;

  -- Ohne Dienst: alle mit eingeschalteter Bestellung, auch mit Auswahl.
  insert into public.service_incident_notices (tenant_id, title, description, created_by)
  values (v_tenant, 'Allgemeine Störung', 'Untersuchung läuft.', v_all) returning id into v_notice;
  if (select count(*) from public.service_incident_push_recipients(v_notice)) <> 2
     or public.service_incident_notice_internal_only(v_notice) then
    raise exception 'incident push: notice without services not sent to all subscribers';
  end if;

  -- Gewählter Dienst trifft; alte Meldungen werden nur abgehakt.
  insert into public.service_incident_notices (tenant_id, title, description, created_by)
  values (v_tenant, 'Telefonie gestört', 'Untersuchung läuft.', v_all) returning id into v_notice;
  insert into public.service_incident_notice_services (tenant_id, notice_id, service_id)
  values (v_tenant, v_notice, v_other);
  if (select count(*) from public.service_incident_push_recipients(v_notice)) <> 2 then
    raise exception 'incident push: chosen service did not match';
  end if;
  update public.service_incident_push_queue set created_at = created_at - interval '2 hours'
   where processed_at is null;
  if jsonb_array_length(public.service_incident_push_claim(20)) <> 0 then
    raise exception 'incident push: stale notices were sent';
  end if;
  if exists (select 1 from public.service_incident_push_queue where processed_at is null) then
    raise exception 'incident push: stale notices were kept';
  end if;

  -- Eine bereits behobene Meldung wird nicht eingereiht.
  insert into public.service_incident_notices (tenant_id, title, description, status, resolved_at, created_by)
  values (v_tenant, 'Schon behoben', 'Erledigt.', 'resolved', timezone('utc', now()), v_all)
  returning id into v_notice;
  if exists (select 1 from public.service_incident_push_queue where notice_id = v_notice) then
    raise exception 'incident push: resolved notice queued';
  end if;

  if has_table_privilege('authenticated', 'public.service_incident_push_subscriptions', 'select')
     or has_function_privilege('authenticated', 'public.service_incident_push_claim(integer)', 'execute') then
    raise exception 'incident push: reachable for authenticated';
  end if;
  raise notice 'service audience and incident push checks ran';
end;
$$;
rollback;
SQL

# 0375: SNMP-Zugangsdaten pro Gerät und Sonde; Geheimnisse im Vault.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
-- Ersatz für den Supabase Vault in der lokalen Prüfung.
create schema if not exists vault;
create table if not exists vault.secrets (id uuid primary key default gen_random_uuid(), secret text not null);
create or replace view vault.decrypted_secrets as select id, secret as decrypted_secret from vault.secrets;
create or replace function vault.create_secret(new_secret text, new_name text default null, new_description text default '', new_key_id uuid default null)
returns uuid language sql as $f$ insert into vault.secrets (secret) values (new_secret) returning id $f$;
create or replace function vault.update_secret(secret_id uuid, new_secret text default null, new_name text default null, new_description text default null, new_key_id uuid default null)
returns void language sql as $f$ update vault.secrets set secret = new_secret where id = secret_id $f$;
do $$
declare
  v_tenant uuid;
  v_other uuid;
  v_asset uuid;
  v_agent uuid;
  v_id uuid;
  v_revision text;
  v_result jsonb;
  v_failed boolean;
begin
  select id into v_tenant from public.tenants order by created_at limit 1;
  select id into v_other from public.tenants where id <> v_tenant order by created_at limit 1;
  insert into public.assets (tenant_id, name, kind, lifecycle_state)
  values (v_tenant, 'SW-0375', 'server', 'active') returning id into v_asset;
  insert into public.asset_infrastructure (asset_id, tenant_id, category, ip_address, hostname)
  values (v_asset, v_tenant, 'switch', '10.75.0.2', 'SW-0375.example');
  insert into public.ipam_agents (tenant_id, name, token_hash)
  values (v_tenant, 'Sonde 0375', repeat('a', 64)) returning id into v_agent;

  if public.monitoring_snmp_revision(v_tenant, v_agent) <> 'none' then
    raise exception 'snmp: revision without credentials';
  end if;

  -- Gerät: SNMPv3 mit beiden Schlüsseln.
  v_id := public.monitoring_snmp_credential_save(
    v_tenant, v_asset, null, 'v3', ' nextdesk ', 'sha256', 'aes',
    '{"authKey": "auth-key-1", "privKey": "priv-key-1"}', null);
  v_revision := public.monitoring_snmp_revision(v_tenant, v_agent);
  v_result := public.monitoring_snmp_credentials_for_agent(v_tenant, v_agent);
  if v_result -> 'hosts' -> '10.75.0.2' <> '{"version":"v3","user":"nextdesk","authProtocol":"sha256","authKey":"auth-key-1","privProtocol":"aes","privKey":"priv-key-1"}'::jsonb
     or v_result -> 'hosts' -> 'sw-0375.example' is null
     or v_result -> 'default' <> 'null'::jsonb then
    raise exception 'snmp: wrong credentials for the probe (%)', v_result;
  end if;
  -- Die Tabelle selbst enthält kein Geheimnis.
  if exists (select 1 from public.monitoring_snmp_credentials c where to_jsonb(c)::text like '%auth-key-1%') then
    raise exception 'snmp: secret stored in the table';
  end if;

  -- Ohne neues Geheimnis bleibt das gespeicherte; ein neuer Schlüssel ersetzt nur diesen.
  perform pg_sleep(0.01);
  perform public.monitoring_snmp_credential_save(
    v_tenant, v_asset, null, 'v3', 'nextdesk', 'sha256', 'aes', '{"authKey": null, "privKey": "priv-key-2"}', null);
  v_result := public.monitoring_snmp_credentials_for_agent(v_tenant, v_agent) -> 'hosts' -> '10.75.0.2';
  if v_result ->> 'authKey' <> 'auth-key-1' or v_result ->> 'privKey' <> 'priv-key-2' then
    raise exception 'snmp: stored secret not kept (%)', v_result;
  end if;
  if (select count(*) from public.monitoring_snmp_credentials where asset_id = v_asset) <> 1
     or (select count(*) from vault.secrets) <> 1 then
    raise exception 'snmp: duplicate credential or secret';
  end if;

  -- Wechsel auf v2c verlangt eine Community; alte Schlüssel werden nicht übernommen.
  v_failed := false;
  begin
    perform public.monitoring_snmp_credential_save(v_tenant, v_asset, null, 'v2c', null, null, null, null, null);
  exception when invalid_parameter_value then v_failed := true;
  end;
  if not v_failed then raise exception 'snmp: v2c without community accepted'; end if;
  -- Verschlüsselung ohne Schlüssel und zu kurzer Schlüssel werden abgelehnt.
  v_failed := false;
  begin
    perform public.monitoring_snmp_credential_save(
      v_tenant, null, v_agent, 'v3', 'ro', 'sha', 'aes', '{"authKey": "long-enough"}', null);
  exception when invalid_parameter_value then v_failed := true;
  end;
  if not v_failed then raise exception 'snmp: priv protocol without key accepted'; end if;

  -- Standard der Sonde: v2c.
  perform public.monitoring_snmp_credential_save(
    v_tenant, null, v_agent, 'v2c', null, null, null, '{"community": "public-ro"}', null);
  v_result := public.monitoring_snmp_credentials_for_agent(v_tenant, v_agent);
  if v_result -> 'default' <> '{"version":"v2c","community":"public-ro"}'::jsonb then
    raise exception 'snmp: wrong default (%)', v_result;
  end if;
  if public.monitoring_snmp_revision(v_tenant, v_agent) = v_revision then
    raise exception 'snmp: revision did not change';
  end if;

  -- Fremder Mandant: weder speichern noch lesen.
  if v_other is not null then
    v_failed := false;
    begin
      perform public.monitoring_snmp_credential_save(
        v_other, v_asset, null, 'v2c', null, null, null, '{"community": "x"}', null);
    exception when foreign_key_violation then v_failed := true;
    end;
    if not v_failed then raise exception 'snmp: device of another tenant accepted'; end if;
    if public.monitoring_snmp_credentials_for_agent(v_other, v_agent) -> 'hosts' <> '{}'::jsonb then
      raise exception 'snmp: credentials visible for another tenant';
    end if;
  end if;

  -- Löschen entfernt auch den Vault-Eintrag; ebenso das Löschen des Geräts.
  if not public.monitoring_snmp_credential_delete(v_tenant, null, v_agent) then
    raise exception 'snmp: default not deleted';
  end if;
  delete from public.assets where id = v_asset;
  if exists (select 1 from public.monitoring_snmp_credentials where tenant_id = v_tenant)
     or exists (select 1 from vault.secrets) then
    raise exception 'snmp: credentials or secrets left behind';
  end if;

  if has_table_privilege('authenticated', 'public.monitoring_snmp_credentials', 'select')
     or has_function_privilege('authenticated', 'public.monitoring_snmp_credentials_for_agent(uuid, uuid)', 'execute')
     or has_table_privilege('service_role', 'public.monitoring_snmp_credentials', 'insert') then
    raise exception 'snmp: privileges too wide';
  end if;
  raise notice 'monitoring snmp credential checks ran';
end;
$$;
rollback;
SQL

# Ohne Mindestbestand (0, z. B. Software) gibt es keinen Unterbestand
# (Migration 0375): keine neue Episode, aber mit Mindestbestand weiterhin.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'a7300000-0000-4000-8000-000000000001';
  v_tenant uuid;
  v_loc uuid;
  v_with uuid;
  v_without uuid;
begin
  insert into auth.users (id) values (v_owner);
  v_tenant := public.provision_personal_workspace(v_owner, 'ohne-minimum@example.ch', 'Ohne Minimum');
  update public.tenant_feature_flags set enabled = true
  where tenant_id = v_tenant and feature_key in ('inventory.management', 'notifications.push');
  insert into public.inventory_locations (tenant_id, code, name)
  values (v_tenant, 'l1', 'L1') returning id into v_loc;
  insert into public.inventory_items (tenant_id, article_number, name, minimum_quantity, target_quantity)
  values (v_tenant, 'mit-minimum', 'Mit Minimum', 5, 10) returning id into v_with;
  insert into public.inventory_items (tenant_id, article_number, name, minimum_quantity, target_quantity)
  values (v_tenant, 'ohne-minimum', 'Software', 0, 0) returning id into v_without;
  -- Beide Artikel: Bestand 3 eingebucht und wieder ausgebucht (landet bei 0).
  perform public.inventory_apply_event(v_tenant, v_owner, gen_random_uuid(), 'movement_receipt',
    jsonb_build_array(
      jsonb_build_object('item_id', v_with, 'location_id', v_loc, 'physical_delta', 3, 'reserved_delta', 0),
      jsonb_build_object('item_id', v_without, 'location_id', v_loc, 'physical_delta', 3, 'reserved_delta', 0)),
    null, null);
  perform public.inventory_apply_event(v_tenant, v_owner, gen_random_uuid(), 'movement_issue',
    jsonb_build_array(
      jsonb_build_object('item_id', v_with, 'location_id', v_loc, 'physical_delta', -3, 'reserved_delta', 0),
      jsonb_build_object('item_id', v_without, 'location_id', v_loc, 'physical_delta', -3, 'reserved_delta', 0)),
    null, null);
  if not exists (select 1 from public.inventory_low_stock_episodes
                 where tenant_id = v_tenant and item_id = v_with) then
    raise exception 'no minimum: an article with a minimum must still open a low-stock episode';
  end if;
  if exists (select 1 from public.inventory_low_stock_episodes
             where tenant_id = v_tenant and item_id = v_without) then
    raise exception 'no minimum: an article without a minimum opened a low-stock episode';
  end if;
  raise notice 'inventory no-minimum checks ran';
end;
$$;
rollback;
SQL

# Entra-Abteilung auch für den ans Konto gebundenen Kontakt (Migration 0404).
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'a7400000-0000-4000-8000-000000000001';
  v_employee constant uuid := 'a7400000-0000-4000-8000-000000000002';
  v_manual constant uuid := 'a7400000-0000-4000-8000-000000000003';
  v_tenant uuid;
  v_portal uuid;
  v_manual_contact uuid;
  v_email_contact uuid;
begin
  insert into auth.users (id) values (v_owner), (v_employee), (v_manual);
  v_tenant := public.provision_personal_workspace(v_owner, 'entra-abteilung@example.ch', 'Entra Abteilung');
  insert into public.user_profiles (id, display_name)
  values (v_employee, 'Erika Portal'), (v_manual, 'Max Manuell')
  on conflict (id) do nothing;
  insert into public.tenant_memberships (tenant_id, user_id, status, joined_at)
  values (v_tenant, v_employee, 'active', now()), (v_tenant, v_manual, 'active', now());
  v_portal := public.ensure_ticket_user_requester(v_tenant, v_employee, 'portal');
  v_manual_contact := public.ensure_ticket_user_requester(v_tenant, v_manual, 'portal');
  insert into public.ticket_requester_profiles (requester_id, tenant_id, department)
  values (v_manual_contact, v_tenant, 'Manuell gepflegt');

  insert into public.tenant_entra_directory_people (
    tenant_id, entra_object_id, email, display_name, source_department_name, local_user_id
  ) values
    (v_tenant, 'a7400000-0000-4000-8000-000000000011', 'erika@example.ch', 'Erika Portal', 'ZD_INFRA', v_employee),
    (v_tenant, 'a7400000-0000-4000-8000-000000000012', 'max@example.ch', 'Max Manuell', 'ZD_ICT', v_manual);

  perform public.sync_entra_directory_requesters(v_tenant);

  if coalesce((select department from public.ticket_requester_profiles where requester_id = v_portal), '') <> 'ZD_INFRA' then
    raise exception 'entra department: account-bound portal contact was not initialized';
  end if;
  select id into v_email_contact from public.ticket_requesters
  where tenant_id = v_tenant and email = 'erika@example.ch';
  if coalesce((select department from public.ticket_requester_profiles where requester_id = v_email_contact), '') <> 'ZD_INFRA' then
    raise exception 'entra department: e-mail contact was not initialized';
  end if;
  if (select department from public.ticket_requester_profiles where requester_id = v_manual_contact) <> 'Manuell gepflegt' then
    raise exception 'entra department: manual department was overwritten';
  end if;
  raise notice 'entra account-bound requester department checks ran';
end;
$$;
rollback;
SQL

# Kategorien in den Einstellungen verwalten (Migration 0405).
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_owner constant uuid := 'a7500000-0000-4000-8000-000000000001';
  v_tenant uuid;
  v_department uuid;
  v_category uuid;
  v_sub uuid;
  v_overview jsonb;
begin
  insert into auth.users (id) values (v_owner);
  v_tenant := public.provision_personal_workspace(v_owner, 'kategorien@example.ch', 'Kategorien');
  perform set_config('request.jwt.claim.sub', v_owner::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_owner)::text, true);
  select id into v_department from public.departments where tenant_id = v_tenant and active limit 1;

  v_category := public.admin_save_ticket_category(v_tenant, null, v_department, null, 'Hardware', true);
  v_sub := public.admin_save_ticket_category(v_tenant, null, v_department, v_category, 'Laptop', true);
  begin
    perform public.admin_save_ticket_category(v_tenant, null, v_department, null, 'Hardware', true);
    raise exception 'category admin: duplicate name accepted';
  exception when unique_violation then null;
  end;
  begin
    perform public.admin_delete_ticket_category(v_tenant, v_category);
    raise exception 'category admin: parent with subcategory deleted';
  exception when foreign_key_violation then null;
  end;
  perform public.admin_save_ticket_category(v_tenant, v_sub, null, null, 'Notebook', false);
  if exists (select 1 from public.ticket_categories where id = v_sub and (name <> 'Notebook' or active)) then
    raise exception 'category admin: rename or deactivation failed';
  end if;

  v_overview := public.admin_ticket_category_overview(v_tenant, now() - interval '30 days', now());
  if jsonb_array_length(v_overview -> 'categories') <> 2 then
    raise exception 'category admin: overview misses categories';
  end if;
  if (public.admin_ticket_category_tickets(v_tenant, v_category, now() - interval '30 days', now()) ->> 'total')::integer <> 0 then
    raise exception 'category admin: unexpected tickets';
  end if;

  -- Verschieben (Migration 0406): ein Ticket ohne Kategorie einordnen.
  declare
    v_ticket uuid;
    v_target uuid;
    v_result jsonb;
  begin
    v_target := public.admin_save_ticket_category(v_tenant, null, v_department, null, 'Software', true);
    insert into public.tickets (tenant_id, department_id, ticket_number, subject, description, status_id, priority_id, requester_id)
    select v_tenant, v_department, 'KAT-0406-1', 'Verschieben', 'Test',
      (select id from public.ticket_statuses where tenant_id = v_tenant order by sort_order limit 1),
      (select id from public.ticket_priorities where tenant_id = v_tenant order by sort_order limit 1),
      v_owner
    returning id into v_ticket;
    v_overview := public.admin_ticket_category_overview(v_tenant, now() - interval '1 day', now() + interval '1 minute');
    if (v_overview -> 'uncategorized' -> 0 ->> 'ticketsInPeriod')::integer <> 1 then
      raise exception 'category move: uncategorized ticket not counted';
    end if;
    v_result := public.admin_move_ticket_categories(v_tenant, array[v_ticket, gen_random_uuid()], v_target, null);
    if (v_result ->> 'moved')::integer <> 1 or (v_result ->> 'skipped')::integer <> 1 then
      raise exception 'category move: unexpected result %', v_result;
    end if;
    if (select category_id from public.tickets where id = v_ticket) <> v_target
      or not exists (
        select 1 from public.ticket_events
        where ticket_id = v_ticket and event_type = 'ticket.category_changed'
          and actor_id = v_owner and payload ->> 'source' = 'category_settings'
      ) then
      raise exception 'category move: ticket or history not updated';
    end if;
    begin
      perform public.admin_move_ticket_categories(v_tenant, array[v_ticket], v_sub, null);
      raise exception 'category move: subcategory accepted as target category';
    exception when invalid_parameter_value then null;
    end;
    -- Der ganze Block wird am Ende zurückgerollt.
  end;

  perform public.admin_delete_ticket_category(v_tenant, v_sub);
  perform public.admin_delete_ticket_category(v_tenant, v_category);

  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000ff', true);
  perform set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-0000000000ff"}', true);
  begin
    perform public.admin_ticket_category_overview(v_tenant, now() - interval '30 days', now());
    raise exception 'category admin: outsider read the overview';
  exception when insufficient_privilege then null;
  end;
  raise notice 'ticket category admin checks ran';
end;
$$;
rollback;
SQL

# 0434: «Team: Ticket ohne Antwort» erst nach 3 Arbeitstagen.
psql -v ON_ERROR_STOP=1 <<'SQL'
begin;
do $$
declare
  v_mon_fri integer[] := array[1, 2, 3, 4, 5];
begin
  -- Freitag 10:00 Zürich -> Mittwoch 10:00.
  if public.add_working_days('2026-12-11 10:00 Europe/Zurich', 3, v_mon_fri, 'Europe/Zurich')
     <> '2026-12-16 10:00 Europe/Zurich'::timestamptz then
    raise exception '0434: Friday + 3 working days is not Wednesday';
  end if;
  -- Montag 09:00 -> Donnerstag 09:00.
  if public.add_working_days('2026-12-14 09:00 Europe/Zurich', 3, v_mon_fri, 'Europe/Zurich')
     <> '2026-12-17 09:00 Europe/Zurich'::timestamptz then
    raise exception '0434: Monday + 3 working days is not Thursday';
  end if;
  -- Samstag -> zählt ab Montag 00:00 -> Donnerstag 00:00.
  if public.add_working_days('2026-12-12 15:00 Europe/Zurich', 3, v_mon_fri, 'Europe/Zurich')
     <> '2026-12-17 00:00 Europe/Zurich'::timestamptz then
    raise exception '0434: Saturday start not moved to Monday';
  end if;
  -- Ohne Wochentage gilt Montag bis Freitag.
  if public.add_working_days('2026-12-11 10:00 Europe/Zurich', 3, '{}', null)
     <> '2026-12-16 10:00 Europe/Zurich'::timestamptz then
    raise exception '0434: default weekdays are not Monday to Friday';
  end if;
end;
$$;

do $$
declare
  v_ticket record;
begin
  select ticket.* into v_ticket
  from public.tickets ticket
  join public.ticket_statuses status on status.id = ticket.status_id
  where not status.is_closed and ticket.deleted_at is null
  limit 1;
  if v_ticket.id is null then
    raise notice '0434: no open ticket in fixtures, alert check skipped';
    return;
  end if;
  delete from public.supervisor_ticket_alerts where ticket_id = v_ticket.id;
  -- Reaktionszeit längst abgelaufen, aber erst 1 Tag alt: kein Hinweis.
  update public.tickets
     set created_at = timezone('utc', now()) - interval '1 day',
         response_due_at = timezone('utc', now()) - interval '20 hours',
         resolution_due_at = null, first_responded_at = null,
         sla_paused_at = null, merged_into_ticket_id = null
   where id = v_ticket.id;
  perform public.supervisor_send_ticket_alerts();
  if exists (select 1 from public.supervisor_ticket_alerts
              where ticket_id = v_ticket.id and kind = 'no_first_response') then
    raise exception '0434: no-response alert before 3 working days';
  end if;
  -- 6 Kalendertage ohne Antwort: mindestens 3 Arbeitstage, Hinweis kommt.
  update public.tickets set created_at = timezone('utc', now()) - interval '6 days'
   where id = v_ticket.id;
  perform public.supervisor_send_ticket_alerts();
  if not exists (select 1 from public.supervisor_ticket_alerts
                  where ticket_id = v_ticket.id and kind = 'no_first_response') then
    raise exception '0434: no-response alert missing after 3 working days';
  end if;
end;
$$;
rollback;
SQL

echo "PostgreSQL 16 migration and RLS integration checks passed."
