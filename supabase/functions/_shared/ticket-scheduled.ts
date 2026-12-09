/**
 * Status «Terminiert» (key scheduled): the ticket is planned for a date.
 * Setting the status needs that date; it is stored on the ticket
 * (tickets.scheduled_for) and added as a reminder for whoever sets it.
 */
export const SCHEDULED_STATUS_KEY = "scheduled";

/** Latest allowed date: three years ahead. */
const MAX_AHEAD_MS = 3 * 366 * 86_400_000;

export const SCHEDULED_DATE_REQUIRED_MESSAGE =
  "Für den Status «Terminiert» braucht es ein Datum in der Zukunft.";

/** A valid future date (ISO, normalised) or null. */
export function parseScheduledAt(
  value: unknown,
  now = Date.now(),
): string | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  // A minute of tolerance for the clock of the client.
  if (time < now - 60_000 || time > now + MAX_AHEAD_MS) return null;
  return new Date(time).toISOString();
}

/** Date and time in Swiss notation, e.g. «16.12.2026, 14:00». */
export function scheduledLabel(iso: string): string {
  return new Intl.DateTimeFormat("de-CH", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Zurich",
  }).format(new Date(iso));
}

/** Title of the reminder: «Termin: ICT-2026-000331 Metacom». */
export function scheduledReminderTitle(
  ticketNumber: string | null | undefined,
  subject: string | null | undefined,
): string {
  const text = ["Termin:", ticketNumber, subject]
    .filter((part) => typeof part === "string" && part.trim())
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return [...text].slice(0, 240).join("");
}
