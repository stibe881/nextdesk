import { withSupabase } from "@supabase/server";
import {
  buildApnsPayload,
  isApnsConfigured,
  sendApns,
} from "../_shared/apns.ts";
import { unreadNotificationCount } from "../_shared/notification-badge.ts";
import { loadFormality } from "../_shared/formality.ts";
import {
  isInventoryNotificationKind,
  isIpamNotificationKind,
  isSecurityCaseNotificationKind,
  type NotificationCategory,
  notificationCategory,
} from "../_shared/notification-kinds.ts";

type Environment = "production" | "development";
type Device = { id: string; token: string; environment: Environment };
type ClaimRow = {
  outbox_id: string;
  tenant_id: string;
  user_id: string;
  notification_id: string | null;
  source_type: "ticket" | "contract";
  ticket_id: string | null;
  contract_id: string | null;
  kind: string;
  ticket_number: string | null;
  subject: string | null;
  delivery_mode: "immediate" | "summary";
  devices: unknown;
};
type Delivery = { status: number; reason?: string };

function response(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function devices(value: unknown): Device[] {
  if (!Array.isArray(value)) return [];
  const found = new Map<string, Device>();
  for (const item of value) {
    if (
      typeof item === "object" &&
      item !== null &&
      typeof item.id === "string" &&
      typeof item.token === "string" &&
      (item.environment === "production" || item.environment === "development")
    ) {
      found.set(item.id, {
        id: item.id,
        token: item.token,
        environment: item.environment,
      });
    }
  }
  return [...found.values()];
}

type Category = NotificationCategory;

/** Preference category of a kind (same mapping as the database). */
function category(kind: string): Category | null {
  return notificationCategory(kind);
}

export function payloadKind(
  kind: string,
  fallback: Category,
):
  | Exclude<Category, "security_case">
  | "department_question_asked"
  | "department_question_answered"
  | "supervisor_request"
  | "supervisor_answer"
  | "watched"
  | "rule_reminder"
  | "vendor_reminder"
  | "requester_reminder"
  | "children_done"
  | "kudos"
  | "quality_review"
  | "note_reply"
  | "project"
  | "onboarding"
  | "security_report" {
  // Same setting as assigned tickets, but its own wording.
  if (kind.startsWith("project.")) return "project";
  if (kind.startsWith("onboarding.")) return "onboarding";
  if (kind === "ticket.department_question.asked") {
    return "department_question_asked";
  }
  if (kind === "ticket.department_question.answered") {
    return "department_question_answered";
  }
  if (kind === "ticket.supervisor_request") return "supervisor_request";
  if (kind === "ticket.supervisor_answer") return "supervisor_answer";
  if (kind.startsWith("ticket.watch.")) return "watched";
  if (kind === "ticket.rule_reminder") return "rule_reminder";
  if (kind === "ticket.vendor_reminder") return "vendor_reminder";
  if (kind === "ticket.requester_reminder") return "requester_reminder";
  if (kind === "ticket.children_done") return "children_done";
  if (kind === "ticket.kudos") return "kudos";
  if (kind === "ticket.quality_review") return "quality_review";
  if (kind === "ticket.note_reply") return "note_reply";
  if (kind === "ticket.security_report") return "security_report";
  // Phishing-/Junk-Fälle haben eine eigene Einstellung, aber denselben Mitteilungstext.
  if (isSecurityCaseNotificationKind(kind)) return "security_report";
  return fallback === "security_case" ? "security_report" : fallback;
}

function invalidDevice(result: Delivery): boolean {
  return (
    result.status === 410 ||
    (result.status === 400 &&
      ["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"].includes(
        result.reason ?? "",
      ))
  );
}

function transient(result: Delivery): boolean {
  return result.status === 0 || result.status === 429 || result.status >= 500;
}

function deliveryCode(result: Delivery): string {
  return (result.reason ?? String(result.status || "network_error")).slice(
    0,
    200,
  );
}

async function updateDeviceForDelivery(
  admin: any,
  device: Device,
  result: Delivery,
): Promise<void> {
  if (result.status === 200) {
    await admin
      .from("push_devices")
      .update({ last_sent_at: new Date().toISOString() })
      .eq("id", device.id)
      .eq("enabled", true);
  } else if (invalidDevice(result)) {
    await admin
      .from("push_devices")
      .update({ enabled: false, disabled_reason: "apns_unregistered" })
      .eq("id", device.id);
  }
}

async function retryOrFail(
  admin: any,
  outboxId: string,
  code: string,
): Promise<void> {
  const { data, error } = await admin
    .from("push_outbox")
    .select("attempts")
    .eq("id", outboxId)
    .eq("status", "sending")
    .maybeSingle();
  if (error || !data) return;
  await admin
    .from("push_outbox")
    .update({
      status: data.attempts >= 3 ? "failed" : "pending",
      last_error: code,
      claimed_at: null,
    })
    .eq("id", outboxId)
    .eq("status", "sending");
}

async function completeForDeliveries(
  admin: any,
  row: ClaimRow,
  results: Delivery[],
): Promise<void> {
  if (results.some((result) => result.status === 200)) {
    await admin
      .from("push_outbox")
      .update({
        status: "sent",
        sent_at: new Date().toISOString(),
        last_error: null,
      })
      .eq("id", row.outbox_id)
      .eq("status", "sending");
    return;
  }
  const transientResult = results.find(transient);
  if (transientResult) {
    await retryOrFail(admin, row.outbox_id, deliveryCode(transientResult));
    return;
  }
  const terminalResult = results[0];
  await admin
    .from("push_outbox")
    .update({
      status: "failed",
      last_error: terminalResult
        ? deliveryCode(terminalResult)
        : "no_active_devices",
    })
    .eq("id", row.outbox_id)
    .eq("status", "sending");
}

async function skip(
  admin: any,
  outboxId: string,
  reason: "apns_not_configured",
): Promise<void> {
  await admin
    .from("push_outbox")
    .update({ status: "skipped", last_error: reason })
    .eq("id", outboxId)
    .eq("status", "sending");
}

export async function ticketNotificationRecipientAuthorized(
  admin: any,
  row: ClaimRow,
): Promise<boolean> {
  if (row.source_type !== "ticket") return true;
  if (!row.ticket_id) {
    // One rule for every kind without a ticket (shop, service tasks,
    // incidents, infrastructure, inventory, IP addresses, security cases),
    // shared with the database queue.
    const { data, error } = await admin.rpc(
      "push_non_ticket_recipient_authorized",
      {
        p_tenant_id: row.tenant_id,
        p_user_id: row.user_id,
        p_kind: row.kind,
      },
    );
    return !error && data === true;
  }
  const { data, error } = await admin.rpc(
    "ticket_notification_recipient_authorized",
    {
      p_tenant_id: row.tenant_id,
      p_ticket_id: row.ticket_id,
      p_user_id: row.user_id,
    },
  );
  return !error && data === true;
}

async function skipUnauthorizedRecipient(
  admin: any,
  row: ClaimRow,
): Promise<void> {
  await admin
    .from("push_outbox")
    .update({
      status: "skipped",
      last_error: "recipient_not_authorized",
      claimed_at: null,
    })
    .eq("id", row.outbox_id)
    .eq("status", "sending");
}

async function notificationPayload(
  admin: any,
  notificationId: string | null,
): Promise<Record<string, unknown>> {
  if (!notificationId) return {};
  const { data: notification } = await admin
    .from("ticket_notifications")
    .select("payload")
    .eq("id", notificationId)
    .maybeSingle();
  const payload = notification?.payload;
  return typeof payload === "object" &&
    payload !== null &&
    !Array.isArray(payload)
    ? payload
    : {};
}

function payloadText(
  payload: Record<string, unknown>,
  key: string,
  max = 120,
): string | undefined {
  const value = payload[key];
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, max)
    : undefined;
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Push fields of IPAM notifications (no personal data). */
export function ipamFields(
  kind: string,
  payload: Record<string, unknown>,
): Record<string, string> {
  const event =
    kind === "ipam.agent_offline"
      ? "agent_offline"
      : kind === "ipam.reservation_expiring"
        ? "reservation_expiring"
        : "finding";
  const fields: Record<string, string> = { ipamEvent: event };
  const title = payloadText(payload, "title");
  const number = payloadText(payload, "number", 60);
  const address = payloadText(payload, "address", 45);
  const severity = payloadText(payload, "severity", 20);
  const agentName = payloadText(payload, "agentName");
  const reservedUntil = payloadText(payload, "reservedUntil", 10);
  if (title) fields.ipamTitle = title;
  if (number) fields.ipamNumber = number;
  if (address) fields.ipamAddress = address;
  if (severity) fields.ipamSeverity = severity;
  if (agentName) fields.ipamAgentName = agentName;
  if (reservedUntil) fields.dueOn = reservedUntil;
  const assetId = payloadText(payload, "assetId", 36);
  if (assetId && UUID.test(assetId)) fields.assetId = assetId;
  return fields;
}

/** Push fields of security case notifications (no reporter address). */
export function securityCaseFields(
  kind: string,
  payload: Record<string, unknown>,
): Record<string, string | number> {
  const event =
    kind === "security.case_clicked"
      ? "clicked"
      : kind === "security.case_overdue"
        ? "overdue"
        : "campaign";
  const fields: Record<string, string | number> = { securityEvent: event };
  const count = payload.reporterCount ?? payload.count;
  if (typeof count === "number" && Number.isInteger(count) && count > 0) {
    fields.securityCount = count;
  }
  const escalated =
    payload.escalated === true || payload.stage === "supervisor";
  if (event === "overdue" && escalated) fields.securityEscalated = "1";
  return fields;
}

/** Opaque ids the app opens for inventory notifications (no names). */
export function inventoryTargetFields(
  payload: Record<string, unknown>,
): Record<string, string> {
  const fields: Record<string, string> = {};
  const itemId = payloadText(payload, "inventoryItemId", 36);
  const locationId = payloadText(payload, "inventoryLocationId", 36);
  if (itemId && UUID.test(itemId)) fields.inventoryItemId = itemId;
  if (locationId && UUID.test(locationId)) {
    fields.inventoryLocationId = locationId;
  }
  return fields;
}

/** Push fields of inventory reminders. */
export function inventoryFields(
  kind: string,
  payload: Record<string, unknown>,
): Record<string, string> {
  const fields: Record<string, string> = {
    inventoryEvent: kind === "inventory.count_due" ? "count_due" : "reorder",
  };
  const name =
    payloadText(payload, "itemName") ??
    payloadText(payload, "locationName") ??
    payloadText(payload, "title");
  if (name) fields.inventoryName = name;
  return fields;
}

async function deliverSingle(admin: any, row: ClaimRow): Promise<void> {
  if (!(await ticketNotificationRecipientAuthorized(admin, row))) {
    await skipUnauthorizedRecipient(admin, row);
    return;
  }
  const preferenceCategory = category(row.kind);
  if (!preferenceCategory) {
    await admin
      .from("push_outbox")
      .update({ status: "skipped", last_error: "unsupported_kind" })
      .eq("id", row.outbox_id)
      .eq("status", "sending");
    return;
  }
  const currentDevices = devices(row.devices);
  if (currentDevices.length === 0) {
    await completeForDeliveries(admin, row, []);
    return;
  }
  let shop:
    | {
        shopEvent: string;
        orderId?: string;
        orderNumber?: string;
        shopEscalated?: boolean;
        shopDeliveryMethod?: string;
        shopDeliveryLocation?: string;
      }
    | {} = {};
  if (preferenceCategory === "shop" && row.notification_id) {
    const { data: notification } = await admin
      .from("ticket_notifications")
      .select("payload")
      .eq("id", row.notification_id)
      .maybeSingle();
    const payload = notification?.payload ?? {};
    shop = {
      shopEvent: row.kind.slice("shop.order.".length),
      ...(typeof payload.orderId === "string"
        ? { orderId: payload.orderId }
        : {}),
      ...(typeof payload.orderNumber === "string"
        ? { orderNumber: payload.orderNumber }
        : {}),
      ...(typeof payload.deliveryMethod === "string"
        ? { shopDeliveryMethod: payload.deliveryMethod }
        : {}),
      ...(typeof payload.deliveryLocation === "string"
        ? { shopDeliveryLocation: payload.deliveryLocation }
        : {}),
      // Eskalation: an Vorgesetzte (audience manager) bzw. Stellvertretung
      // (audience deputy) – siehe shop_send_reminders (0314).
      ...(payload.escalated === true ||
      payload.audience === "manager" ||
      payload.audience === "deputy"
        ? { shopEscalated: true }
        : {}),
    };
  }
  let serviceTask:
    | {
        serviceTaskEvent: string;
        serviceTaskTitle?: string;
        occurrenceId?: string;
      }
    | {} = {};
  if (preferenceCategory === "service_task" && row.notification_id) {
    const { data: notification } = await admin
      .from("ticket_notifications")
      .select("payload")
      .eq("id", row.notification_id)
      .maybeSingle();
    const payload = notification?.payload ?? {};
    serviceTask = {
      serviceTaskEvent: row.kind.slice("service_task.".length),
      ...(typeof payload.title === "string"
        ? { serviceTaskTitle: payload.title }
        : {}),
      ...(typeof payload.occurrenceId === "string"
        ? { occurrenceId: payload.occurrenceId }
        : {}),
    };
  }
  let project: Record<string, string | number> = {};
  if (row.kind.startsWith("project.") && row.notification_id) {
    const { data: notification } = await admin
      .from("ticket_notifications")
      .select("payload")
      .eq("id", row.notification_id)
      .maybeSingle();
    const payload = notification?.payload ?? {};
    project = { projectEvent: row.kind.slice("project.".length) };
    for (const [from, to] of [
      ["projectId", "projectId"],
      ["projectTitle", "projectTitle"],
      ["taskId", "projectTaskId"],
      ["taskTitle", "projectTaskTitle"],
    ]) {
      if (typeof payload[from] === "string") project[to] = payload[from];
    }
    if (Number.isInteger(payload.taskCount)) {
      project.projectTaskCount = payload.taskCount;
    }
  }
  let onboarding: Record<string, string | string[] | number> = {};
  if (row.kind.startsWith("onboarding.") && row.notification_id) {
    const { data: notification } = await admin
      .from("ticket_notifications")
      .select("payload")
      .eq("id", row.notification_id)
      .maybeSingle();
    const payload = notification?.payload ?? {};
    for (const [from, to] of [
      ["entryId", "onboardingEntryId"],
      ["employeeName", "onboardingEmployeeName"],
      ["entryKind", "onboardingEntryKind"],
      ["delegatedFor", "onboardingDelegatedFor"],
    ]) {
      if (typeof payload[from] === "string") onboarding[to] = payload[from];
    }
    if (Array.isArray(payload.names)) {
      onboarding.onboardingErrorNames = payload.names
        .filter((name: unknown): name is string => typeof name === "string")
        .slice(0, 5);
    }
    if (Number.isInteger(payload.count)) onboarding.onboardingErrorCount = payload.count;
  }
  let infrastructure: Record<string, string> = {};
  if (preferenceCategory === "infrastructure" && row.notification_id) {
    const { data: notification } = await admin
      .from("ticket_notifications")
      .select("payload")
      .eq("id", row.notification_id)
      .maybeSingle();
    const payload = notification?.payload ?? {};
    for (const [from, to] of [
      ["assetId", "assetId"],
      ["assetName", "assetName"],
      ["reason", "infrastructureReason"],
      ["dueOn", "dueOn"],
    ]) {
      if (typeof payload[from] === "string") infrastructure[to] = payload[from];
    }
  }
  // Watched tickets: what changed, and by whom.
  let ruleReminder: { ruleName?: string } = {};
  if (row.kind === "ticket.rule_reminder" && row.notification_id) {
    const { data: notification } = await admin
      .from("ticket_notifications")
      .select("payload")
      .eq("id", row.notification_id)
      .maybeSingle();
    const name = notification?.payload?.ruleName;
    if (typeof name === "string" && name.trim()) {
      ruleReminder = { ruleName: name.trim() };
    }
  }
  let vendorReminder: { vendorName?: string } = {};
  if (row.kind === "ticket.vendor_reminder" && row.notification_id) {
    const { data: notification } = await admin
      .from("ticket_notifications")
      .select("payload")
      .eq("id", row.notification_id)
      .maybeSingle();
    const name = notification?.payload?.vendorName;
    if (typeof name === "string" && name.trim()) {
      vendorReminder = { vendorName: name.trim() };
    }
  }
  let kudos: { kudosRequesterName?: string; kudosScore?: number } = {};
  if (row.kind === "ticket.kudos" && row.notification_id) {
    const { data: notification } = await admin
      .from("ticket_notifications")
      .select("payload")
      .eq("id", row.notification_id)
      .maybeSingle();
    const name = notification?.payload?.requesterName;
    const score = notification?.payload?.score;
    kudos = {
      ...(typeof name === "string" && name.trim()
        ? { kudosRequesterName: name.trim() }
        : {}),
      ...(typeof score === "number" &&
      Number.isInteger(score) &&
      score >= 1 &&
      score <= 5
        ? { kudosScore: score }
        : {}),
    };
  }
  // Quality check: only the rating; the comment stays in the app.
  let qualityReview: { qualityRating?: number } = {};
  if (row.kind === "ticket.quality_review" && row.notification_id) {
    const { data: notification } = await admin
      .from("ticket_notifications")
      .select("payload")
      .eq("id", row.notification_id)
      .maybeSingle();
    const rating = notification?.payload?.rating;
    if (
      typeof rating === "number" &&
      Number.isInteger(rating) &&
      rating >= 1 &&
      rating <= 5
    ) {
      qualityReview = { qualityRating: rating };
    }
  }
  // Incident («Störung»): number, title and why the alert was sent.
  let incident: Record<string, string> = {};
  if (
    row.kind.startsWith("monitoring.") &&
    !isIpamNotificationKind(row.kind) &&
    row.notification_id
  ) {
    const { data: notification } = await admin
      .from("ticket_notifications")
      .select("payload")
      .eq("id", row.notification_id)
      .maybeSingle();
    const payload = notification?.payload ?? {};
    for (const [from, to] of [
      ["number", "incidentNumber"],
      ["title", "incidentTitle"],
      ["reason", "incidentReason"],
      ["severity", "incidentSeverity"],
      ["incidentId", "incidentId"],
      ["source", "incidentSource"],
      ["provider", "incidentProvider"],
      ["message", "incidentMessage"],
    ]) {
      if (typeof payload[from] === "string") incident[to] = payload[from];
    }
  }
  // Security case: a reporter said they clicked (own wording, no address),
  // the verdict is overdue or several people reported the same campaign.
  let securityEvent: Record<string, string | number> = {};
  if (row.kind === "ticket.security_report" && row.notification_id) {
    const { data: notification } = await admin
      .from("ticket_notifications")
      .select("payload")
      .eq("id", row.notification_id)
      .maybeSingle();
    if (notification?.payload?.event === "clicked") {
      securityEvent = { securityEvent: "clicked" };
    }
  } else if (isSecurityCaseNotificationKind(row.kind)) {
    securityEvent = securityCaseFields(
      row.kind,
      await notificationPayload(admin, row.notification_id),
    );
  }
  // IP address management: finding, offline agent, expiring reservation.
  let ipam: Record<string, string> = {};
  if (isIpamNotificationKind(row.kind)) {
    ipam = ipamFields(
      row.kind,
      await notificationPayload(admin, row.notification_id),
    );
  }
  // Inventory: reorder and stock count reminders (low stock keeps its text).
  // Low stock keeps its neutral text but now opens the article.
  let inventory: Record<string, string> = {};
  if (isInventoryNotificationKind(row.kind)) {
    const payload = await notificationPayload(admin, row.notification_id);
    inventory = {
      ...(row.kind !== "inventory.low_stock"
        ? inventoryFields(row.kind, payload)
        : {}),
      ...inventoryTargetFields(payload),
    };
  }
  let watched: Record<string, string | boolean> = {};
  if (row.kind.startsWith("ticket.watch.") && row.notification_id) {
    const { data: notification } = await admin
      .from("ticket_notifications")
      .select("payload")
      .eq("id", row.notification_id)
      .maybeSingle();
    const payload = notification?.payload ?? {};
    const text = (key: string) =>
      typeof payload[key] === "string" && payload[key].trim()
        ? payload[key].trim()
        : undefined;
    const actorName = text("actorName") ?? text("authorName");
    const statusLabel = text("statusLabel");
    const assigneeName = text("assigneeName");
    watched = {
      watchEvent: row.kind.slice("ticket.watch.".length),
      watchInternal: payload.visibility === "internal",
      ...(actorName ? { watchActorName: actorName } : {}),
      ...(statusLabel ? { watchStatusLabel: statusLabel } : {}),
      ...(assigneeName ? { watchAssigneeName: assigneeName } : {}),
    };
  }
  // Copies for a stand-in carry the name of the absent person; mentions
  // carry the name of the person who mentioned.
  let delegated: { delegatedFromName?: string } = {};
  let mention: { mentionAuthorName?: string } = {};
  if (row.notification_id && row.ticket_id) {
    const { data: notification } = await admin
      .from("ticket_notifications")
      .select("payload")
      .eq("id", row.notification_id)
      .maybeSingle();
    const name = notification?.payload?.delegatedFromName;
    if (typeof name === "string" && name.trim()) {
      delegated = { delegatedFromName: name.trim() };
    }
    const author = notification?.payload?.authorName;
    if (
      (row.kind === "ticket.mention" || row.kind === "ticket.note_reply") &&
      typeof author === "string" &&
      author.trim()
    ) {
      mention = { mentionAuthorName: author.trim() };
    }
  }
  const badge = await unreadNotificationCount(admin, row.user_id);
  const payload = buildApnsPayload(
    {
      badge,
      ...shop,
      ...serviceTask,
      ...project,
      ...onboarding,
      ...infrastructure,
      ...watched,
      ...ruleReminder,
      ...vendorReminder,
      ...kudos,
      ...qualityReview,
      ...securityEvent,
      ...ipam,
      ...inventory,
      ...incident,
      ...delegated,
      ...mention,
      kind: payloadKind(row.kind, preferenceCategory),
      notificationKind: row.kind,
      tenantId: row.tenant_id,
      notificationId: row.notification_id ?? row.outbox_id,
      ...(row.ticket_id ? { ticketId: row.ticket_id } : {}),
      ...(row.contract_id ? { contractId: row.contract_id } : {}),
      ...(row.ticket_number ? { ticketNumber: row.ticket_number } : {}),
      subject: row.subject,
    },
    await loadFormality(admin, row.tenant_id),
  );
  const results = await Promise.all(
    currentDevices.map(async (device) => {
      const result = await sendApns(
        device.token,
        device.environment,
        payload,
        row.notification_id ?? row.outbox_id,
      );
      await updateDeviceForDelivery(admin, device, result);
      return result;
    }),
  );
  await completeForDeliveries(admin, row, results);
}

async function deliverSummary(admin: any, rows: ClaimRow[]): Promise<void> {
  const authorization = await Promise.all(
    rows.map(async (row) => ({
      row,
      authorized: await ticketNotificationRecipientAuthorized(admin, row),
    })),
  );
  const authorizedRows = authorization
    .filter((entry) => entry.authorized)
    .map((entry) => entry.row);
  await Promise.all(
    authorization
      .filter((entry) => !entry.authorized)
      .map(({ row }) => skipUnauthorizedRecipient(admin, row)),
  );
  if (authorizedRows.length === 0) return;

  const uniqueDevices = new Map<string, Device>();
  for (const row of authorizedRows) {
    for (const device of devices(row.devices)) {
      uniqueDevices.set(device.id, device);
    }
  }
  const anchor = authorizedRows[0];
  const payload = buildApnsPayload({
    kind: "summary",
    tenantId: anchor.tenant_id,
    notificationId: anchor.notification_id ?? anchor.outbox_id,
    summaryCount: authorizedRows.length,
    badge: await unreadNotificationCount(admin, anchor.user_id),
  });
  const results = await Promise.all(
    [...uniqueDevices.values()].map(async (device) => {
      const result = await sendApns(
        device.token,
        device.environment,
        payload,
        anchor.notification_id ?? anchor.outbox_id,
      );
      await updateDeviceForDelivery(admin, device, result);
      return result;
    }),
  );
  for (const row of authorizedRows) {
    await completeForDeliveries(admin, row, results);
  }
}

const handler = withSupabase(
  { auth: "none", cors: "disabled", errors: { detailed: false } },
  async (request, context) => {
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    const secret = request.headers.get("x-nextdesk-push-secret") ?? "";
    const { data: verified, error } = await context.supabaseAdmin.rpc(
      "push_verify_dispatch_secret",
      { p_secret: secret },
    );
    if (error || verified !== true) {
      return response({ error: { code: "unauthorized" } }, 401);
    }

    const [ticketAuthorizationSweep, questionAuthorizationSweep] =
      await Promise.all([
        context.supabaseAdmin.rpc("push_skip_unauthorized_ticket_outbox"),
        context.supabaseAdmin.rpc(
          "push_skip_unauthorized_department_question_outbox",
        ),
      ]);
    // Fail closed: a queue cannot be claimed if current ticket access cannot
    // be rechecked. The second sweep retains question lifecycle checks.
    if (ticketAuthorizationSweep.error || questionAuthorizationSweep.error) {
      return response({ error: { code: "authorization_check_failed" } }, 500);
    }

    const { data, error: claimError } = await context.supabaseAdmin.rpc(
      "push_claim_outbox_v2",
      { p_limit: 50 },
    );
    if (claimError) return response({ error: { code: "claim_failed" } }, 500);
    const claimed = (data ?? []) as ClaimRow[];
    if (claimed.length === 0) return response({ data: { claimed: 0 } });

    if (!isApnsConfigured()) {
      for (const row of claimed) {
        await skip(context.supabaseAdmin, row.outbox_id, "apns_not_configured");
      }
      return response({
        data: { claimed: claimed.length, skipped: claimed.length },
      });
    }

    const summaryGroups = new Map<string, ClaimRow[]>();
    for (const row of claimed) {
      if (row.delivery_mode === "summary") {
        const key = `${row.tenant_id}:${row.user_id}`;
        summaryGroups.set(key, [...(summaryGroups.get(key) ?? []), row]);
      } else {
        await deliverSingle(context.supabaseAdmin, row);
      }
    }
    for (const rows of summaryGroups.values()) {
      await deliverSummary(context.supabaseAdmin, rows);
    }
    return response({ data: { claimed: claimed.length } });
  },
);

export default {
  async fetch(request: Request): Promise<Response> {
    try {
      return await handler(request);
    } catch {
      return response({ error: { code: "dispatch_failed" } }, 500);
    }
  },
};
