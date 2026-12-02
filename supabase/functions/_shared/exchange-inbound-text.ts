const DEFAULT_FALLBACK = "E-Mail ohne Text";
const MAX_INBOUND_TEXT = 48_000;
const BLOCK_TAGS = new Set([
  "address",
  "article",
  "blockquote",
  "br",
  "div",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "ol",
  "p",
  "section",
  "table",
  "td",
  "tr",
  "ul",
]);
const SILENT_TAGS = new Set(["head", "script", "style"]);
const INLINE_MARKER = /\[\[nextdesk-inline-(?:content|image):[^\]]+\]\]/giu;
const OUTLOOK_INTERNAL_TOKEN = /\[#INC-\d+\](?::\d+)+(?::[a-z]{2})?/giu;
const PROFILE_OR_REACTION_PREFIX =
  /^\[(?:profile image|like|love|laugh|sad|angry)\]\s*/iu;
const OUTLOOK_FOOTER_START =
  /^(?:führen sie jetzt ein upgrade auf das neueste outlook|diese e-mail wird durch die verwendung microsoft(?: 365| outlook)?)/iu;
// Outlook safety banner for unfamiliar senders.
const OUTLOOK_FIRST_CONTACT_BANNER =
  /^(?:sie erhalten nicht häufig e-mails von|you don't often get email from)\b/iu;
const OUTLOOK_LINK_LINE =
  /^(?:zu nachricht wechseln|abonnement kündigen|mac|ios|android)\s*<https?:\/\/[^>]+>\s*$/iu;
// A farewell either stands on its own line ("Liebe Grüsse") or ends a short
// closing sentence ("Danke für eure Hilfe und e liebe Gruess"); Swiss German
// spellings (Gruess, Grüess, Grüessli) count too.
// English farewells ("Best regards", "Kind regards") and bilingual lines
// ("Freundliche Grüsse / Best regards") count as well.
const GERMAN_FAREWELL =
  "(?:(?:(?:mit\\s+)?freundliche[nr]?|liebe[nr]?|liebi|beste[nr]?|herzliche[nr]?|herzlichi|viele[nr]?|vieli)\\s+)?gr(?:uss|üsse|üssen|uesse|uessen|üess|uess)(?:li)?";
const ENGLISH_FAREWELL =
  "(?:(?:best|kind|warm|warmest|many)\\s+)?regards|cheers|sincerely|best\\s+wishes";
const FAREWELL_CORE = `(?:${GERMAN_FAREWELL}|${ENGLISH_FAREWELL})`;
const SIGNATURE_FAREWELL = new RegExp(
  `(?:^|\\s)${FAREWELL_CORE}(?:\\s*[/|]\\s*${FAREWELL_CORE})?[,!\\.\\s]*$`,
  "iu",
);
const SIGNATURE_FAREWELL_MAX_LENGTH = 80;
const SIGNATURE_FAREWELL_WITH_NAME = new RegExp(
  `(?:^|\\s)${FAREWELL_CORE}\\s*,\\s*\\p{L}[\\p{L}.' -]{0,40}$`,
  "iu",
);
const SIGNATURE_BRACKETED_LINK = /\[https?:\/\/[^\]\s]*\]/giu;
const SIGNATURE_IMAGE_FILE =
  /^\s*\[(?!cid:)([^\]]+\.(?:png|jpe?g|gif|webp|svg))\]\s*$/iu;
const SIGNATURE_CONTACT =
  /^(?:(?:tel(?:efon)?|mobile?|handy|t|m|f|w)\s*:\s*\S+|(?:phone|natel|direkt|direct|helpdesk|hotline|support|zentrale|p)\s*:?\s*\+?\d[\d\s()./-]{6,})/iu;
const SIGNATURE_EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/iu;
const SIGNATURE_LINK =
  /(?:<https?:\/\/[^>]+>|https?:\/\/\S+|(?:linkedin|facebook|instagram)\.com)/iu;
