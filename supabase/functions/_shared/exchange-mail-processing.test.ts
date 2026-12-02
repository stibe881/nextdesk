import { assertEquals } from "jsr:@std/assert@1";
import {
  inboundAttachmentContentType,
  inboundSubjectKind,
  customerTicketEmailKindForOutbound,
  supportsInlineCustomerEmailLogo,
  tenantBrandingStoragePath,
  missingForwardedPart,
} from "./exchange-mail-processing.ts";

Deno.test(
  "Kundschaftsvorlage wird nur für erlaubte externe Nachrichtenarten gewählt",
  () => {
    const expected = new Map([
      ["agent_reply", "agent_reply"],
      ["ticket_copy", "agent_reply"],
      ["security_notice", "security_notice"],
      ["acknowledgement", "acknowledgement"],
      ["resolution", "resolution"],
      ["test", "test"],
    ]);
    for (const [kind, templateKind] of expected) {
      if (customerTicketEmailKindForOutbound(kind) !== templateKind) {
        throw new Error(`Falsche Kundschaftsvorlage für ${kind}.`);
      }
    }
    for (const kind of [
      "department_question",
      "department_answer",
      "other",
      null,
    ]) {
      if (customerTicketEmailKindForOutbound(kind) !== null) {
        throw new Error(
          `Interne oder unbekannte Nachrichtenart darf keine Kundschaftsvorlage wählen: ${kind}`,
        );
      }
    }
  },
);

Deno.test(
  "Mandantenlogo wird nur aus dem eigenen Branding-Speicherpfad gelesen",
  () => {
    const tenantId = "1c000000-0000-4000-8000-000000000001";
    const objectId = "2c000000-0000-4000-8000-000000000002";
    const expected = `tenant/${tenantId}/${objectId}.png`;
    const valid = `https://ewizsylzrwogsztsthbl.supabase.co/storage/v1/object/public/tenant-branding/${expected}`;
    if (tenantBrandingStoragePath(valid, tenantId) !== expected) {
      throw new Error("Der gültige eigene Mandantenlogopfad wurde abgelehnt.");
    }
    for (const invalid of [
      valid.replace(tenantId, "3c000000-0000-4000-8000-000000000003"),
      valid.replace("https://", "http://"),
      `${valid}?tracking=1`,
      "https://example.invalid/logo.png",
      `https://ewizsylzrwogsztsthbl.supabase.co/storage/v1/object/public/tenant-branding/tenant/${tenantId}/logo.png`,
    ]) {
      if (tenantBrandingStoragePath(invalid, tenantId) !== null) {
        throw new Error(`Unsicherer Logopfad wurde akzeptiert: ${invalid}`);
      }
    }
  },
);

Deno.test(
  "Thread-Antworten erhalten keinen nicht unterstützten CID-Anhang",
  () => {
    if (supportsInlineCustomerEmailLogo("agent_reply")) {
      throw new Error("Eine Graph-Reply darf keinen JSON-CID-Anhang erhalten.");
    }
    for (const kind of ["acknowledgement", "resolution", "test"] as const) {
      if (!supportsInlineCustomerEmailLogo(kind)) {
        throw new Error(
          `Neue Kundschafts-Mail ${kind} darf das CID-Logo verwenden.`,
        );
      }
    }
  },
);

Deno.test(
  "Inlinebild-Wiederherstellung verlangt eine dauerhaft gespeicherte Statusänderung",
  async () => {
    const source = await Deno.readTextFile(
      new URL("./exchange-mail-processing.ts", import.meta.url),
    );

    for (const required of [
      "async function updateInlineMediaStatus(",
      'const updated = await admin\n    .from("mail_messages")',
      '.eq("tenant_id", message.tenant_id)\n    .select("id")',
      "if (updated.error || !updated.data?.length)",
      'throw new Error("inline_media_status_update_failed")',
    ]) {
      if (!source.includes(required)) {
        throw new Error(
          `Die Inlinebild-Wiederherstellung prüft die Statusspeicherung nicht fehlerschwer: ${required}`,
        );
      }
    }
  },
);

Deno.test(
  "neue E-Mail-Ticketbeschreibungen formatieren Signaturen, Antworten bleiben unverändert",
  async () => {
    const source = await Deno.readTextFile(
      new URL("./exchange-mail-processing.ts", import.meta.url),
    );
    for (const required of [
      "{ formatCorporateSignature: !replyAuthorized }",
      '{ formatCorporateSignature: message.kind !== "reply" }',
      "const committedBody = replyAuthorized\n      ? persistedBody",
      "p_body: committedBody,",
    ]) {
      if (!source.includes(required)) {
        throw new Error(
          `Der Inbound-Pfad trennt Ticketbeschreibung und Antwort nicht sicher: ${required}`,
        );
      }
    }
  },
);

