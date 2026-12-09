import { promptDialog } from "../app-dialog";
import { tn } from "./formality";

/** Status «Terminiert»: setting it needs a date (and adds a reminder). */
export const SCHEDULED_STATUS_KEY = "scheduled";

export function isScheduledStatus(key: string | null | undefined): boolean {
  return key === SCHEDULED_STATUS_KEY;
}

/** «YYYY-MM-DDTHH:mm» in local time, as a datetime-local input expects. */
export function toLocalInputValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Proposal: next working day 08:00, or the date already set. */
export function defaultScheduledValue(
  current: string | null | undefined,
  now = new Date(),
): string {
  const existing = current ? new Date(current) : null;
  if (existing && Number.isFinite(existing.getTime()) && existing > now) {
    return toLocalInputValue(existing);
  }
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  while (next.getDay() === 0 || next.getDay() === 6) {
    next.setDate(next.getDate() + 1);
  }
  next.setHours(8, 0, 0, 0);
  return toLocalInputValue(next);
}

/** Local input value to ISO; null when empty, invalid or in the past. */
export function scheduledInputToIso(
  value: string | null | undefined,
  now = Date.now(),
): string | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  if (!Number.isFinite(time) || time <= now) return null;
  return new Date(time).toISOString();
}

/** «16.12.2026, 14:00» */
export function formatScheduledFor(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  return new Intl.DateTimeFormat("de-CH", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

/**
 * Asks for the date of «Terminiert». Returns the ISO date, or null when
 * cancelled. A date in the past is asked again.
 */
export async function askScheduledDate(
  current?: string | null,
): Promise<string | null> {
  const reminder = tn(
    "Der Termin wird dir auch als Erinnerung eingetragen.",
    "Der Termin wird Ihnen auch als Erinnerung eingetragen.",
  );
  let message = `Termin festlegen\nAuf wann ist das Ticket terminiert? ${reminder}`;
  for (;;) {
    const value = await promptDialog(message, {
      confirmLabel: "Terminieren",
      defaultValue: defaultScheduledValue(current),
      inputType: "datetime-local",
      min: toLocalInputValue(new Date()),
    });
    if (value === null) return null;
    const iso = scheduledInputToIso(value);
    if (iso) return iso;
    message = `Termin festlegen\nBitte ein Datum in der Zukunft wählen. ${reminder}`;
  }
}
