// Phishing-/Junk-Fälle: Absender in Microsoft Defender sperren. Beim Abhaken
// der Massnahme «… in Microsoft Defender … sperren» reicht nextDesk die
// gemeldete Mail über Microsoft Graph als Spam bzw. Phishing bei Microsoft ein
// und lässt dabei einen Sperreintrag für den Absender in der Tenant
// Allow/Block List anlegen. Nutzt die Entra-App der Intune-Verbindung
// (entra-graph-token.ts), wie die Entra-Massnahmen.
//
// Graph (beta – die Threat-Submission-API gibt es nur dort; in v1.0 meldet
// Graph «Resource not found for the segment 'threatSubmission'»):
//   POST /beta/security/threatSubmission/emailThreats
//        {"@odata.type": "#microsoft.graph.security.emailContentThreatSubmission",
//         "category": "spam" | "phishing", "recipientEmailAddress": …,
//         "fileContent": <Base64 der .eml>,
//         "tenantAllowOrBlockListAction": {"action": "block", …}}
//        Anwendungsberechtigung ThreatSubmission.ReadWrite.All
//
// Die Mail wird aus der gespeicherten Fassung (alle Kopfzeilen, Text und
// HTML; phishing_reports.original_mail) wieder als .eml zusammengesetzt.

import type { FetchLike } from "./intune-managed-devices-graph.ts";
import { accessTokenRoles } from "./intune-device-actions-graph.ts";

export const DEFENDER_SUBMISSION_ROLE = "ThreatSubmission.ReadWrite.All";
/** Laufzeit des Sperreintrags in der Tenant Allow/Block List. */
export const DEFENDER_BLOCK_DAYS = 90;

const GRAPH = "https://graph.microsoft.com/beta";
const TIMEOUT_MS = 20_000;
/** Graph nimmt Anfragen bis etwa 4 MB an; Base64 vergrössert um ein Drittel. */
const MAX_EML_BYTES = 2_500_000;

export type DefenderBlockErrorCode =
  | "provider_not_configured"
  | "consent_missing"
  | "permission_missing"
  | "mail_missing"
  | "rejected"
  | "rate_limited"
  | "provider_unavailable";

export class DefenderBlockError extends Error {
  constructor(
    readonly code: DefenderBlockErrorCode,
    readonly detail: string | null = null,
  ) {
    super(code);
  }
}

/** Massnahmen, die eine Defender-Sperre auslösen (Standardlisten und eigene). */
export function isDefenderBlockAction(label: string): boolean {
  const text = label.toLowerCase();
  return text.includes("defender") && /sperr|block/.test(text) &&
    /absender|sender/.test(text);
}

export type StoredMail = {
  headers: { name: string; value: string }[];
  text: string;
  html: string;
};

export function storedMail(value: unknown): StoredMail | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  const headers = (Array.isArray(row.headers) ? row.headers : []).flatMap(
    (entry) => {
      if (typeof entry !== "object" || entry === null) return [];
      const { name, value } = entry as Record<string, unknown>;
      return typeof name === "string" && typeof value === "string"
        ? [{ name, value }]
        : [];
    },
  );
  if (!headers.some((entry) => entry.name.toLowerCase() === "from")) {
    return null;
  }
  return {
    headers,
    text: typeof row.text === "string" ? row.text : "",
    html: typeof row.html === "string" ? row.html : "",
  };
}

const SKIPPED_HEADERS = new Set([
  "content-type",
  "content-transfer-encoding",
  "mime-version",
  "content-length",
]);

function headerName(name: string): string {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("-");
}

function base64Lines(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return (btoa(binary).match(/.{1,76}/g) ?? []).join("\r\n");
}