Deno.test(
  "der Raumticket-Intake folgt direkt auf den neuen Ticketcommit vor der Anhangsnachbearbeitung",
  async () => {
    const source = await Deno.readTextFile(
      new URL("./exchange-mail-processing.ts", import.meta.url),
    );
    const intake = source.indexOf(
      "await processEventSpaceEmailTicketIntake(admin",
    );
    const attachments = source.indexOf("if (inboundAttachments.length > 0)");
    if (intake < 0 || attachments < 0 || intake > attachments) {
      throw new Error(
        "Ein neuer Raumticket-Intake darf nicht von einer optionalen Anhangsnachbearbeitung übersprungen werden.",
      );
    }
  },
);

Deno.test("Anhang-Dateityp: ohne Parameter, Fallback über die Endung", () => {
  assertEquals(
    inboundAttachmentContentType("application/pdf; name=rechnung.pdf"),
    "application/pdf",
  );
  assertEquals(inboundAttachmentContentType("IMAGE/JPG"), "image/jpeg");
  assertEquals(
    inboundAttachmentContentType("application/octet-stream", "Offerte.XLSX"),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  assertEquals(inboundAttachmentContentType(null, "notiz.txt"), "text/plain");
  assertEquals(inboundAttachmentContentType(null, "ohne-endung"), null);
});

Deno.test("Betreff: Antwort, Weiterleitung oder neue Mail", () => {
  assertEquals(inboundSubjectKind("AW: Drucker"), "reply");
  assertEquals(inboundSubjectKind("RE: Drucker"), "reply");
  assertEquals(inboundSubjectKind("Antw: Drucker"), "reply");
  assertEquals(inboundSubjectKind("WG: TestAnhang"), "forward");
  assertEquals(inboundSubjectKind("Fwd: TestAnhang"), "forward");
  assertEquals(inboundSubjectKind("[EXTERN] FW: Rechnung"), "forward");
  assertEquals(inboundSubjectKind("TestAnhang"), "new");
  assertEquals(inboundSubjectKind("Wartung: Server"), "new");
  assertEquals(inboundSubjectKind(null), "new");
});

Deno.test(
  "Mail mit Anhang von unbekanntem Absender: Nachbearbeitung vergleicht den gespeicherten Text und bricht die Intakes nicht ab",
  async () => {
    const source = await Deno.readTextFile(
      new URL("./exchange-mail-processing.ts", import.meta.url),
    );
    for (const required of [
      "if (resolvedStoredBody !== committedBody) {",
      '.eq("description", committedBody)',
      '.eq("body", committedBody)',
    ]) {
      if (!source.includes(required)) {
        throw new Error(`Vergleich mit dem gespeicherten Text fehlt: ${required}`);
      }
    }
    const start = source.indexOf("if (resolvedStoredBody !== committedBody) {");
    const intake = source.indexOf("processOnboardingEmailTicketIntake(admin, {");
    if (start < 0 || intake < start) throw new Error("Reihenfolge unerwartet");
    if (/\n\s*return;\n/.test(source.slice(start, intake))) {
      throw new Error("Ein return vor den Intakes überspringt Eintritt und Phishing");
    }
  },
);

Deno.test("neue Tickets übernehmen den weitergeleiteten Teil der Mail", async () => {
  const { inboundBodyContent } = await import("./exchange-mail-processing.ts");
  const graph = {
    uniqueBody: { content: "Phishing?" },
    body: { content: "Phishing?\nVon: HR <hr@example.test>\nBitte Formular ausfüllen" },
  };
  const full = String(inboundBodyContent(graph, false));
  if (!full.includes("Bitte Formular ausfüllen")) throw new Error(full);
  if (inboundBodyContent(graph, true) !== "Phishing?")
    throw new Error("Antworten nutzen nur den neuen Teil");
  if (inboundBodyContent({ uniqueBody: { content: "nur neu" } }, false) !== "nur neu")
    throw new Error("Fallback auf uniqueBody fehlt");
});

Deno.test("findet den abgeschnittenen weitergeleiteten Teil einer Beschreibung", () => {
  const fresh = `Hallo Zusammen

Danke und Gruss
Lea

Von: BKZ Geschäftsstelle <rechnung@bkz-beispiel.ch>
Gesendet: Montag, 30. November 2026 15:02
Betreff: Neue Rechnung

Guten Tag`;
  const oldDescription = `Eingegangene E-Mail von Finanzen

Hallo Zusammen

Danke und Gruss
Lea`;
  assertEquals(
    missingForwardedPart(fresh, oldDescription),
    `Von: BKZ Geschäftsstelle <rechnung@bkz-beispiel.ch>
Gesendet: Montag, 30. November 2026 15:02
Betreff: Neue Rechnung

Guten Tag`,
  );
  // Bereits vollständig oder ohne Weiterleitung: nichts zu ergänzen.
  assertEquals(missingForwardedPart(fresh, `${oldDescription}\n\n${fresh}`), null);
  assertEquals(missingForwardedPart("Hallo\n\nGruss\nLea", oldDescription), null);
  // Kopf schon vorhanden, nur ohne die früher entfernte Adresse: nicht doppelt.
  assertEquals(
    missingForwardedPart(
      fresh,
      `${oldDescription}\n\nVon: BKZ Geschäftsstelle\nGesendet: Montag, 30. November 2026 15:02`,
    ),
    null,
  );
});
