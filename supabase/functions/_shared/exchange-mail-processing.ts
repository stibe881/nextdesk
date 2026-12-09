import { ExchangeMailError } from "./exchange-graph.ts";
import {
  delegatedGraphRequest,
  type DelegatedConnection,
} from "./exchange-delegated-oauth.ts";
import {
  normalizeInlineContentId,
  prepareInboundBodyWithInlineMarkers,
  resolveInboundInlineMarkers,
} from "./exchange-inline-media.ts";
import {
  extractSignatureContacts,
  forwardedHeaderIndex,
  normalizeInboundEmailText,
} from "./exchange-inbound-text.ts";
import {
  normalizeCustomerTicketEmailBranding,
  renderCustomerTicketEmail,
  type CustomerTicketEmailAction,
  type CustomerTicketEmailBrand,
  type CustomerTicketEmailKind,
} from "./customer-ticket-email-template.ts";
import { emailTemplateDefinition } from "./email-templates.ts";
import {
  ensureRequesterContact,
  nameFromAddress,
  senderName,
} from "./requester-name.ts";
import { loadEmailTemplate } from "./email-templates-store.ts";
import {
  requesterActionUrl,
  signRequesterActionToken,
} from "./requester-action-token.ts";
import { ratingLinks } from "./rating-link-token.ts";
import { processEventSpaceEmailTicketIntake } from "./event-space-email-ticket-intake.ts";
import { processOnboardingEmailTicketIntake } from "./onboarding-email-intake.ts";
import {
  phishingReportSettingsFor,
  processPhishingEmailReport,
} from "./phishing-email-intake.ts";
import { resolveTenantFeatureStates } from "./tenant-features.ts";
import { pickMailNotice, recordMailNotice } from "./requester-notices.ts";
import { routeBackupEmail } from "./backup-monitoring.ts";
import { routeAbacusImportReport } from "./abacus-import-report.ts";
import { routeBadgeMail } from "./badge-mail.ts";
import { type Formality, loadFormality, tone } from "./formality.ts";
import {
  notificationEmailText,
  notificationLinkUrl,
} from "./notification-email.ts";

const SERVICE_EMAIL = "exchange-mail-service@app.nextdesk.ch";
const APP_ORIGIN = "https://app.nextdesk.ch";
const SERVICE_NAME = "nextDesk E-Mail-Dienst";
const MAX_BODY = 48_000;
const MAX_INBOUND_ATTACHMENTS = 10;
const MAX_INBOUND_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_INBOUND_TOTAL_BYTES = 25 * 1024 * 1024;
const MAX_OUTBOUND_ATTACHMENT_BYTES = 3 * 1024 * 1024;
const BUCKET = "ticket-attachments";
const TENANT_BRANDING_BUCKET = "tenant-branding";
const MAX_TENANT_LOGO_BYTES = 2 * 1024 * 1024;
const TENANT_LOGO_CONTENT_ID = "nextdesk-tenant-brand-logo";
const ALLOWED_CONTENT_TYPES = new Set([
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "image/png",
  "image/jpeg",
  "image/webp",
]);
// Eingehend zusätzlich erlaubt: Outlook-Anhang «winmail.dat» (z. B. gemeldete
// Nachrichten von «Melden»). Ausgehend bleibt die strenge Liste.
const INBOUND_ALLOWED_CONTENT_TYPES = new Set([
  ...ALLOWED_CONTENT_TYPES,
  "application/ms-tnef",
]);
const TICKET_NUMBER_PATTERN =
  /(?:^|[^a-z0-9_-])([a-z0-9_-]{2,8}-\d{4}-\d{6})(?=$|[^a-z0-9_-])/gi;

type Admin = any;
type Row = Record<string, unknown>;
type Channel = {
  id: string;
  tenant_id: string;
  connection_id: string | null;
  access_mode: "delegated" | "legacy_rbac";
  entra_tenant_id: string;
  mailbox_address: string;
  mailbox_object_id: string | null;
  default_department_id: string | null;
  default_team_id?: string | null;
  send_acknowledgement: boolean;
  send_agent_replies: boolean;
  send_resolution: boolean;
  configuration_version: number;
  status: string;
  activated_at: string | null;
  poll_watermark: string | null;
  deleted_at: string | null;
};
type Message = {
  id: string;
  tenant_id: string;
  channel_id: string;
  exchange_configuration_version: number | null;
  direction: "inbound" | "outbound";
  kind: string | null;
  graph_message_id: string | null;
  ticket_id: string | null;
  comment_id: string | null;
  department_question_id: string | null;
  recipient_user_id: string | null;
  to_addresses: string[];
  subject?: string | null;
  attempt_count: number;
  inline_media_status?: string | null;
  inline_media_attempt_count?: number | null;
  /** Weiterleitung (0393): weitergeleitete Nachricht, leer = ursprüngliche Mail. */
  forward_source_comment_id?: string | null;
  forward_note?: string | null;
};

type InboundAttachment = {
  bytes: Uint8Array;
  contentId: string | null;
  contentType: string;
  filename: string;
  size: number;
};

/**
 * Automatic reminders (ticket lifecycle) carry signed one-click links
 * «Problem ist gelöst» / «Ich brauche noch Hilfe». Missing secrets or a
 * reminder that can no longer be answered simply send the mail without them.
 */
/** Answer button for the «did you click?» question of a security case. */
async function securityNoticeActions(
  admin: any,
  commentId: unknown,
  recipient: string | null,
): Promise<CustomerTicketEmailAction[]> {
  if (typeof commentId !== "string" || !commentId || !recipient) return [];
  const { data } = await admin
    .from("security_click_questions")
    .select("token, answer")
    .eq("comment_id", commentId)
    .eq("email", recipient.toLowerCase())
    .maybeSingle();
  const token = typeof data?.token === "string" ? data.token : null;
  if (!token || data?.answer) return [];
  return [
    {
      label: "Jetzt antworten",
      url: `${APP_ORIGIN}/#sicherheit-antwort=${encodeURIComponent(token)}`,
      primary: true,
    },
  ];
}

/**
 * Star links for the «ticket resolved» e-mail. A missing secret just sends the
 * mail without the stars.
 */
async function resolutionRatingLinks(
  admin: any,
  ticketId: string,
  tenantId: string,
): Promise<{ score: number; url: string }[]> {
  try {
    const secret = await admin.rpc("ticket_requester_action_secret");
    if (secret.error || typeof secret.data !== "string") return [];
    return await ratingLinks(APP_ORIGIN, ticketId, tenantId, secret.data);
  } catch {
    return [];
  }
}

async function reminderEmailActions(
  admin: any,
  commentId: unknown,
): Promise<CustomerTicketEmailAction[]> {
  if (typeof commentId !== "string" || !commentId) return [];
  try {
    const reminder = await admin.rpc("ticket_requester_reminder_for_comment", {
      p_comment_id: commentId,
    });
    const data = reminder.data;
    if (
      reminder.error ||
      typeof data !== "object" ||
      data === null ||
      typeof data.reminderId !== "string" ||
      typeof data.ticketId !== "string" ||
      typeof data.tenantId !== "string" ||
      typeof data.expiresAt !== "string"
    )
      return [];
    const secret = await admin.rpc("ticket_requester_action_secret");
    if (secret.error || typeof secret.data !== "string") return [];
    const expiresAt = Math.floor(Date.parse(data.expiresAt) / 1000);
    if (!Number.isFinite(expiresAt)) return [];
    const claims = {
      reminderId: data.reminderId,
      ticketId: data.ticketId,
      tenantId: data.tenantId,
      expiresAt,
    };
    const [resolved, needHelp] = await Promise.all([
      signRequesterActionToken({ ...claims, action: "resolved" }, secret.data),
      signRequesterActionToken({ ...claims, action: "need_help" }, secret.data),
    ]);
    return [
      {
        label: "Problem ist gelöst",
        url: requesterActionUrl(APP_ORIGIN, resolved),
        primary: true,
      },
      {
        label: "Ich brauche noch Hilfe",
        url: requesterActionUrl(APP_ORIGIN, needHelp),
      },
    ];
  } catch {
    return [];
  }
}

export function customerTicketEmailKindForOutbound(
  messageKind: string | null,
): CustomerTicketEmailKind | null {
  // Kopien einer Antwort an weitere Personen sehen aus wie die Antwort selbst.
  if (messageKind === "ticket_copy") return "agent_reply";
  if (messageKind === "ticket_forward") return "forward";
  // Thanks, verdict and «did you click?» for phishing reporters.
  if (messageKind === "security_notice") return "security_notice";
  if (
    messageKind === "agent_reply" ||
    messageKind === "acknowledgement" ||
    messageKind === "resolution" ||
    messageKind === "rating_reminder" ||
    messageKind === "merge_notice" ||
    messageKind === "split_notice" ||
    messageKind === "test"
  )
    return messageKind;
  return null;
}

export function supportsInlineCustomerEmailLogo(
  kind: CustomerTicketEmailKind,
): boolean {
  // Microsoft Graph accepts JSON file attachments for sendMail, but not for
  // message/reply. Threaded agent replies therefore retain colours and the
  // text brand while avoiding an unsupported CID attachment payload.
  return kind !== "agent_reply";
}

export function tenantBrandingStoragePath(
  value: unknown,
  tenantId: string,
): string | null {
  if (typeof value !== "string" || !value || !tenantId) return null;
  try {
    const url = new URL(value);
    const prefix = "/storage/v1/object/public/tenant-branding/";
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !url.pathname.startsWith(prefix)
    )
      return null;
    const path = decodeURIComponent(url.pathname.slice(prefix.length));
    const escapedTenantId = tenantId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const expected = new RegExp(
      `^tenant/${escapedTenantId}/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.(?:png|jpe?g|webp)$`,
      "i",
    );
    return expected.test(path) ? path : null;
  } catch {
    return null;
  }
}

function tenantLogoContentType(
  contentType: unknown,
  path: string,
): string | null {
  const normalized =
    typeof contentType === "string" ? contentType.toLowerCase().trim() : "";
  if (["image/png", "image/jpeg", "image/webp"].includes(normalized))
    return normalized;
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  return null;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function customerEmailBranding(
  admin: Admin,
  tenantId: string,
  portalName: string,
  includeInlineLogo: boolean,
): Promise<{ branding: CustomerTicketEmailBrand; logoAttachment: Row | null }> {
  const result = await admin
    .from("tenant_branding")
    .select("logo_path, primary_color, secondary_color, accent_color")
    .eq("tenant_id", tenantId)
    .maybeSingle();
  const row = result.error || !record(result.data) ? {} : result.data;
  const path = includeInlineLogo
    ? tenantBrandingStoragePath(row.logo_path, tenantId)
    : null;
  let logoAttachment: Row | null = null;
  if (path) {
    const logo = await admin.storage
      .from(TENANT_BRANDING_BUCKET)
      .download(path);
    if (!logo.error && logo.data) {
      const bytes = new Uint8Array(await logo.data.arrayBuffer());
      const contentType = tenantLogoContentType(logo.data.type, path);
      if (
        bytes.byteLength > 0 &&
        bytes.byteLength <= MAX_TENANT_LOGO_BYTES &&
        contentType
      ) {
        logoAttachment = {
          "@odata.type": "#microsoft.graph.fileAttachment",
          contentBytes: base64(bytes),
          contentId: TENANT_LOGO_CONTENT_ID,
          contentType,
          isInline: true,
          name: `nextdesk-logo.${contentType === "image/jpeg" ? "jpg" : contentType.slice("image/".length)}`,
        };
      }
    }
  }
  // Where no inline logo can be sent (threaded replies), the public logo URL
  // of the tenant branding is shown instead.
  const publicLogoUrl =
    !logoAttachment && tenantBrandingStoragePath(row.logo_path, tenantId)
      ? asString(row.logo_path)
      : null;
  return {
    branding: normalizeCustomerTicketEmailBranding({
      accentColor: asString(row.accent_color) ?? undefined,
      displayName: portalName,
      logoContentId: logoAttachment ? TENANT_LOGO_CONTENT_ID : null,
      logoUrl: publicLogoUrl,
      primaryColor: asString(row.primary_color) ?? undefined,
      secondaryColor: asString(row.secondary_color) ?? undefined,
    }),
    logoAttachment,
  };
}

async function delegatedConnectionForChannel(
  admin: Admin,
  channel: Channel,
): Promise<DelegatedConnection> {
  if (channel.access_mode !== "delegated" || !channel.connection_id)
    throw new ExchangeMailError("exchange_reauthorization_required", 422);
  const result = await admin
    .from("exchange_mail_connections")
    .select(
      "id, tenant_id, entra_tenant_id, connector_object_id, connector_principal, status",
    )
    .eq("id", channel.connection_id)
    .eq("tenant_id", channel.tenant_id)
    .maybeSingle();
  if (result.error || !result.data)
    throw new ExchangeMailError("exchange_reauthorization_required", 422);
  return result.data as DelegatedConnection;
}

async function graphRequestForChannel<T = Row>(
  admin: Admin,
  channel: Channel,
  path: string,
  init: RequestInit = {},
): Promise<{ data: T; headers: Headers; status: number }> {
  return await delegatedGraphRequest<T>(
    admin,
    await delegatedConnectionForChannel(admin, channel),
    path,
    init,
  );
}

function graphMailboxIdentifier(
  mailboxObjectId: string | null,
  mailboxAddress: string,
): string {
  return encodeURIComponent(mailboxObjectId ?? mailboxAddress);
}

function matchChannelTarget(query: any, channel: Channel): any {
  const matched = query
    .eq("id", channel.id)
    .eq("tenant_id", channel.tenant_id)
    .eq("configuration_version", channel.configuration_version)
    .eq("entra_tenant_id", channel.entra_tenant_id)
    .eq("mailbox_address", channel.mailbox_address);
  return channel.mailbox_object_id
    ? matched.eq("mailbox_object_id", channel.mailbox_object_id)
    : matched.is("mailbox_object_id", null);
}

async function activeChannel(
  admin: Admin,
  expected: Channel,
): Promise<Channel | null> {
  const result = await matchChannelTarget(
    admin
      .from("exchange_mail_channels")
      .select("*")
      .eq("status", "active")
      .is("deleted_at", null),
    expected,
  ).maybeSingle();
  if (result.error) throw new Error("channel_load_failed");
  return result.data as Channel | null;
}

function record(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function array(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter(record) : [];
}

function cleanText(value: unknown, fallback = "E-Mail ohne Text"): string {
  if (typeof value !== "string") return fallback;
  const text = value
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .slice(0, MAX_BODY);
  return text || fallback;
}

function emailAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const address = value.trim().toLowerCase();
  return address.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)
    ? address
    : null;
}

function emailFromPerson(value: unknown): string | null {
  if (!record(value) || !record(value.emailAddress)) return null;
  return emailAddress(value.emailAddress.address);
}

function displayNameFromAddress(address: string): string {
  return nameFromAddress(address);
}

function subject(value: unknown): string {
  const cleaned = cleanText(value, "E-Mail-Anfrage").replace(/\s+/g, " ");
  return cleaned.length >= 3 ? cleaned.slice(0, 240) : "E-Mail-Anfrage";
}

/**
 * Art der Betreffzeile: «AW:/RE:» = Antwort, «WG:/FW:/Fwd:» = Weiterleitung.
 * Weitergeleitete Mails behalten in Outlook Verlauf und Referenzen der
 * Originalmail, sind aber eine neue Anfrage.
 */
export function inboundSubjectKind(
  value: unknown,
): "reply" | "forward" | "new" {
  const text = typeof value === "string" ? value.trim() : "";
  const prefix = text
    .match(
      /^(?:\[[^\]]{0,40}\]\s*)?(re|aw|antw|sv|vs|wg|fw|fwd|tr|wtr)\s*(?:\[\d+\])?\s*:/iu,
    )?.[1]
    ?.toLowerCase();
  if (!prefix) return "new";
  return ["wg", "fw", "fwd", "tr", "wtr"].includes(prefix)
    ? "forward"
    : "reply";
}

function ticketNumbers(value: string): string[] {
  const matches = new Set<string>();
  for (const match of value.matchAll(TICKET_NUMBER_PATTERN)) {
    if (match[1]) matches.add(match[1].toUpperCase());
  }
  return [...matches];
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      "'": "&#39;",
      '"': "&quot;",
    };
    return entities[character] ?? character;
  });
}

