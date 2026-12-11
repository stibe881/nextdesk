-- Antwort auf eine interne Notiz: Die neue Notiz verweist auf die beantwortete
-- (ticket_comments.reply_to_comment_id), und die Person, die die beantwortete
-- Notiz geschrieben hat, erhält die Mitteilung ticket.note_reply (Kategorie
-- mention, wie Erwähnungen).
begin;
set local search_path = pg_catalog, public;

alter table public.ticket_comments
  add column if not exists reply_to_comment_id uuid
    references public.ticket_comments(id) on delete set null;

create index if not exists ticket_comments_reply_to_idx
  on public.ticket_comments (reply_to_comment_id)
  where reply_to_comment_id is not null;

-- Nur interne Notizen desselben Tickets lassen sich beantworten.
create or replace function public.ticket_comments_check_reply_to()
returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.reply_to_comment_id is null then
    return new;
  end if;
  if new.reply_to_comment_id = new.id then
    raise exception 'ticket_comment_reply_invalid' using errcode = '22023';
  end if;
  if not exists (
    select 1
      from public.ticket_comments parent
     where parent.id = new.reply_to_comment_id
       and parent.ticket_id = new.ticket_id
       and parent.visibility = 'internal'
  ) then
    raise exception 'ticket_comment_reply_invalid' using errcode = '22023';
  end if;
  return new;
end;
$$;

drop trigger if exists ticket_comments_check_reply_to on public.ticket_comments;
create trigger ticket_comments_check_reply_to
  before insert or update of reply_to_comment_id on public.ticket_comments
  for each row
  when (new.reply_to_comment_id is not null)
  execute function public.ticket_comments_check_reply_to();

-- Mitteilung an die Person, deren Notiz beantwortet wurde (nicht an sich selbst).
create or replace function public.push_notify_ticket_note_reply()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_ticket record;
  v_parent_author uuid;
  v_author_name text;
  v_excerpt text;
begin
  if new.reply_to_comment_id is null then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.reply_to_comment_id is not distinct from new.reply_to_comment_id then
    return new;
  end if;
  select parent.author_id into v_parent_author
    from public.ticket_comments parent
   where parent.id = new.reply_to_comment_id;
  if v_parent_author is null or v_parent_author is not distinct from new.author_id then
    return new;
  end if;
  select ticket.tenant_id, ticket.id, ticket.ticket_number
    into v_ticket
    from public.tickets ticket
   where ticket.id = new.ticket_id;
  if not found then
    return new;
  end if;
  select profile.display_name into v_author_name
    from public.user_profiles profile
   where profile.id = new.author_id;
  -- Kurzer Auszug ohne Markup und Bildverweise.
  v_excerpt := btrim(regexp_replace(
    regexp_replace(coalesce(new.body, ''), '<[^>]*>|!\[[^\]]*\]\([^)]*\)', ' ', 'g'),
    '\s+', ' ', 'g'));
  if length(v_excerpt) > 160 then
    v_excerpt := left(v_excerpt, 157) || '…';
  end if;
  perform public.push_insert_ticket_notification(
    v_ticket.tenant_id,
    v_parent_author,
    v_ticket.id,
    'ticket.note_reply',
    jsonb_strip_nulls(jsonb_build_object(
      'ticketNumber', v_ticket.ticket_number,
      'commentId', new.id,
      'replyToCommentId', new.reply_to_comment_id,
      'authorName', v_author_name,
      'excerpt', nullif(v_excerpt, '')
    )),
    new.author_id
  );
  return new;
exception when others then
  return new;
end;
$$;

drop trigger if exists push_notify_ticket_note_reply on public.ticket_comments;
create trigger push_notify_ticket_note_reply
  after insert or update of reply_to_comment_id on public.ticket_comments
  for each row
  when (new.reply_to_comment_id is not null)
  execute function public.push_notify_ticket_note_reply();

revoke all on function public.ticket_comments_check_reply_to() from public, anon, authenticated;
revoke all on function public.push_notify_ticket_note_reply() from public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.push_notification_category(p_kind text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE STRICT
 SET search_path TO 'pg_catalog'
AS $function$
  select case
    when p_kind = 'ticket.assigned' then 'assigned'
    when p_kind = 'ticket.requester_reply' then 'requester_reply'
    when p_kind = 'ticket.support_reply' then 'support_reply'
    when p_kind = 'ticket.requester_reminder' then 'support_reply'
    when p_kind = 'ticket.mention' then 'mention'
    -- Antwort auf eine eigene interne Notiz.
    when p_kind = 'ticket.note_reply' then 'mention'
    when p_kind in ('ticket.supervisor_request', 'ticket.supervisor_answer') then 'mention'
    when p_kind like 'ticket.watch.%' then 'mention'
    -- Qualitätsprüfung der Teamleitung (Bewertung unter 4 oder mit Kommentar).
    when p_kind = 'ticket.quality_review' then 'mention'
    when p_kind = 'ticket.resolved' then 'resolved'
    when p_kind = 'ticket.kudos' then 'resolved'
    when p_kind = 'ticket.approval.requested' then 'approval'
    when p_kind = 'ticket.follow_up_due' then 'follow_up'
    when p_kind = 'ticket.rule_reminder' then 'follow_up'
    when p_kind in ('ticket.vendor_reminder', 'ticket.children_done') then 'follow_up'
    when p_kind = 'ticket.escalation_opened' then 'escalation'
    when p_kind = 'ticket.security_report' then 'security_report'
    -- Security cases: overdue, «clicked», campaign.
    when p_kind in ('security.case_overdue', 'security.case_clicked', 'security.campaign')
      then 'security_case'
    when p_kind like 'ticket.sla.%' then 'sla'
    when p_kind = 'contract.deadline' then 'contract_deadline'
    when p_kind in ('inventory.low_stock', 'inventory.reorder', 'inventory.count_due')
      then 'inventory_low_stock'
    -- Includes loan_due, loan_overdue and approval_reminder.
    when p_kind like 'shop.order.%' then 'shop'
    when p_kind like 'service_task.%' then 'service_task'
    when p_kind = 'infrastructure.due' then 'infrastructure'
    -- IP address management; monitoring.ipam_finding is the older kind.
    when p_kind in ('ipam.finding', 'ipam.agent_offline', 'ipam.reservation_expiring',
                    'monitoring.ipam_finding') then 'ipam'
    -- monitoring.incident and later monitoring.incident.* kinds.
    when p_kind like 'monitoring.%' then 'incident'
    when p_kind like 'project.%' then 'assigned'
    when p_kind like 'onboarding.%' then 'assigned'
    else null
  end;
$function$;

commit;
