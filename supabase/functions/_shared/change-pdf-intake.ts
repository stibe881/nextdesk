// Liest die «Zusammenfassung Personal Mutation» der Personal-App aus dem Text
// eines PDFs.
//
// Gleiches Layout wie Eintritts- und Austrittsmeldung (Power Apps): links die
// Bezeichnungen, rechts die Werte. «Neue Funktion» und «Neues Team» kommen
// unter «Funktion 1» bis «Funktion 3» je einmal vor. Rein und ohne Netzwerk,
// damit sich die Datei ohne Edge-Umgebung testen lässt.

import {
  normalizeLabel,
  parseSwissDate,
  type PdfTextItem,
} from "./onboarding-pdf-intake.ts";

export type ChangeFunction = { function: string | null; team: string | null };

export type ChangePdfData = {
  employeeName: string;
  employeeNumber: string | null;
  /** Ausführung per (ISO, JJJJ-MM-TT). */
  effectiveDate: string;
  filledBy: string | null;
  /** «Unbefristet: Ja». */
  permanent: boolean;
  /** «Befristet: Ja», mit Enddatum (ISO), falls angegeben. */
  temporary: boolean;
  temporaryUntil: string | null;
  functions: ChangeFunction[];
};

/** Mutationsarten wie in supabase/functions/onboarding (kind «change»). */
export type ChangeType = "name" | "department" | "function" | "location_workload";

const VALUE_X = 100;
const LINE_TOLERANCE = 4;
const MAX_LABEL_DISTANCE = 14;

/** True, wenn der Text wie eine Mutationsmeldung der Personal-App aussieht. */
export function looksLikeChangePdf(text: string): boolean {
  return /zusam+enfassungpersonalmutation/.test(normalizeLabel(text));
}

type Row = { page: number; y: number; text: string };

function buildRows(selected: PdfTextItem[]): Row[] {
  const sorted = [...selected].sort(
    (a, b) => a.page - b.page || b.y - a.y || a.x - b.x,
  );
  const rows: { page: number; y: number; items: PdfTextItem[] }[] = [];
  for (const item of sorted) {
    const last = rows[rows.length - 1];
    if (
      last &&
      last.page === item.page &&
      Math.abs(last.y - item.y) <= LINE_TOLERANCE
    ) {
      last.items.push(item);
    } else {
      rows.push({ page: item.page, y: item.y, items: [item] });
    }
  }
  return rows.map((row) => ({
    page: row.page,
    y: row.y,
    text: [...row.items]
      .sort((a, b) => a.x - b.x)
      .map((item) => item.text.trim())
      .join(" ")
      .replace(/\s+/g, " ")
      .trim(),
  }));
}

/** Feldname einer Bezeichnung; «Funktion 1–3» schalten den Abschnitt um. */
function labelField(normalized: string, section: number): string | null {
  if (normalized.startsWith("ausgefulltvon")) return "filledBy";
  if (normalized.startsWith("arbeitnehm")) return "employee";
  if (normalized.startsWith("personalnummer")) return "number";
  if (normalized.startsWith("ausfuhrungper") || normalized.startsWith("gultigab"))
    return "effective";
  if (normalized.startsWith("unbefristet")) return "permanent";
  if (normalized.startsWith("befristet")) return "temporary";
  if (normalized.startsWith("neuefunktion")) return `function${section}`;
  if (normalized.startsWith("neuesteam")) return `team${section}`;
  return null;
}

const clean = (value: string | undefined): string | null => {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 200) : null;
};

const isYes = (value: string | null) => /^ja\b/i.test(value ?? "");

export function parseChangePdf(
  items: readonly PdfTextItem[],
): ChangePdfData | null {
  const allText = items.map((item) => item.text).join(" ");
  if (!looksLikeChangePdf(allText)) return null;
  const visible = items.filter((item) => item.text.trim() !== "");
  const labelRows = buildRows(visible.filter((item) => item.x < VALUE_X));
  const valueRows = buildRows(visible.filter((item) => item.x >= VALUE_X));

  const labels: { page: number; y: number; name: string }[] = [];
  let section = 1;
  for (const row of labelRows) {
    const normalized = normalizeLabel(row.text);
    const heading = /^funktion([123])$/.exec(normalized);
    if (heading) {
      section = Number(heading[1]);
      continue;
    }
    const name = labelField(normalized, section);
    if (name) labels.push({ page: row.page, y: row.y, name });
  }

  const found = new Map<string, string[]>();
  for (const value of valueRows) {
    let best: { name: string; distance: number } | null = null;
    for (const label of labels) {
      if (label.page !== value.page) continue;
      const distance = Math.abs(label.y - value.y);
      if (
        distance <= MAX_LABEL_DISTANCE &&
        (!best || distance < best.distance)
      ) {
        best = { name: label.name, distance };
      }
    }
    if (best)
      found.set(best.name, [...(found.get(best.name) ?? []), value.text]);
  }
  const get = (name: string) => clean(found.get(name)?.join(" "));

  const employeeName = get("employee");
  const effectiveDate = parseSwissDate(get("effective"));
  if (!employeeName || !effectiveDate) return null;

  // «Ja bis 31.03.2027»: Antwort und Enddatum stehen in derselben Zeile.
  const temporaryText = get("temporary");
  const untilMatch = /(\d{1,2}\.\d{1,2}\.\d{2,4})/.exec(temporaryText ?? "");
  const functions: ChangeFunction[] = [];
  for (const index of [1, 2, 3]) {
    const fn = get(`function${index}`);
    const team = get(`team${index}`);
    if (fn || team) functions.push({ function: fn, team });
  }
  return {
    employeeName,
    employeeNumber: get("number"),
    effectiveDate,
    filledBy: get("filledBy"),
    permanent: isYes(get("permanent")),
    temporary: isYes(temporaryText),
    temporaryUntil: untilMatch ? parseSwissDate(untilMatch[1]) : null,
    functions,
  };
}

const swissDate = (iso: string) => {
  const [year, month, day] = iso.split("-");
  return `${day}.${month}.${year}`;
};

const limit = (text: string) =>
  text.length > 200 ? `${text.slice(0, 197)}...` : text;

/**
 * Mutationsarten und Angaben (wie bei einer von Hand erfassten Mutation):
 * Funktionswechsel → «Funktion/Rolle» (neues Team → «Abteilung/Angebot»),
 * Wechsel befristet/unbefristet → «Standort/Pensum» mit der Befristung.
 * Ohne erkennbare Änderung `null`: dann bleibt die Mail ein Ticket.
 */
export function changeEntryFromPdf(data: ChangePdfData): {
  changeTypes: ChangeType[];
  details: Record<string, string>;
} | null {
  const changeTypes: ChangeType[] = [];
  const details: Record<string, string> = {};
  const newFunctions = data.functions
    .map((entry) => entry.function)
    .filter((value): value is string => Boolean(value));
  const newTeams = data.functions
    .map((entry) => entry.team)
    .filter((value): value is string => Boolean(value));
  if (newTeams.length > 0) {
    changeTypes.push("department");
    details.newDepartment = limit(newTeams.join(", "));
  }
  if (newFunctions.length > 0) {
    changeTypes.push("function");
    details.newFunction = limit(newFunctions.join(", "));
  }
  if (data.temporary) {
    changeTypes.push("location_workload");
    details.workload = data.temporaryUntil
      ? `befristet bis ${swissDate(data.temporaryUntil)}`
      : "befristet";
  } else if (data.permanent) {
    changeTypes.push("location_workload");
    details.workload = "unbefristet";
  }
  if (changeTypes.length === 0) return null;
  return { changeTypes, details };
}
