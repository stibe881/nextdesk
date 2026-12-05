import {
  changeEntryFromPdf,
  looksLikeChangePdf,
  parseChangePdf,
} from "./change-pdf-intake.ts";
import type { PdfTextItem } from "./onboarding-pdf-intake.ts";

// Aufbau einer echten Mutationsmeldung (pdf.js, y von unten), Koordinaten
// nach dem Layout der Austrittsmeldung, erfundene Namen. «bis» und das
// Enddatum stehen in der Zeile von «Befristet».
const BASE: PdfTextItem[] = [
  { page: 1, text: "Zusammenfassung Personal Mutation", x: 43, y: 800 },
  { page: 1, text: "Ausgefüllt von:", x: 40, y: 753 },
  { page: 1, text: "Hans Muster", x: 233, y: 753 },
  { page: 1, text: "Arbeitnehmende: (Vor- Nachname)", x: 40, y: 725 },
  { page: 1, text: "Erika Muster", x: 233, y: 725 },
  { page: 1, text: "Personalnummer", x: 40, y: 695 },
  { page: 1, text: "1209", x: 233, y: 695 },
  { page: 1, text: "Ausführung per", x: 40, y: 667 },
  { page: 1, text: "01.01.2027", x: 233, y: 667 },
  {
    page: 1,
    text: "Anstellungsveränderung: befristet/unbefristet",
    x: 40,
    y: 638,
  },
  { page: 1, text: "Unbefristet", x: 40, y: 614 },
  { page: 1, text: "Nein", x: 233, y: 613 },
  { page: 1, text: "Befristet", x: 40, y: 591 },
  { page: 1, text: "Ja", x: 233, y: 589 },
  { page: 1, text: "bis", x: 302, y: 590 },
  { page: 1, text: "31.03.2027", x: 324, y: 590 },
  { page: 1, text: "Funktionswechsel", x: 40, y: 552 },
  { page: 1, text: "Funktion 1", x: 43, y: 528 },
  { page: 1, text: "Neue Funktion", x: 42, y: 505 },
  { page: 1, text: "Neues Team", x: 42, y: 475 },
  { page: 1, text: "Funktion 2", x: 43, y: 442 },
  { page: 1, text: "Neue Funktion", x: 42, y: 418 },
  { page: 1, text: "Neues Team", x: 42, y: 388 },
  { page: 1, text: "Funktion 3", x: 43, y: 353 },
  { page: 1, text: "Neue Funktion", x: 42, y: 329 },
  { page: 1, text: "Neues Team", x: 42, y: 299 },
];

Deno.test("erkennt die Mutationsmeldung", () => {
  if (!looksLikeChangePdf("Zusam menfassung Personal  Mutation"))
    throw new Error("x");
  if (looksLikeChangePdf("Zusammenfassung Eintritt")) throw new Error("y");
});

Deno.test("Befristung ohne Funktionswechsel", () => {
  const data = parseChangePdf(BASE);
  if (!data) throw new Error("kein Ergebnis");
  if (data.employeeName !== "Erika Muster") throw new Error(data.employeeName);
  if (data.employeeNumber !== "1209") throw new Error(String(data.employeeNumber));
  if (data.effectiveDate !== "2027-01-01") throw new Error(data.effectiveDate);
  if (data.filledBy !== "Hans Muster") throw new Error(String(data.filledBy));
  if (data.permanent || !data.temporary) throw new Error("Befristung");
  if (data.temporaryUntil !== "2027-03-31")
    throw new Error(String(data.temporaryUntil));
  if (data.functions.length !== 0) throw new Error("Funktionen");
  const entry = changeEntryFromPdf(data)!;
  if (entry.changeTypes.join() !== "location_workload")
    throw new Error(entry.changeTypes.join());
  if (entry.details.workload !== "befristet bis 31.03.2027")
    throw new Error(entry.details.workload);
});

Deno.test("Funktionswechsel mit Team, unbefristet", () => {
  const items = BASE.map((item) =>
    item.text === "Nein" ? { ...item, text: "Ja" } : item
  ).filter((item) => !["Ja", "bis", "31.03.2027"].includes(item.text) ||
    item.y > 600);
  items.push(
    { page: 1, text: "Fachperson Betreuung", x: 135, y: 505 },
    { page: 1, text: "Wohngruppe 2", x: 135, y: 475 },
    { page: 1, text: "Gruppenleitung", x: 135, y: 329 },
  );
  const data = parseChangePdf(items)!;
  if (!data.permanent || data.temporary) throw new Error("unbefristet");
  if (data.functions.length !== 2) throw new Error(JSON.stringify(data.functions));
  if (data.functions[1]!.function !== "Gruppenleitung")
    throw new Error("Funktion 3");
  const entry = changeEntryFromPdf(data)!;
  if (entry.changeTypes.join() !== "department,function,location_workload")
    throw new Error(entry.changeTypes.join());
  if (entry.details.newFunction !== "Fachperson Betreuung, Gruppenleitung")
    throw new Error(entry.details.newFunction);
  if (entry.details.newDepartment !== "Wohngruppe 2")
    throw new Error(entry.details.newDepartment);
  if (entry.details.workload !== "unbefristet") throw new Error("workload");
});

Deno.test("ohne Änderung keine Mutation", () => {
  const items = BASE.filter((item) =>
    !["Ja", "bis", "31.03.2027"].includes(item.text) || item.y > 600
  );
  if (changeEntryFromPdf(parseChangePdf(items)!) !== null) throw new Error("x");
});
