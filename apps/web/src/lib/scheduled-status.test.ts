import { describe, expect, it } from "vitest";

import {
  defaultScheduledValue,
  isScheduledStatus,
  scheduledInputToIso,
  toLocalInputValue,
} from "./scheduled-status";

describe("Status «Terminiert»", () => {
  it("erkennt den Status", () => {
    expect(isScheduledStatus("scheduled")).toBe(true);
    expect(isScheduledStatus("waiting")).toBe(false);
    expect(isScheduledStatus(undefined)).toBe(false);
  });

  it("schlägt den nächsten Werktag um 08:00 vor", () => {
    // Freitag, 11.12.2026 → Montag, 14.12.2026
    expect(defaultScheduledValue(null, new Date(2026, 11, 11, 15, 0))).toBe(
      "2026-12-14T08:00",
    );
    expect(defaultScheduledValue(null, new Date(2026, 11, 9, 10, 0))).toBe(
      "2026-12-10T08:00",
    );
  });

  it("übernimmt einen gesetzten Termin in der Zukunft", () => {
    const now = new Date(2026, 11, 9, 10, 0);
    const current = new Date(2026, 11, 16, 14, 30).toISOString();
    expect(defaultScheduledValue(current, now)).toBe("2026-12-16T14:30");
  });

  it("akzeptiert nur Daten in der Zukunft", () => {
    const now = new Date(2026, 11, 9, 10, 0).getTime();
    const value = toLocalInputValue(new Date(2026, 11, 16, 14, 0));
    expect(scheduledInputToIso(value, now)).toBe(
      new Date(2026, 11, 16, 14, 0).toISOString(),
    );
    expect(scheduledInputToIso("2026-12-01T08:00", now)).toBeNull();
    expect(scheduledInputToIso("", now)).toBeNull();
  });
});