export function internalNoticeHtmlTemplate(input: {
  text: string;
  ticketNumber: string;
  subject: string;
  portalName: string;
  attachmentNotice: boolean;
  formality?: Formality;
}): string {
  const formality = input.formality ?? "du";
  const attachment = input.attachmentNotice
    ? `<p>${tone(formality, "Einige Anhänge sind zu gross für den E-Mail-Versand. Bitte verwende das Portal.", "Einige Anhänge sind zu gross für den E-Mail-Versand. Bitte verwenden Sie das Portal.")}</p>`
    : "";
  return `<div style="font-family:Arial,sans-serif;line-height:1.5">${escapeHtml(input.text).replace(/\n/g, "<br>")}${attachment}<hr style="border:0;border-top:1px solid #ddd;margin:24px 0"><p style="color:#666;font-size:12px">${escapeHtml(input.ticketNumber)} · ${escapeHtml(input.subject)} · ${escapeHtml(input.portalName)}</p><p style="color:#666;font-size:12px">${tone(formality, "Antworte direkt auf diese E-Mail. Bitte lass die Ticketnummer im Betreff stehen.", "Antworten Sie direkt auf diese E-Mail. Bitte lassen Sie die Ticketnummer im Betreff stehen.")}</p></div>`;
}

function retryDelaySeconds(attempt: number, retryAfter?: number): number {
  const exponential = Math.min(6 * 60 * 60, 60 * 2 ** Math.max(0, attempt));
  return Math.max(exponential, retryAfter ?? 0);
}

function errorCode(error: unknown): string {
  return error instanceof ExchangeMailError
    ? error.code
    : "exchange_unavailable";
}

function safeDiagnosticCode(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,120}$/.test(value)
    ? value
    : null;
}

function internalProcessingErrorCode(error: unknown): string | null {
  const message = error instanceof Error ? error.message : "";
  if (
    /^service_identity_create_failed(?::[A-Za-z0-9._-]{1,120})?$/.test(message)
  )
    return message;
  return [
    "requester_contact_upsert_failed",
    "service_identity_lookup_failed",
    "service_identity_create_failed",
    "service_identity_profile_failed",
    "service_identity_store_failed",
    "service_identity_membership_invalid",
    "ticket_defaults_unavailable",
    "ticket_number_failed",
    "ticket_create_failed",
    "inbound_commit_failed",
    "inbound_commit_invalid",
  ].includes(message)
    ? message
    : null;
}

function isPermanent(error: unknown): boolean {
  return (
    error instanceof ExchangeMailError &&
    [
      "exchange_app_not_consented",
      "exchange_mailbox_not_found",
      "exchange_access_denied",
      "exchange_platform_not_configured",
    ].includes(error.code)
  );
}

async function updateMessage(
  admin: Admin,
  id: string,
  values: Row,
): Promise<void> {
  await admin.from("mail_messages").update(values).eq("id", id);
}

// Atomically claims a due queue entry so parallel webhook, trigger and
// maintenance runs never process the same message twice.
async function claimMessage(admin: Admin, id: string): Promise<boolean> {
  const result = await admin
    .from("mail_messages")
    .update({ processing_status: "processing" })
    .eq("id", id)
    .in("processing_status", ["pending", "failed"])
    .lte("next_attempt_at", new Date().toISOString())
    .lt("attempt_count", 6)
    .select("id");
  return (
    !result.error && Array.isArray(result.data) && result.data.length === 1
  );
}

// Entries left in "processing" by an interrupted run become retryable again;
// each recovery counts as an attempt so a crashing message cannot loop forever.
async function recoverStaleProcessing(admin: Admin): Promise<void> {
  const stale = await admin
    .from("mail_messages")
    .select("id, attempt_count")
    .eq("processing_status", "processing")
    .lt("updated_at", new Date(Date.now() - 15 * 60_000).toISOString())
    .limit(50);
  for (const item of (stale.data ?? []) as Array<{
    id: string;
    attempt_count: number | null;
  }>) {
    const attempts = Number(item.attempt_count ?? 0) + 1;
    await admin
      .from("mail_messages")
      .update({
        processing_status: "failed",
        attempt_count: attempts,
        last_error_code: "processing_timeout",
        next_attempt_at: new Date().toISOString(),
      })
      .eq("id", item.id)
      .eq("processing_status", "processing");
  }
  const staleInline = await admin
    .from("mail_messages")
    .select("id, tenant_id, inline_media_attempt_count")
    .eq("processing_status", "processed")
    .eq("inline_media_status", "processing")
    .lt("updated_at", new Date(Date.now() - 15 * 60_000).toISOString())
    .limit(50);
  for (const item of (staleInline.data ?? []) as Message[]) {
    await updateInlineMediaStatus(
      admin,
      item,
      "failed",
      "inline_media_processing_timeout",
    );
  }
}

/** Processes due inbound entries of one channel (used after authentic webhook notifications). */
export async function processDueInbound(
  admin: Admin,
  channelId: string,
): Promise<void> {
  const due = await admin
    .from("mail_messages")
    .select(
      "id, tenant_id, channel_id, exchange_configuration_version, direction, kind, graph_message_id, ticket_id, comment_id, to_addresses, attempt_count",
    )
    .eq("channel_id", channelId)
    .eq("direction", "inbound")
    .in("processing_status", ["pending", "failed"])
    .lte("next_attempt_at", new Date().toISOString())
    .lt("attempt_count", 6)
    .order("created_at")
    .limit(20);
  for (const item of (due.data ?? []) as Message[]) {
    await processInboundMessage(admin, item).catch(() => undefined);
  }
}

async function retryOrFail(
  admin: Admin,
  message: Message,
  error: unknown,
  stage = "unknown",
): Promise<void> {
  const nextAttempt = Number(message.attempt_count ?? 0) + 1;
  const code = errorCode(error);
  const retryAfter =
    error instanceof ExchangeMailError ? error.retryAfterSeconds : undefined;
  const graphErrorCode =
    error instanceof ExchangeMailError ? (error.graphErrorCode ?? null) : null;
  const terminal = isPermanent(error) || nextAttempt >= 6;
  await admin
    .from("mail_messages")
    .update({
      processing_status: "failed",
      attempt_count: nextAttempt,
      next_attempt_at: terminal
        ? new Date(253402300799000).toISOString()
        : new Date(
            Date.now() + retryDelaySeconds(nextAttempt, retryAfter) * 1000,
          ).toISOString(),
      last_error_code: code,
    })
    .eq("id", message.id)
    .eq("processing_status", "processing");
  await audit(
    admin,
    message.tenant_id,
    null,
    "exchange_mail.message.failed",
    "mail_message",
    message.id,
    {
      direction: message.direction,
      code,
      graphErrorCode,
      internalErrorCode: internalProcessingErrorCode(error),
      stage,
    },
  );
}

async function markProcessed(
  admin: Admin,
  message: Message,
  values: Row = {},
): Promise<void> {
  await updateMessage(admin, message.id, {
    processing_status: "processed",
    last_error_code: null,
    occurred_at: new Date().toISOString(),
    ...values,
  });
}

/**
 * New tickets of a mailbox go to its team (Einstellungen → Funktionen →
 * E-Mail-Kanäle). Runs after the intakes (security report, event space,
 * onboarding), which may change the department: the team is only assigned
 * while it is active and belongs to the ticket's department. Never throws.
 */
async function assignChannelTeam(
  admin: Admin,
  channel: Channel,
  ticketId: string,
): Promise<void> {
  if (!channel.default_team_id) return;
  try {
    const ticket = await admin
      .from("tickets")
      .select("department_id, assigned_team_id")
      .eq("id", ticketId)
      .eq("tenant_id", channel.tenant_id)
      .maybeSingle();
    if (
      ticket.error ||
      !ticket.data ||
      ticket.data.assigned_team_id ||
      !ticket.data.department_id
    )
      return;
    const team = await admin
      .from("teams")
      .select("id")
      .eq("id", channel.default_team_id)
      .eq("tenant_id", channel.tenant_id)
      .eq("active", true)
      .eq("department_id", ticket.data.department_id)
      .maybeSingle();
    if (team.error || !team.data) return;
    await admin
      .from("tickets")
      .update({ assigned_team_id: team.data.id })
      .eq("id", ticketId)
      .eq("tenant_id", channel.tenant_id)
      .is("assigned_team_id", null);
  } catch {
    // The ticket stays as created; the team can be assigned by hand.
  }
}

async function audit(
  admin: Admin,
  tenantId: string,
  actorId: string | null,
  action: string,
  entityType: string,
  entityId: string | null,
  metadata: Row = {},
): Promise<void> {
  // Metadata deliberately contains no email body, token, recipient, subject or address.
  await admin.from("audit_logs").insert({
    tenant_id: tenantId,
    actor_id: actorId,
    action,
    entity_type: entityType,
    entity_id: entityId,
    severity: "info",
    metadata,
  });
}

async function exchangeMailFeatureEnabled(
  admin: Admin,
  tenantId: string,
): Promise<boolean> {
  const flags = await resolveTenantFeatureStates(admin, tenantId, [
    "integrations.email",
  ]);
  return flags?.["integrations.email"] === true;
}

export async function ensureExchangeMailServiceIdentity(
  admin: Admin,
): Promise<string> {
  const existing = await admin.rpc("exchange_mail_get_service_identity");
  if (existing.error) throw new Error("service_identity_lookup_failed");
  let userId = asString(existing.data);

  if (!userId) {
    const created = await (admin.auth.admin as any).createUser({
      email: SERVICE_EMAIL,
      email_confirm: true,
      password: `N!d${crypto.randomUUID()}A`,
      app_metadata: { nextdesk_service_identity: "exchange_mail" },
      user_metadata: { display_name: SERVICE_NAME },
    });
    userId = asString(created?.data?.user?.id);
    if (!userId) {
      const users = await (admin.auth.admin as any).listUsers({
        page: 1,
        perPage: 1000,
      });
      const found = Array.isArray(users?.data?.users)
        ? users.data.users.find(
            (user: any) =>
              typeof user?.email === "string" &&
              user.email.toLowerCase() === SERVICE_EMAIL,
          )
        : null;
      userId = asString(found?.id);
    }
    if (!userId) {
      const createError = safeDiagnosticCode(created?.error?.code);
      throw new Error(
        createError
          ? `service_identity_create_failed:${createError}`
          : "service_identity_create_failed",
      );
    }
    const profile = await admin
      .from("user_profiles")
      .upsert({ id: userId, display_name: SERVICE_NAME }, { onConflict: "id" });
    if (profile.error) throw new Error("service_identity_profile_failed");
    const saved = await admin.rpc("exchange_mail_claim_service_identity", {
      p_user_id: userId,
    });
    if (saved.error) throw new Error("service_identity_store_failed");
    userId = asString(saved.data);
    if (!userId) throw new Error("service_identity_store_failed");
  }

  const profile = await admin
    .from("user_profiles")
    .upsert({ id: userId, display_name: SERVICE_NAME }, { onConflict: "id" });
  if (profile.error) throw new Error("service_identity_profile_failed");
  const membership = await admin
    .from("tenant_memberships")
    .select("id")
    .eq("user_id", userId)
    .limit(1)
    .maybeSingle();
  if (membership.error || membership.data)
    throw new Error("service_identity_membership_invalid");
  return userId;
}

async function requesterContact(
  admin: Admin,
  tenantId: string,
  address: string,
  graph: Row,
): Promise<{ id: string; email: string }> {
  // Keeps an existing (possibly corrected) name; see requester-name.ts.
  const person = record(graph.from) ? graph.from : graph.sender;
  const contact = await ensureRequesterContact(admin, {
    tenantId,
    address,
    senderName:
      record(person) && record(person.emailAddress)
        ? senderName(person.emailAddress.name)
        : null,
  });
  if (!contact || !asString(contact.id) || !emailAddress(contact.email))
    throw new Error("requester_contact_upsert_failed");
  return contact;
}

async function findInboundTicket(
  admin: Admin,
  channel: Channel,
  graph: Row,
): Promise<{ id: string; ticket_number: string } | null> {
  const headers = array(graph.internetMessageHeaders);
  const references = headers
    .filter((header) => {
      const name = asString(header.name)?.toLowerCase();
      return name === "in-reply-to" || name === "references";
    })
    .flatMap(
      (header) => asString(header.value)?.match(/<[^<>\r\n]{1,512}>/g) ?? [],
    )
    .slice(0, 20);
  const subjectKind = inboundSubjectKind(graph.subject);
  // Weiterleitungen sind neue Anfragen, ausser die Ticketnummer steht im
  // Betreff (siehe unten). Tickets im Papierkorb werden nie gefunden.
  if (references.length && subjectKind !== "forward") {
    const result = await admin
      .from("mail_messages")
      .select("ticket_id, tickets!inner(id, ticket_number)")
      .eq("tenant_id", channel.tenant_id)
      .eq("channel_id", channel.id)
      .in("internet_message_id", references)
      .not("ticket_id", "is", null)
      .is("tickets.deleted_at", null)
      .limit(2);
    const candidate = result.data?.[0]?.tickets;
    if (!result.error && result.data?.length === 1 && record(candidate)) {
      const id = asString(candidate.id);
      const number = asString(candidate.ticket_number);
      if (id && number) return { id, ticket_number: number };
    }
  }

  const numbers = ticketNumbers(subject(graph.subject));
  if (numbers.length === 1) {
    const byNumber = await admin
      .from("tickets")
      .select("id, ticket_number")
      .eq("tenant_id", channel.tenant_id)
      .eq("exchange_mail_channel_id", channel.id)
      .eq("ticket_number", numbers[0])
      .is("deleted_at", null)
      .maybeSingle();
    if (!byNumber.error && asString(byNumber.data?.id)) return byNumber.data;
  }

  // Gleicher Outlook-Verlauf nur bei echten Antworten («AW:/RE:»): Outlook
  // fasst auch neue Mails mit gleichem Betreff und Weiterleitungen in
  // denselben Verlauf.
  const conversationId = asString(graph.conversationId);
  if (conversationId && subjectKind === "reply") {
    const byConversation = await admin
      .from("mail_messages")
      .select("ticket_id, tickets!inner(id, ticket_number)")
      .eq("tenant_id", channel.tenant_id)
      .eq("channel_id", channel.id)
      .eq("conversation_id", conversationId)
      .not("ticket_id", "is", null)
      .is("tickets.deleted_at", null)
      .limit(2);
    const candidate = byConversation.data?.[0]?.tickets;
    if (
      !byConversation.error &&
      byConversation.data?.length === 1 &&
      record(candidate)
    ) {
      const id = asString(candidate.id);
      const number = asString(candidate.ticket_number);
      if (id && number) return { id, ticket_number: number };
    }
  }
  return null;
}

/** Folgt «zusammengeführt in» bis zum Haupt-Ticket (höchstens 5 Schritte). */
async function followMergedTicket(
  admin: Admin,
  tenantId: string,
  found: { id: string; ticket_number: string } | null,
): Promise<{ id: string; ticket_number: string } | null> {
  let current = found;
  for (let step = 0; current && step < 5; step += 1) {
    const row = await admin
      .from("tickets")
      .select("merged_into_ticket_id")
      .eq("id", current.id)
      .eq("tenant_id", tenantId)
      .maybeSingle();
    const next = asString(row.data?.merged_into_ticket_id);
    if (row.error || !next) return current;
    const primary = await admin
      .from("tickets")
      .select("id, ticket_number")
      .eq("id", next)
      .eq("tenant_id", tenantId)
      .is("deleted_at", null)
      .maybeSingle();
    if (primary.error || !asString(primary.data?.id)) return current;
    current = {
      id: String(primary.data.id),
      ticket_number: String(primary.data.ticket_number),
    };
  }
  return current;
}

async function senderMayReply(
  admin: Admin,
  tenantId: string,
  channelId: string,
  ticketId: string,
  sender: string,
): Promise<boolean> {
  const ticket = await admin
    .from("tickets")
    .select("requester_contact_id")
    .eq("id", ticketId)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (ticket.error || !ticket.data) return false;
  if (asString(ticket.data.requester_contact_id)) {
    const contact = await admin
      .from("ticket_requesters")
      .select("email")
      .eq("id", ticket.data.requester_contact_id)
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (emailAddress(contact.data?.email) === sender) return true;
  }
  // Anfragende von Tickets, die in dieses zusammengeführt wurden.
  const mergedRequesters = await admin
    .from("tickets")
    .select("ticket_requesters(email)")
    .eq("tenant_id", tenantId)
    .eq("merged_into_ticket_id", ticketId)
    .limit(20);
  if (
    ((mergedRequesters.data ?? []) as Row[]).some((row) => {
      const requester = Array.isArray(row.ticket_requesters)
        ? row.ticket_requesters[0]
        : row.ticket_requesters;
      return emailAddress(record(requester) ? requester.email : null) === sender;
    })
  )
    return true;
  const participating = await admin
    .from("mail_messages")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("channel_id", channelId)
    .eq("ticket_id", ticketId)
    .or(`from_address.eq.${sender},to_addresses.cs.{${sender}}`)
    .limit(1)
    .maybeSingle();
  if (!participating.error && participating.data) return true;
  const configuration = await admin
    .from("tenant_sso_configurations")
    .select("allowed_email_domains")
    .eq("tenant_id", tenantId)
    .maybeSingle();
  const domain = sender.slice(sender.lastIndexOf("@") + 1);
  return (
    !configuration.error &&
    Array.isArray(configuration.data?.allowed_email_domains) &&
    configuration.data.allowed_email_domains.some(
      (item: unknown) =>
        typeof item === "string" && item.trim().toLowerCase() === domain,
    )
  );
}

