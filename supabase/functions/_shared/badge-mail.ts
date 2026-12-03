/**
 * Mail «Ein neuer Badge wurde hinzugefügt» der Infrastruktur (Badge-System).
 * Sie wird nicht zum Ticket: beim passenden Eintritt wird «Badge
 * bereitstellen» abgehakt und die Badge-ID eingetragen (Migration 0415).
 */
import { toLines, trustedReportSender } from "./abacus-import-report.ts";

// deno-lint-ignore no-explicit-any
type Admin = any;

export type BadgeMail = { personName: string; badgeNumber: string };

const SUBJECT = /^\s*ein\s+neuer\s+badge\s+wurde\s+hinzugef(?:ü|ue)gt\b/i;

/** Nur die Originalmeldung; Antworten («AW:», «RE:») bleiben im Ticket. */
export function isBadgeMail(subject: string | null | undefined): boolean {
  return typeof subject === "string" && SUBJECT.test(subject);
}

const BODY =
  /neue[rn]?\s+Badge\s+f(?:ü|ue)r\s+(.+?)\s+mit\s+(?:der\s+)?folgender\s+Nummer\s+hinterlegt\s*:?\s*([0-9A-Fa-f]{4,64})\b/i;

/** «Es wurde ein neuer Badge für Sharon Hanford mit folgender Nummer hinterlegt: 044D…». */
export function parseBadgeMail(body: string): BadgeMail | null {
  const text = toLines(body).join(" ");
  const match = BODY.exec(text);
  if (!match) return null;
  const personName = match[1]!.replace(/\s+/g, " ").trim();
  if (!personName || personName.length > 200 || !/\p{L}/u.test(personName)) {
    return null;
  }
  return { personName, badgeNumber: match[2]!.toUpperCase() };
}

export type BadgeMailInput = {
  tenantId: string;
  sender: string | null;
  mailboxAddress: string;
  subject: string | null;
  body: string;
  messageId: string | null;
  receivedAt: string | null;
};

/** true, wenn die Mail eine Badge-Meldung war und übernommen wurde. */
export async function routeBadgeMail(
  admin: Admin,
  mail: BadgeMailInput,
): Promise<boolean> {
  if (!isBadgeMail(mail.subject)) return false;
  if (!trustedReportSender(mail.sender, mail.mailboxAddress)) return false;
  const badge = parseBadgeMail(mail.body);
  if (!badge) return false;
  const result = await admin.rpc("record_onboarding_badge", {
    p_tenant_id: mail.tenantId,
    p_message_id:
      mail.messageId ?? `${mail.sender ?? ""}:${mail.receivedAt ?? ""}`,
    p_received_at: mail.receivedAt,
    p_person_name: badge.personName,
    p_badge_number: badge.badgeNumber,
  });
  if (result.error) {
    throw new Error(`onboarding_badge_record_failed: ${result.error.message}`);
  }
  return true;
}
