import { assertEquals } from "jsr:@std/assert@1";

import {
  parseScheduledAt,
  scheduledLabel,
  scheduledReminderTitle,
} from "./ticket-scheduled.ts";

const now = Date.parse("2026-12-09T08:00:00Z");

Deno.test("Terminiert: nur ein Datum in der Zukunft gilt", () => {
  assertEquals(
    parseScheduledAt("2026-12-16T13:00:00.000Z", now),
    "2026-12-16T13:00:00.000Z",
  );
  assertEquals(parseScheduledAt("2026-12-16T14:00:00+01:00", now), "2026-12-16T13:00:00.000Z");
  assertEquals(parseScheduledAt("2026-12-08T08:00:00Z", now), null);
  assertEquals(parseScheduledAt("2031-01-01T00:00:00Z", now), null);
  assertEquals(parseScheduledAt("morgen", now), null);
  assertEquals(parseScheduledAt(undefined, now), null);
});

Deno.test("Terminiert: Datum und Titel der Erinnerung", () => {
  assertEquals(scheduledLabel("2026-12-16T13:00:00.000Z"), "16.12.2026, 14:00");
  assertEquals(
    scheduledReminderTitle("ICT-2026-000331", "  Metacom  "),
    "Termin: ICT-2026-000331 Metacom",
  );
  assertEquals(scheduledReminderTitle(null, "x".repeat(300)).length, 240);
});
