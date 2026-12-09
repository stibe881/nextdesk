import {
  buildDefenderBlockRequest,
  buildEml,
  DefenderBlockError,
  isDefenderBlockAction,
  storedMail,
  submitDefenderBlock,
} from "./security-defender-block.ts";

const MAIL = storedMail({
  headers: [
    { name: "from", value: "Bobby Morgan <bobby@example.co.uk>" },
    { name: "to", value: "person@example.ch" },
    { name: "subject", value: "Angebot\r\nBcc: injected@example.com" },
    { name: "content-type", value: "text/html" },
    { name: "message-id", value: "<abc@example.co.uk>" },
  ],
  text: "Hallo",
  html: "<p>Hallo</p>",
})!;

function token(roles: string[]): string {
  const part = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("=", "").replaceAll("+", "-")
      .replaceAll("/", "_");
  return `${part({ alg: "none" })}.${part({ roles })}.sig`;
}

Deno.test("erkennt die Defender-Massnahmen", () => {
  if (!isDefenderBlockAction("Absender in Microsoft Defender als Spam sperren")) {
    throw new Error("spam");
  }
  if (!isDefenderBlockAction("Absender und Domain in Microsoft Defender sperren")) {
    throw new Error("phishing");
  }
  if (isDefenderBlockAction("Link-Domains blockieren")) throw new Error("links");
  if (isDefenderBlockAction("Mail aus allen Postfächern entfernen (Defender → Bedrohungs-Explorer)")) {
    throw new Error("explorer");
  }
});

Deno.test(".eml mit Kopfzeilen, ohne eingeschleuste Zeilen", () => {
  const eml = buildEml(MAIL, "b");
  if (!eml.includes("From: Bobby Morgan <bobby@example.co.uk>\r\n")) throw new Error(eml);
  if (!eml.includes("Message-Id: <abc@example.co.uk>")) throw new Error("message-id");
  if (/\r\nBcc:/.test(eml)) throw new Error("injection");
  if (eml.includes("Content-Type: text/html\r\n")) throw new Error("alter content-type");
  if (!eml.includes('Content-Type: multipart/alternative; boundary="b"')) throw new Error("multipart");
  if (!eml.includes(btoa("<p>Hallo</p>"))) throw new Error("html");
});

Deno.test("Anfrage: Sperre des Absenders mit Laufzeit", () => {
  const request = buildDefenderBlockRequest({
    accessToken: "t",
    category: "spam",
    recipient: "person@example.ch",
    eml: "From: a@b.c\r\n\r\nx",
    note: "nextDesk ICT-1",
    now: new Date("2026-12-05T00:00:00Z"),
  });
  if (!request.url.endsWith("graph.microsoft.com/beta/security/threatSubmission/emailThreats")) throw new Error(request.url);
  const body = JSON.parse(String(request.init.body));
  if (body.category !== "spam" || body.recipientEmailAddress !== "person@example.ch") {
    throw new Error("body");
  }
  if (body.tenantAllowOrBlockListAction.action !== "block") throw new Error("action");
  if (body.tenantAllowOrBlockListAction.expirationDateTime !== "2027-03-05T00:00:00.000Z") {
    throw new Error(body.tenantAllowOrBlockListAction.expirationDateTime);
  }
  if (atob(body.fileContent) !== "From: a@b.c\r\n\r\nx") throw new Error("file");
});

Deno.test("fehlende Berechtigung ohne Graph-Aufruf", async () => {
  let called = false;
  try {
    await submitDefenderBlock(
      { accessToken: token(["User.Read.All"]), category: "spam", recipient: "a@b.c", eml: "x", note: "n" },
      () => { called = true; return Promise.resolve(new Response("{}")); },
    );
    throw new Error("kein Fehler");
  } catch (error) {
    if (!(error instanceof DefenderBlockError) || error.code !== "permission_missing") throw error;
  }
  if (called) throw new Error("Graph aufgerufen");
});

Deno.test("Erfolg und Ablehnung", async () => {
  const ok = await submitDefenderBlock(
    { accessToken: token(["ThreatSubmission.ReadWrite.All"]), category: "phishing", recipient: "a@b.c", eml: "x", note: "n" },
    () => Promise.resolve(new Response(JSON.stringify({ id: "s1" }), { status: 201 })),
  );
  if (ok.submissionId !== "s1") throw new Error("id");
  try {
    await submitDefenderBlock(
      { accessToken: token(["ThreatSubmission.ReadWrite.All"]), category: "spam", recipient: "a@b.c", eml: "x", note: "n" },
      () => Promise.resolve(new Response(JSON.stringify({ error: { message: "Invalid recipient" } }), { status: 400 })),
    );
    throw new Error("kein Fehler");
  } catch (error) {
    if (!(error instanceof DefenderBlockError) || error.code !== "rejected" || error.detail !== "Invalid recipient") throw error;
  }
});
