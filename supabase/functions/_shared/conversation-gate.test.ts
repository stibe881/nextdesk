import { assertEquals } from "jsr:@std/assert@1";
import { ticketsWithoutTeamEntry } from "./conversation-gate.ts";

const AGENT = "agent";
const REQUESTER = "requester";
const MAIL_SERVICE = "mail-service";
const members = new Set([AGENT, REQUESTER]);
const ticket = { id: "t1", requesterId: REQUESTER, affectedUserId: null };

Deno.test("an agent reply or internal note allows closing", () => {
  assertEquals(
    ticketsWithoutTeamEntry(
      [ticket],
      [
        {
          ticketId: "t1",
          authorId: AGENT,
          visibility: "external",
          requesterContactId: null,
        },
      ],
      members,
    ),
    [],
  );
  assertEquals(
    ticketsWithoutTeamEntry(
      [ticket],
      [
        {
          ticketId: "t1",
          authorId: AGENT,
          visibility: "internal",
          requesterContactId: null,
        },
      ],
      members,
    ),
    [],
  );
});

Deno.test("requester messages and service notes do not count", () => {
  assertEquals(
    ticketsWithoutTeamEntry(
      [ticket],
      [
        // Portal-Nachricht der anfragenden Person
        {
          ticketId: "t1",
          authorId: REQUESTER,
          visibility: "external",
          requesterContactId: null,
        },
        // Eingehende E-Mail
        {
          ticketId: "t1",
          authorId: REQUESTER,
          visibility: "external",
          requesterContactId: "c1",
        },
        // Automatische Phishing-Analyse des E-Mail-Dienstes
        {
          ticketId: "t1",
          authorId: MAIL_SERVICE,
          visibility: "internal",
          requesterContactId: null,
        },
      ],
      members,
    ),
    ["t1"],
  );
  assertEquals(ticketsWithoutTeamEntry([ticket], [], members), ["t1"]);
});