function ignoredReason(
  channel: Channel,
  graph: Row,
  sender: string | null,
): string | null {
  if (graph.isDraft === true) return "draft";
  if (!sender) return "sender_missing";
  if (sender === channel.mailbox_address) return "mailbox_self";
  if (sender === "mailer-daemon" || sender.startsWith("mailer-daemon@"))
    return "mailer_daemon";
  if (sender === "postmaster" || sender.startsWith("postmaster@"))
    return "postmaster";
  const headers = new Map(
    array(graph.internetMessageHeaders)
      .map((item) => [asString(item.name)?.toLowerCase(), asString(item.value)])
      .filter((item): item is [string, string] => Boolean(item[0] && item[1])),
  );
  const autoSubmitted = headers.get("auto-submitted")?.toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") return "auto_submitted";
  if (headers.has("x-autoreply") || headers.has("x-autorespond"))
    return "auto_reply";
  const precedence = headers.get("precedence")?.toLowerCase();
  if (precedence && ["bulk", "junk", "list", "auto_reply"].includes(precedence))
    return "bulk_or_list";
  if (
    channel.activated_at &&
    typeof graph.receivedDateTime === "string" &&
    Date.parse(graph.receivedDateTime) < Date.parse(channel.activated_at)
  )
    return "before_activation";
  return null;
}

async function isOtherChannelMailbox(
  admin: Admin,
  sender: string,
): Promise<boolean> {
  const result = await admin
    .from("exchange_mail_channels")
    .select("id")
    .eq("mailbox_address", sender)
    .is("deleted_at", null)
    .limit(1)
    .maybeSingle();
  return !result.error && Boolean(result.data);
}

/**
 * Content type of a Graph file attachment: lower case, without parameters
 * («application/pdf; name=x.pdf» → «application/pdf»); a generic
 * «application/octet-stream» falls back to the file extension.
 */
export function inboundAttachmentContentType(
  value: unknown,
  filename?: unknown,
): string | null {
  const raw = asString(value)?.split(";")[0]?.trim().toLowerCase() ?? null;
  if (raw && raw !== "application/octet-stream") {
    return raw === "image/jpg" || raw === "image/pjpeg" ? "image/jpeg" : raw;
  }
  const name = asString(filename)?.toLowerCase() ?? "";
  const extension = name.includes(".") ? name.split(".").pop() : "";
  return (
    (
      {
        pdf: "application/pdf",
        txt: "text/plain",
        csv: "text/csv",
        doc: "application/msword",
        docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        xls: "application/vnd.ms-excel",
        xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        webp: "image/webp",
      } as Record<string, string>
    )[extension ?? ""] ?? raw
  );
}

async function readInboundAttachments(
  admin: Admin,
  channel: Channel,
  graphMessageId: string,
): Promise<InboundAttachment[]> {
  const mailbox = graphMailboxIdentifier(
    channel.mailbox_object_id,
    channel.mailbox_address,
  );
  const response = await graphRequestForChannel<Row>(
    admin,
    channel,
    // No $select: contentBytes/contentId exist only on file attachments, and
    // selecting them fails the whole request with 400 BadRequest as soon as
    // the mail carries an attached message (item attachment), e.g. a
    // phishing report from Microsoft's Outlook «Report» button.
    `/users/${mailbox}/messages/${encodeURIComponent(graphMessageId)}/attachments?$top=${MAX_INBOUND_ATTACHMENTS}`,
  );
  const entries = array(response.data.value).slice(0, MAX_INBOUND_ATTACHMENTS);
  const attachments: InboundAttachment[] = [];
  let total = 0;

  for (const entry of entries) {
    if (entry["@odata.type"] !== "#microsoft.graph.fileAttachment") continue;
    const contentType = inboundAttachmentContentType(
      entry.contentType,
      entry.name,
    );
    const filename = asString(entry.name);
    const contentBytes = asString(entry.contentBytes);
    // Graph's «size» is the size of the attachment item including metadata,
    // not the file itself; only use it to skip oversized items early.
    const reportedSize = typeof entry.size === "number" ? entry.size : 0;
    if (
      !contentType ||
      !filename ||
      !contentBytes ||
      !INBOUND_ALLOWED_CONTENT_TYPES.has(contentType) ||
      reportedSize > MAX_INBOUND_ATTACHMENT_BYTES * 2 ||
      filename.length > 255 ||
      /[\u0000-\u001f\u007f/\\]/.test(filename)
    ) {
      continue;
    }

    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.from(atob(contentBytes), (character) =>
        character.charCodeAt(0),
      );
    } catch {
      continue;
    }
    const size = bytes.byteLength;
    if (
      size < 1 ||
      size > MAX_INBOUND_ATTACHMENT_BYTES ||
      total + size > MAX_INBOUND_TOTAL_BYTES
    ) {
      continue;
    }
    total += size;
    attachments.push({
      bytes,
      contentId:
        entry.isInline === true &&
        (contentType === "image/png" ||
          contentType === "image/jpeg" ||
          contentType === "image/webp")
          ? normalizeInlineContentId(entry.contentId)
          : null,
      contentType,
      filename,
      size,
    });
  }

  return attachments;
}

async function storeInboundAttachments(
  admin: Admin,
  channel: Channel,
  ticketId: string,
  commentId: string | null,
  serviceIdentityId: string,
  attachments: readonly InboundAttachment[],
): Promise<Map<string, string>> {
  const attachmentIdByContentId = new Map<string, string>();
  const inlineContentIds = attachments
    .map((attachment) => attachment.contentId)
    .filter((contentId): contentId is string => contentId !== null);
  if (inlineContentIds.length > 0) {
    let existing = admin
      .from("ticket_attachments")
      .select("id, inline_content_id")
      .eq("ticket_id", ticketId)
      .in("inline_content_id", inlineContentIds);
    existing = commentId
      ? existing.eq("comment_id", commentId)
      : existing.is("comment_id", null);
    const rows = await existing;
    if (rows.error) throw new Error("inline_attachment_lookup_failed");
    for (const row of rows.data ?? []) {
      const id = asString(row.id);
      const contentId = normalizeInlineContentId(row.inline_content_id);
      if (id && contentId) attachmentIdByContentId.set(contentId, id);
    }
  }
  for (const attachment of attachments) {
    if (
      attachment.contentId &&
      attachmentIdByContentId.has(attachment.contentId)
    )
      continue;
    const path = `${channel.tenant_id}/${ticketId}/${crypto.randomUUID()}`;
    const uploaded = await admin.storage
      .from(BUCKET)
      .upload(path, attachment.bytes, {
        contentType: attachment.contentType,
        upsert: false,
      });
    if (uploaded.error) {
      if (attachment.contentId)
        throw new Error("inline_attachment_upload_failed");
      continue;
    }
    const stored = await admin
      .from("ticket_attachments")
      .insert({
        ticket_id: ticketId,
        comment_id: commentId,
        uploaded_by: serviceIdentityId,
        storage_bucket: BUCKET,
        storage_object_path: path,
        original_filename: attachment.filename,
        content_type: attachment.contentType,
        byte_size: attachment.size,
        inline_content_id: attachment.contentId,
      })
      .select("id")
      .maybeSingle();
    if (stored.error || !asString(stored.data?.id)) {
      await admin.storage.from(BUCKET).remove([path]);
      if (attachment.contentId)
        throw new Error("inline_attachment_store_failed");
      continue;
    }
    if (attachment.contentId) {
      attachmentIdByContentId.set(attachment.contentId, stored.data.id);
    }
  }
  return attachmentIdByContentId;
}

async function updateInlineMediaStatus(
  admin: Admin,
  message: Message,
  status: "pending" | "completed" | "failed" | "conflict" | "not_required",
  errorCode: string | null = null,
): Promise<void> {
  const attempts = Number(message.inline_media_attempt_count ?? 0);
  const nextAttempt = status === "failed" ? Math.min(attempts + 1, 6) : attempts;
  // «failed» braucht laut Tabellenregel immer einen Termin. Nach dem letzten
  // Versuch bleibt er stehen, wird aber wegen attempt_count = 6 nicht mehr
  // abgeholt. Bisher war er dann leer: Die Aktualisierung scheiterte, und die
  // Mail blieb auf «processing» hängen.
  const retryAt =
    status === "pending"
      ? new Date().toISOString()
      : status === "failed"
        ? new Date(
            Date.now() + retryDelaySeconds(Math.max(nextAttempt, 1)) * 1000,
          ).toISOString()
        : null;
  const updated = await admin
    .from("mail_messages")
    .update({
      inline_media_status: status,
      inline_media_attempt_count: nextAttempt,
      inline_media_next_attempt_at: retryAt,
      inline_media_last_error_code: errorCode,
    })
    .eq("id", message.id)
    .eq("tenant_id", message.tenant_id)
    .select("id");
  if (updated.error || !updated.data?.length) {
    throw new Error("inline_media_status_update_failed");
  }
}

/**
 * Mailtext für die Verarbeitung. Antworten auf ein Ticket nutzen nur den neuen
 * Teil (`uniqueBody`), damit der zitierte Verlauf nicht doppelt erscheint.
 * Neue Tickets nutzen die ganze Mail: Bei weitergeleiteten Mails (zum Beispiel
 * eine gemeldete Phishing-Mail) steckt das Eigentliche im weitergeleiteten
 * Teil, den `uniqueBody` weglässt.
 */
export function inboundBodyContent(graph: Row, isReply: boolean): unknown {
  const unique = record(graph.uniqueBody) ? graph.uniqueBody.content : null;
  const full = record(graph.body) ? graph.body.content : null;
  if (isReply) return unique ?? full;
  return typeof full === "string" && full.trim() ? full : unique;
}

async function createNewTicket(
  admin: Admin,
  channel: Channel,
  graph: Row,
  sender: string,
  serviceIdentityId: string,
): Promise<{ id: string; ticket_number: string; contactId: string }> {
  if (!(await activeChannel(admin, channel)))
    throw new Error("channel_reconfigured");
  const contact = await requesterContact(admin, channel.tenant_id, sender, graph);
  const department = channel.default_department_id
    ? await admin
        .from("departments")
        .select("id, key")
        .eq("id", channel.default_department_id)
        .eq("tenant_id", channel.tenant_id)
        .eq("active", true)
        .maybeSingle()
    : await admin
        .from("departments")
        .select("id, key")
        .eq("tenant_id", channel.tenant_id)
        .eq("active", true)
        .order("key")
        .limit(1)
        .maybeSingle();
  const status = await admin
    .from("ticket_statuses")
    .select("id")
    .eq("tenant_id", channel.tenant_id)
    .eq("key", "new")
    .maybeSingle();
  const priority = await admin
    .from("ticket_priorities")
    .select("id")
    .eq("tenant_id", channel.tenant_id)
    .eq("key", "normal")
    .maybeSingle();
  if (
    department.error ||
    status.error ||
    priority.error ||
    !department.data ||
    !status.data ||
    !priority.data
  )
    throw new Error("ticket_defaults_unavailable");
  const number = await admin.rpc("reserve_ticket_number", {
    p_tenant_id: channel.tenant_id,
    p_department_id: department.data.id,
    p_prefix: String(department.data.key).slice(0, 8),
  });
  if (number.error || !asString(number.data))
    throw new Error("ticket_number_failed");
  if (!(await activeChannel(admin, channel)))
    throw new Error("channel_reconfigured");
  const created = await admin
    .from("tickets")
    .insert({
      tenant_id: channel.tenant_id,
      department_id: department.data.id,
      ticket_number: number.data,
      subject: subject(graph.subject),
      description: `Eingegangene E-Mail von ${displayNameFromAddress(sender)}\n\n${normalizeInboundEmailText(
        inboundBodyContent(graph, false),
        undefined,
        { formatCorporateSignature: true },
      )}`,
      status_id: status.data.id,
      priority_id: priority.data.id,
      requester_id: serviceIdentityId,
      requester_contact_id: contact.id,
      source: "email",
    })
    .select("id, ticket_number")
    .single();
  if (created.error || !asString(created.data?.id))
    throw new Error("ticket_create_failed");
  await admin.from("ticket_events").insert({
    ticket_id: created.data.id,
    actor_id: serviceIdentityId,
    event_type: "ticket.created",
    payload: { source: "exchange_online" },
  });
  return {
    id: created.data.id,
    ticket_number: created.data.ticket_number,
    contactId: contact.id,
  };
}

async function enqueueAcknowledgement(
  admin: Admin,
  channel: Channel,
  ticket: { id: string; ticket_number: string; contactId: string },
): Promise<void> {
  if (!channel.send_acknowledgement) return;
  const contact = await admin
    .from("ticket_requesters")
    .select("email")
    .eq("id", ticket.contactId)
    .eq("tenant_id", channel.tenant_id)
    .maybeSingle();
  const recipient = emailAddress(contact.data?.email);
  if (!recipient) return;
  await admin.from("mail_messages").insert({
    tenant_id: channel.tenant_id,
    channel_id: channel.id,
    exchange_configuration_version: channel.configuration_version,
    direction: "outbound",
    kind: "acknowledgement",
    ticket_id: ticket.id,
    from_address: channel.mailbox_address,
    to_addresses: [recipient],
    subject: `Bestätigung ${ticket.ticket_number}`,
  });
}

function emailDomain(address: string): string | null {
  const at = address.lastIndexOf("@");
  return at > 0 ? address.slice(at + 1).toLowerCase() : null;
}

/**
 * Domains that belong to the tenant: the SSO domains plus the domains of its
 * Exchange mailboxes. Subdomains count as well.
 */
async function tenantMailDomains(
  admin: Admin,
  tenantId: string,
): Promise<Set<string>> {
  const [sso, channels] = await Promise.all([
    admin
      .from("tenant_sso_allowed_domains")
      .select("domain")
      .eq("tenant_id", tenantId),
    admin
      .from("exchange_mail_channels")
      .select("mailbox_address")
      .eq("tenant_id", tenantId),
  ]);
  const domains = new Set<string>();
  for (const row of (sso.data ?? []) as Row[]) {
    const domain = asString(row.domain)?.toLowerCase();
    if (domain) domains.add(domain);
  }
  for (const row of (channels.data ?? []) as Row[]) {
    const address = asString(row.mailbox_address);
    const domain = address ? emailDomain(address) : null;
    if (domain) domains.add(domain);
  }
  return domains;
}

export function isTenantMailDomain(
  address: string,
  domains: ReadonlySet<string>,
): boolean {
  const domain = emailDomain(address);
  if (!domain) return false;
  for (const tenantDomain of domains) {
    if (domain === tenantDomain || domain.endsWith(`.${tenantDomain}`))
      return true;
  }
  return false;
}

/**
 * The signature itself is removed from a new e-mail ticket. For external
 * senders (not a domain of the tenant) the phone numbers and e-mail addresses
 * of the signature are kept for the ticket overview. Best effort: a failure
 * can never block or retry the ticket itself.
 */
async function storeSenderContacts(
  admin: Admin,
  input: {
    tenantId: string;
    ticketId: string;
    sender: string;
    text: string | null;
  },
): Promise<void> {
  try {
    const domains = await tenantMailDomains(admin, input.tenantId);
    if (isTenantMailDomain(input.sender, domains)) return;
    const contacts = extractSignatureContacts(input.text);
    const sender = input.sender.toLowerCase();
    const emails = [
      sender,
      ...contacts.emails.filter((email) => email !== sender),
    ].slice(0, 10);
    const { error } = await admin.from("ticket_email_signatures").upsert({
      ticket_id: input.ticketId,
      tenant_id: input.tenantId,
      html: null,
      phones: contacts.phones.slice(0, 10),
      emails,
    });
    if (error) console.error("email_sender_contacts_store_failed", error.code);
  } catch (error) {
    console.error(
      "email_sender_contacts_failed",
      error instanceof Error ? error.name : typeof error,
    );
  }
}

