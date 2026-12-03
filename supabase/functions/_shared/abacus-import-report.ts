/**
 * Täglicher Adaxes-Report der Schnittstelle Abacus → Adaxes
 * («Adaxes Abacus Import report»). Er wird nicht zum Ticket, sondern bei den
 * Ein-/Austritten ausgewertet (Migration 0414). Der Report nennt nur Namen.
 */

// deno-lint-ignore no-explicit-any
type Admin = any;

export type AbacusImportReport = {
  imported: string[];
  changed: string[];
  errors: string[];
};

const SUBJECT = /\badaxes\s+abacus\s+import\s+report\b/i;

export function isAbacusImportReport(
  subject: string | null | undefined,
): boolean {
  return typeof subject === "string" && SUBJECT.test(subject);
}

/** Absender aus derselben Domain wie das Support-Postfach (oder es selbst). */
export function trustedReportSender(
  sender: string | null | undefined,
  mailboxAddress: string,
): boolean {
  if (!sender) return false;
  const domain = (address: string) =>
    address.trim().toLowerCase().split("@")[1] ?? "";
  return domain(sender) !== "" && domain(sender) === domain(mailboxAddress);
}

const NAMED: Record<string, string> = {
  auml: "ä",
  ouml: "ö",
  uuml: "ü",
  Auml: "Ä",
  Ouml: "Ö",
  Uuml: "Ü",
  szlig: "ß",
  eacute: "é",
  egrave: "è",
  ecirc: "ê",
  euml: "ë",
  agrave: "à",
  aacute: "á",
  ccedil: "ç",
  iuml: "ï",
  ntilde: "ñ",
  oacute: "ó",
};

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) =>
      String.fromCodePoint(parseInt(code, 16)),
    )
    .replace(/&([a-z]+);/gi, (match, name: string) => NAMED[name] ?? match);
}

/** HTML oder Text → Zeilen (Listeneinträge je auf eigener Zeile). */
export function toLines(body: string): string[] {
  let text = body;
  if (/<[a-z][\s\S]*>/i.test(text)) {
    text = text
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<li[^>]*>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|tr|ul|ol)>/gi, "\n")
      .replace(/<hr[^>]*>/gi, "\n----\n")
      .replace(/<[^>]+>/g, " ");
    text = decodeEntities(text);
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "");
}

type Section = keyof AbacusImportReport;

function headingSection(line: string): Section | null {
  const value = line.toLowerCase();
  if (!value.includes("benutzer")) return null;
  if (/neu\s+importiert/.test(value)) return "imported";
  if (/angepasst/.test(value)) return "changed";
  if (/import\s*errors?|fehler/.test(value)) return "errors";
  return null;
}

/**
 * Liest die drei Listen aus dem Report. Aufzählungszeichen («1.», «-», «•»)
 * werden entfernt; die Fusszeile («Please do not reply …») beendet die Liste.
 */
export function parseAbacusImportReport(body: string): AbacusImportReport {
  const report: AbacusImportReport = { imported: [], changed: [], errors: [] };
  let section: Section | null = null;
  for (const line of toLines(body)) {
    const heading = headingSection(line);
    if (heading) {
      section = heading;
      continue;
    }
    if (/^please do not reply|^-{3,}$|^_{3,}$/i.test(line)) {
      section = null;
      continue;
    }
    if (!section) continue;
    const name = line.replace(/^(\d+[.)]|[-•*·])\s*/u, "").trim();
    if (!name || name.endsWith(":") || !/\p{L}/u.test(name)) continue;
    if (name.length > 200) continue;
    if (!report[section].includes(name)) report[section].push(name);
  }
  return report;
}

export type AbacusReportMail = {
  tenantId: string;
  sender: string | null;
  mailboxAddress: string;
  subject: string | null;
  body: string;
  messageId: string | null;
  receivedAt: string | null;
};

/**
 * Wertet einen Adaxes-Report aus, statt ein Ticket zu erstellen. Gibt true
 * zurück, wenn die Mail ein Report war (auch wenn er schon gespeichert war).
 */
export async function routeAbacusImportReport(
  admin: Admin,
  mail: AbacusReportMail,
): Promise<boolean> {
  if (!isAbacusImportReport(mail.subject)) return false;
  if (!trustedReportSender(mail.sender, mail.mailboxAddress)) return false;
  const report = parseAbacusImportReport(mail.body);
  const result = await admin.rpc("record_abacus_import_report", {
    p_tenant_id: mail.tenantId,
    p_message_id:
      mail.messageId ?? `${mail.sender ?? ""}:${mail.receivedAt ?? ""}`,
    p_received_at: mail.receivedAt,
    p_imported: report.imported,
    p_changed: report.changed,
    p_errors: report.errors,
  });
  if (result.error) {
    throw new Error(`abacus_import_record_failed: ${result.error.message}`);
  }
  return true;
}
