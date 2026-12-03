import { assertEquals } from "jsr:@std/assert@1";
import {
  isAbacusImportReport,
  parseAbacusImportReport,
  trustedReportSender,
} from "./abacus-import-report.ts";

const HTML = `<h1>Import report</h1>
<p><b>Folgende Benutzer wurden neu importiert:</b></p>
<p><b>Folgende Benutzer wurden angepasst:</b></p>
<ol><li>Primorac Jelena</li><li>Della Rossa Roman</li><li>Bisig Noah</li></ol>
<p><b>Folgende Benutzer weisen import errors auf:</b></p>
<ol><li>Birashaan Kenkatharan</li></ol>
<hr><p><i>Please do not reply to this e-mail, it has been sent to you for notification purposes only.</i></p>`;

const TEXT = `Import report

Folgende Benutzer wurden neu importiert:

Folgende Benutzer wurden angepasst:

  1.  Primorac Jelena
  2.  Della Rossa Roman
  3.  Bisig Noah

Folgende Benutzer weisen import errors auf:

  1.  Birashaan Kenkatharan

________________________________
Please do not reply to this e-mail, it has been sent to you for notification purposes only.`;

const EXPECTED = {
  imported: [],
  changed: ["Primorac Jelena", "Della Rossa Roman", "Bisig Noah"],
  errors: ["Birashaan Kenkatharan"],
};

Deno.test("parses the HTML report", () => {
  assertEquals(parseAbacusImportReport(HTML), EXPECTED);
});

Deno.test("parses the text version of the report", () => {
  assertEquals(parseAbacusImportReport(TEXT), EXPECTED);
});

Deno.test("reads new imports and decodes entities", () => {
  assertEquals(
    parseAbacusImportReport(
      "<p>Folgende Benutzer wurden neu importiert:</p><ul><li>M&uuml;ller&nbsp;Anna</li><li>Zo&#235; Keller</li></ul>",
    ).imported,
    ["Müller Anna", "Zoë Keller"],
  );
});

Deno.test("recognises the report and its sender", () => {
  assertEquals(isAbacusImportReport("Adaxes Abacus Import report"), true);
  assertEquals(isAbacusImportReport("WG: Adaxes Abacus Import Report"), true);
  assertEquals(isAbacusImportReport("Import report Freshservice"), false);
  assertEquals(
    trustedReportSender(
      "support@sonnenberg-baar.ch",
      "support@sonnenberg-baar.ch",
    ),
    true,
  );
  assertEquals(
    trustedReportSender(
      "adaxes@sonnenberg-baar.ch",
      "support@sonnenberg-baar.ch",
    ),
    true,
  );
  assertEquals(
    trustedReportSender("someone@evil.example", "support@sonnenberg-baar.ch"),
    false,
  );
});
