import { describe, expect, it } from "vitest";

import { parseAbacusOverview } from "./onboarding-abacus";

describe("parseAbacusOverview", () => {
  it("liest die Übersicht und verwirft fehlerhafte Zeilen", () => {
    const overview = parseAbacusOverview({
      canReview: true,
      lastRun: {
        receivedAt: "2026-12-03T05:00:00Z",
        imported: 2,
        changed: 1,
        errors: 1,
      },
      reportMissing: false,
      badges: [
        {
          entryId: "e1",
          importedAt: "2026-12-03T05:00:00Z",
          errorAt: null,
          errorStreak: 0,
          errorOpen: false,
        },
        { importedAt: "x" },
      ],
      changes: [
        {
          id: "c1",
          personName: "Della Rossa Roman",
          displayName: "Roman Della Rossa",
          inDirectory: true,
          receivedAt: "2026-12-03T05:00:00Z",
          status: "confirmed",
          confirmedAt: "2026-12-03T07:00:00Z",
        },
      ],
      unmatched: [
        {
          id: "u1",
          section: "error",
          personName: "Muster Anna",
          receivedAt: "2026-12-03T05:00:00Z",
        },
        { id: "u2", section: "changed", personName: "X", receivedAt: "y" },
      ],
      unmatchedBadges: [
        {
          id: "b1",
          personName: "Sharon Hanford",
          badgeNumber: "044D6782671390",
          receivedAt: "2026-12-01T16:26:00Z",
        },
      ],
      upcomingWithoutImport: ["e2", 3],
    });
    expect(overview?.canReview).toBe(true);
    expect(overview?.lastRun?.imported).toBe(2);
    expect(overview?.badges).toHaveLength(1);
    expect(overview?.changes[0]?.status).toBe("confirmed");
    expect(overview?.unmatched.map((item) => item.id)).toEqual(["u1", "b1"]);
    expect(overview?.unmatched[1]?.section).toBe("badge");
    expect(overview?.upcomingWithoutImport).toEqual(["e2"]);
  });

  it("gibt bei ungültiger Antwort null zurück", () => {
    expect(parseAbacusOverview(null)).toBeNull();
    expect(parseAbacusOverview([])).toBeNull();
  });
});
