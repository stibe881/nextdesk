/**
 * SLA-Ziele eines Tickets für die Ticketdetails: Erstreaktion und Lösungsziel
 * mit Frist und Stand. Die Fristen berechnet der Server (Servicezeiten,
 * Pausen); die App vergleicht nur Zeitpunkte.
 */

const ZURICH = "Europe/Zurich";

export type TicketSlaInput = {
  responseDueAt: string | null;
  firstRespondedAt: string | null;
  resolutionDueAt: string | null;
  resolvedAt: string | null;
  closedAt: string | null;
  /** Laufende Pause (Wartestatus); null, solange die SLA läuft. */
  slaPausedAt: string | null;
};

export type SlaTargetState = "met" | "breached" | "open" | "overdue" | "paused";

export type SlaTarget = {
  kind: "response" | "resolution";
  label: string;
  state: SlaTargetState;
  stateLabel: string;
  /** «Fällig Mo, 23.11.2026, 12:49 · Antwort Mi, 25.11.2026, 09:59». */
  detail: string;
};

function time(value: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function formatSlaDate(value: number): string {
  const date = new Date(value);
  const weekday = new Intl.DateTimeFormat("de-CH", {
    timeZone: ZURICH,
    weekday: "short",
  }).format(date);
  const day = new Intl.DateTimeFormat("de-CH", {
    timeZone: ZURICH,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);
  const clock = new Intl.DateTimeFormat("de-CH", {
    timeZone: ZURICH,
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
  return `${weekday.replace(/\.$/, "")}, ${day}, ${clock}`;
}

const STATE_LABELS: Record<SlaTargetState, string> = {
  met: "Erfüllt",
  breached: "Verletzt",
  open: "Offen",
  overdue: "Überfällig",
  paused: "Pausiert",
};

function target(
  kind: SlaTarget["kind"],
  due: number,
  done: number | null,
  doneLabel: string,
  paused: boolean,
  now: number,
): SlaTarget {
  const state: SlaTargetState =
    done !== null
      ? done <= due
        ? "met"
        : "breached"
      : now > due
        ? "overdue"
        : paused
          ? "paused"
          : "open";
  const parts = [`Fällig ${formatSlaDate(due)}`];
  if (done !== null) parts.push(`${doneLabel} ${formatSlaDate(done)}`);
  return {
    kind,
    label: kind === "response" ? "Erstreaktion" : "Lösungsziel",
    state,
    stateLabel: STATE_LABELS[state],
    detail: parts.join(" · "),
  };
}

/** Ziele mit Frist; ohne SLA (keine Fristen) eine leere Liste. */
export function ticketSlaTargets(
  input: TicketSlaInput,
  now: number = Date.now(),
): SlaTarget[] {
  const targets: SlaTarget[] = [];
  const paused = time(input.slaPausedAt) !== null;
  const responseDue = time(input.responseDueAt);
  if (responseDue !== null) {
    targets.push(
      target(
        "response",
        responseDue,
        time(input.firstRespondedAt),
        "Antwort",
        paused,
        now,
      ),
    );
  }
  const resolutionDue = time(input.resolutionDueAt);
  if (resolutionDue !== null) {
    targets.push(
      target(
        "resolution",
        resolutionDue,
        time(input.resolvedAt) ?? time(input.closedAt),
        "Gelöst",
        paused,
        now,
      ),
    );
  }
  return targets;
}

/** Erstreaktion verpasst und noch keine Antwort (vor dem Senden geprüft). */
export function firstResponseOverdue(
  ticket: { responseDueAt: string | null; firstRespondedAt: string | null },
  now: number = Date.now(),
): boolean {
  if (ticket.firstRespondedAt) return false;
  const due = ticket.responseDueAt ? Date.parse(ticket.responseDueAt) : NaN;
  return Number.isFinite(due) && due < now;
}
