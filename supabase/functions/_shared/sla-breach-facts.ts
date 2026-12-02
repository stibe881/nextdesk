/**
 * Erklärt eine SLA-Verletzung aus dem Ticketverlauf: welches Ziel wann fällig
 * war, wann es erreicht wurde und was bis dahin geschah (Zuweisung,
 * Teamwechsel, erste Antwort). Reine Funktion; die Texte sind neutral
 * formuliert (ohne Anrede).
 */

import type { SlaBreachKind } from "./sla-breach-causes.ts";

export type FactsTicket = {
  createdAt: string | null;
  firstRespondedAt: string | null;
  resolvedAt: string | null;
  closedAt: string | null;
};

export type FactsEvent = {
  eventType: string;
  actorId: string | null;
  createdAt: string;
  payload: Record<string, unknown> | null;
};

export type BreachFacts = {
  /** Zeitpunkt, zu dem das Ziel erreicht wurde (null: noch offen). */
  achievedAt: string | null;
  /** Minuten zwischen Frist und Erreichen bzw. jetzt (Kalenderzeit). */
  lateMinutes: number;
  facts: string[];
};

const ZURICH = "Europe/Zurich";

function time(value: string | null | undefined): number {
  return value ? Date.parse(value) : Number.NaN;
}

export function formatZurich(value: string | number): string {
  const date = new Date(value);
  const weekday = new Intl.DateTimeFormat("de-CH", {
    timeZone: ZURICH,
    weekday: "short",
  })
    .format(date)
    .replace(/\.$/, "");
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
  return `${weekday}, ${day}, ${clock}`;
}

/** «1 Tag 21 Std.», «3 Std. 5 Min.», «12 Min.» */
export function formatDuration(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const mins = total % 60;
  const parts: string[] = [];
  if (days) parts.push(`${days} ${days === 1 ? "Tag" : "Tage"}`);
  if (hours) parts.push(`${hours} Std.`);
  if (!days && mins) parts.push(`${mins} Min.`);
  return parts.length ? parts.join(" ") : "weniger als 1 Min.";
}

function changed(event: FactsEvent, field: string): boolean {
  const fields = event.payload?.changedFields;
  return Array.isArray(fields) && fields.includes(field);
}

function assignedAgentOf(event: FactsEvent): string | null {
  if (
    event.eventType !== "ticket.updated" ||
    !changed(event, "assignedAgent")
  ) {
    return null;
  }
  const id = event.payload?.assignedAgentId;
  return typeof id === "string" && id ? id : null;
}

function isTeamChange(event: FactsEvent): boolean {
  return (
    (event.eventType === "ticket.updated" && changed(event, "assignedTeam")) ||
    event.eventType === "ticket.support_level_changed"
  );
}

function name(
  names: ReadonlyMap<string, string>,
  id: string | null,
): string | null {
  return id ? (names.get(id) ?? null) : null;
}

export function breachFacts(
  kind: SlaBreachKind,
  dueAt: string,
  ticket: FactsTicket,
  events: readonly FactsEvent[],
  names: ReadonlyMap<string, string>,
  now = Date.now(),
): BreachFacts {
  const due = time(dueAt);
  const sorted = [...events].sort(
    (a, b) => time(a.createdAt) - time(b.createdAt),
  );
  const achievedAt =
    kind === "response"
      ? ticket.firstRespondedAt
      : (ticket.resolvedAt ?? ticket.closedAt);
  const achieved = time(achievedAt);
  const end = Number.isFinite(achieved) ? achieved : now;
  const lateMinutes = Number.isFinite(due)
    ? Math.max(0, (end - due) / 60000)
    : 0;
  const facts: string[] = [];

  if (ticket.createdAt) {
    facts.push(`Ticket erstellt ${formatZurich(ticket.createdAt)}.`);
  }

  if (kind === "response") {
    const firstAssignment = sorted.find((event) => assignedAgentOf(event));
    const assignedAt = firstAssignment
      ? time(firstAssignment.createdAt)
      : Number.NaN;
    const assignee = firstAssignment
      ? name(names, assignedAgentOf(firstAssignment))
      : null;
    if (!firstAssignment || assignedAt > due) {
      facts.push(
        firstAssignment
          ? `Bis zur Frist niemandem zugewiesen – erst ${formatZurich(assignedAt)}${
              assignee ? ` an ${assignee}` : ""
            }.`
          : "Bis zur Frist niemandem zugewiesen.",
      );
    } else {
      facts.push(
        `Zugewiesen ${formatZurich(assignedAt)}${assignee ? ` an ${assignee}` : ""}, also vor der Frist.`,
      );
    }
  }

  const teamChanges = sorted.filter(
    (event) => isTeamChange(event) && time(event.createdAt) <= end,
  ).length;
  if (teamChanges > 0) {
    facts.push(
      `Team ${teamChanges === 1 ? "einmal" : `${teamChanges}×`} gewechselt.`,
    );
  }

  if (kind === "response") {
    if (Number.isFinite(achieved)) {
      // Die erste Antwort ist der externe Kommentar zu diesem Zeitpunkt.
      const reply = sorted.find(
        (event) =>
          event.eventType === "comment.external_added" &&
          Math.abs(time(event.createdAt) - achieved) < 60_000,
      );
      const author = name(names, reply?.actorId ?? null);
      facts.push(
        `Erste Antwort ${formatZurich(achieved)}${author ? ` von ${author}` : ""} – ${formatDuration(
          lateMinutes,
        )} nach der Frist.`,
      );
    } else {
      facts.push(
        `Noch keine Antwort – ${formatDuration(lateMinutes)} über der Frist.`,
      );
    }
  } else if (Number.isFinite(achieved)) {
    facts.push(
      `Gelöst ${formatZurich(achieved)} – ${formatDuration(lateMinutes)} nach der Frist.`,
    );
  } else {
    facts.push(
      `Noch nicht gelöst – ${formatDuration(lateMinutes)} über der Frist.`,
    );
  }

  return {
    achievedAt: achievedAt ?? null,
    lateMinutes: Math.round(lateMinutes),
    facts,
  };
}

/** Alle beteiligten Personen (für die Namensabfrage). */
export function factsActorIds(events: readonly FactsEvent[]): string[] {
  const ids = new Set<string>();
  for (const event of events) {
    const assignee = assignedAgentOf(event);
    if (assignee) ids.add(assignee);
    if (event.eventType === "comment.external_added" && event.actorId) {
      ids.add(event.actorId);
    }
  }
  return [...ids];
}
