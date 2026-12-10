-- Agenten erhalten eine Mitteilung, wenn die Teamleitung eine Stichprobe
-- unter 4 oder mit Kommentar bewertet (Edge Function team-supervision).
-- Die Art ticket.quality_review gehört wie Erwähnungen zur Kategorie mention.
begin;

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
