import { assertEquals } from "jsr:@std/assert@1";
import {
  buildInsights,
  type InsightTicket,
  mood,
  rangeDays,
  selectSatisfactionTickets,
} from "./insights.ts";

const current = {
  startsAt: "2026-10-01T00:00:00.000Z",
  endsAt: "2026-10-03T21:59:59.999Z",
};
const previous = {
  startsAt: "2026-09-28T00:00:00.000Z",
  endsAt: "2026-09-30T23:59:59.999Z",
};

function ticket(overrides: Partial<InsightTicket>): InsightTicket {
  return {
    id: crypto.randomUUID(),
    assignedTeamId: null,
    assignedAgentId: "agent-a",
    requesterId: "requester",
    source: "email",
    createdAt: "2026-10-01T08:00:00.000Z",
    firstRespondedAt: null,
    resolvedAt: null,
    responseDueAt: null,
    resolutionDueAt: null,
    ...overrides,
  };
}

Deno.test("mood maps 1-5 scores to happy, neutral and unhappy", () => {
  assertEquals([1, 2, 3, 4, 5].map(mood), [
    "unhappy",
    "unhappy",
    "neutral",
    "happy",
    "happy",
  ]);
});

Deno.test("rangeDays lists Swiss calendar days", () => {
  assertEquals(
    rangeDays(current).map((day) => day.date),
    ["2026-10-01", "2026-10-02", "2026-10-03"],
  );
});

Deno.test(
  "buildInsights aggregates trends, overview, satisfaction and agents",
  () => {
    const resolvedInTime = ticket({
      firstRespondedAt: "2026-10-01T09:00:00.000Z",
      responseDueAt: "2026-10-01T10:00:00.000Z",
      resolvedAt: "2026-10-02T08:00:00.000Z",
      resolutionDueAt: "2026-10-03T08:00:00.000Z",
    });
    const late = ticket({
      assignedAgentId: "agent-b",
      source: "portal",
      createdAt: "2026-10-02T12:00:00.000Z",
      firstRespondedAt: "2026-10-02T20:00:00.000Z",
      responseDueAt: "2026-10-02T13:00:00.000Z",
    });
    const backlog = ticket({
      assignedAgentId: null,
      createdAt: "2026-09-29T08:00:00.000Z",
    });
    const result = buildInsights({
      current,
      previous,
      tickets: [resolvedInTime, late, backlog],
      comments: [
        {
          ticketId: resolvedInTime.id,
          authorId: "agent-a",
          external: true,
          createdAt: "2026-10-01T09:00:00.000Z",
        },
        {
          ticketId: resolvedInTime.id,
          authorId: "requester",
          external: true,
          createdAt: "2026-10-01T10:00:00.000Z",
        },
        {
          ticketId: resolvedInTime.id,
          authorId: "agent-a",
          external: true,
          createdAt: "2026-10-01T10:30:00.000Z",
        },
      ],
      ratings: [
        {
          ticketId: resolvedInTime.id,
          score: 5,
          submittedAt: "2026-10-02T09:00:00.000Z",
        },
      ],
      teamNames: new Map(),
      agentNames: new Map([
        ["agent-a", "Agent A"],
        ["agent-b", "Agent B"],
      ]),
    });

    assertEquals(
      result.trends.daily.map((day) => [
        day.received,
        day.resolved,
        day.unresolved,
      ]),
      [
        [1, 0, 2],
        [1, 1, 2],
        [0, 0, 2],
      ],
    );
    assertEquals(result.trends.byHour[10].email, 1);
    assertEquals(result.trends.byHour[14].portal, 1);

    const overview = result.overview.current;
    assertEquals(overview.received, 2);
    assertEquals(overview.resolved, 1);
    assertEquals(overview.unresolved, 2);
    // Two public agent replies: not resolved on first contact.
    assertEquals(overview.firstContactResolutionRate, 0);
    assertEquals(overview.resolutionSlaCompliance, 100);
    assertEquals(overview.firstResponseSlaCompliance, 50);
    assertEquals(overview.averageReactionMinutes, 30);
    assertEquals(result.overview.previous.received, 1);

    assertEquals(result.satisfaction.responses, 1);
    assertEquals(result.satisfaction.happyPercent, 100);

    assertEquals(
      result.agents.rows.map((row) => row.name),
      [null, "Agent A", "Agent B"].filter((name) => name !== null),
    );
    const agentA = result.agents.rows.find((row) => row.id === "agent-a")!;
    assertEquals(agentA.averageResolutionMinutes, 24 * 60);
    assertEquals(agentA.happyPercent, 100);
    assertEquals(result.agents.total.firstResponseSlaCompliance, 50);
  },
);