/** Setzt die gespeicherte Mail als .eml (RFC 5322, multipart/alternative) zusammen. */
export function buildEml(mail: StoredMail, boundary = "nextdesk-defender"): string {
  const lines: string[] = [];
  for (const header of mail.headers) {
    const name = header.name.trim();
    if (!/^[!-9;-~]+$/.test(name) || SKIPPED_HEADERS.has(name.toLowerCase())) {
      continue;
    }
    lines.push(`${headerName(name)}: ${header.value.replace(/[\r\n]+/g, " ")}`);
  }
  lines.push("MIME-Version: 1.0");
  const parts: { type: string; body: string }[] = [];
  if (mail.text.trim()) parts.push({ type: "text/plain", body: mail.text });
  if (mail.html.trim()) parts.push({ type: "text/html", body: mail.html });
  if (parts.length === 0) parts.push({ type: "text/plain", body: "" });
  lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`, "");
  for (const part of parts) {
    lines.push(
      `--${boundary}`,
      `Content-Type: ${part.type}; charset="utf-8"`,
      "Content-Transfer-Encoding: base64",
      "",
      base64Lines(part.body),
    );
  }
  lines.push(`--${boundary}--`, "");
  const eml = lines.join("\r\n");
  // Zu gross für Graph: ohne HTML-Fassung erneut.
  if (new TextEncoder().encode(eml).length > MAX_EML_BYTES && mail.html) {
    return buildEml({ ...mail, html: "" }, boundary);
  }
  return eml;
}

export function buildDefenderBlockRequest(input: {
  accessToken: string;
  category: "spam" | "phishing";
  recipient: string;
  eml: string;
  note: string;
  now?: Date;
}): { url: string; init: RequestInit } {
  const expires = new Date(
    (input.now ?? new Date()).getTime() + DEFENDER_BLOCK_DAYS * 86_400_000,
  );
  return {
    url: `${GRAPH}/security/threatSubmission/emailThreats`,
    init: {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        "@odata.type": "#microsoft.graph.security.emailContentThreatSubmission",
        category: input.category,
        recipientEmailAddress: input.recipient,
        fileContent: base64Lines(input.eml).replace(/\r\n/g, ""),
        tenantAllowOrBlockListAction: {
          action: "block",
          expirationDateTime: expires.toISOString(),
          note: input.note.slice(0, 250),
        },
      }),
    },
  };
}

export async function submitDefenderBlock(
  input: {
    accessToken: string;
    category: "spam" | "phishing";
    recipient: string;
    eml: string;
    note: string;
  },
  fetchImpl: FetchLike = fetch,
): Promise<{ submissionId: string | null }> {
  const roles = accessTokenRoles(input.accessToken);
  if (roles && !roles.includes(DEFENDER_SUBMISSION_ROLE)) {
    throw new DefenderBlockError("permission_missing");
  }
  const request = buildDefenderBlockRequest(input);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(request.url, {
      ...request.init,
      signal: controller.signal,
    });
  } catch {
    throw new DefenderBlockError("provider_unavailable");
  } finally {
    clearTimeout(timer);
  }
  const body = await response.json().catch(() => null) as
    | Record<string, unknown>
    | null;
  if (response.ok) {
    return { submissionId: typeof body?.id === "string" ? body.id : null };
  }
  const error = body && typeof body.error === "object" && body.error !== null
    ? body.error as Record<string, unknown>
    : null;
  const detail = typeof error?.message === "string"
    ? error.message.slice(0, 200)
    : null;
  if (response.status === 401 || response.status === 403) {
    throw new DefenderBlockError("permission_missing", detail);
  }
  if (response.status === 429) throw new DefenderBlockError("rate_limited");
  if (response.status >= 400 && response.status < 500) {
    throw new DefenderBlockError("rejected", detail);
  }
  throw new DefenderBlockError("provider_unavailable", detail);
}

/** Deutsche Meldung für die Oberfläche; nennt die fehlende Berechtigung. */
export function defenderBlockErrorMessage(error: DefenderBlockError): string {
  switch (error.code) {
    case "provider_not_configured":
      return "Die Entra-Anbindung (Intune-Verbindung) ist für diesen Mandanten nicht eingerichtet. Bitte den Absender direkt in Microsoft Defender sperren.";
    case "consent_missing":
      return "Die nextDesk-App ist im Entra-Mandanten nicht freigegeben (Administratorzustimmung fehlt).";
    case "permission_missing":
      return `In Entra fehlt die Anwendungsberechtigung ${DEFENDER_SUBMISSION_ROLE}. Bitte die Berechtigung erteilen oder den Absender direkt in Microsoft Defender sperren.`;
    case "mail_missing":
      return "Die gemeldete Mail liegt nicht vor (z. B. ohne Originalmail gemeldet). Bitte den Absender direkt in Microsoft Defender sperren.";
    case "rejected":
      return `Microsoft Defender hat die Meldung abgelehnt${error.detail ? `: ${error.detail}` : "."}`;
    case "rate_limited":
      return "Microsoft Graph hat zu viele Anfragen erhalten. Bitte später erneut versuchen.";
    default:
      return "Microsoft Defender ist gerade nicht erreichbar. Bitte später erneut versuchen.";
  }
}