export async function processInboundMessage(
  admin: Admin,
  rawMessage: Message,
): Promise<void> {
  const message = rawMessage as Message;
  if (
    !Number.isSafeInteger(message.exchange_configuration_version) ||
    !message.exchange_configuration_version ||
    message.exchange_configuration_version < 1
  ) {
    await updateMessage(admin, message.id, {
      processing_status: "ignored",
      ignore_reason: "channel_reconfigured",
    });
    return;
  }
  const channelResult = await admin
    .from("exchange_mail_channels")
    .select("*")
    .eq("id", message.channel_id)
    .eq("tenant_id", message.tenant_id)
    .eq("configuration_version", message.exchange_configuration_version)
    .is("deleted_at", null)
    .maybeSingle();
  const channel = channelResult.data as Channel | null;
  if (channelResult.error || !channel || channel.status !== "active") {
    await updateMessage(admin, message.id, {
      processing_status: "ignored",
      ignore_reason: "channel_inactive",
    });
    return;
  }
  if (channel.access_mode !== "delegated") {
    await updateMessage(admin, message.id, {
      processing_status: "ignored",
      ignore_reason: "legacy_migration_required",
    });
    return;
  }
  if (!(await exchangeMailFeatureEnabled(admin, channel.tenant_id))) {
    await updateMessage(admin, message.id, {
      processing_status: "ignored",
      ignore_reason: "feature_disabled",
    });
    return;
  }
  if (!message.graph_message_id) {
    await updateMessage(admin, message.id, {
      processing_status: "ignored",
      ignore_reason: "graph_message_missing",
    });
    return;
  }
  let stage = "claim";
  try {
    if (!(await claimMessage(admin, message.id))) return;
    stage = "graph_message_read";
    const mailbox = graphMailboxIdentifier(
      channel.mailbox_object_id,
      channel.mailbox_address,
    );
    const graphResponse = await graphRequestForChannel<Row>(
      admin,
      channel,
      `/users/${mailbox}/messages/${encodeURIComponent(message.graph_message_id)}?$select=id,internetMessageId,conversationId,subject,from,sender,replyTo,toRecipients,ccRecipients,receivedDateTime,uniqueBody,body,hasAttachments,isDraft,internetMessageHeaders`,
      { headers: { Prefer: 'outlook.body-content-type="text"' } },
    );
    const graph = graphResponse.data;
    if (!(await activeChannel(admin, channel))) {
      await updateMessage(admin, message.id, {
        processing_status: "ignored",
        ignore_reason: "channel_reconfigured",
      });
      return;
    }
    const sender = emailFromPerson(graph.from) ?? emailFromPerson(graph.sender);
    // Adaxes-Report der Schnittstelle Abacus → Adaxes: kein Ticket, sondern
    // Auswertung bei den Ein-/Austritten. Er kommt vom Support-Postfach
    // selbst und wird deshalb vor der Prüfung «eigenes Postfach» abgefangen.
    if (graph.isDraft !== true) {
      stage = "abacus_import_report";
      const consumed = await routeAbacusImportReport(admin, {
        tenantId: channel.tenant_id,
        sender,
        mailboxAddress: channel.mailbox_address,
        subject: subject(graph.subject),
        body: record(graph.body) ? (asString(graph.body.content) ?? "") : "",
        messageId: asString(graph.internetMessageId),
        receivedAt: asString(graph.receivedDateTime),
      });
      if (consumed) {
        await updateMessage(admin, message.id, {
          processing_status: "ignored",
          ignore_reason: "abacus_import_report",
          internet_message_id: asString(graph.internetMessageId),
          conversation_id: asString(graph.conversationId),
          from_address: sender,
          occurred_at: asString(graph.receivedDateTime),
        });
        return;
      }
      // Badge-Meldung der Infrastruktur: «Badge bereitstellen» beim
      // passenden Eintritt abhaken und die Badge-ID eintragen.
      stage = "onboarding_badge";
      const badgeRecorded = await routeBadgeMail(admin, {
        tenantId: channel.tenant_id,
        sender,
        mailboxAddress: channel.mailbox_address,
        subject: subject(graph.subject),
        body: record(graph.body) ? (asString(graph.body.content) ?? "") : "",
        messageId: asString(graph.internetMessageId),
        receivedAt: asString(graph.receivedDateTime),
      });
      if (badgeRecorded) {
        await updateMessage(admin, message.id, {
          processing_status: "ignored",
          ignore_reason: "onboarding_badge",
          internet_message_id: asString(graph.internetMessageId),
          conversation_id: asString(graph.conversationId),
          from_address: sender,
          occurred_at: asString(graph.receivedDateTime),
        });
        return;
      }
    }
    // Backup reports (e.g. Veeam) from configured senders go to backup
    // monitoring instead of becoming tickets; checked before the auto-reply
    // filters because report mails are often marked as auto-submitted.
    if (
      sender &&
      graph.isDraft !== true &&
      sender !== channel.mailbox_address
    ) {
      stage = "backup_monitoring";
      const consumed = await routeBackupEmail(admin, {
        tenantId: channel.tenant_id,
        sender,
        subject: subject(graph.subject),
        body: record(graph.body) ? (asString(graph.body.content) ?? "") : "",
        messageId: asString(graph.internetMessageId),
        receivedAt: asString(graph.receivedDateTime),
      });
      if (consumed) {
        await updateMessage(admin, message.id, {
          processing_status: "ignored",
          ignore_reason: "backup_monitoring",
          internet_message_id: asString(graph.internetMessageId),
          conversation_id: asString(graph.conversationId),
          from_address: sender,
          occurred_at: asString(graph.receivedDateTime),
        });
        return;
      }
    }
    let reason = ignoredReason(channel, graph, sender);
    if (!reason && sender && (await isOtherChannelMailbox(admin, sender)))
      reason = "nextdesk_channel_mailbox";
    if (reason) {
      await updateMessage(admin, message.id, {
        processing_status: "ignored",
        ignore_reason: reason,
        internet_message_id: asString(graph.internetMessageId),
        conversation_id: asString(graph.conversationId),
        from_address: sender,
        occurred_at: asString(graph.receivedDateTime),
      });
      return;
    }
    if (!sender) {
      await updateMessage(admin, message.id, {
        processing_status: "ignored",
        ignore_reason: "sender_missing",
      });
      return;
    }
    stage = "ticket_matching";
    const recentCount = await admin
      .from("mail_messages")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", channel.tenant_id)
      .eq("direction", "inbound")
      .eq("kind", "new_ticket")
      .eq("from_address", sender)
      .gte("created_at", new Date(Date.now() - 60 * 60_000).toISOString());
    if (!recentCount.error && (recentCount.count ?? 0) >= 20) {
      await updateMessage(admin, message.id, {
        processing_status: "ignored",
        ignore_reason: "sender_rate_limit",
      });
      return;
    }
    // Antworten auf ein zusammengeführtes Ticket landen im Haupt-Ticket.
    const linkedTicket = await followMergedTicket(
      admin,
      channel.tenant_id,
      await findInboundTicket(admin, channel, graph),
    );
    const replyAuthorized =
      Boolean(linkedTicket) &&
      (await senderMayReply(
        admin,
        channel.tenant_id,
        channel.id,
        linkedTicket!.id,
        sender,
      ));
    stage = "requester_contact";
    const contact = await requesterContact(admin, channel.tenant_id, sender, graph);
    stage = "service_identity";
    const serviceIdentityId = await ensureExchangeMailServiceIdentity(admin);
    // Immer abfragen: Graph meldet «hasAttachments: false», wenn eine Mail nur
    // eingebettete Bilder enthält (z. B. einen eingefügten Screenshot).
    const inboundAttachments = await readInboundAttachments(
      admin,
      channel,
      message.graph_message_id,
    );
    const hasInlineMedia = inboundAttachments.some(
      (attachment) => attachment.contentId !== null,
    );
    if (hasInlineMedia)
      await updateInlineMediaStatus(admin, message, "pending");
    const body = normalizeInboundEmailText(
      inboundBodyContent(graph, replyAuthorized),
      undefined,
      { formatCorporateSignature: !replyAuthorized },
    );
    const preparedBody = prepareInboundBodyWithInlineMarkers(
      body,
      inboundAttachments
        .map((attachment) => attachment.contentId)
        .filter((contentId): contentId is string => contentId !== null),
    );
    const persistedBody = resolveInboundInlineMarkers(preparedBody, new Map());
    // What the commit stores: without a recognised reply, the ticket text starts
    // with «Eingegangene E-Mail von …». The inline-media update below must
    // compare against exactly this text.
    const committedBody = replyAuthorized
      ? persistedBody
      : `Eingegangene E-Mail von ${displayNameFromAddress(sender)}\n\n${persistedBody}`;
    // Forwarded to the phishing report address: becomes a security ticket
    // instead of an ordinary one. Decided before the commit, so the generic
    // acknowledgement can be left out (the thank-you reply replaces it).
    const phishingCandidate = !linkedTicket
      ? await phishingReportSettingsFor(admin, {
          tenantId: channel.tenant_id,
          mailboxAddress: channel.mailbox_address,
          subject: subject(graph.subject),
          recipients: [
            ...array(graph.toRecipients),
            ...array(graph.ccRecipients),
          ]
            .map(emailFromPerson)
            .filter((value): value is string => value !== null),
        })
      : null;
    stage = "commit_inbound";
    const committed = await admin.rpc("exchange_mail_commit_inbound", {
      p_tenant_id: channel.tenant_id,
      p_channel_id: channel.id,
      p_configuration_version: message.exchange_configuration_version,
      p_message_id: message.id,
      p_candidate_ticket_id: linkedTicket?.id ?? null,
      p_reply_authorized: replyAuthorized,
      p_requester_contact_id: contact.id,
      p_sender: sender,
      p_subject: subject(graph.subject),
      p_body: committedBody,
      p_internet_message_id: asString(graph.internetMessageId),
      p_conversation_id: asString(graph.conversationId),
      p_to_addresses: array(graph.toRecipients)
        .map(emailFromPerson)
        .filter((value): value is string => value !== null),
      p_cc_addresses: array(graph.ccRecipients)
        .map(emailFromPerson)
        .filter((value): value is string => value !== null),
      p_acknowledge: !(phishingCandidate && channel.send_agent_replies),
    });
    const result = Array.isArray(committed.data) ? committed.data[0] : null;
    const ticketId = asString(result?.ticket_id);
    const ticketNumber = asString(result?.ticket_number);
    const commentId = asString(result?.comment_id);
    const kind = asString(result?.kind);
    const phishingSettings = kind === "new_ticket" ? phishingCandidate : null;
    if (committed.error || !result) throw new Error("inbound_commit_failed");
    if (result.outcome === "ignored" || result.outcome === "already_processed")
      return;
    if (
      result.outcome !== "processed" ||
      !ticketId ||
      !ticketNumber ||
      (kind !== "new_ticket" && kind !== "reply")
    )
      throw new Error("inbound_commit_invalid");
    // Gesperrter Absender (Spam): Das Ticket wurde schon als Spam angelegt.
    // Keine Zuteilung, Anhänge, Kontakte oder Anlässe.
    if (kind === "new_ticket") {
      const spam = await admin
        .from("tickets")
        .select("spam_at")
        .eq("id", ticketId)
        .eq("tenant_id", channel.tenant_id)
        .maybeSingle();
      if (asString(spam.data?.spam_at)) return;
    }
    // Team des Postfachs sofort setzen: Die folgenden Schritte (Anhänge,
    // Kontakte, Anlässe) können länger dauern. Bricht die Verarbeitung
    // dort ab, bleibt das Ticket sonst ohne Team, denn die Nachricht gilt
    // nach dem Commit als verarbeitet und wird nicht wiederholt. Bei einer
    // Phishing-Meldung erst am Ende, weil sie die Abteilung ändern kann.
    if (kind === "new_ticket" && !phishingSettings) {
      await assignChannelTeam(admin, channel, ticketId);
    }
    if (kind === "new_ticket" && !phishingSettings) {
      await processEventSpaceEmailTicketIntake(admin, {
        tenantId: channel.tenant_id,
        ticketId,
        subject: subject(graph.subject),
        description: body,
        attachments: inboundAttachments,
        senderName: displayNameFromAddress(sender),
      });
    }
    if (kind === "new_ticket" && !phishingSettings) {
      await storeSenderContacts(admin, {
        tenantId: channel.tenant_id,
        ticketId,
        sender,
        text: record(graph.uniqueBody)
          ? asString(graph.uniqueBody.content)
          : record(graph.body)
            ? asString(graph.body.content)
            : null,
      });
    }
    if (inboundAttachments.length > 0) {
      let attachmentIdByContentId: Map<string, string>;
      try {
        attachmentIdByContentId = await storeInboundAttachments(
          admin,
          channel,
          ticketId,
          commentId,
          serviceIdentityId,
          inboundAttachments,
        );
      } catch (attachmentError) {
        if (hasInlineMedia)
          await updateInlineMediaStatus(
            admin,
            message,
            "failed",
            errorCode(attachmentError),
          );
        throw attachmentError;
      }
      const resolvedBody = resolveInboundInlineMarkers(
        preparedBody,
        attachmentIdByContentId,
      );
      const resolvedStoredBody = replyAuthorized
        ? resolvedBody
        : `Eingegangene E-Mail von ${displayNameFromAddress(sender)}\n\n${resolvedBody}`;
      if (resolvedStoredBody !== committedBody) {
        let updated: { data?: Array<{ id: string }> | null; error?: unknown };
        if (kind === "reply" && commentId) {
          updated = await admin
            .from("ticket_comments")
            .update({ body: resolvedStoredBody })
            .eq("id", commentId)
            .eq("ticket_id", ticketId)
            .eq("body", committedBody)
            .select("id");
        } else if (kind === "new_ticket") {
          updated = await admin
            .from("tickets")
            .update({ description: resolvedStoredBody })
            .eq("id", ticketId)
            .eq("tenant_id", channel.tenant_id)
            .eq("description", committedBody)
            .select("id");
        } else {
          updated = { data: [] };
        }
        if (updated.error) throw new Error("inline_body_update_failed");
        if (!updated.data?.length) {
          // The text was changed meanwhile: keep it. Only the inline media
          // stay unresolved; the intakes below (Eintritt, Phishing, team)
          // must still run, so no early return here.
          if (hasInlineMedia)
            await updateInlineMediaStatus(
              admin,
              message,
              "conflict",
              "inline_body_changed",
            );
        } else if (hasInlineMedia) {
          await updateInlineMediaStatus(admin, message, "completed");
        }
      } else if (hasInlineMedia) {
        await updateInlineMediaStatus(admin, message, "completed");
      }
    }
    if (kind === "new_ticket" && phishingSettings) {
      // Wirft nie; bei Fehlern bleibt das gewöhnliche Mail-Ticket bestehen.
      await processPhishingEmailReport(admin, {
        tenantId: channel.tenant_id,
        ticketId,
        ticketNumber,
        settings: phishingSettings,
        graphMessage: graph,
        graph: async (path, init) =>
          (
            await graphRequestForChannel<Row>(
              admin,
              channel,
              `/users/${mailbox}${path}`,
              init,
            )
          ).data,
        sender,
        serviceIdentityId,
        thankYou: channel.send_agent_replies
          ? {
              channelId: channel.id,
              configurationVersion: channel.configuration_version,
              mailboxAddress: channel.mailbox_address,
            }
          : null,
      });
    } else if (kind === "new_ticket") {
      // Eintrittsmeldung der Personal-App (PDF): ersetzt das Ticket durch einen
      // Eintritt mit Checkliste. Wirft nie; bei Fehlern bleibt das Ticket.
      await processOnboardingEmailTicketIntake(admin, {
        tenantId: channel.tenant_id,
        ticketId,
        ticketNumber,
        attachments: inboundAttachments,
        senderEmail: sender,
        actorId: serviceIdentityId,
      });
    }
    if (kind === "new_ticket") {
      // Nach den Intakes erneut (no-op, wenn schon gesetzt): deckt Phishing ab.
      await assignChannelTeam(admin, channel, ticketId);
    }
    if (kind === "new_ticket" && !phishingSettings) {
      // Eindeutiges Duplikat (gleiche Person, gleicher Betreff, wenige
      // Minuten): wird automatisch ins erste Ticket zusammengeführt, wenn die
      // Einstellung aktiv ist. Ein Fehler hier ändert nichts am Ticket.
      try {
        await admin.rpc("ticket_auto_merge_exact_duplicate", {
          p_ticket_id: ticketId,
        });
      } catch {
        // ignore
      }
    }
    await audit(
      admin,
      channel.tenant_id,
      serviceIdentityId,
      "exchange_mail.inbound.processed",
      "mail_message",
      message.id,
      {
        kind,
        hasAttachments: inboundAttachments.length > 0,
      },
    );
  } catch (error) {
    await retryOrFail(admin, message, error, stage);
  }
}