Deno.test(
  "themes count categories and subject words against the previous period",
  async () => {
    const { buildThemes, buildRequesterDepartments } =
      await import("./insights.ts");
    const current = {
      startsAt: "2026-10-01T00:00:00Z",
      endsAt: "2026-10-31T23:59:59Z",
    };
    const previous = {
      startsAt: "2026-09-01T00:00:00Z",
      endsAt: "2026-09-30T23:59:59Z",
    };
    const tickets = [
      {
        id: "1",
        createdAt: "2026-10-02T08:00:00Z",
        resolvedAt: "2026-10-02T10:00:00Z",
        subject: "Drucker druckt nicht",
        categoryName: "Drucker",
        requesterDepartment: "Pflege",
      },
      {
        id: "2",
        createdAt: "2026-10-03T08:00:00Z",
        resolvedAt: null,
        subject: "Drucker Papierstau",
        categoryName: "Drucker",
        requesterDepartment: "Pflege",
      },
      {
        id: "3",
        createdAt: "2026-10-04T08:00:00Z",
        resolvedAt: null,
        subject: "Passwort vergessen",
        categoryName: null,
        requesterDepartment: null,
      },
      {
        id: "4",
        createdAt: "2026-09-04T08:00:00Z",
        resolvedAt: "2026-09-05T08:00:00Z",
        subject: "Drucker kaputt",
        categoryName: "Drucker",
        requesterDepartment: "Pflege",
      },
    ];
    const themes = buildThemes({ current, previous, tickets });
    if (
      themes.total !== 3 ||
      themes.categories[0].name !== "Drucker" ||
      themes.categories[0].count !== 2 ||
      themes.categories[0].previous !== 1
    ) {
      throw new Error(JSON.stringify(themes.categories));
    }
    if (
      themes.keywords[0]?.name !== "drucker" ||
      themes.keywords[0].count !== 2
    ) {
      throw new Error(JSON.stringify(themes.keywords));
    }
    const departments = buildRequesterDepartments({
      current,
      previous,
      tickets,
    });
    const pflege = departments.find((entry) => entry.name === "Pflege");
    if (
      !pflege ||
      pflege.received !== 2 ||
      pflege.previous !== 1 ||
      pflege.resolved !== 1 ||
      pflege.open !== 1
    ) {
      throw new Error(JSON.stringify(departments));
    }
  },
);

Deno.test("selectSatisfactionTickets lists the tickets behind a figure", () => {
  const happyA = ticket({
    assignedTeamId: "team-a",
    resolvedAt: "2026-10-01T09:00:00.000Z",
  });
  const unhappyNoTeam = ticket({ resolvedAt: "2026-10-02T09:00:00.000Z" });
  const unrated = ticket({
    assignedTeamId: "team-a",
    resolvedAt: "2026-10-03T09:00:00.000Z",
  });
  const oldRating = ticket({ resolvedAt: "2026-09-29T09:00:00.000Z" });
  const tickets = [happyA, unhappyNoTeam, unrated, oldRating];
  const ratings = [
    { ticketId: happyA.id, score: 5, submittedAt: "2026-10-01T10:00:00.000Z" },
    {
      ticketId: unhappyNoTeam.id,
      score: 1,
      submittedAt: "2026-10-02T10:00:00.000Z",
    },
    {
      ticketId: oldRating.id,
      score: 4,
      submittedAt: "2026-09-29T10:00:00.000Z",
    },
  ];
  const ids = (
    subset: Parameters<typeof selectSatisfactionTickets>[0]["subset"],
  ) =>
    selectSatisfactionTickets({ current, tickets, ratings, subset }).map(
      (row) => row.ticket.id,
    );
  assertEquals(ids({ kind: "rated" }), [unhappyNoTeam.id, happyA.id]);
  assertEquals(ids({ kind: "rated", mood: "happy" }), [happyA.id]);
  assertEquals(ids({ kind: "rated", teamId: "none" }), [unhappyNoTeam.id]);
  assertEquals(ids({ kind: "rated", weekStart: "2026-09-28" }), [
    unhappyNoTeam.id,
    happyA.id,
  ]);
  assertEquals(ids({ kind: "rated", weekStart: "2026-10-05" }), []);
  assertEquals(ids({ kind: "resolved" }), [
    unrated.id,
    unhappyNoTeam.id,
    happyA.id,
  ]);
  assertEquals(ids({ kind: "resolved", teamId: "team-a" }), [
    unrated.id,
    happyA.id,
  ]);
});
