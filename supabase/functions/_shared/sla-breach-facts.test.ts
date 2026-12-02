import { assertEquals } from "jsr:@std/assert@1";
import {
  breachFacts,
  factsActorIds,
  formatDuration,
} from "./sla-breach-facts.ts";

const LUKAS = "dc0c4111-fe2a-428c-be3e-04347985f0d7";
const events = [
  {
    eventType: "ticket.created",
    actorId: null,
    createdAt: "2026-11-19T07:49:25Z",
    payload: { source: "exchange_online" },
  },
  {
    eventType: "ticket.updated",
    actorId: LUKAS,
    createdAt: "2026-11-25T08:49:15Z",
    payload: { changedFields: ["assignedAgent"], assignedAgentId: LUKAS },
  },
  {
    eventType: "comment.external_added",
    actorId: LUKAS,
    createdAt: "2026-11-25T08:59:47Z",
    payload: {},
  },
];

Deno.test("explains a late first response from the ticket history", () => {
  const result = breachFacts(
    "response",
    "2026-11-23T11:49:25Z",
    {
      createdAt: "2026-11-19T07:49:25Z",
      firstRespondedAt: "2026-11-25T08:59:47Z",
      resolvedAt: null,
      closedAt: null,
    },
    events,
    new Map([[LUKAS, "Lukas Syfrig"]]),
  );
  assertEquals(result.facts, [
    "Ticket erstellt Do, 19.11.2026, 08:49.",
    "Bis zur Frist niemandem zugewiesen – erst Mi, 25.11.2026, 09:49 an Lukas Syfrig.",
    "Erste Antwort Mi, 25.11.2026, 09:59 von Lukas Syfrig – 1 Tag 21 Std. nach der Frist.",
  ]);
  assertEquals(result.achievedAt, "2026-11-25T08:59:47Z");
  assertEquals(factsActorIds(events), [LUKAS]);
});

Deno.test("names team changes and open resolution targets", () => {
  const result = breachFacts(
    "resolution",
    "2026-12-01T10:00:00Z",
    {
      createdAt: null,
      firstRespondedAt: null,
      resolvedAt: null,
      closedAt: null,
    },
    [
      {
        eventType: "ticket.updated",
        actorId: null,
        createdAt: "2026-11-30T10:00:00Z",
        payload: { changedFields: ["assignedTeam"] },
      },
      {
        eventType: "ticket.support_level_changed",
        actorId: null,
        createdAt: "2026-11-30T11:00:00Z",
        payload: {},
      },
    ],
    new Map(),
    Date.parse("2026-12-01T13:05:00Z"),
  );
  assertEquals(result.facts, [
    "Team 2× gewechselt.",
    "Noch nicht gelöst – 3 Std. 5 Min. über der Frist.",
  ]);
});

Deno.test("formats durations", () => {
  assertEquals(formatDuration(0), "weniger als 1 Min.");
  assertEquals(formatDuration(12), "12 Min.");
  assertEquals(formatDuration(2 * 1440 + 30), "2 Tage");
});
