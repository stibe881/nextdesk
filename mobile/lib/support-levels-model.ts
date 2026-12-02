// Eskalationsstufen (1st/2nd/3rd Level) – reine Logik für die App, ohne
// Netzwerkzugriff, damit sie getestet werden kann.
import { tn } from "./formality";


export type MobileSupportLevel = 1 | 2 | 3;

export type MobileLevelTeam = { id: string; name: string };

export type MobileLevelHandover = {
  kind: "initial" | "escalated" | "returned" | "cleared";
  fromLevel: MobileSupportLevel | null;
  note: string;
  actorName: string | null;
  createdAt: string;
};

export type MobileTicketSupportLevel = {
  levelsConfigured: boolean;
  currentLevel: MobileSupportLevel | null;
  currentTeamName: string | null;
  canHandover: boolean;
  /** Übergabe an die nächste Stufe ohne Notiz (Recht ticket.support_level.skip_note). */
  canEscalateWithoutNote: boolean;
  next: { level: MobileSupportLevel; teams: MobileLevelTeam[] } | null;
  back: { level: MobileSupportLevel; teams: MobileLevelTeam[] }[];
  currentHandover: MobileLevelHandover | null;
  historyCount: number;
  /** «Spam-/Phishing-Verdacht» (reply + handover to the 2nd level). */
  suspicion: {
    reported: boolean;
    canReport: boolean;
    targetTeamName: string | null;
  };
};

export type MobileSuspicionReply =
  | "queued"
  | "no_requester_email"
  | "template_disabled"
  | "no_mail_channel"
  | "failed";

export type MobileSuspicionResult = {
  teamName: string;
  moved: boolean;
  reply: MobileSuspicionReply;
};

export const MOBILE_NOTE_MIN = 10;
export const MOBILE_NOTE_MAX = 4000;

export function isMobileSupportLevel(
  value: unknown,
): value is MobileSupportLevel {
  return value === 1 || value === 2 || value === 3;
}

export function mobileSupportLevelLabel(level: MobileSupportLevel): string {
  return level === 1 ? "1st Level" : level === 2 ? "2nd Level" : "3rd Level";
}

/** Fehlertext für die Übergabenotiz oder null; optional = darf leer bleiben. */
export function mobileHandoverNoteError(
  note: string,
  optional = false,
): string | null {
  const length = Array.from(note.trim()).length;
  if (optional && length === 0) return null;
  if (length < MOBILE_NOTE_MIN)
    return tn(
      `Beschreibe in mindestens ${MOBILE_NOTE_MIN} Zeichen, was du schon versucht hast und was du herausgefunden hast.`,
      `Beschreiben Sie in mindestens ${MOBILE_NOTE_MIN} Zeichen, was Sie schon versucht und herausgefunden haben.`,
    );
  if (length > MOBILE_NOTE_MAX)
    return `Die Notiz darf höchstens ${MOBILE_NOTE_MAX} Zeichen lang sein.`;
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function teams(value: unknown): MobileLevelTeam[] {
  return Array.isArray(value)
    ? value.flatMap((item) =>
        isRecord(item) &&
        typeof item.id === "string" &&
        typeof item.name === "string"
          ? [{ id: item.id, name: item.name }]
          : [],
      )
    : [];
}

export function parseMobileTicketSupportLevel(
  value: unknown,
): MobileTicketSupportLevel | null {
  const data = isRecord(value) ? value.data : null;
  if (!isRecord(data) || !isRecord(data.targets)) return null;
  const next = isRecord(data.targets.next) ? data.targets.next : null;
  const handover = isRecord(data.currentHandover) ? data.currentHandover : null;
  const handoverKind = handover?.kind;
  return {
    levelsConfigured: data.levelsConfigured === true,
    currentLevel: isMobileSupportLevel(data.currentLevel)
      ? data.currentLevel
      : null,
    currentTeamName:
      isRecord(data.currentTeam) && typeof data.currentTeam.name === "string"
        ? data.currentTeam.name
        : null,
    canHandover: data.canHandover === true,
    canEscalateWithoutNote: data.canEscalateWithoutNote === true,
    next:
      next && isMobileSupportLevel(next.level) && teams(next.teams).length > 0
        ? { level: next.level, teams: teams(next.teams) }
        : null,
    back: Array.isArray(data.targets.back)
      ? data.targets.back.flatMap((item) =>
          isRecord(item) &&
          isMobileSupportLevel(item.level) &&
          teams(item.teams).length > 0
            ? [{ level: item.level, teams: teams(item.teams) }]
            : [],
        )
      : [],
    currentHandover:
      handover &&
      typeof handover.note === "string" &&
      typeof handover.createdAt === "string" &&
      (handoverKind === "initial" ||
        handoverKind === "escalated" ||
        handoverKind === "returned" ||
        handoverKind === "cleared")
        ? {
            kind: handoverKind,
            fromLevel: isMobileSupportLevel(handover.fromLevel)
              ? handover.fromLevel
              : null,
            note: handover.note,
            actorName:
              typeof handover.actorName === "string"
                ? handover.actorName
                : null,
            createdAt: handover.createdAt,
          }
        : null,
    historyCount: Array.isArray(data.history) ? data.history.length : 0,
    suspicion: {
      reported: isRecord(data.suspicion) && data.suspicion.reported === true,
      canReport: isRecord(data.suspicion) && data.suspicion.canReport === true,
      targetTeamName:
        isRecord(data.suspicion) &&
        isRecord(data.suspicion.targetTeam) &&
        typeof data.suspicion.targetTeam.name === "string"
          ? data.suspicion.targetTeam.name
          : null,
    },
  };
}

const SUSPICION_REPLIES: readonly MobileSuspicionReply[] = [
  "queued",
  "no_requester_email",
  "template_disabled",
  "no_mail_channel",
  "failed",
];

export function parseMobileSuspicionResult(value: unknown): MobileSuspicionResult | null {
  const data = isRecord(value) ? value.data : null;
  if (!isRecord(data) || typeof data.teamName !== "string") return null;
  return {
    teamName: data.teamName,
    moved: data.moved === true,
    reply: SUSPICION_REPLIES.find((entry) => entry === data.reply) ?? "failed",
  };
}

/** Text after «Spam-/Phishing-Verdacht», incl. why no reply was sent. */
export function mobileSuspicionResultText(result: MobileSuspicionResult): string {
  const handover = result.moved
    ? `Das Ticket wurde an den 2nd Level (${result.teamName}) übergeben.`
    : `Das Ticket liegt bereits beim 2nd Level (${result.teamName}).`;
  const reply: Record<MobileSuspicionReply, string> = {
    queued: "Die Standardantwort an die anfragende Person ist unterwegs.",
    no_requester_email:
      "Die anfragende Person hat keine E-Mail-Adresse, darum wurde keine Antwort gesendet.",
    template_disabled:
      "Die Vorlage für Phishing-Meldungen ist ausgeschaltet, darum wurde keine Antwort gesendet.",
    no_mail_channel:
      "Es ist kein aktives Exchange-Postfach verbunden, darum wurde keine Antwort gesendet.",
    failed: "Die Standardantwort konnte nicht vorbereitet werden.",
  };
  return `${handover} ${reply[result.reply]}`;
}

/** The card is hidden for tenants that do not use support levels. */
export function shouldShowSupportLevelCard(
  state: MobileTicketSupportLevel | null,
): boolean {
  return Boolean(
    state &&
    (state.levelsConfigured ||
      state.currentLevel !== null ||
      state.historyCount > 0),
  );
}
