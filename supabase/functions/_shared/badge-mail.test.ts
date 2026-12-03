import { assertEquals } from "jsr:@std/assert@1";

import { isBadgeMail, parseBadgeMail, routeBadgeMail } from "./badge-mail.ts";

Deno.test("recognises the badge mail but not replies", () => {
  assertEquals(isBadgeMail("Ein neuer Badge wurde hinzugefügt 112"), true);
  assertEquals(isBadgeMail("AW: Ein neuer Badge wurde hinzugefügt 112"), false);
  assertEquals(isBadgeMail("Badgedrucker"), false);
});

Deno.test("parses name and badge number from text and HTML", () => {
  assertEquals(
    parseBadgeMail(
      "Hallo ICT-Team\n\nEs wurde ein neuer Badge für Sharon Hanford\nmit folgender Nummer hinterlegt: 044D6782671390\n",
    ),
    { personName: "Sharon Hanford", badgeNumber: "044D6782671390" },
  );
  assertEquals(
    parseBadgeMail(
      "<p>Es wurde ein neuer Badge f&uuml;r <b>Esther M&uuml;ller-B&auml;hler</b><br>mit folgender Nummer hinterlegt: 044d67</p>",
    ),
    { personName: "Esther Müller-Bähler", badgeNumber: "044D67" },
  );
  assertEquals(parseBadgeMail("Hallo, keine Nummer"), null);
});

Deno.test("records the badge only from the own domain", async () => {
  const calls: unknown[] = [];
  const admin = {
    rpc: (name: string, args: unknown) => {
      calls.push([name, args]);
      return Promise.resolve({ error: null });
    },
  };
  const mail = {
    tenantId: "t",
    sender: "infrastruktur@example.ch",
    mailboxAddress: "support@example.ch",
    subject: "Ein neuer Badge wurde hinzugefügt 89",
    body: "Es wurde ein neuer Badge für Anna Muster mit folgender Nummer hinterlegt: 0400AB12",
    messageId: "<m1>",
    receivedAt: "2026-12-03T08:00:00Z",
  };
  assertEquals(await routeBadgeMail(admin, mail), true);
  assertEquals(
    await routeBadgeMail(admin, { ...mail, sender: "x@other.ch" }),
    false,
  );
  assertEquals(calls.length, 1);
});