const SIGNATURE_POSTAL_ADDRESS = /\b(?:CH-)?\d{4}\s+[\p{L}.-]+/iu;
const PERSONAL_POSTSCRIPT = /^(?:p\.?\s*s\.?|nachtrag|hinweis)\b/iu;
const RAW_SIGNATURE_LINK = /(?:<https?:\/\/[^>]+>|https?:\/\/[^\s<]+)/giu;
const SIGNATURE_SCAN_LIMIT = 18;
const COMPANY_LINE =
  /\b(?:AG|GmbH|SA|Sàrl|Sarl|KG|AB|Ltd\.?|Inc\.?|LLC|S\.p\.A\.|Genossenschaft|Stiftung|Verein)$/u;
const PERSON_NAME_LINE =
  /^\p{Lu}[\p{L}'’-]+(?:\s+(?:von|van|de|der|da|di|\p{Lu}[\p{L}'’.-]*)){1,3}$/u;

function decodeEntitiesOnce(value: string): string {
  const named: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: '"',
  };
  return value
    .replace(
      /&([a-z]+);/giu,
      (match, name: string) => named[name.toLowerCase()] ?? match,
    )
    .replace(/&#(x[0-9a-f]+|\d+);/giu, (match, encoded: string) => {
      const codePoint = encoded.toLowerCase().startsWith("x")
        ? Number.parseInt(encoded.slice(1), 16)
        : Number.parseInt(encoded, 10);
      return Number.isSafeInteger(codePoint) &&
        codePoint > 0 &&
        codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    });
}

function decodeEntities(value: string): string {
  let decoded = value;
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const next = decodeEntitiesOnce(decoded);
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function decodeMarkupDelimiters(value: string): string {
  let decoded = value;
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const next = decoded
      .replace(/&(amp|lt|gt);/giu, (_match, name: string) => {
        return name.toLowerCase() === "amp"
          ? "&"
          : name.toLowerCase() === "lt"
            ? "<"
            : ">";
      })
      .replace(/&#(x[0-9a-f]+|\d+);/giu, (match, encoded: string) => {
        const codePoint = encoded.toLowerCase().startsWith("x")
          ? Number.parseInt(encoded.slice(1), 16)
          : Number.parseInt(encoded, 10);
        return codePoint === 38
          ? "&"
          : codePoint === 60
            ? "<"
            : codePoint === 62
              ? ">"
              : match;
      });
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function findTagEnd(value: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let index = start + 1; index < value.length; index += 1) {
    const character = value[index];
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === ">") return index;
  }
  return -1;
}

function tagName(token: string): string | null {
  const match = /^<\s*\/?\s*([A-Za-z][A-Za-z0-9-]*)\b/u.exec(token);
  return match?.[1]?.toLowerCase() ?? null;
}

function isClosingTag(token: string): boolean {
  return /^<\s*\//u.test(token);
}

function rawAngleReference(value: string, start: number): string | null {
  const rest = value.slice(start);
  // Links, CID-Verweise und E-Mail-Adressen in spitzen Klammern sind Text,
  // kein HTML-Tag (z. B. «Von: Name <absender@example.ch>» einer
  // weitergeleiteten Mail).
  const match =
    /^<(?:(?:https?:\/\/|cid:)[^>\s]+|(?:mailto:)?[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})>/iu.exec(
      rest,
    );
  return match?.[0] ?? null;
}