async function recoverProcessedInlineMedia(
  admin: Admin,
  message: Message,
): Promise<void> {
  if (!message.ticket_id || !message.graph_message_id) return;
  const claimed = await admin
    .from("mail_messages")
    .update({ inline_media_status: "processing" })
    .eq("id", message.id)
    .eq("tenant_id", message.tenant_id)
    .eq("processing_status", "processed")
    .in("inline_media_status", ["pending", "failed"])
    .select("id");
  if (claimed.error || !claimed.data?.length) return;
  try {
    const channelResult = await admin
      .from("exchange_mail_channels")
      .select("*")
      .eq("id", message.channel_id)
      .eq("tenant_id", message.tenant_id)
      .eq("configuration_version", message.exchange_configuration_version)
      .maybeSingle();
    const channel = channelResult.data as Channel | null;
    if (channelResult.error) throw new Error("channel_load_failed");
    if (!channel || channel.deleted_at || channel.status !== "active") {
      await updateInlineMediaStatus(
        admin,
        message,
        "conflict",
        channel?.deleted_at ? "channel_deleted" : "channel_inactive",
      );
      return;
    }
    const mailbox = graphMailboxIdentifier(
      channel.mailbox_object_id,
      channel.mailbox_address,
    );
    const graph = (
      await graphRequestForChannel<Row>(
        admin,
        channel,
        `/users/${mailbox}/messages/${encodeURIComponent(message.graph_message_id)}?$select=from,sender,uniqueBody,body,hasAttachments`,
        { headers: { Prefer: 'outlook.body-content-type="text"' } },
      )
    ).data;
    const sender = emailFromPerson(graph.from) ?? emailFromPerson(graph.sender);
    // «hasAttachments» ist bei rein eingebetteten Bildern false: nicht prüfen.
    if (!sender) throw new Error("inline_media_source_unavailable");
    const attachments = (
      await readInboundAttachments(admin, channel, message.graph_message_id)
    ).filter((attachment) => attachment.contentId !== null);
    // Die Mail hat gar keine eingebetteten Bilder: nichts nachzuladen.
    if (!attachments.length) {
      await updateInlineMediaStatus(admin, message, "not_required");
      return;
    }
    const body = normalizeInboundEmailText(
      inboundBodyContent(graph, message.kind === "reply"),
      undefined,
      { formatCorporateSignature: message.kind !== "reply" },
    );
    const prepared = prepareInboundBodyWithInlineMarkers(
      body,
      attachments.map((attachment) => attachment.contentId!),
    );
    const expected =
      message.kind === "reply"
        ? resolveInboundInlineMarkers(prepared, new Map())
        : `Eingegangene E-Mail von ${displayNameFromAddress(sender)}\n\n${resolveInboundInlineMarkers(prepared, new Map())}`;
    const serviceIdentityId = await ensureExchangeMailServiceIdentity(admin);
    const mappings = await storeInboundAttachments(
      admin,
      channel,
      message.ticket_id,
      message.comment_id,
      serviceIdentityId,
      attachments,
    );
    const resolved =
      message.kind === "reply"
        ? resolveInboundInlineMarkers(prepared, mappings)
        : `Eingegangene E-Mail von ${displayNameFromAddress(sender)}\n\n${resolveInboundInlineMarkers(prepared, mappings)}`;
    const updated =
      message.kind === "reply" && message.comment_id
        ? await admin
            .from("ticket_comments")
            .update({ body: resolved })
            .eq("id", message.comment_id)
            .eq("ticket_id", message.ticket_id)
            .eq("body", expected)
            .select("id")
        : await admin
            .from("tickets")
            .update({ description: resolved })
            .eq("id", message.ticket_id)
            .eq("tenant_id", message.tenant_id)
            .eq("description", expected)
            .select("id");
    if (updated.error) throw new Error("inline_body_update_failed");
    await updateInlineMediaStatus(
      admin,
      message,
      updated.data?.length ? "completed" : "conflict",
      updated.data?.length ? null : "inline_body_changed",
    );
  } catch (error) {
    await updateInlineMediaStatus(admin, message, "failed", errorCode(error));
  }
}

/**
 * Teil einer weitergeleiteten/zitierten Mail, der in einer bestehenden
 * Ticketbeschreibung fehlt (früher hat die Signatur-Entfernung ihn
 * abgeschnitten), oder null, wenn nichts fehlt.
 */
export function missingForwardedPart(
  freshText: string,
  description: string,
): string | null {
  const lines = freshText.split("\n");
  const index = forwardedHeaderIndex(lines);
  if (index === null) return null;
  // Früher fielen «<adresse@…>» weg: ohne Adressen vergleichen, sonst würde
  // ein bereits vorhandener Kopf doppelt angehängt.
  const withoutAddresses = (value: string) =>
    value.replace(/\s*<[^<>\s]+@[^<>\s]+>/gu, "").replace(/[ \t]+/gu, " ");
  const header = withoutAddresses(lines[index].trim()).trim();
  if (!header || withoutAddresses(description).includes(header)) return null;
  const part = lines.slice(index).join("\n").trim();
  return part || null;
}

export type ForwardedBackfillResult = {
  scanned: number;
  updated: number;
  unchanged: number;
  unavailable: number;
  failed: number;
  /** Cursor für den nächsten Aufruf (created_at|id), null = fertig. */
  next: string | null;
};

const BACKFILL_BATCH = 25;

/**
 * Einmalige Nachholung: Bei bestehenden Tickets aus E-Mails wird der
 * weitergeleitete Teil, den die frühere Signatur-Entfernung abgeschnitten hat,
 * aus der Mail in Exchange neu gelesen und an die Beschreibung angehängt.
 * Tickets ohne fehlenden Teil bleiben unverändert; gelöschte Mails werden
 * übersprungen. Jede Ergänzung erscheint im Ticketverlauf.
 */
export async function backfillForwardedDescriptions(
  admin: Admin,
  cursor: string | null,
): Promise<ForwardedBackfillResult> {
  const result: ForwardedBackfillResult = {
    scanned: 0,
    updated: 0,
    unchanged: 0,
    unavailable: 0,
    failed: 0,
    next: null,
  };
  let query = admin
    .from("mail_messages")
    .select("id, tenant_id, channel_id, graph_message_id, ticket_id, created_at")
    .eq("direction", "inbound")
    .eq("kind", "new_ticket")
    .eq("processing_status", "processed")
    .not("ticket_id", "is", null)
    .not("graph_message_id", "is", null)
    .order("created_at")
    .order("id")
    .limit(BACKFILL_BATCH);
  if (cursor) {
    const [createdAt, id] = cursor.split("|");
    query = query.or(
      `created_at.gt."${createdAt}",and(created_at.eq."${createdAt}",id.gt.${id})`,
    );
  }
  const messages = await query;
  if (messages.error) throw new Error("backfill_messages_failed");
  const rows = (messages.data ?? []) as Row[];
  const channels = new Map<string, Channel | null>();
  for (const row of rows) {
    result.scanned += 1;
    try {
      const ticket = await admin
        .from("tickets")
        .select("id, description, deleted_at")
        .eq("id", row.ticket_id)
        .eq("tenant_id", row.tenant_id)
        .maybeSingle();
      if (ticket.error) throw new Error("ticket_load_failed");
      if (!ticket.data || ticket.data.deleted_at) {
        result.unchanged += 1;
        continue;
      }
      const channelId = String(row.channel_id);
      if (!channels.has(channelId)) {
        const loaded = await admin
          .from("exchange_mail_channels")
          .select("*")
          .eq("id", channelId)
          .eq("tenant_id", row.tenant_id)
          .maybeSingle();
        channels.set(
          channelId,
          !loaded.error &&
            loaded.data &&
            !loaded.data.deleted_at &&
            loaded.data.status === "active"
            ? (loaded.data as Channel)
            : null,
        );
      }
      const channel = channels.get(channelId) ?? null;
      if (!channel) {
        result.unavailable += 1;
        continue;
      }
      const mailbox = graphMailboxIdentifier(
        channel.mailbox_object_id,
        channel.mailbox_address,
      );
      let graph: Row;
      try {
        graph = (
          await graphRequestForChannel<Row>(
            admin,
            channel,
            `/users/${mailbox}/messages/${encodeURIComponent(String(row.graph_message_id))}?$select=uniqueBody,body`,
            { headers: { Prefer: 'outlook.body-content-type="text"' } },
          )
        ).data;
      } catch {
        // Mail gelöscht, archiviert oder Postfach nicht erreichbar.
        result.unavailable += 1;
        continue;
      }
      const description = String(ticket.data.description ?? "");
      const fresh = normalizeInboundEmailText(
        inboundBodyContent(graph, false),
        undefined,
        { formatCorporateSignature: true },
      );
      const part = missingForwardedPart(fresh, description);
      if (!part) {
        result.unchanged += 1;
        continue;
      }
      const inline = await admin
        .from("ticket_attachments")
        .select("id, inline_content_id")
        .eq("ticket_id", ticket.data.id)
        .not("inline_content_id", "is", null);
      if (inline.error) throw new Error("attachments_load_failed");
      const byContentId = new Map<string, string>();
      for (const attachment of (inline.data ?? []) as Row[]) {
        const contentId = normalizeInlineContentId(attachment.inline_content_id);
        if (contentId) byContentId.set(contentId, String(attachment.id));
      }
      const resolved = resolveInboundInlineMarkers(
        prepareInboundBodyWithInlineMarkers(part, [...byContentId.keys()]),
        byContentId,
      ).trim();
      if (!resolved) {
        result.unchanged += 1;
        continue;
      }
      const next = `${description.trimEnd()}\n\n${resolved}`.slice(0, 50_000);
      const updated = await admin
        .from("tickets")
        .update({ description: next })
        .eq("id", ticket.data.id)
        .eq("tenant_id", row.tenant_id)
        .eq("description", description)
        .select("id");
      if (updated.error) throw new Error("ticket_update_failed");
      if (!updated.data?.length) {
        result.unchanged += 1;
        continue;
      }
      await admin.from("ticket_events").insert({
        ticket_id: ticket.data.id,
        actor_id: null,
        event_type: "ticket.description_completed",
        payload: { source: "forwarded_mail_backfill" },
      });
      result.updated += 1;
    } catch {
      result.failed += 1;
    }
  }
  const last = rows.at(-1);
  result.next =
    rows.length === BACKFILL_BATCH && last
      ? `${String(last.created_at)}|${String(last.id)}`
      : null;
  return result;
}

const FORWARD_DATE = new Intl.DateTimeFormat("de-CH", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Europe/Zurich",
});

/**
 * Text einer Weiterleitung: die begleitende Nachricht, darunter die
 * weitergeleitete Nachricht mit Von, Datum und Betreff (wie im Mailprogramm).
 * Ohne Quelle wird die ursprüngliche Mail (Ticketbeschreibung) weitergeleitet.
 */
async function forwardBodyText(
  admin: Admin,
  message: Message,
  ticketId: string,
): Promise<string> {
  const ticket = await admin
    .from("tickets")
    .select("subject, description, created_at, requester_contact_id, requester_id")
    .eq("id", ticketId)
    .eq("tenant_id", message.tenant_id)
    .maybeSingle();
  if (ticket.error || !ticket.data) throw new Error("ticket_unavailable");
  const sourceId = asString(message.forward_source_comment_id);
  let from = "";
  let sentAt = asString(ticket.data.created_at) ?? "";
  let content = cleanText(ticket.data.description);
  let contactId = asString(ticket.data.requester_contact_id);
  if (sourceId) {
    const comment = await admin
      .from("ticket_comments")
      .select("body, created_at, author_id, requester_contact_id")
      .eq("id", sourceId)
      .eq("ticket_id", ticketId)
      .maybeSingle();
    if (comment.error || !comment.data) throw new Error("forward_source_unavailable");
    content = cleanText(comment.data.body);
    sentAt = asString(comment.data.created_at) ?? sentAt;
    contactId = asString(comment.data.requester_contact_id);
    if (!contactId && asString(comment.data.author_id)) {
      const author = await admin
        .from("user_profiles")
        .select("display_name")
        .eq("id", comment.data.author_id)
        .maybeSingle();
      from = asString(author.data?.display_name) ?? "";
    }
  } else {
    // «Eingegangene E-Mail von …» steht nur im Ticket, nicht in der Mail.
    const prefix = /^Eingegangene E-Mail von ([^\r\n]{1,160})\r?\n\r?\n/u.exec(content);
    if (prefix) {
      content = content.slice(prefix[0].length);
      from = prefix[1]!.trim();
    }
  }
  if (contactId) {
    const contact = await admin
      .from("ticket_requesters")
      .select("display_name, email")
      .eq("id", contactId)
      .maybeSingle();
    const name = asString(contact.data?.display_name);
    const email = asString(contact.data?.email);
    if (name || email) {
      from = name && email ? `${name} <${email}>` : (name ?? email ?? from);
    }
  }
  const date = sentAt && Number.isFinite(Date.parse(sentAt))
    ? FORWARD_DATE.format(new Date(sentAt))
    : "";
  const note = asString(message.forward_note)?.trim() ?? "";
  return [
    note,
    "---------- Weitergeleitete Nachricht ----------",
    [
      from ? `Von: ${from}` : "",
      date ? `Datum: ${date}` : "",
      `Betreff: ${asString(ticket.data.subject) ?? ""}`,
    ].filter(Boolean).join("\n"),
    content,
  ].filter(Boolean).join("\n\n");
}

async function outboundAttachments(
  admin: Admin,
  ticketId: string,
  commentId: string | null,
  forward?: { sourceCommentId: string | null },
  inlineIds: ReadonlySet<string> = new Set(),
): Promise<{
  attachments: Row[];
  omitted: boolean;
  /** Im Text eingefügte Bilder: Anhang-ID → Content-ID. */
  inlineImages: Record<string, string>;
}> {
  const inlineImages: Record<string, string> = {};
  if (!commentId && !forward) {
    return { attachments: [], omitted: false, inlineImages };
  }
  let query = admin
    .from("ticket_attachments")
    .select(
      "id, storage_bucket, storage_object_path, original_filename, content_type, byte_size",
    )
    .eq("ticket_id", ticketId);
  if (forward) {
    // Weiterleitung: Anhänge der weitergeleiteten Nachricht bzw. der
    // ursprünglichen Mail (ohne eingebettete Bilder wie Signatur-Logos).
    query = forward.sourceCommentId
      ? query.eq("comment_id", forward.sourceCommentId)
      : query.is("comment_id", null).is("inline_content_id", null);
  } else {
    query = query.eq("comment_id", commentId).eq("visibility", "external");
  }
  const rows = await query
    // No malware scanner marks uploads as clean yet; files attached to a
    // reply in nextDesk are sent while their scan is pending.
    .in("malware_status", ["clean", "pending"])
    .order("created_at")
    .limit(10);
  if (rows.error) return { attachments: [], omitted: true, inlineImages };
  let total = 0;
  const attachments: Row[] = [];
  let omitted = false;
  for (const row of rows.data ?? []) {
    const size = Number(row.byte_size);
    if (
      row.storage_bucket !== BUCKET ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      total + size > MAX_OUTBOUND_ATTACHMENT_BYTES ||
      !ALLOWED_CONTENT_TYPES.has(String(row.content_type).toLowerCase())
    ) {
      omitted = true;
      continue;
    }
    const file = await admin.storage
      .from(BUCKET)
      .download(row.storage_object_path);
    if (file.error || !file.data) {
      omitted = true;
      continue;
    }
    const bytes = new Uint8Array(await file.data.arrayBuffer());
    if (bytes.byteLength !== size) {
      omitted = true;
      continue;
    }
    total += size;
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const id = String(row.id).toLowerCase();
    const inline =
      inlineIds.has(id) && String(row.content_type).startsWith("image/");
    if (inline) inlineImages[id] = `nd-${id}`;
    attachments.push({
      "@odata.type": "#microsoft.graph.fileAttachment",
      name: String(row.original_filename),
      contentType: String(row.content_type),
      contentBytes: btoa(binary),
      ...(inline ? { isInline: true, contentId: `nd-${id}` } : {}),
    });
  }
  return { attachments, omitted, inlineImages };
}

/** IDs der im Text eingefügten Bilder ([[nextdesk-inline-image:<id>]]). */
function inlineImageIdsOf(text: string): Set<string> {
  return new Set(
    [...text.matchAll(/\[\[nextdesk-inline-image:([0-9a-f-]{36})(?:\|\d{1,4})?\]\]/giu)].map(
      (match) => String(match[1]).toLowerCase(),
    ),
  );
}

/**
 * E-mail notification (same events as push) to the person who switched it
 * on in the personal settings. Only aggregated event text and ticket number
 * and subject are sent; the recipient must still be allowed to see the
 * ticket.
 */
