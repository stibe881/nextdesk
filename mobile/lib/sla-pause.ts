/**
 * SLA-Pause: Tickets in einem Wartestatus («Wartend auf Kunde» usw.) halten
 * die SLA an (tickets.sla_paused_at, Migration 0324). Statt einer Frist
 * zeigt die App, seit wann die SLA pausiert ist.
 */

const ZURICH = "Europe/Zurich";

function zurichDay(value: Date): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: ZURICH,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(value);
}

/** «SLA pausiert seit 14:30» (heute) bzw. «… seit 10.11.2026, 09:05». */
export function slaPausedLabel(
  pausedAt: string | null | undefined,
  now: number = Date.now(),
): string | null {
  if (!pausedAt) return null;
  const parsed = Date.parse(pausedAt);
  if (!Number.isFinite(parsed)) return "SLA pausiert";
  const date = new Date(parsed);
  const time = new Intl.DateTimeFormat("de-CH", {
    timeZone: ZURICH,
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
  if (zurichDay(date) === zurichDay(new Date(now))) {
    return `SLA pausiert seit ${time}`;
  }
  const day = new Intl.DateTimeFormat("de-CH", {
    timeZone: ZURICH,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);
  return `SLA pausiert seit ${day}, ${time}`;
}

/** Pause start of an open ticket; null when the SLA runs or it is closed. */
export function openSlaPause(
  pausedAt: unknown,
  resolved: boolean,
): string | null {
  return !resolved && typeof pausedAt === "string" && pausedAt
    ? pausedAt
    : null;
}

export type SlaDueRisk = "ok" | "warnung" | "kritisch";

/** Remaining time in one unit, as in the web: min below 1 h, h below 24 h, else days. */
export function formatSlaRemaining(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 Tag" : `${days} Tagen`;
}

/**
 * SLA on ticket cards, like the web list: pause start while paused,
 * «SLA in 3 h» or «SLA überfällig». Null for closed tickets or without target.
 */
export function slaDueLabel(
  ticket: {
    resolved: boolean;
    resolutionDueAt?: string | null;
    slaPausedAt?: string | null;
  },
  now: number = Date.now(),
): { label: string; risk: SlaDueRisk } | null {
  if (ticket.resolved) return null;
  const paused = slaPausedLabel(ticket.slaPausedAt, now);
  if (paused) return { label: paused, risk: "ok" };
  const due = ticket.resolutionDueAt ? Date.parse(ticket.resolutionDueAt) : NaN;
  if (!Number.isFinite(due)) return null;
  const difference = due - now;
  if (difference <= 0) return { label: "SLA überfällig", risk: "kritisch" };
  const minutes = Math.ceil(difference / 60_000);
  return {
    label: `SLA in ${formatSlaRemaining(minutes)}`,
    risk: minutes <= 60 ? "kritisch" : minutes <= 240 ? "warnung" : "ok",
  };
}
