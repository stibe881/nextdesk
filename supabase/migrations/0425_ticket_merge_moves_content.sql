-- Zusammenführen führt Tickets wirklich zusammen: Beiträge (inkl. Mails) und
-- Anhänge des Duplikats wandern ins Haupt-Ticket, seine Beschreibung steht in
-- der internen Notiz «Zusammengeführt aus …». Das Duplikat wird geschlossen
-- statt gelöst. Hatte es eine andere anfragende Person, werden seine externen
-- Beiträge und Anhänge im Haupt-Ticket intern (sonst sähe die anfragende
-- Person des Haupt-Tickets fremde Unterhaltungen). «Aufheben» stellt alles
-- zurück.
begin;

alter table public.ticket_merges
  add column if not exists moved_comment_ids uuid[] not null default '{}',
  add column if not exists moved_attachment_ids uuid[] not null default '{}',
  add column if not exists internalized_comment_ids uuid[] not null default '{}',
  add column if not exists internalized_attachment_ids uuid[] not null default '{}';

create or replace function public.ticket_merge_move_content(p_merge_id uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'pg_catalog', 'public', 'pg_temp'
as $function$
declare
  v_merge public.ticket_merges%rowtype;
  v_ticket public.tickets%rowtype;
  v_primary public.tickets%rowtype;
  v_other_requester boolean;
  v_comments uuid[] := '{}';
  v_attachments uuid[] := '{}';
  v_internal_comments uuid[] := '{}';
  v_internal_attachments uuid[] := '{}';
begin
  select * into v_merge from public.ticket_merges
   where id = p_merge_id and unmerged_at is null for update;
  if v_merge.id is null then
    raise exception 'ticket_not_merged' using errcode = 'P0002';
  end if;
  select * into v_ticket from public.tickets where id = v_merge.ticket_id;
  select * into v_primary from public.tickets where id = v_merge.primary_ticket_id;
  v_other_requester :=
    v_ticket.requester_contact_id is distinct from v_primary.requester_contact_id
    and v_ticket.requester_id is distinct from v_primary.requester_id;

  if v_other_requester then
    select coalesce(array_agg(id), '{}') into v_internal_comments
      from public.ticket_comments where ticket_id = v_ticket.id and visibility = 'external';
    select coalesce(array_agg(id), '{}') into v_internal_attachments
      from public.ticket_attachments where ticket_id = v_ticket.id and visibility = 'external';
    update public.ticket_comments set visibility = 'internal' where id = any(v_internal_comments);
    update public.ticket_attachments set visibility = 'internal' where id = any(v_internal_attachments);
  end if;

  with moved as (
    update public.ticket_comments set ticket_id = v_primary.id
     where ticket_id = v_ticket.id returning id
  ) select coalesce(array_agg(id), '{}') into v_comments from moved;
  with moved as (
    update public.ticket_attachments set ticket_id = v_primary.id
     where ticket_id = v_ticket.id returning id
  ) select coalesce(array_agg(id), '{}') into v_attachments from moved;

  update public.ticket_merges
     set moved_comment_ids = moved_comment_ids || v_comments,
         moved_attachment_ids = moved_attachment_ids || v_attachments,
         internalized_comment_ids = internalized_comment_ids || v_internal_comments,
         internalized_attachment_ids = internalized_attachment_ids || v_internal_attachments
   where id = v_merge.id;

  return jsonb_build_object(
    'comments', coalesce(array_length(v_comments, 1), 0),
    'attachments', coalesce(array_length(v_attachments, 1), 0));
end;
$function$;

revoke all on function public.ticket_merge_move_content(uuid) from public, anon, authenticated;
grant execute on function public.ticket_merge_move_content(uuid) to service_role;

CREATE OR REPLACE FUNCTION public.ticket_merge_into(p_tenant_id uuid, p_ticket_id uuid, p_primary_id uuid, p_actor_id uuid, p_source text DEFAULT 'manual'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_ticket public.tickets%rowtype;
  v_primary public.tickets%rowtype;
  v_resolved uuid;
  v_now timestamptz := timezone('utc', now());
  v_changes jsonb := '{}'::jsonb;
  v_time uuid[] := '{}';
  v_checklist uuid[] := '{}';
  v_position integer;
  v_ticket_rank integer;
  v_primary_rank integer;
  v_requester text;
  v_cursor uuid;
  v_depth integer := 0;
  v_merge_id uuid;
  v_moved jsonb;
begin
  if p_ticket_id = p_primary_id then
    raise exception 'ticket_relation_self_reference' using errcode = '22023';
  end if;
  select * into v_ticket from public.tickets
   where id = p_ticket_id and tenant_id = p_tenant_id and deleted_at is null for update;
  select * into v_primary from public.tickets
   where id = p_primary_id and tenant_id = p_tenant_id and deleted_at is null for update;
  if v_ticket.id is null or v_primary.id is null then
    raise exception 'ticket_not_found' using errcode = 'P0002';
  end if;
  if v_ticket.merged_into_ticket_id is not null or v_primary.merged_into_ticket_id is not null then
    raise exception 'ticket_merge_already_set' using errcode = '23505';
  end if;
  if exists (
    select 1 from public.ticket_statuses status
     where status.id = v_primary.status_id and status.is_closed
  ) then
    raise exception 'merge_primary_ticket_closed' using errcode = '22023';
  end if;
  -- Kein Kreis: das Haupt-Ticket darf nicht (indirekt) in dieses münden.
  v_cursor := v_primary.merged_into_ticket_id;
  while v_cursor is not null and v_depth < 20 loop
    if v_cursor = v_ticket.id then
      raise exception 'ticket_merge_cycle' using errcode = '22023';
    end if;
    select merged_into_ticket_id into v_cursor from public.tickets where id = v_cursor;
    v_depth := v_depth + 1;
  end loop;

  -- 1. Das zusammengeführte Ticket: Verweis und geschlossen (nicht gelöst:
  -- die Arbeit geht im Haupt-Ticket weiter und zählt dort).
  select id into v_resolved from public.ticket_statuses
   where tenant_id = p_tenant_id and key = 'closed' and is_closed;
  if v_resolved is null then
    select id into v_resolved from public.ticket_statuses
     where tenant_id = p_tenant_id and key = 'resolved' and is_closed;
  end if;
  update public.tickets
     set merged_into_ticket_id = v_primary.id,
         status_id = coalesce(v_resolved, status_id),
         closed_at = case when v_resolved is not null then v_now else closed_at end,
         waiting_since = case when v_resolved is not null then null else waiting_since end
   where id = v_ticket.id;

  -- 2. Priorität: die höhere gilt.
  select sort_order into v_ticket_rank from public.ticket_priorities where id = v_ticket.priority_id;
  select sort_order into v_primary_rank from public.ticket_priorities where id = v_primary.priority_id;
  if coalesce(v_ticket_rank, -1) > coalesce(v_primary_rank, -1) then
    v_changes := v_changes || jsonb_build_object('priorityId', v_primary.priority_id);
    v_primary.priority_id := v_ticket.priority_id;
  end if;
  -- Fristen: die frühere gilt (nur offene Fristen).
  if v_ticket.resolution_due_at is not null
     and (v_primary.resolution_due_at is null or v_ticket.resolution_due_at < v_primary.resolution_due_at) then
    v_changes := v_changes || jsonb_build_object('resolutionDueAt', v_primary.resolution_due_at);
    v_primary.resolution_due_at := v_ticket.resolution_due_at;
  end if;
  if v_primary.first_responded_at is null and v_ticket.first_responded_at is null
     and v_ticket.response_due_at is not null
     and (v_primary.response_due_at is null or v_ticket.response_due_at < v_primary.response_due_at) then
    v_changes := v_changes || jsonb_build_object('responseDueAt', v_primary.response_due_at);
    v_primary.response_due_at := v_ticket.response_due_at;
  end if;
  -- Zuweisung und Team: übernehmen, wenn im Haupt-Ticket leer.
  if v_primary.assigned_team_id is null and v_ticket.assigned_team_id is not null
     and exists (
       select 1 from public.teams team
        where team.id = v_ticket.assigned_team_id and team.active
          and team.department_id = v_primary.department_id
     ) then
    v_changes := v_changes || jsonb_build_object('assignedTeamId', null);
    v_primary.assigned_team_id := v_ticket.assigned_team_id;
  end if;
  if v_primary.assigned_agent_id is null and v_ticket.assigned_agent_id is not null
     and v_primary.department_id = v_ticket.department_id then
    v_changes := v_changes || jsonb_build_object('assignedAgentId', null);
    v_primary.assigned_agent_id := v_ticket.assigned_agent_id;
  end if;
  -- Kategorie: übernehmen, wenn im Haupt-Ticket leer.
  if v_primary.category_id is null and v_ticket.category_id is not null then
    v_changes := v_changes || jsonb_build_object('categoryId', null);
    v_primary.category_id := v_ticket.category_id;
    v_primary.subcategory_id := v_ticket.subcategory_id;
  end if;
  update public.tickets
     set priority_id = v_primary.priority_id,
         resolution_due_at = v_primary.resolution_due_at,
         response_due_at = v_primary.response_due_at,
         assigned_team_id = v_primary.assigned_team_id,
         assigned_agent_id = v_primary.assigned_agent_id,
         category_id = v_primary.category_id,
         subcategory_id = v_primary.subcategory_id
   where id = v_primary.id;

  -- Geräte und Zusatzfelder ergänzen (Vorhandenes bleibt).
  insert into public.ticket_assets (tenant_id, ticket_id, asset_id, linked_by)
  select tenant_id, v_primary.id, asset_id, p_actor_id
    from public.ticket_assets where ticket_id = v_ticket.id
  on conflict do nothing;
  insert into public.ticket_custom_field_values (
    ticket_id, tenant_id, definition_id, text_value, number_value, date_value, boolean_value, select_value, updated_at)
  select v_primary.id, value.tenant_id, value.definition_id, value.text_value, value.number_value,
         value.date_value, value.boolean_value, value.select_value, v_now
    from public.ticket_custom_field_values value
   where value.ticket_id = v_ticket.id
     and not exists (
       select 1 from public.ticket_custom_field_values existing
        where existing.ticket_id = v_primary.id and existing.definition_id = value.definition_id)
  on conflict do nothing;

  -- Zeiterfassung und offene Checklistenpunkte wandern mit.
  with moved as (
    update public.ticket_time_entries set ticket_id = v_primary.id
     where ticket_id = v_ticket.id returning id
  ) select coalesce(array_agg(id), '{}') into v_time from moved;
  select coalesce(max(position), 0) into v_position
    from public.ticket_checklist_items where ticket_id = v_primary.id;
  with candidates as (
    select id, row_number() over (order by position, created_at) as rn
      from public.ticket_checklist_items
     where ticket_id = v_ticket.id and completed_at is null
  ), moved as (
    update public.ticket_checklist_items item
       set ticket_id = v_primary.id, position = v_position + candidates.rn
      from candidates where item.id = candidates.id
    returning item.id
  ) select coalesce(array_agg(id), '{}') into v_checklist from moved;

  -- Interne Notiz im Haupt-Ticket.
  select coalesce(nullif(btrim(requester.display_name), ''), requester.email)
    into v_requester
    from public.ticket_requesters requester
   where requester.id = v_ticket.requester_contact_id;
  if p_actor_id is not null then
    insert into public.ticket_comments (ticket_id, author_id, visibility, body)
    values (
      v_primary.id, p_actor_id, 'internal',
      format('Zusammengeführt aus %s «%s»%s.', v_ticket.ticket_number, v_ticket.subject,
        case when v_requester is not null then format(' (gemeldet von %s)', v_requester) else '' end)
      || case when nullif(btrim(coalesce(v_ticket.description, '')), '') is not null
           then E'\n\nBeschreibung:\n' || left(v_ticket.description, 20000) else '' end
    );
  end if;

  insert into public.ticket_merges (
    tenant_id, ticket_id, primary_ticket_id, previous_status_id, moved_time_entry_ids,
    moved_checklist_item_ids, primary_changes, source, merged_by)
  values (
    p_tenant_id, v_ticket.id, v_primary.id, v_ticket.status_id, v_time, v_checklist,
    v_changes, coalesce(p_source, 'manual'), p_actor_id)
  returning id into v_merge_id;

  -- Unterhaltung und Anhänge wandern ins Haupt-Ticket.
  v_moved := public.ticket_merge_move_content(v_merge_id);

  insert into public.ticket_events (ticket_id, actor_id, event_type, payload)
  values
    (v_ticket.id, p_actor_id, 'ticket.merged',
     jsonb_build_object('primaryTicketId', v_primary.id, 'statusAutomaticallyUpdated', v_resolved is not null, 'source', p_source)),
    (v_primary.id, p_actor_id, 'ticket.merge_received',
     jsonb_build_object('mergedTicketId', v_ticket.id, 'statusAutomaticallyUpdated', v_resolved is not null,
       'source', p_source, 'adopted', v_changes,
       'movedTimeEntries', coalesce(array_length(v_time, 1), 0),
       'movedChecklistItems', coalesce(array_length(v_checklist, 1), 0),
       'movedComments', v_moved -> 'comments',
       'movedAttachments', v_moved -> 'attachments'));

  return jsonb_build_object(
    'merged', true,
    'statusAutomaticallyUpdated', v_resolved is not null,
    'adopted', v_changes,
    'movedTimeEntries', coalesce(array_length(v_time, 1), 0),
    'movedChecklistItems', coalesce(array_length(v_checklist, 1), 0),
    'movedComments', v_moved -> 'comments',
    'movedAttachments', v_moved -> 'attachments');
end;
$function$;

CREATE OR REPLACE FUNCTION public.ticket_unmerge(p_tenant_id uuid, p_ticket_id uuid, p_actor_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_merge public.ticket_merges%rowtype;
  v_ticket public.tickets%rowtype;
  v_primary_number text;
  v_status uuid;
  v_closed boolean;
begin
  select * into v_ticket from public.tickets
   where id = p_ticket_id and tenant_id = p_tenant_id and deleted_at is null for update;
  if v_ticket.id is null or v_ticket.merged_into_ticket_id is null then
    raise exception 'ticket_not_merged' using errcode = 'P0002';
  end if;
  select * into v_merge from public.ticket_merges
   where ticket_id = p_ticket_id and tenant_id = p_tenant_id and unmerged_at is null
   order by merged_at desc limit 1;

  -- Status vor dem Zusammenführen; «Neu» geht nicht zurück (Statusregel),
  -- dann wie geschlossene Status «In Bearbeitung».
  v_status := v_merge.previous_status_id;
  select is_closed or key = 'new' into v_closed from public.ticket_statuses where id = v_status;
  if v_status is null or coalesce(v_closed, true) then
    select id into v_status from public.ticket_statuses
     where tenant_id = p_tenant_id and key = 'in_progress' and not is_closed limit 1;
  end if;
  update public.tickets
     set merged_into_ticket_id = null,
         status_id = coalesce(v_status, status_id),
         closed_at = null,
         resolved_at = null
   where id = v_ticket.id;

  if v_merge.id is not null then
    update public.ticket_time_entries set ticket_id = v_ticket.id
     where id = any(v_merge.moved_time_entry_ids) and ticket_id = v_merge.primary_ticket_id;
    update public.ticket_checklist_items set ticket_id = v_ticket.id
     where id = any(v_merge.moved_checklist_item_ids) and ticket_id = v_merge.primary_ticket_id;
    -- Unterhaltung und Anhänge zurück, mit der ursprünglichen Sichtbarkeit.
    update public.ticket_comments set ticket_id = v_ticket.id
     where id = any(v_merge.moved_comment_ids) and ticket_id = v_merge.primary_ticket_id;
    update public.ticket_comments set visibility = 'external'
     where id = any(v_merge.internalized_comment_ids) and ticket_id = v_ticket.id;
    update public.ticket_attachments set ticket_id = v_ticket.id
     where id = any(v_merge.moved_attachment_ids) and ticket_id = v_merge.primary_ticket_id;
    update public.ticket_attachments set visibility = 'external'
     where id = any(v_merge.internalized_attachment_ids) and ticket_id = v_ticket.id;
    update public.ticket_merges set unmerged_at = timezone('utc', now()), unmerged_by = p_actor_id
     where id = v_merge.id;
  end if;

  select ticket_number into v_primary_number from public.tickets where id = v_ticket.merged_into_ticket_id;
  if p_actor_id is not null then
    insert into public.ticket_comments (ticket_id, author_id, visibility, body)
    values (v_ticket.merged_into_ticket_id, p_actor_id, 'internal',
      format('Zusammenführung mit %s «%s» aufgehoben.', v_ticket.ticket_number, v_ticket.subject));
  end if;
  insert into public.ticket_events (ticket_id, actor_id, event_type, payload)
  values
    (v_ticket.id, p_actor_id, 'ticket.unmerged', jsonb_build_object('primaryTicketId', v_ticket.merged_into_ticket_id)),
    (v_ticket.merged_into_ticket_id, p_actor_id, 'ticket.unmerge_received', jsonb_build_object('mergedTicketId', v_ticket.id));
  return jsonb_build_object('unmerged', true, 'primaryTicketNumber', v_primary_number);
end;
$function$;

commit;