async function dispatchNotificationMail(
  admin: Admin,
  message: Message,
  channel: Channel,
): Promise<void> {
  const ignore = (reason: string) =>
    updateMessage(admin, message.id, {
      processing_status: "ignored",
      ignore_reason: reason,
    });
  try {
    if (!(await claimMessage(admin, message.id))) return;
    const formality = await loadFormality(admin, message.tenant_id);
    const template = await loadEmailTemplate(
      admin,
      message.tenant_id,
      "notification",
      formality,
    );
    if (!template.enabled) {
      await ignore("template_disabled");
      return;
    }
    const row = await admin
      .from("mail_messages")
      .select("notification_id")
      .eq("id", message.id)
      .maybeSingle();
    const notificationId = asString(row.data?.notification_id);
    if (!notificationId || !message.recipient_user_id) {
      await ignore("notification_unavailable");
      return;
    }
    const notification = await admin
      .from("ticket_notifications")
      .select("kind, payload, ticket_id, user_id")
      .eq("id", notificationId)
      .eq("tenant_id", message.tenant_id)
      .maybeSingle();
    if (
      notification.error ||
      !notification.data ||
      notification.data.user_id !== message.recipient_user_id
    ) {
      await ignore("notification_unavailable");
      return;
    }
    let ticketNumber: string | null = null;
    let ticketSubject: string | null = null;
    if (message.ticket_id) {
      const authorization = await admin.rpc(
        "ticket_notification_recipient_authorized",
        {
          p_tenant_id: message.tenant_id,
          p_ticket_id: message.ticket_id,
          p_user_id: message.recipient_user_id,
        },
      );
      if (authorization.error || authorization.data !== true) {
        await ignore("recipient_not_authorized");
        return;
      }
      const ticket = await admin
        .from("tickets")
        .select("ticket_number, subject")
        .is("deleted_at", null)
        .eq("id", message.ticket_id)
        .eq("tenant_id", message.tenant_id)
        .maybeSingle();
      // Tickets im Papierkorb lösen keine Benachrichtigungen mehr aus.
      if (!ticket.error && !ticket.data) {
        await ignore("ticket_unavailable");
        return;
      }
      ticketNumber = asString(ticket.data?.ticket_number);
      ticketSubject = asString(ticket.data?.subject);
    }
    const user = await admin.auth.admin.getUserById(message.recipient_user_id);
    const recipient = emailAddress(user.data.user?.email);
    if (!recipient) {
      await ignore("recipient_email_unavailable");
      return;
    }
    const [tenant, settings] = await Promise.all([
      admin
        .from("tenants")
        .select("name")
        .eq("id", message.tenant_id)
        .maybeSingle(),
      admin
        .from("tenant_settings")
        .select("portal_name")
        .eq("tenant_id", message.tenant_id)
        .maybeSingle(),
    ]);
    const portalName =
      asString(settings.data?.portal_name) ??
      asString(tenant.data?.name) ??
      "nextDesk";
    const mail = notificationEmailText({
      kind: String(notification.data.kind),
      payload: (notification.data.payload ?? {}) as Record<string, unknown>,
      ticketNumber,
      ticketSubject,
      formality,
    });
    // Same branded layout as the other nextDesk mails.
    const branding = await customerEmailBranding(
      admin,
      message.tenant_id,
      portalName,
      true,
    );
    const html = renderCustomerTicketEmail({
      kind: "notification",
      subject: ticketSubject ?? mail.title,
      ticketNumber,
      intro: mail.title,
      text: mail.message,
      eyebrow: template.text("eyebrow", { portalName }),
      replyHint: template.text("hint", { portalName }).trim() || mail.hint,
      actions: [
        {
          label: template.text("button", { portalName }),
          // Deep link: opens exactly the object of this notification.
          url: notificationLinkUrl(APP_ORIGIN, notificationId),
          primary: true,
        },
      ],
      branding: branding.branding,
      attachmentNotice: false,
      formality,
    });
    if (!(await activeChannel(admin, channel))) {
      await ignore("channel_reconfigured");
      return;
    }
    const mailbox = graphMailboxIdentifier(
      channel.mailbox_object_id,
      channel.mailbox_address,
    );
    await graphRequestForChannel(admin, channel, `/users/${mailbox}/sendMail`, {
      method: "POST",
      body: JSON.stringify({
        message: {
          subject:
            `${mail.subject} – ${template.text("subjectSuffix", { portalName }).trim() || portalName}`.slice(
              0,
              250,
            ),
          body: { contentType: "HTML", content: html },
          toRecipients: [{ emailAddress: { address: recipient } }],
          internetMessageHeaders: [
            { name: "X-nextDesk-Notification", value: notificationId },
            { name: "X-Auto-Response-Suppress", value: "All" },
          ],
          ...(branding.logoAttachment
            ? { attachments: [branding.logoAttachment] }
            : {}),
        },
        saveToSentItems: false,
      }),
    });
    await markProcessed(admin, message);
    await admin
      .from("exchange_mail_channels")
      .update({ last_outbound_at: new Date().toISOString() })
      .eq("id", channel.id);
  } catch (error) {
    await retryOrFail(admin, message, error);
  }
}

const SERVICE_STATUS_LABEL: Record<string, string> = {
  operational: "In Betrieb",
  degraded: "Eingeschränkt",
  partial_outage: "Teilausfall",
  major_outage: "Ausfall",
  maintenance: "Wartung",
};

/** Link auf die öffentliche Statusseite (optional mit Abo-Aktion). */
export function serviceStatusPageUrl(
  publicId: string,
  action?: { token: string; kind: "confirm" | "unsubscribe" },
): string {
  const url = new URL(APP_ORIGIN);
  url.searchParams.set("system-status", publicId);
  if (action) {
    url.searchParams.set("status-subscription", action.token);
    url.searchParams.set("status-action", action.kind);
  }
  return url.toString();
}

/**
 * Systemstatus-Abo: Bestätigungsmail (Double-Opt-in) und Meldung bei einer
 * Statusänderung eines öffentlichen Dienstes, jeweils mit Abmeldelink.
 */
const INCIDENT_STATE_LABEL: Record<string, string> = {
  investigating: "Wird untersucht",
  identified: "Ursache erkannt",
  monitoring: "Wird beobachtet",
  resolved: "Behoben",
};

function swissDateTime(value: unknown): string {
  const date = new Date(String(value));
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("de-CH", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Europe/Zurich",
    }).format(date)
    : "";
}

async function publicServiceNames(
  admin: Admin,
  tenantId: string,
  serviceIds: string[],
): Promise<string[]> {
  if (serviceIds.length === 0) return [];
  const { data } = await admin
    .from("services")
    .select("name")
    .eq("tenant_id", tenantId)
    .eq("active", true)
    .eq("status_public", true)
    .in("id", serviceIds.slice(0, 100));
  return ((data ?? []) as Record<string, unknown>[])
    .flatMap((row) => (asString(row.name) ? [asString(row.name)!] : []))
    .sort((a, b) => a.localeCompare(b, "de-CH"));
}

type StatusMailContent = { service: string; status: string; text: string };

/** Inhalt der Mail zu einem Update einer öffentlichen Störungsmeldung. */
async function serviceIncidentMailContent(
  admin: Admin,
  tenantId: string,
  updateId: string,
): Promise<StatusMailContent | null> {
  const update = await admin
    .from("service_incident_notice_updates")
    .select("notice_id, status, title, body, created_at")
    .eq("tenant_id", tenantId)
    .eq("id", updateId)
    .maybeSingle();
  const noticeId = asString(update.data?.notice_id);
  if (!update.data || !noticeId) return null;
  const [notice, links] = await Promise.all([
    admin
      .from("service_incident_notices")
      .select("title, public_enabled")
      .eq("tenant_id", tenantId)
      .eq("id", noticeId)
      .maybeSingle(),
    admin
      .from("service_incident_notice_services")
      .select("service_id")
      .eq("tenant_id", tenantId)
      .eq("notice_id", noticeId)
      .limit(100),
  ]);
  if (notice.data?.public_enabled !== true) return null;
  const names = await publicServiceNames(
    admin,
    tenantId,
    ((links.data ?? []) as Record<string, unknown>[]).flatMap((link) =>
      asString(link.service_id) ? [asString(link.service_id)!] : []
    ),
  );
  const title = asString(notice.data?.title) ??
    asString(update.data.title) ?? "Störung";
  const state = INCIDENT_STATE_LABEL[String(update.data.status)] ??
    "Aktualisiert";
  return {
    service: title,
    status: state,
    text: `${String(update.data.body ?? "").trim()}` +
      (names.length ? `\n\nBetroffene Dienste: ${names.join(", ")}.` : "") +
      `\n\nStand: ${state}, ${swissDateTime(update.data.created_at)}.`,
  };
}

/** Inhalt der Mail bei Ankündigung, Beginn bzw. Ende eines öffentlichen Wartungsfensters. */
async function serviceMaintenanceMailContent(
  admin: Admin,
  tenantId: string,
  maintenanceId: string,
  phase: "announce" | "start" | "end",
): Promise<StatusMailContent | null> {
  const [maintenance, links] = await Promise.all([
    admin
      .from("service_status_maintenances")
      .select("title, description, starts_at, ends_at, public_enabled, state")
      .eq("tenant_id", tenantId)
      .eq("id", maintenanceId)
      .maybeSingle(),
    admin
      .from("service_status_maintenance_services")
      .select("service_id")
      .eq("tenant_id", tenantId)
      .eq("maintenance_id", maintenanceId)
      .limit(100),
  ]);
  if (maintenance.data?.public_enabled !== true) return null;
  const names = await publicServiceNames(
    admin,
    tenantId,
    ((links.data ?? []) as Record<string, unknown>[]).flatMap((link) =>
      asString(link.service_id) ? [asString(link.service_id)!] : []
    ),
  );
  const title = asString(maintenance.data.title) ?? "Wartung";
  const description = asString(maintenance.data.description);
  const status = phase === "announce"
    ? "Wartung geplant"
    : phase === "start"
    ? "Wartung begonnen"
    : "Wartung beendet";
  const services = names.length
    ? `\n\nBetroffene Dienste: ${names.join(", ")}.`
    : "";
  if (phase === "announce" && maintenance.data.state !== "scheduled") return null;
  const text = phase === "announce"
    ? `Geplante Wartung «${title}»: von ${swissDateTime(maintenance.data.starts_at)} bis ${
      swissDateTime(maintenance.data.ends_at)
    }. In dieser Zeit können die Dienste eingeschränkt oder nicht verfügbar sein.` +
      (description ? `\n\n${description}` : "") + services
    : phase === "start"
    ? `Die geplante Wartung «${title}» hat begonnen. Geplant bis ${
      swissDateTime(maintenance.data.ends_at)
    }.` + (description ? `\n\n${description}` : "") + services
    : maintenance.data.state === "cancelled"
    ? `Die Wartung «${title}» wurde vorzeitig beendet.` + services
    : `Die Wartung «${title}» ist abgeschlossen. Die Dienste stehen wieder zur Verfügung.` +
      services;
  return { service: title, status, text };
}

async function dispatchServiceStatusMail(
  admin: Admin,
  message: Message,
  channel: Channel,
): Promise<void> {
  const ignore = (reason: string) =>
    updateMessage(admin, message.id, {
      processing_status: "ignored",
      ignore_reason: reason,
    });
  try {
    if (!(await claimMessage(admin, message.id))) return;
    const formality = await loadFormality(admin, message.tenant_id);
    const template = await loadEmailTemplate(
      admin,
      message.tenant_id,
      message.kind,
      formality,
    );
    if (!template.enabled) {
      await ignore("template_disabled");
      return;
    }
    const row = await admin
      .from("mail_messages")
      .select(
        "status_subscription_id, service_status_event_id, service_incident_update_id, service_status_maintenance_id, maintenance_phase",
      )
      .eq("id", message.id)
      .maybeSingle();
    const subscriptionId = asString(row.data?.status_subscription_id);
    if (!subscriptionId) {
      await ignore("status_subscription_unavailable");
      return;
    }
    const [subscription, page] = await Promise.all([
      admin
        .from("service_status_subscriptions")
        .select("email, token, confirmed_at")
        .eq("id", subscriptionId)
        .eq("tenant_id", message.tenant_id)
        .maybeSingle(),
      admin
        .from("service_status_pages")
        .select("public_id, title, public_enabled")
        .eq("tenant_id", message.tenant_id)
        .maybeSingle(),
    ]);
    const recipient = emailAddress(subscription.data?.email);
    const token = asString(subscription.data?.token);
    const publicId = asString(page.data?.public_id);
    if (
      !recipient ||
      !token ||
      !publicId ||
      page.data?.public_enabled !== true
    ) {
      await ignore("status_subscription_unavailable");
      return;
    }
    const pageTitle = asString(page.data?.title) ?? "Systemstatus";
    const unsubscribeUrl = serviceStatusPageUrl(publicId, {
      token,
      kind: "unsubscribe",
    });
    let subject: string;
    let intro: string;
    let text: string;
    let actions: { label: string; url: string; primary?: boolean }[];
    if (message.kind === "status_confirmation") {
      if (subscription.data?.confirmed_at) {
        await ignore("status_subscription_already_confirmed");
        return;
      }
      const values = { pageTitle };
      subject = template.text("subject", values);
      intro = template.text("intro", values);
      text = template.text("text", values);
      actions = [
        {
          label: template.text("button", values),
          url: serviceStatusPageUrl(publicId, { token, kind: "confirm" }),
          primary: true,
        },
      ];
    } else {
      if (!subscription.data?.confirmed_at) {
        await ignore("status_subscription_not_confirmed");
        return;
      }
      // Störungsmeldung (Update) oder Wartungsfenster (Beginn/Ende) statt
      // einer einzelnen Statusänderung.
      const incidentUpdateId = asString(row.data?.service_incident_update_id);
      const maintenanceId = asString(row.data?.service_status_maintenance_id);
      const extra = incidentUpdateId
        ? await serviceIncidentMailContent(
          admin,
          message.tenant_id,
          incidentUpdateId,
        )
        : maintenanceId
        ? await serviceMaintenanceMailContent(
          admin,
          message.tenant_id,
          maintenanceId,
          asString(row.data?.maintenance_phase) === "end"
            ? "end"
            : asString(row.data?.maintenance_phase) === "announce"
            ? "announce"
            : "start",
        )
        : undefined;
      if (extra === null) {
        await ignore("status_event_unavailable");
        return;
      }
      if (extra) {
        const values = { service: extra.service, status: extra.status, pageTitle };
        subject = template.text("subject", values);
        intro = template.text("intro", values);
        text = extra.text;
        actions = [
          {
            label: template.text("button", { pageTitle }),
            url: serviceStatusPageUrl(publicId),
            primary: true,
          },
        ];
      } else {
      const eventId = asString(row.data?.service_status_event_id);
      const event = eventId
        ? await admin
            .from("service_status_events")
            .select("service_id, status, changed_at")
            .eq("id", eventId)
            .eq("tenant_id", message.tenant_id)
            .maybeSingle()
        : { data: null };
      const serviceId = asString(event.data?.service_id);
      const service = serviceId
        ? await admin
            .from("services")
            .select("name, status_public, active")
            .eq("id", serviceId)
            .eq("tenant_id", message.tenant_id)
            .maybeSingle()
        : { data: null };
      const serviceName = asString(service.data?.name);
      if (
        !event.data ||
        !serviceName ||
        service.data?.status_public !== true ||
        service.data?.active !== true
      ) {
        await ignore("status_event_unavailable");
        return;
      }
      const previous = await admin
        .from("service_status_events")
        .select("status")
        .eq("tenant_id", message.tenant_id)
        .eq("service_id", serviceId)
        .lt("changed_at", event.data.changed_at)
        .order("changed_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const now = SERVICE_STATUS_LABEL[String(event.data.status)] ?? "Geändert";
      const before = previous.data
        ? (SERVICE_STATUS_LABEL[String(previous.data.status)] ?? null)
        : null;
      const changedAt = new Intl.DateTimeFormat("de-CH", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Europe/Zurich",
      }).format(new Date(String(event.data.changed_at)));
      const values = { service: serviceName, status: now, pageTitle };
      subject = template.text("subject", values);
      intro = template.text("intro", values);
      text =
        (before
          ? `Der Status von «${serviceName}» hat sich von «${before}» zu «${now}» geändert.`
          : `Der Status von «${serviceName}» ist jetzt «${now}».`) +
        `\n\nGeändert am ${changedAt}.`;
      actions = [
        {
          label: template.text("button", { pageTitle }),
          url: serviceStatusPageUrl(publicId),
          primary: true,
        },
      ];
      }
    }
    actions.push({ label: "Abmelden", url: unsubscribeUrl });
    const [tenant, settings] = await Promise.all([
      admin
        .from("tenants")
        .select("name")
        .eq("id", message.tenant_id)
        .maybeSingle(),
      admin
        .from("tenant_settings")
        .select("portal_name")
        .eq("tenant_id", message.tenant_id)
        .maybeSingle(),
    ]);
    const portalName =
      asString(settings.data?.portal_name) ??
      asString(tenant.data?.name) ??
      "nextDesk";
    const branding = await customerEmailBranding(
      admin,
      message.tenant_id,
      portalName,
      true,
    );
    const html = renderCustomerTicketEmail({
      kind: "notification",
      subject: pageTitle,
      ticketNumber: null,
      intro,
      text,
      replyHint:
        message.kind === "status_change"
          ? template.text("hint", { pageTitle })
          : tone(
              formality,
              "Du erhältst diese E-Mail, weil du den Systemstatus abonniert hast. Über «Abmelden» beendest du das Abo jederzeit.",
              "Sie erhalten diese E-Mail, weil Sie den Systemstatus abonniert haben. Über «Abmelden» beenden Sie das Abo jederzeit.",
            ),
      actions,
      branding: branding.branding,
      attachmentNotice: false,
      formality,
    });
    if (!(await activeChannel(admin, channel))) {
      await ignore("channel_reconfigured");
      return;
    }
    const mailbox = graphMailboxIdentifier(
      channel.mailbox_object_id,
      channel.mailbox_address,
    );
    await graphRequestForChannel(admin, channel, `/users/${mailbox}/sendMail`, {
      method: "POST",
      body: JSON.stringify({
        message: {
          subject: `${subject} – ${portalName}`.slice(0, 250),
          body: { contentType: "HTML", content: html },
          toRecipients: [{ emailAddress: { address: recipient } }],
          internetMessageHeaders: [
            { name: "X-Auto-Response-Suppress", value: "All" },
            { name: "X-nextDesk-Status-Subscription", value: subscriptionId },
          ],
          ...(branding.logoAttachment
            ? { attachments: [branding.logoAttachment] }
            : {}),
        },
        saveToSentItems: false,
      }),
    });
    await markProcessed(admin, message);
    await admin
      .from("exchange_mail_channels")
      .update({ last_outbound_at: new Date().toISOString() })
      .eq("id", channel.id);
  } catch (error) {
    await retryOrFail(admin, message, error);
  }
}

