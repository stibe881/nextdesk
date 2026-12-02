import { describe, expect, it } from "vitest";

import {
  firstResponseOverdue,
  ticketSlaTargets,
} from "../lib/ticket-sla-model";

const base = {
  responseDueAt: null,
  firstRespondedAt: null,
  resolutionDueAt: null,
  resolvedAt: null,
  closedAt: null,
  slaPausedAt: null,
};

describe("ticketSlaTargets", () => {
  it("reports a late first response as breached", () => {
    const [response, resolution] = ticketSlaTargets(
      {
        ...base,
        responseDueAt: "2026-11-23T11:49:25Z",
        firstRespondedAt: "2026-11-25T08:59:47Z",
        resolutionDueAt: "2026-12-03T06:57:25Z",
      },
      Date.parse("2026-12-02T18:00:00Z"),
    );
    expect(response.state).toBe("breached");
    expect(response.detail).toContain("23.11.2026, 12:49");
    expect(response.detail).toContain("Antwort");
    expect(response.detail).toContain("25.11.2026, 09:59");
    expect(resolution.state).toBe("open");
  });

  it("distinguishes met, overdue and paused targets", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    expect(
      ticketSlaTargets(
        {
          ...base,
          responseDueAt: "2026-12-02T10:00:00Z",
          firstRespondedAt: "2026-12-02T09:00:00Z",
          resolutionDueAt: "2026-12-02T11:00:00Z",
        },
        now,
      ).map((target) => target.state),
    ).toEqual(["met", "overdue"]);
    expect(
      ticketSlaTargets(
        {
          ...base,
          resolutionDueAt: "2026-12-05T11:00:00Z",
          slaPausedAt: "2026-12-01T11:00:00Z",
        },
        now,
      )[0].state,
    ).toBe("paused");
  });

  it("returns nothing without deadlines", () => {
    expect(ticketSlaTargets(base)).toEqual([]);
  });
});

describe("firstResponseOverdue", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  it("asks only when the deadline passed without a first response", () => {
    expect(
      firstResponseOverdue(
        { responseDueAt: "2026-12-01T12:00:00Z", firstRespondedAt: null },
        now,
      ),
    ).toBe(true);
    expect(
      firstResponseOverdue(
        {
          responseDueAt: "2026-12-01T12:00:00Z",
          firstRespondedAt: "2026-12-01T13:00:00Z",
        },
        now,
      ),
    ).toBe(false);
    expect(
      firstResponseOverdue(
        { responseDueAt: "2026-12-03T12:00:00Z", firstRespondedAt: null },
        now,
      ),
    ).toBe(false);
    expect(
      firstResponseOverdue(
        { responseDueAt: null, firstRespondedAt: null },
        now,
      ),
    ).toBe(false);
  });
});