function cidMarker(token: string): string | null {
  const match = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(token);
  const source = match?.[1] ?? match?.[2] ?? match?.[3];
  if (!source?.toLowerCase().startsWith("cid:")) return null;
  const contentId = source.slice(4).trim();
  return contentId && /^[^\s<>"'&]+$/u.test(contentId)
    ? `[cid:${contentId}]`
    : null;
}

function stripHtmlToText(value: string): string {
  const output: string[] = [];
  let index = 0;
  while (index < value.length) {
    if (value.startsWith("<!--", index)) {
      const end = value.indexOf("-->", index + 4);
      index = end === -1 ? value.length : end + 3;
      continue;
    }
    if (value[index] !== "<") {
      output.push(value[index]);
      index += 1;
      continue;
    }

    const reference = rawAngleReference(value, index);
    if (reference) {
      output.push(reference);
      index += reference.length;
      continue;
    }

    const end = findTagEnd(value, index);
    if (end === -1) {
      output.push(value[index]);
      index += 1;
      continue;
    }
    const token = value.slice(index, end + 1);
    if (/^<!/u.test(token) || /^<\?/u.test(token)) {
      index = end + 1;
      continue;
    }
    const name = tagName(token);
    if (!name) {
      output.push(token);
      index = end + 1;
      continue;
    }

    if (SILENT_TAGS.has(name) && !isClosingTag(token)) {
      const closing = new RegExp(`<\\s*/\\s*${name}\\s*>`, "iu").exec(
        value.slice(end + 1),
      );
      index = closing
        ? end + 1 + closing.index + closing[0].length
        : value.length;
      continue;
    }
    if (name === "img" && !isClosingTag(token)) {
      output.push(`\n${cidMarker(token) ?? ""}\n`);
    } else if (BLOCK_TAGS.has(name)) {
      output.push("\n");
    }
    index = end + 1;
  }
  return output.join("");
}

function shouldRemoveLine(value: string): boolean {
  const line = value.trim();
  return (
    line === "Microsoft Outlook" ||
    OUTLOOK_FIRST_CONTACT_BANNER.test(line) ||
    OUTLOOK_LINK_LINE.test(line) ||
    /^\[?(?:profile image|like|love|laugh|sad|angry)\]?$/iu.test(line)
  );
}

function normalizeLines(value: string): string {
  const lines: string[] = [];
  let inOutlookFooter = false;
  for (const rawLine of value.replace(/\r\n?/gu, "\n").split("\n")) {
    const line = rawLine
      .replace(OUTLOOK_INTERNAL_TOKEN, "")
      .replace(PROFILE_OR_REACTION_PREFIX, "")
      .trimEnd();
    if (OUTLOOK_FOOTER_START.test(line.trim())) inOutlookFooter = true;
    if (inOutlookFooter || shouldRemoveLine(line)) continue;
    if (!line.trim()) {
      if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
      continue;
    }
    lines.push(line);
  }
  return lines.join("\n").trim();
}

function signatureEvidence(value: string): Set<string> {
  const line = value.trim();
  const signals = new Set<string>();
  if (!line) return signals;
  if (SIGNATURE_IMAGE_FILE.test(line)) signals.add("image");
  if (SIGNATURE_CONTACT.test(line)) signals.add("contact");
  if (SIGNATURE_EMAIL.test(line)) signals.add("email");
  if (SIGNATURE_LINK.test(line)) signals.add("link");
  if (SIGNATURE_POSTAL_ADDRESS.test(line)) signals.add("postal_address");
  return signals;
}

// Kopf einer weitergeleiteten oder zitierten Mail. Alles ab hier gehört nicht
// mehr zur Signatur der weiterleitenden Person und bleibt erhalten, damit z. B.
// der ursprüngliche Absender sichtbar ist.
const FORWARD_SEPARATOR =
  /^(?:-{2,}\s*(?:original(?:\s+message|nachricht)?|ursprüngliche\s+nachricht|weitergeleitete\s+nachricht|forwarded\s+message|message\s+transféré)\s*-{2,}|_{10,})$/iu;
const FORWARD_FROM = /^\*?(?:von|from|de|da)\*?\s*:\s*\S/iu;
const FORWARD_FIELD =
  /^\*?(?:gesendet|sent|datum|date|an|to|cc|betreff|subject|envoyé|objet|à)\*?\s*:/iu;

/** Erste Zeile eines weitergeleiteten/zitierten Mailkopfs ab `start`, sonst null. */
export function forwardedHeaderIndex(
  lines: readonly string[],
  start = 0,
): number | null {
  for (let index = Math.max(0, start); index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (FORWARD_SEPARATOR.test(line)) return index;
    if (!FORWARD_FROM.test(line)) continue;
    let fields = 0;
    for (
      let next = index + 1;
      next < Math.min(lines.length, index + 6);
      next += 1
    ) {
      if (FORWARD_FIELD.test(lines[next].trim())) fields += 1;
    }
    if (fields >= 2) return index;
  }
  return null;
}

type SignatureLocation = {
  /** Index of the farewell line ("Liebe Grüsse"). */
  farewellIndex: number;
  /** Index of the closing line (usually the sender's name). */
  closingIndex: number;
  /** First line of a personal postscript after the signature, if any. */
  postscriptIndex: number | null;
};

function locateCorporateSignature(lines: string[]): SignatureLocation | null {
  for (
    let farewellIndex = 0;
    farewellIndex < lines.length;
    farewellIndex += 1
  ) {
    const farewell = lines[farewellIndex].trim();
    if (farewell.length > SIGNATURE_FAREWELL_MAX_LENGTH) continue;
    // "Beste Grüsse, Gabriela": farewell and name on one line.
    const sameLineName = SIGNATURE_FAREWELL_WITH_NAME.test(farewell);
    if (!sameLineName && !SIGNATURE_FAREWELL.test(farewell)) continue;
    let closingIndex = farewellIndex;
    if (!sameLineName) {
      closingIndex = farewellIndex + 1;
      while (closingIndex < lines.length && !lines[closingIndex].trim()) {
        closingIndex += 1;
      }
      if (
        closingIndex >= lines.length ||
        closingIndex - farewellIndex > 3 ||
        !lines[closingIndex].trim()
      ) {
        continue;
      }
    }

    // "dormakaba Schweiz AG" above "Philippe Ramel": keep the name as well.
    if (!sameLineName && COMPANY_LINE.test(lines[closingIndex].trim())) {
      let nameIndex = closingIndex + 1;
      while (nameIndex < lines.length && !lines[nameIndex].trim()) {
        nameIndex += 1;
      }
      if (
        nameIndex < lines.length &&
        nameIndex - closingIndex <= 2 &&
        PERSON_NAME_LINE.test(lines[nameIndex].trim())
      ) {
        closingIndex = nameIndex;
      }
    }

    const signals = new Set<string>();
    let signatureDetected = false;
    let postscriptIndex: number | null = null;
    // Der Kopf einer weitergeleiteten Mail ist keine Signatur.
    const forwardIndex = forwardedHeaderIndex(lines, closingIndex + 1);
    const scanEnd = Math.min(
      forwardIndex ?? lines.length,
      closingIndex + 1 + SIGNATURE_SCAN_LIMIT,
    );
    for (let index = closingIndex + 1; index < scanEnd; index += 1) {
      if (PERSONAL_POSTSCRIPT.test(lines[index].trim())) {
        if (signatureDetected) postscriptIndex = index;
        break;
      }
      for (const signal of signatureEvidence(lines[index])) signals.add(signal);
      if (
        signals.size >= 2 &&
        (signals.has("contact") || signals.has("email"))
      ) {
        signatureDetected = true;
      }
    }
    if (signatureDetected) {
      return { farewellIndex, closingIndex, postscriptIndex };
    }
  }
  return null;
}

/**
 * Removes a clearly identifiable corporate signature from a new ticket
 * description. The farewell and the closing line (usually the sender's name)
 * stay, a personal postscript after the signature stays too. Contact details
 * of external senders are kept separately (see extractSignatureContacts).
 */
function formatCorporateSignature(value: string): string {
  const lines = value.split("\n");
  const location = locateCorporateSignature(lines);
  if (!location) return value;
  const { closingIndex, postscriptIndex } = location;
  // Weitergeleitete/zitierte Mail nach der Signatur bleibt vollständig erhalten.
  const forwardIndex = forwardedHeaderIndex(lines, closingIndex + 1);
  const end = forwardIndex ?? lines.length;
  return [
    ...lines.slice(0, closingIndex + 1),
    ...(postscriptIndex === null || postscriptIndex >= end
      ? []
      : ["", ...lines.slice(postscriptIndex, end)]),
    ...(forwardIndex === null ? [] : ["", ...lines.slice(forwardIndex)]),
  ]
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trimEnd();
}

const SIGNATURE_PHONE = /(?:\+|\b00|\b0)\d[\d\s()./-]{6,}\d/gu;
const SIGNATURE_EMAIL_ALL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu;
const MAX_SIGNATURE_CONTACTS = 6;

function normalizePhone(value: string): string | null {
  const compact = value.replace(/[^\d+]/gu, "");
  const digits = compact.replace(/\D/gu, "");
  if (digits.length < 8 || digits.length > 15) return null;
  return value.replace(/\s{2,}/gu, " ").trim();
}

/**
 * Phone numbers and e-mail addresses from a detected corporate signature,
 * in the order they appear. Empty lists when no signature is found.
 */
export function extractSignatureContacts(value: unknown): {
  phones: string[];
  emails: string[];
} {
  const empty = { phones: [] as string[], emails: [] as string[] };
  if (typeof value !== "string") return empty;
  const text = decodeEntities(
    stripHtmlToText(decodeMarkupDelimiters(value.replace(/\u0000/gu, ""))),
  );
  const lines = normalizeLines(text).split("\n");
  const location = locateCorporateSignature(lines);
  if (!location) return empty;
  const phones: string[] = [];
  const phoneKeys = new Set<string>();
  const emails: string[] = [];
  const emailKeys = new Set<string>();
  const end = location.postscriptIndex ?? lines.length;
  for (let index = location.closingIndex + 1; index < end; index += 1) {
    const line = lines[index]
      .replace(SIGNATURE_BRACKETED_LINK, " ")
      .replace(RAW_SIGNATURE_LINK, " ");
    for (const match of line.match(SIGNATURE_EMAIL_ALL) ?? []) {
      const email = match.toLowerCase();
      if (emailKeys.has(email) || emails.length >= MAX_SIGNATURE_CONTACTS)
        continue;
      emailKeys.add(email);
      emails.push(email);
    }
    const withoutEmails = line.replace(SIGNATURE_EMAIL_ALL, " ");
    for (const match of withoutEmails.match(SIGNATURE_PHONE) ?? []) {
      const phone = normalizePhone(match);
      if (!phone) continue;
      const key = phone.replace(/\D/gu, "").replace(/^(?:00|0)/u, "");
      if (phoneKeys.has(key) || phones.length >= MAX_SIGNATURE_CONTACTS)
        continue;
      phoneKeys.add(key);
      phones.push(phone);
    }
  }
  return { phones, emails };
}

/**
 * Text anchors of a detected corporate signature in the original e-mail: the
 * farewell/closing lines before it and the first visible signature line. Used
 * to cut the signature out of the HTML body; null when no signature is found.
 */
export function corporateSignatureAnchors(
  value: unknown,
): { farewellLine: string; closingLine: string; firstLine: string } | null {
  if (typeof value !== "string") return null;
  const text = decodeEntities(
    stripHtmlToText(decodeMarkupDelimiters(value.replace(/\u0000/gu, ""))),
  );
  const lines = normalizeLines(text).split("\n");
  const location = locateCorporateSignature(lines);
  if (!location) return null;
  const end = location.postscriptIndex ?? lines.length;
  for (let index = location.closingIndex + 1; index < end; index += 1) {
    // Image placeholders such as "[cid:…]" or "[logo.png]" are not text in
    // the HTML; anchor on the first line that carries visible text.
    const line = lines[index]
      .replace(/\[[^\]]*\]/gu, " ")
      .replace(RAW_SIGNATURE_LINK, " ")
      .replace(/\s+/gu, " ")
      .trim();
    if (line) {
      return {
        farewellLine: lines[location.farewellIndex].trim(),
        closingLine: lines[location.closingIndex].trim(),
        firstLine: line,
      };
    }
  }
  return null;
}

/**
 * Converts a Graph text/HTML fallback into safe ticket text. It deliberately
 * retains only textual content and existing CID references for the separate,
 * private inline-media pipeline; it never resolves remote assets or URLs.
 */
export function normalizeInboundEmailText(
  value: unknown,
  fallback = DEFAULT_FALLBACK,
  options: { formatCorporateSignature?: boolean } = {},
): string {
  if (typeof value !== "string") return fallback;
  const text = decodeEntities(
    stripHtmlToText(decodeMarkupDelimiters(value.replace(/\u0000/gu, ""))),
  );
  const normalizedLines = normalizeLines(text);
  const normalized = (
    options.formatCorporateSignature
      ? formatCorporateSignature(normalizedLines)
      : normalizedLines
  )
    .replace(INLINE_MARKER, "")
    .replace(/\n{3,}/gu, "\n\n")
    .trim()
    .slice(0, MAX_INBOUND_TEXT);
  return normalized || fallback;
}