/**
 * «HR melden» (Abacus-Import, Migration 0422): Mail an die Personalabteilung
 * mit dem Text der Meldung und dem Button «Anpassung bestätigen». Der Link
 * öffnet /#hr-bestaetigung=<token>; erst der Klick dort bestätigt (Mail-
 * Scanner, die Links vorab öffnen, ändern nichts).
 */
async function dispatchAbacusHrNoticeMail(
  admin: Admin,
  message: Message,
  channel: Channel,
): Promise<void> {
  const ignore = (reason: string) =>
    updateMessage(admin, message.id, {
      processing_status: "ignored",
      ignore_reason: reason,
    });
  try {
    if (!(await claimMessage(admin, message.id))) return;
    const row = await admin
      .from("mail_messages")
      .select("abacus_hr_notice_id")
      .eq("id", message.id)
      .maybeSingle();
    const noticeId = asString(row.data?.abacus_hr_notice_id);
    const notice = noticeId
      ? await admin
          .from("abacus_hr_notices")
          .select("person_name, message, recipient, token, sent_by")
          .eq("id", noticeId)
          .eq("tenant_id", message.tenant_id)
          .maybeSingle()
      : null;
    const recipient = emailAddress(notice?.data?.recipient);
    const token = asString(notice?.data?.token);
    const personName = asString(notice?.data?.person_name);
    const text = asString(notice?.data?.message);
    if (!recipient || !token || !personName || !text) {
      await ignore("abacus_hr_notice_unavailable");
      return;
    }
    const sentBy = asString(notice?.data?.sent_by);
    const [tenant, settings, sender] = await Promise.all([
      admin.from("tenants").select("name").eq("id", message.tenant_id).maybeSingle(),
      admin
        .from("tenant_settings")
        .select("portal_name")
        .eq("tenant_id", message.tenant_id)
        .maybeSingle(),
      sentBy
        ? admin.from("user_profiles").select("display_name").eq("id", sentBy).maybeSingle()
        : Promise.resolve({ data: null }),
    ]);
    const portalName =
      asString(settings.data?.portal_name) ??
      asString(tenant.data?.name) ??
      "nextDesk";
    const senderName = asString((sender as { data: Row | null }).data?.display_name);
    const formality = await loadFormality(admin, message.tenant_id);
    const branding = await customerEmailBranding(
      admin,
      message.tenant_id,
      portalName,
      true,
    );
    const html = renderCustomerTicketEmail({
      kind: "notification",
      subject: `Anpassungen bei ${personName}`,
      ticketNumber: null,
      intro: `Beim Mitarbeitenden ${personName} müssen Anpassungen vorgenommen werden.`,
      text: senderName ? `${text}\n\nGemeldet von ${senderName}.` : text,
      replyHint: tone(
        formality,
        "Sind die Anpassungen erledigt, bestätige sie mit dem Button. Die Meldung verschwindet dann in nextDesk.",
        "Sind die Anpassungen erledigt, bestätigen Sie sie bitte mit dem Button. Die Meldung verschwindet dann in nextDesk.",
      ),
      actions: [
        {
          label: "Anpassung bestätigen",
          url: `${APP_ORIGIN}/#hr-bestaetigung=${encodeURIComponent(token)}`,
          primary: true,
        },
      ],
      branding: branding.branding,
      attachmentNotice: false,
      formality,
    });
    if (!(await activeChannel(admin, channel))) {
      await ignore("channel_reconfigured");
      return;
    }
    const mailbox = graphMailboxIdentifier(
      channel.mailbox_object_id,
      channel.mailbox_address,
    );
    await graphRequestForChannel(admin, channel, `/users/${mailbox}/sendMail`, {
      method: "POST",
      body: JSON.stringify({
        message: {
          subject: `Anpassungen bei ${personName} – ${portalName}`.slice(0, 250),
          body: { contentType: "HTML", content: html },
          toRecipients: [{ emailAddress: { address: recipient } }],
          internetMessageHeaders: [
            { name: "X-Auto-Response-Suppress", value: "All" },
            { name: "X-nextDesk-Abacus-Hr-Notice", value: noticeId ?? "" },
          ],
          ...(branding.logoAttachment
            ? { attachments: [branding.logoAttachment] }
            : {}),
        },
        saveToSentItems: true,
      }),
    });
    await markProcessed(admin, message);
    await admin
      .from("exchange_mail_channels")
      .update({ last_outbound_at: new Date().toISOString() })
      .eq("id", channel.id);
  } catch (error) {
    await retryOrFail(admin, message, error);
  }
}

export async function dispatchOutboundMessage(
  admin: Admin,
  rawMessage: Message,
): Promise<void> {
  const message = rawMessage as Message;
  if (
    !Number.isSafeInteger(message.exchange_configuration_version) ||
    !message.exchange_configuration_version ||
    message.exchange_configuration_version < 1
  ) {
    await updateMessage(admin, message.id, {
      processing_status: "ignored",
      ignore_reason: "channel_reconfigured",
    });
    return;
  }
  const channelResult = await admin
    .from("exchange_mail_channels")
    .select("*")
    .eq("id", message.channel_id)
    .eq("tenant_id", message.tenant_id)
    .eq("configuration_version", message.exchange_configuration_version)
    .is("deleted_at", null)
    .maybeSingle();
  const channel = channelResult.data as Channel | null;
  if (channelResult.error || !channel || channel.status !== "active") {
    await updateMessage(admin, message.id, {
      processing_status: "ignored",
      ignore_reason: "channel_reconfigured",
      last_error_code: "channel_inactive",
    });
    return;
  }
  if (channel.access_mode !== "delegated") {
    await updateMessage(admin, message.id, {
      processing_status: "ignored",
      ignore_reason: "legacy_migration_required",
      last_error_code: "legacy_migration_required",
    });
    return;
  }
  if (!(await exchangeMailFeatureEnabled(admin, channel.tenant_id))) {
    await updateMessage(admin, message.id, {
      processing_status: "ignored",
      ignore_reason: "feature_disabled",
    });
    return;
  }
  if (message.kind === "notification") {
    await dispatchNotificationMail(admin, message, channel);
    return;
  }
  if (
    message.kind === "status_confirmation" ||
    message.kind === "status_change"
  ) {
    await dispatchServiceStatusMail(admin, message, channel);
    return;
  }
  if (message.kind === "abacus_hr_notice") {
    await dispatchAbacusHrNoticeMail(admin, message, channel);
    return;
  }
  try {
    if (!(await claimMessage(admin, message.id))) return;
    let ticket: any = null;
    let bodyText = "";
    let recipient = emailAddress(message.to_addresses?.[0]);
    // Name shown in the e-mail: the portal name from the settings, otherwise
    // the tenant name.
    const tenantName = await admin
      .from("tenants")
      .select("name")
      .eq("id", message.tenant_id)
      .maybeSingle();
    let portalName = asString(tenantName.data?.name) ?? "Support";
    const formality = await loadFormality(admin, message.tenant_id);
    const emailTemplate = emailTemplateDefinition(message.kind)
      ? await loadEmailTemplate(admin, message.tenant_id, message.kind, formality)
      : null;
    if (emailTemplate && !emailTemplate.enabled) {
      await updateMessage(admin, message.id, {
        processing_status: "ignored",
        ignore_reason: "template_disabled",
      });
      return;
    }
    const templateText = (field: string, fallback: string): string =>
      emailTemplate
        ? emailTemplate.text(field, {
            ticketNumber: asString(ticket?.ticket_number) ?? "",
            ticketSubject: asString(ticket?.subject) ?? "",
            portalName,
          })
        : fallback;
    const internalDepartmentNotice =
      message.kind === "department_question" ||
      message.kind === "department_answer";
    if (internalDepartmentNotice) {
      if (
        !message.department_question_id ||
        !message.recipient_user_id ||
        !message.ticket_id
      ) {
        await updateMessage(admin, message.id, {
          processing_status: "ignored",
          ignore_reason: "recipient_not_authorized",
        });
        return;
      }
      const ticketAuthorization = await admin.rpc(
        "ticket_notification_recipient_authorized",
        {
          p_tenant_id: message.tenant_id,
          p_ticket_id: message.ticket_id,
          p_user_id: message.recipient_user_id,
        },
      );
      // A recipient can lose access after a message is queued. Treat lookup
      // failures identically to a denial and reveal no ticket data to Graph.
      if (ticketAuthorization.error || ticketAuthorization.data !== true) {
        await updateMessage(admin, message.id, {
          processing_status: "ignored",
          ignore_reason: "recipient_not_authorized",
        });
        return;
      }
      const authorization = await admin.rpc(
        "department_question_delivery_authorized",
        {
          p_delivery_kind: message.kind,
          p_question_id: message.department_question_id,
          p_recipient_user_id: message.recipient_user_id,
          p_tenant_id: message.tenant_id,
        },
      );
      // Fehler werden absichtlich fail-closed behandelt: Ohne aktuelle
      // Berechtigungsbestätigung darf eine Warteschlangenmail keine Ticketdaten
      // preisgeben und wird auch nicht erneut versucht.
      if (authorization.error || authorization.data !== true) {
        await updateMessage(admin, message.id, {
          processing_status: "ignored",
          ignore_reason: "recipient_not_authorized",
        });
        return;
      }
      const user = await admin.auth.admin.getUserById(
        message.recipient_user_id,
      );
      recipient = emailAddress(user.data.user?.email);
      if (!recipient) {
        await updateMessage(admin, message.id, {
          processing_status: "ignored",
          ignore_reason: "recipient_email_unavailable",
        });
        return;
      }
    }
    if (message.ticket_id) {
      // Das aufgeteilte Ticket liegt nach dem Aufteilen im Papierkorb; nur
      // die Aufteilungs-Mail darf es noch lesen.
      const ticketQuery = admin
        .from("tickets")
        .select(
          "id, ticket_number, subject, requester_contact_id, is_security_case",
        );
      const ticketResult = await (message.kind === "split_notice"
        ? ticketQuery
        : ticketQuery.is("deleted_at", null))
        .eq("id", message.ticket_id)
        .eq("tenant_id", message.tenant_id)
        .maybeSingle();
      ticket = ticketResult.data;
      if (ticketResult.error || !ticket) throw new Error("ticket_unavailable");
      // Phishing reports get the thank-you note instead.
      if (message.kind === "acknowledgement" && ticket.is_security_case) {
        await updateMessage(admin, message.id, {
          processing_status: "ignored",
          ignore_reason: "security_case",
        });
        return;
      }
      const contact = await admin
        .from("ticket_requesters")
        .select("email")
        .eq("id", ticket.requester_contact_id)
        .eq("tenant_id", message.tenant_id)
        .maybeSingle();
      recipient = recipient ?? emailAddress(contact.data?.email);
      const settings = await admin
        .from("tenant_settings")
        .select("portal_name")
        .eq("tenant_id", message.tenant_id)
        .maybeSingle();
      portalName = asString(settings.data?.portal_name) ?? portalName;
      if (message.comment_id) {
        const comment = await admin
          .from("ticket_comments")
          .select("body")
          .eq("id", message.comment_id)
          .eq("ticket_id", ticket.id)
          .maybeSingle();
        bodyText = cleanText(comment.data?.body);
      }
      if (internalDepartmentNotice) {
        const question = await admin
          .from("ticket_department_questions")
          .select("question, answer")
          .eq("tenant_id", message.tenant_id)
          .eq("id", message.department_question_id)
          .eq("ticket_id", ticket.id)
          .maybeSingle();
        if (question.error || !question.data)
          throw new Error("department_question_unavailable");
        bodyText =
          message.kind === "department_question"
            ? `${templateText("text", tone(formality, "Eine Abteilungsrückfrage benötigt deine Antwort:", "Eine Abteilungsrückfrage benötigt Ihre Antwort:"))}\n\n${cleanText(question.data.question)}`
            : `${templateText("text", tone(formality, "Die Abteilungsleitung hat auf deine Rückfrage geantwortet:", "Die Abteilungsleitung hat auf Ihre Rückfrage geantwortet:"))}\n\n${cleanText(question.data.answer)}`;
      }
    }
    if (!recipient) throw new Error("recipient_unavailable");
    if (message.kind === "acknowledgement")
      bodyText = templateText(
        "text",
        tone(
          formality,
          "Deine Anfrage ist bei uns eingegangen und wurde als Ticket erfasst.",
          "Ihre Anfrage ist bei uns eingegangen und wurde als Ticket erfasst.",
        ),
      );
    if (message.kind === "resolution")
      bodyText = templateText(
        "text",
        tone(
          formality,
          "Dein Ticket wurde als gelöst markiert.",
          "Ihr Ticket wurde als gelöst markiert.",
        ),
      );
    // Zusammengeführt: wo die Anfrage weiterläuft und weshalb es diese Mail gibt.
    let mergePrimaryNumber: string | null = null;
    if (message.kind === "merge_notice") {
      const merged = await admin
        .from("tickets")
        .select("merged_into_ticket_id")
        .eq("id", ticket?.id ?? message.ticket_id)
        .eq("tenant_id", message.tenant_id)
        .maybeSingle();
      const primaryId = asString(merged.data?.merged_into_ticket_id);
      const primary = primaryId
        ? await admin
            .from("tickets")
            .select("ticket_number, subject")
            .eq("id", primaryId)
            .eq("tenant_id", message.tenant_id)
            .maybeSingle()
        : null;
      mergePrimaryNumber = asString(primary?.data?.ticket_number);
      if (!mergePrimaryNumber) {
        await updateMessage(admin, message.id, {
          processing_status: "ignored",
          ignore_reason: "merge_target_unavailable",
        });
        return;
      }
      const primarySubject = asString(primary?.data?.subject);
      bodyText = tone(
        formality,
        `Zu deinem Anliegen wurden bei uns mehrere Tickets erstellt, zum Beispiel weil mehrere E-Mails zum selben Thema eingegangen sind. Damit nichts doppelt bearbeitet wird, haben wir sie zusammengeführt.\n\nDeine Anfrage wird unter Ticket ${mergePrimaryNumber}${primarySubject ? ` «${primarySubject}»` : ""} weiterbearbeitet. Du musst nichts tun; weitere Nachrichten erhältst du zu diesem Ticket.`,
        `Zu Ihrem Anliegen wurden bei uns mehrere Tickets erstellt, zum Beispiel weil mehrere E-Mails zum selben Thema eingegangen sind. Damit nichts doppelt bearbeitet wird, haben wir sie zusammengeführt.\n\nIhre Anfrage wird unter Ticket ${mergePrimaryNumber}${primarySubject ? ` «${primarySubject}»` : ""} weiterbearbeitet. Sie müssen nichts tun; weitere Nachrichten erhalten Sie zu diesem Ticket.`,
      );
    }
    // Aufgeteilt: in welche Tickets und die Bitte um ein Ticket pro Anliegen.
    let splitCount = 0;
    if (message.kind === "split_notice") {
      const parts = await admin
        .from("tickets")
        .select("ticket_number, subject")
        .eq("tenant_id", message.tenant_id)
        .eq("parent_ticket_id", ticket?.id ?? message.ticket_id)
        .is("deleted_at", null)
        .order("ticket_number");
      const rows = (parts.data ?? []) as Row[];
      splitCount = rows.length;
      if (parts.error || splitCount === 0) {
        await updateMessage(admin, message.id, {
          processing_status: "ignored",
          ignore_reason: "split_parts_unavailable",
        });
        return;
      }
      const contact = await admin
        .from("ticket_requesters")
        .select("display_name")
        .eq("id", ticket?.requester_contact_id)
        .eq("tenant_id", message.tenant_id)
        .maybeSingle();
      bodyText = splitNoticeText({
        formality,
        firstName: firstNameOf(asString(contact.data?.display_name)),
        originalNumber: asString(ticket?.ticket_number) ?? "",
        parts: rows.map((row) => ({
          number: asString(row.ticket_number) ?? "",
          subject: asString(row.subject) ?? "",
        })),
      });
    }
    if (message.kind === "rating_reminder") {
      // Erinnerung nur, solange das Ticket gelöst und noch nicht bewertet ist.
      const rated = await admin
        .from("ticket_satisfaction")
        .select("ticket_id")
        .eq("ticket_id", ticket?.id ?? message.ticket_id)
        .maybeSingle();
      const statusRow = await admin
        .from("tickets")
        .select("status:ticket_statuses!inner(key, is_closed)")
        .eq("id", ticket?.id ?? message.ticket_id)
        .eq("tenant_id", message.tenant_id)
        .maybeSingle();
      const status = Array.isArray(statusRow.data?.status)
        ? statusRow.data?.status[0]
        : statusRow.data?.status;
      if (rated.data || !(status?.is_closed === true || status?.key === "resolved")) {
        await updateMessage(admin, message.id, {
          processing_status: "ignored",
          ignore_reason: rated.data ? "already_rated" : "not_ratable",
        });
        return;
      }
      bodyText = tone(
        formality,
        "Wir haben dein Ticket vor drei Tagen als gelöst markiert. Wir möchten wissen, wie zufrieden du warst. Ein Klick auf die Sterne genügt.",
        "Wir haben Ihr Ticket vor drei Tagen als gelöst markiert. Wir möchten wissen, wie zufrieden Sie waren. Ein Klick auf die Sterne genügt.",
      );
    }
    if (message.kind === "test")
      bodyText = "Dies ist eine Testmail des nextDesk E-Mail-Kanals.";
    const ticketNumber = asString(ticket?.ticket_number) ?? "nextDesk-Test";
    const ticketSubject = asString(ticket?.subject) ?? "E-Mail-Kanal Test";
    if (message.kind === "ticket_forward" && ticket) {
      bodyText = await forwardBodyText(admin, message, ticket.id as string);
    }
    const attachments =
      ticket && !internalDepartmentNotice
        ? await outboundAttachments(
            admin,
            ticket.id,
            message.comment_id,
            message.kind === "ticket_forward"
              ? {
                  sourceCommentId: asString(message.forward_source_comment_id),
                }
              : undefined,
            inlineImageIdsOf(bodyText),
          )
        : { attachments: [], omitted: false, inlineImages: {} };
    const customerEmailKind = customerTicketEmailKindForOutbound(message.kind);
    if (!internalDepartmentNotice && !customerEmailKind)
      throw new Error("outbound_message_kind_unsupported");
    const customerBranding =
      !internalDepartmentNotice && customerEmailKind
        ? await customerEmailBranding(
            admin,
            message.tenant_id,
            portalName,
            supportsInlineCustomerEmailLogo(customerEmailKind),
          )
        : null;
    const emailActions =
      !internalDepartmentNotice && message.kind === "agent_reply"
        ? await reminderEmailActions(admin, message.comment_id)
        : !internalDepartmentNotice && message.kind === "security_notice"
          ? await securityNoticeActions(admin, message.comment_id, recipient)
          : [];
    // Hinweis der ICT (nur normale Ticket-Mails; ein Fehler hier stoppt nie den Versand).
    const pickedNotice =
      !internalDepartmentNotice && ticket
        ? await pickMailNotice(admin, {
            tenantId: message.tenant_id as string,
            recipient,
            messageKind: asString(message.kind),
            hasReminderActions: emailActions.length > 0,
          }).catch(() => null)
        : null;
    const portalActionLabel =
      message.kind === "agent_reply"
        ? "Im Portal antworten"
        : message.kind === "acknowledgement" ||
            message.kind === "resolution" ||
            message.kind === "merge_notice"
          ? "Ticket im Portal ansehen"
          : message.kind === "split_notice"
            ? "Tickets im Portal ansehen"
          : null;
    const html = internalDepartmentNotice
      ? internalNoticeHtmlTemplate({
          text: bodyText.replace(/\[\[nextdesk-inline-image:[0-9a-f-]{36}(?:\|\d{1,4})?\]\]/giu, ""),
          ticketNumber,
          subject: ticketSubject,
          portalName,
          attachmentNotice: attachments.omitted,
          formality,
        })
      : renderCustomerTicketEmail({
          ratingLinks:
            (message.kind === "resolution" ||
              message.kind === "rating_reminder") &&
            ticket
              ? await resolutionRatingLinks(
                  admin,
                  ticket.id as string,
                  message.tenant_id as string,
                )
              : [],
          actions: emailActions,
          ...(portalActionLabel && emailActions.length === 0
            ? { primaryAction: { label: portalActionLabel, url: `${APP_ORIGIN}/` } }
            : {}),
          ...(pickedNotice ? { notice: pickedNotice.notice } : {}),
          text: bodyText,
          inlineImages: attachments.inlineImages,
          ticketNumber,
          subject: ticketSubject,
          branding: customerBranding!.branding,
          attachmentNotice: attachments.omitted,
          kind: customerEmailKind!,
          formality,
          ...(emailTemplate
            ? {
                eyebrow: templateText("eyebrow", ""),
                intro: templateText("intro", ""),
                replyHint: templateText("hint", ""),
              }
            : {}),
        });
    const graphAttachments = [
      ...attachments.attachments,
      ...(customerBranding?.logoAttachment
        ? [customerBranding.logoAttachment]
        : []),
    ];
    const customSubject = emailTemplate
      ? templateText("subject", "").replace(/\s+/g, " ").trim()
      : "";
    const graphMessage: Row = {
      subject: customSubject
        ? customSubject.slice(0, 250)
        : message.kind === "security_notice" && asString(message.subject)
          ? `[${ticketNumber}] ${asString(message.subject)}`
          : message.kind === "agent_reply"
            ? `AW: [${ticketNumber}] ${ticketSubject}`
            : message.kind === "ticket_forward"
              ? `WG: [${ticketNumber}] ${ticketSubject}`
            : message.kind === "rating_reminder"
              ? `${tone(formality, "Wie zufrieden warst du?", "Wie zufrieden waren Sie?")} [${ticketNumber}] ${ticketSubject}`
              : message.kind === "merge_notice" && mergePrimaryNumber
                ? `[${ticketNumber}] Weiter unter ${mergePrimaryNumber}: ${ticketSubject}`
              : message.kind === "split_notice" && splitCount > 0
                ? `[${ticketNumber}] In ${splitCount} ${splitCount === 1 ? "Ticket" : "Tickets"} aufgeteilt: ${ticketSubject}`
              : `[${ticketNumber}] ${ticketSubject}`,
      body: { contentType: "HTML", content: html },
      toRecipients: [{ emailAddress: { address: recipient } }],
      internetMessageHeaders: [
        { name: "X-nextDesk-Ticket", value: ticketNumber },
        { name: "X-Auto-Response-Suppress", value: "All" },
      ],
      ...(graphAttachments.length ? { attachments: graphAttachments } : {}),
    };
    if (!(await activeChannel(admin, channel))) {
      await updateMessage(admin, message.id, {
        processing_status: "ignored",
        ignore_reason: "channel_reconfigured",
      });
      return;
    }
    const mailbox = graphMailboxIdentifier(
      channel.mailbox_object_id,
      channel.mailbox_address,
    );
    const previous = ticket
      ? await admin
          .from("mail_messages")
          .select("graph_message_id")
          .eq("tenant_id", message.tenant_id)
          .eq("channel_id", channel.id)
          .eq("ticket_id", ticket.id)
          .eq("direction", "inbound")
          .eq("processing_status", "processed")
          .not("graph_message_id", "is", null)
          .order("occurred_at", { ascending: false })
          .limit(1)
          .maybeSingle()
      : { data: null };
    // Graph does not take file attachments on message/reply, so a reply with
    // attachments is sent as a new message with the same "AW:" subject.
    if (
      message.kind === "agent_reply" &&
      attachments.attachments.length === 0 &&
      asString(previous.data?.graph_message_id)
    ) {
      await graphRequestForChannel(
        admin,
        channel,
        `/users/${mailbox}/messages/${encodeURIComponent(previous.data.graph_message_id)}/reply`,
        { method: "POST", body: JSON.stringify({ message: graphMessage }) },
      );
    } else {
      await graphRequestForChannel(
        admin,
        channel,
        `/users/${mailbox}/sendMail`,
        {
          method: "POST",
          body: JSON.stringify({
            message: graphMessage,
            saveToSentItems: true,
          }),
        },
      );
    }
    await markProcessed(admin, message);
    if (pickedNotice) {
      await recordMailNotice(admin, message.tenant_id as string, pickedNotice).catch(
        () => undefined,
      );
    }
    await admin
      .from("exchange_mail_channels")
      .update({ last_outbound_at: new Date().toISOString() })
      .eq("id", channel.id);
    await audit(
      admin,
      channel.tenant_id,
      null,
      "exchange_mail.outbound.sent",
      "mail_message",
      message.id,
      {
        kind: message.kind,
        hasAttachments: attachments.attachments.length > 0,
        attachmentsOmitted: attachments.omitted,
      },
    );
  } catch (error) {
    await retryOrFail(admin, message, error);
  }
}

