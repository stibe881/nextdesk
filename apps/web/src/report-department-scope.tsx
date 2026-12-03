import { useEffect, useId, useMemo, useState } from "react";
import { functionErrorMessage } from "./lib/function-error";
import { tn } from "./lib/formality";
import { supabase } from "./lib/supabase";

/**
 * Berichte werten nur die Abteilungen aus, in denen die Person ein Team hat.
 * Bei mehreren wird gefragt, ob eine davon oder alle zusammen ausgewertet
 * werden sollen (z. B. «ICT», «Infrastruktur» oder beide).
 */
export type ReportDepartment = { id: string; name: string };

/** Ausgewählter Bereich: eine Abteilung oder «all» (alle eigenen zusammen). */
export type ReportDepartmentChoice = string | "all";

export function parseReportDepartments(
  value: unknown,
): ReportDepartment[] | null {
  if (typeof value !== "object" || value === null) return null;
  const data = (value as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) return null;
  const departments = (data as { departments?: unknown }).departments;
  if (!Array.isArray(departments)) return null;
  return departments
    .filter(
      (entry): entry is ReportDepartment =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as ReportDepartment).id === "string" &&
        typeof (entry as ReportDepartment).name === "string",
    )
    .map(({ id, name }) => ({ id, name }))
    .sort((left, right) => left.name.localeCompare(right.name, "de-CH"));
}

/**
 * Abteilungen für die Anfrage: `null` heisst «alle eigenen» (das Backend
 * schränkt ohnehin darauf ein), sonst genau die gewählte.
 */
export function departmentIdsForChoice(
  departments: readonly ReportDepartment[],
  choice: ReportDepartmentChoice | null,
): string[] | null {
  if (!choice || choice === "all") return null;
  return departments.some((department) => department.id === choice)
    ? [choice]
    : null;
}

/** Beschriftung des gewählten Bereichs, z. B. «ICT und Infrastruktur». */
export function choiceLabel(
  departments: readonly ReportDepartment[],
  choice: ReportDepartmentChoice | null,
): string {
  if (choice && choice !== "all") {
    return departments.find((entry) => entry.id === choice)?.name ?? "";
  }
  const names = departments.map((entry) => entry.name);
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} und ${names[names.length - 1]}`;
}

type ScopeState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; departments: ReportDepartment[] };

export function useReportDepartments(tenantId: string) {
  const [state, setState] = useState<ScopeState>({ status: "loading" });
  const [choice, setChoice] = useState<ReportDepartmentChoice | null>(null);

  useEffect(() => {
    let active = true;
    setState({ status: "loading" });
    setChoice(null);
    void (async () => {
      try {
        if (!supabase)
          throw new Error("Die Verbindung zu Supabase ist nicht konfiguriert.");
        const { data, error } = await supabase.functions.invoke<unknown>(
          "service-reporting",
          { body: { type: "getDepartments", tenantId } },
        );
        if (error) {
          throw new Error(
            await functionErrorMessage(
              error,
              "Die Abteilungen konnten nicht geladen werden.",
            ),
          );
        }
        const departments = parseReportDepartments(data);
        if (!departments) throw new Error("Die Antwort war unvollständig.");
        if (!active) return;
        setState({ status: "ready", departments });
        // Eine einzige Abteilung braucht keine Rückfrage.
        if (departments.length === 1) setChoice("all");
      } catch (loadError) {
        if (!active) return;
        setState({
          status: "error",
          message:
            loadError instanceof Error
              ? loadError.message
              : "Die Abteilungen konnten nicht geladen werden.",
        });
      }
    })();
    return () => {
      active = false;
    };
  }, [tenantId]);

  const departments = useMemo(
    () => (state.status === "ready" ? state.departments : []),
    [state],
  );
  const departmentIds = useMemo(
    () => departmentIdsForChoice(departments, choice),
    [choice, departments],
  );
  return { state, departments, choice, setChoice, departmentIds };
}

/** Rückfrage beim Öffnen der Berichte, wenn mehrere Abteilungen möglich sind. */
export function ReportDepartmentPrompt({
  departments,
  onChoose,
}: {
  departments: readonly ReportDepartment[];
  onChoose: (choice: ReportDepartmentChoice) => void;
}) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className="service-reporting__department-prompt"
    >
      <h2 id={headingId}>Welche Abteilung auswerten?</h2>
      <p>
        {tn(
          "Du hast Zugriff auf mehrere Abteilungen. Wähle, welche der Bericht auswerten soll.",
          "Sie haben Zugriff auf mehrere Abteilungen. Wählen Sie, welche der Bericht auswerten soll.",
        )}
      </p>
      <div className="service-reporting__department-options">
        {departments.map((department) => (
          <button
            key={department.id}
            onClick={() => onChoose(department.id)}
            type="button"
          >
            {department.name}
          </button>
        ))}
        <button
          className="service-reporting__department-all"
          onClick={() => onChoose("all")}
          type="button"
        >
          {departments.length === 2 ? "Beide zusammen" : "Alle zusammen"}
          <small>{choiceLabel(departments, "all")}</small>
        </button>
      </div>
    </section>
  );
}

/** Umschalter oberhalb der Berichte (nur bei mehreren Abteilungen). */
export function ReportDepartmentSwitcher({
  departments,
  choice,
  onChoose,
}: {
  departments: readonly ReportDepartment[];
  choice: ReportDepartmentChoice;
  onChoose: (choice: ReportDepartmentChoice) => void;
}) {
  return (
    <label className="service-reporting__department-switcher">
      Abteilung
      <select onChange={(event) => onChoose(event.target.value)} value={choice}>
        {departments.map((department) => (
          <option key={department.id} value={department.id}>
            {department.name}
          </option>
        ))}
        <option value="all">
          {departments.length === 2 ? "Beide zusammen" : "Alle zusammen"} (
          {choiceLabel(departments, "all")})
        </option>
      </select>
    </label>
  );
}

export const reportDepartmentStyles = `
  .service-reporting__department-prompt { border: 1px solid var(--border); border-radius: 12px; display: grid; gap: 12px; margin-top: 16px; max-width: 640px; padding: 20px; }
  .service-reporting__department-prompt h2 { font-size: 18px; margin: 0; }
  .service-reporting__department-prompt p { color: var(--muted); margin: 0; }
  .service-reporting__department-options { display: flex; flex-wrap: wrap; gap: 8px; }
  .service-reporting__department-options button { appearance: none; background: var(--surface, transparent); border: 1px solid var(--border); border-radius: 8px; color: inherit; cursor: pointer; display: grid; font: inherit; font-weight: 700; gap: 2px; padding: 10px 14px; text-align: left; }
  .service-reporting__department-options button:hover, .service-reporting__department-options button:focus-visible { border-color: var(--report-primary); }
  .service-reporting__department-options small { color: var(--muted); font-weight: 500; }
  .service-reporting__department-switcher { align-items: center; display: flex; gap: 8px; font-size: 13px; font-weight: 700; margin: 10px 0 0; }
  .service-reporting__department-switcher select { font: inherit; font-weight: 500; padding: 4px 8px; }
  .service-reporting__department-notice { color: var(--muted); margin-top: 16px; }
`;