export async function enqueueGraphInbound(
  admin: Admin,
  channel: Pick<Channel, "id" | "tenant_id" | "configuration_version">,
  graphMessageId: string,
): Promise<void> {
  if (!graphMessageId || graphMessageId.length > 1024) return;
  await admin.rpc("exchange_mail_enqueue_inbound", {
    p_tenant_id: channel.tenant_id,
    p_channel_id: channel.id,
    p_configuration_version: channel.configuration_version,
    p_graph_message_id: graphMessageId,
  });
}

export async function maintenance(admin: Admin): Promise<void> {
  await recoverStaleProcessing(admin).catch(() => undefined);
  await admin
    .from("exchange_mail_subscriptions")
    .update({ status: "removed" })
    .eq("status", "removal_pending");
  const channelsResult = await admin
    .from("exchange_mail_channels")
    .select("*")
    .eq("status", "active")
    .eq("access_mode", "delegated")
    .is("deleted_at", null)
    .limit(100);
  const channels = (channelsResult.data ?? []) as Channel[];
  for (const channel of channels) {
    if (!(await exchangeMailFeatureEnabled(admin, channel.tenant_id))) continue;
    if (!(await activeChannel(admin, channel))) continue;
    try {
      if (!(await activeChannel(admin, channel))) continue;
      const mailbox = graphMailboxIdentifier(
        channel.mailbox_object_id,
        channel.mailbox_address,
      );
      const since = new Date(
        Math.max(
          0,
          Date.parse(
            channel.poll_watermark ??
              channel.activated_at ??
              new Date().toISOString(),
          ) -
            10 * 60_000,
        ),
      ).toISOString();
      const path = `/users/${mailbox}/mailFolders/inbox/messages?$select=id,receivedDateTime&$orderby=receivedDateTime asc&$filter=receivedDateTime ge ${encodeURIComponent(since)}&$top=50`;
      const response = await graphRequestForChannel<Row>(admin, channel, path);
      let watermark = channel.poll_watermark;
      for (const entry of array(response.data.value)) {
        const graphMessageId = asString(entry.id);
        if (graphMessageId && (await activeChannel(admin, channel)))
          await enqueueGraphInbound(admin, channel, graphMessageId);
        const received = asString(entry.receivedDateTime);
        if (
          received &&
          (!watermark || Date.parse(received) > Date.parse(watermark))
        )
          watermark = received;
      }
      if (watermark)
        await matchChannelTarget(
          admin
            .from("exchange_mail_channels")
            .update({
              poll_watermark: watermark,
              last_error_code: null,
              last_error_message: null,
            })
            .eq("status", "active"),
          channel,
        );
    } catch (error) {
      await matchChannelTarget(
        admin
          .from("exchange_mail_channels")
          .update({
            last_error_code: errorCode(error),
            last_error_message:
              "Postfachabfrage oder Abo-Erneuerung fehlgeschlagen.",
          })
          .eq("status", "active"),
        channel,
      );
    }
  }
  const due = await admin
    .from("mail_messages")
    .select(
      "id, tenant_id, channel_id, exchange_configuration_version, direction, kind, graph_message_id, ticket_id, comment_id, department_question_id, recipient_user_id, to_addresses, subject, attempt_count",
    )
    .in("processing_status", ["pending", "failed"])
    .lte("next_attempt_at", new Date().toISOString())
    .lt("attempt_count", 6)
    .order("created_at")
    .limit(50);
  for (const message of (due.data ?? []) as Message[]) {
    if (message.direction === "inbound")
      await processInboundMessage(admin, message);
    else await dispatchOutboundMessage(admin, message);
  }
  const inlineRecovery = await admin
    .from("mail_messages")
    .select(
      "id, tenant_id, channel_id, exchange_configuration_version, direction, kind, graph_message_id, ticket_id, comment_id, department_question_id, recipient_user_id, to_addresses, attempt_count, inline_media_status, inline_media_attempt_count",
    )
    .eq("direction", "inbound")
    .eq("processing_status", "processed")
    .in("inline_media_status", ["pending", "failed"])
    .lte("inline_media_next_attempt_at", new Date().toISOString())
    .lt("inline_media_attempt_count", 6)
    .order("created_at")
    .limit(20);
  for (const message of (inlineRecovery.data ?? []) as Message[]) {
    await recoverProcessedInlineMedia(admin, message);
  }
}

export async function removeSubscriptionsForChannel(
  admin: Admin,
  channel: Channel,
): Promise<void> {
  const removed = await admin
    .from("exchange_mail_subscriptions")
    .update({ status: "removed" })
    .eq("channel_id", channel.id)
    .eq("tenant_id", channel.tenant_id)
    .in("status", ["active", "removal_pending"]);
  if (removed.error) throw new Error("subscription_cleanup_failed");
}

/** Vorname für die Anrede aus dem Anzeigenamen des Kontakts. */
export function firstNameOf(displayName: string | null): string | null {
  const first = (displayName ?? "").trim().split(/\s+/u)[0] ?? "";
  if (!first || first.includes("@") || /anfragende/iu.test(displayName ?? "")) {
    return null;
  }
  return first.charAt(0).toLocaleUpperCase("de-CH") + first.slice(1);
}

/** Text der Mail, wenn ein Ticket in mehrere Tickets aufgeteilt wurde. */
export function splitNoticeText(input: {
  formality: Formality;
  firstName: string | null;
  originalNumber: string;
  parts: { number: string; subject: string }[];
}): string {
  const { formality, firstName, originalNumber, parts } = input;
  const greeting = firstName
    ? tone(formality, `Hallo ${firstName}`, `Guten Tag ${firstName}`)
    : tone(formality, "Hallo", "Guten Tag");
  const list = parts
    .map((part) => `• ${part.number}${part.subject ? ` – ${part.subject}` : ""}`)
    .join("\n");
  if (parts.length === 1) {
    return [
      greeting,
      tone(
        formality,
        `Deine Anfrage wird neu unter diesem Ticket weiterbearbeitet:\n${list}`,
        `Ihre Anfrage wird neu unter diesem Ticket weiterbearbeitet:\n${list}`,
      ),
      tone(
        formality,
        `Das ursprüngliche Ticket ${originalNumber} wird nicht weitergeführt. Du musst nichts tun; weitere Nachrichten erhältst du zum neuen Ticket.`,
        `Das ursprüngliche Ticket ${originalNumber} wird nicht weitergeführt. Sie müssen nichts tun; weitere Nachrichten erhalten Sie zum neuen Ticket.`,
      ),
    ].join("\n\n");
  }
  return [
    greeting,
    tone(
      formality,
      `Deine Anfrage enthielt mehrere Anliegen. Damit wir jedes davon sauber und von der richtigen Stelle bearbeiten lassen können, haben wir sie in ${parts.length} Tickets aufgeteilt:\n${list}`,
      `Ihre Anfrage enthielt mehrere Anliegen. Damit wir jedes davon sauber und von der richtigen Stelle bearbeiten lassen können, haben wir sie in ${parts.length} Tickets aufgeteilt:\n${list}`,
    ),
    tone(
      formality,
      `Das ursprüngliche Ticket ${originalNumber} wird nicht weitergeführt. Du musst nichts tun. Zu jedem Ticket erhältst du die weiteren Nachrichten separat. Bitte antworte jeweils auf die Mail des passenden Tickets.`,
      `Das ursprüngliche Ticket ${originalNumber} wird nicht weitergeführt. Sie müssen nichts tun. Zu jedem Ticket erhalten Sie die weiteren Nachrichten separat. Bitte antworten Sie jeweils auf die Mail des passenden Tickets.`,
    ),
    tone(
      formality,
      "Unsere Bitte: Erstelle künftig pro Anliegen ein eigenes Ticket bzw. schreibe pro Anliegen eine eigene E-Mail. So landet jede Anfrage direkt bei der richtigen Stelle und wird schneller erledigt.",
      "Unsere Bitte: Erstellen Sie künftig pro Anliegen ein eigenes Ticket bzw. schreiben Sie pro Anliegen eine eigene E-Mail. So landet jede Anfrage direkt bei der richtigen Stelle und wird schneller erledigt.",
    ),
  ].join("\n\n");
}
