import { tn } from "./lib/formality";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { OnboardingDepartmentTasks } from "./onboarding-department-tasks";
import {
  AbacusEntryBadges,
  AbacusImportPanel,
  useAbacusOverview,
} from "./onboarding-abacus";
import {
  BadgeCheck,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronDown,
  ClipboardList,
  FileText,
  MapPin,
  Plus,
  Filter,
  RefreshCw,
  Trash2,
  TriangleAlert,
  UserRound,
  Users,
  Wrench,
} from "lucide-react";
import {
  FormCard,
  FormDialog,
  FormField,
  FormGrid,
  FormNote,
  FormSummary,
} from "./form-kit";
import "./onboarding.css";
import { confirmDialog } from "./app-dialog";
import {
  CHANGE_FIELDS,
  CHANGE_TYPE_LABELS,
  CHANGE_TYPES,
  changeDetailsFor,
  changeSummary,
  missingChangeTypes,
  type ChangeDetails,
  type ChangeType,
} from "./lib/onboarding-change";
import { functionErrorMessage } from "./lib/function-error";
import { supabase } from "./lib/supabase";

type TaskStatus = "open" | "in_progress" | "blocked" | "completed";
type Person = { id: string; displayName: string };
type Template = { id: string; key: string; name: string };
type Task = {
  id: string;
  title: string;
  /** Unterpunkt einer anderen Aufgabe (z. B. «Badge-ID im Printserver eingetragen»). */
  parentTaskId?: string | null;
  /** Zusatzangabe, z. B. «Badge-ID: 044D…». */
  detail?: string | null;
  dueOn: string;
  responsibleName: string;
  departmentId?: string | null;
  departmentName?: string | null;
  status: TaskStatus;
  canUpdate: boolean;
  exception: { ticketNumber: string; reason: string } | null;
};
type Entry = {
  id: string;
  employeeName: string;
  startsOn: string;
  /** Eingang der Eintrittsmeldung (Erfassung des Eintritts). */
  createdAt?: string | null;
  organisationUnit: string | null;
  location: string | null;
  managerName: string;
  ictResponsibleName: string;
  templateId: string;
  kind?: EntryKind;
  /** Mutationsarten einer Mutation. */
  changeTypes?: ChangeType[];
  canEdit?: boolean;
  /** ICT-Verantwortung (Agent), änderbar mit «canAssign». */
  ictResponsibleUserId?: string | null;
  /** Abteilung, über die der Eintritt gemeldet wurde. */
  departmentId?: string | null;
  departmentName?: string | null;
  /** Agenten der Teams dieser Abteilung. */
  assignableAgentIds?: string[];
  canAssign?: boolean;
  /** Sichtbar als Stellvertretung für diese Person. */
  delegatedFor?: string | null;
  source?: "email" | "manual";
  sourceTicketNumber?: string | null;
  /** Die Eintrittsmeldung (PDF) ist beim Eintritt gespeichert. */
  hasDocument?: boolean;
  details?: Record<string, unknown>;
  tasks: Task[];
};
type Workspace = {
  permissions: { canRequest: boolean; canManage: boolean };
  people: Person[];
  /** Agenten, denen sich Eintritte zuweisen lassen. */
  agents?: Person[];
  /** Abteilungen mit Teams und ihren Agenten (Auswahl beim Erfassen). */
  departments?: { id: string; name: string; agentIds: string[] }[];
  templates: Template[];
  entries: Entry[];
};
const statuses: Record<TaskStatus, string> = {
  open: "Offen",
  in_progress: "In Arbeit",
  blocked: "Blockiert",
  completed: "Erledigt",
};
const emptyDraft = () => ({
  employeeName: "",
  startsOn: new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Zurich",
  }).format(new Date()),
  organisationUnit: "",
  location: "",
  managerUserId: "",
  ictResponsibleUserId: "",
  departmentId: "",
  templateId: "",
  kind: "onboarding" as EntryKind,
  changeTypes: [] as ChangeType[],
  changeDetails: {} as ChangeDetails,
});
type EntryKind = "onboarding" | "offboarding" | "change";
/** «Eintritt», «Austritt» oder «Mutation». */
export function entryKindLabel(kind: EntryKind | undefined): string {
  return kind === "offboarding"
    ? "Austritt"
    : kind === "change"
      ? "Mutation"
      : "Eintritt";
}
/** Mit Artikel, z. B. «Der Eintritt» bzw. «Die Mutation». */
function entryKindWithArticle(kind: EntryKind | undefined): string {
  return `${kind === "change" ? "Die" : "Der"} ${entryKindLabel(kind)}`;
}
function isWorkspace(value: unknown): value is Workspace {
  return Boolean(
    value &&
    typeof value === "object" &&
    Array.isArray((value as Workspace).entries) &&
    Array.isArray((value as Workspace).people) &&
    Array.isArray((value as Workspace).templates),
  );
}
function dateLabel(value: string) {
  return new Intl.DateTimeFormat("de-CH", {
    timeZone: "Europe/Zurich",
    day: "2-digit",
    month: "long",
    year: "numeric",
  }).format(new Date(`${value}T00:00:00Z`));
}
const detailText = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;
const yesNo = (value: unknown): string | null =>
  typeof value === "boolean" ? (value ? "Ja" : "Nein") : null;

/** Angaben aus der Eintrittsmeldung der Personal-App als Beschriftung/Wert. */
function entryDetailRows(
  details: Record<string, unknown> | undefined,
): { label: string; value: string }[] {
  if (!details) return [];
  const functions = Array.isArray(details.functions)
    ? (details.functions as Record<string, unknown>[])
    : [];
  const rows: { label: string; value: string | null }[] = [
    { label: "Ausgefüllt von", value: detailText(details.filledBy) },
    { label: "Berufsbezeichnung", value: detailText(details.jobTitle) },
    { label: "Vorgesetzte Person", value: detailText(details.supervisor) },
    { label: "Geschlecht", value: detailText(details.gender) },
    ...functions.map((entry, index) => ({
      label: `Funktion ${index + 1}`,
      value:
        [entry.offer, entry.team, entry.role, entry.special]
          .map(detailText)
          .filter(Boolean)
          .join(" · ") || null,
    })),
    {
      label: "Anstellung",
      value:
        details.fixedTerm === true
          ? `befristet${detailText(details.endDate) ? ` bis ${dateLabel(String(details.endDate))}` : ""}`
          : details.fixedTerm === false
            ? "unbefristet"
            : null,
    },
    { label: "Raum", value: detailText(details.room) },
    { label: "Schlüssel", value: yesNo(details.needsKey) },
    { label: "ICT-Ausstattung", value: detailText(details.ictEquipment) },
    { label: "ICT-Zugänge", value: detailText(details.ictAccess) },
    { label: "Gruppenpostfächer", value: detailText(details.groupMailboxes) },
    {
      label: "Doppelname",
      value:
        details.doubleName === true
          ? (detailText(details.aliasName) ?? "Ja")
          : null,
    },
    { label: "Bemerkung", value: detailText(details.remarks) },
  ];
  return rows.filter(
    (row): row is { label: string; value: string } => row.value !== null,
  );
}
function departmentProgress(tasks: Task[]) {
  const groups = new Map<
    string,
    { name: string; done: number; total: number }
  >();
  for (const task of tasks) {
    if (!task.departmentName) continue;
    const group = groups.get(task.departmentName) ?? {
      name: task.departmentName,
      done: 0,
      total: 0,
    };
    group.total += 1;
    if (task.status === "completed") group.done += 1;
    groups.set(task.departmentName, group);
  }
  return [...groups.values()];
}

type ReturnRequester = {
  id: string;
  displayName: string;
  email: string | null;
};
type ReturnAsset = {
  assignmentId: string;
  assetId: string;
  name: string;
  inventoryNumber: string | null;
  serialNumber: string | null;
  assignedAt: string;
  returnedAt: string | null;
  returnTask: { taskId: string; status: string; sameEntry: boolean } | null;
};
type LinkedTask = { taskId: string; status: string; sameEntry: boolean };
type ReturnLoan = {
  lineId: string;
  orderNumber: string | null;
  itemName: string;
  quantity: number;
  loanUntil: string | null;
  returned: boolean;
  returnTask: LinkedTask | null;
};
type ReturnLicense = {
  assignmentId: string;
  licenseTitle: string;
  assignedAt: string;
  released: boolean;
  revokeTask: LinkedTask | null;
};
type ReturnLocation = { id: string; name: string };
type ReturnOverview = {
  matches: ReturnRequester[];
  requesters: ReturnRequester[];
  selectedRequesterId: string | null;
  assets: ReturnAsset[];
  loans: ReturnLoan[];
  licenses: ReturnLicense[];
  locations: ReturnLocation[];
  defaultLocationId: string | null;
};
function isReturnOverview(value: unknown): value is ReturnOverview {
  return Boolean(
    value &&
    typeof value === "object" &&
    Array.isArray((value as ReturnOverview).matches) &&
    Array.isArray((value as ReturnOverview).requesters) &&
    Array.isArray((value as ReturnOverview).assets) &&
    Array.isArray((value as ReturnOverview).loans) &&
    Array.isArray((value as ReturnOverview).licenses) &&
    Array.isArray((value as ReturnOverview).locations),
  );
}
function linkedTaskLabel(
  task: LinkedTask | null,
  done: boolean,
  doneLabel: string,
  kind: string,
) {
  if (done) return doneLabel;
  if (!task) return null;
  if (!task.sameEntry) return `${kind} in anderem Austritt`;
  const labels: Record<string, string> = {
    open: `${kind} offen`,
    in_progress: `${kind} in Arbeit`,
    blocked: `${kind} blockiert`,
    completed: `${kind} erledigt`,
  };
  return labels[task.status] ?? `${kind} offen`;
}
function requesterLabel(requester: ReturnRequester) {
  return requester.email
    ? `${requester.displayName} (${requester.email})`
    : requester.displayName;
}
function returnStateLabel(asset: ReturnAsset) {
  if (asset.returnedAt) return "Zurückgegeben";
  if (!asset.returnTask) return null;
  if (!asset.returnTask.sameEntry)
    return "Rückgabe-Aufgabe in anderem Austritt";
  const labels: Record<string, string> = {
    open: "Rückgabe-Aufgabe offen",
    in_progress: "Rückgabe-Aufgabe in Arbeit",
    blocked: "Rückgabe-Aufgabe blockiert",
    completed: "Rückgabe-Aufgabe erledigt",
  };
  return labels[asset.returnTask.status] ?? "Rückgabe-Aufgabe offen";
}

/**
 * Geräte, offene Shop-Ausleihen und Lizenzen der austretenden Person. Pro
 * gewähltem Eintrag entsteht eine Aufgabe; ist sie erledigt, kommt das Gerät
 * bzw. die Ausleihe an den gewählten Lagerort zurück, die Lizenz wird
 * entzogen.
 */
function AssetReturnsPanel({
  entry,
  onCreated,
  tenantId,
}: {
  entry: Entry;
  onCreated: () => Promise<void>;
  tenantId: string;
}) {
  const [open, setOpen] = useState(false);
  const [overview, setOverview] = useState<ReturnOverview | null>(null);
  const [requesterId, setRequesterId] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [selectedLoans, setSelectedLoans] = useState<string[]>([]);
  const [selectedLicenses, setSelectedLicenses] = useState<string[]>([]);
  const [locationId, setLocationId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const taskSignature = entry.tasks
    .map((task) => `${task.id}:${task.status}`)
    .join(",");
  const load = async (nextRequesterId: string | null) => {
    if (!supabase) return;
    setBusy(true);
    setError("");
    try {
      const { data, error: loadError } = await supabase.functions.invoke(
        "onboarding",
        {
          body: {
            type: "offboardingAssets",
            tenantId,
            entryId: entry.id,
            ...(nextRequesterId ? { requesterId: nextRequesterId } : {}),
          },
        },
      );
      if (loadError) throw loadError;
      const value =
        data && typeof data === "object"
          ? (data as { data?: unknown }).data
          : null;
      if (!isReturnOverview(value)) throw new Error("invalid_asset_returns");
      setOverview(value);
      setRequesterId(value.selectedRequesterId);
      setSelected((current) =>
        current.filter((id) =>
          value.assets.some(
            (asset) => asset.assignmentId === id && !asset.returnTask,
          ),
        ),
      );
      setSelectedLoans((current) =>
        current.filter((id) =>
          value.loans.some((loan) => loan.lineId === id && !loan.returnTask),
        ),
      );
      setSelectedLicenses((current) =>
        current.filter((id) =>
          value.licenses.some(
            (license) => license.assignmentId === id && !license.revokeTask,
          ),
        ),
      );
      setLocationId((current) =>
        current && value.locations.some((location) => location.id === current)
          ? current
          : value.defaultLocationId,
      );
    } catch (loadError) {
      setError(
        await functionErrorMessage(
          loadError,
          tn(
            "Die Geräte konnten nicht geladen werden. Bitte versuche es erneut.",
            "Die Geräte konnten nicht geladen werden. Bitte versuchen Sie es erneut.",
          ),
        ),
      );
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (open) void load(requesterId);
    // Reload when the panel opens or a task of this entry changed state.
  }, [open, taskSignature]);
  const selectedCount =
    selected.length + selectedLoans.length + selectedLicenses.length;
  async function createTasks() {
    if (!supabase || !selectedCount) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { data, error: createError } = await supabase.functions.invoke(
        "onboarding",
        {
          body: {
            type: "createReturnTasks",
            tenantId,
            entryId: entry.id,
            assignmentIds: selected,
            ...(selectedLoans.length ? { loanLineIds: selectedLoans } : {}),
            ...(selectedLicenses.length
              ? { licenseAssignmentIds: selectedLicenses }
              : {}),
            ...(locationId ? { returnLocationId: locationId } : {}),
          },
        },
      );
      if (createError) throw createError;
      const created =
        data && typeof data === "object"
          ? Number(
              (data as { data?: { created?: unknown } }).data?.created ?? 0,
            )
          : 0;
      setSelected([]);
      setSelectedLoans([]);
      setSelectedLicenses([]);
      setNotice(
        created === 1
          ? "Eine Aufgabe wurde erstellt."
          : `${created} Aufgaben wurden erstellt.`,
      );
      // New tasks change the entry's task list, which reloads this panel.
      await onCreated();
      if (created === 0) await load(requesterId);
    } catch (createError) {
      setError(
        await functionErrorMessage(
          createError,
          "Die Rückgabe-Aufgaben konnten nicht erstellt werden.",
        ),
      );
    } finally {
      setBusy(false);
    }
  }
  const pickerOptions = overview
    ? overview.matches.length > 1
      ? overview.matches
      : overview.requesters
    : [];
  const showPicker = Boolean(overview && overview.matches.length !== 1);
  const selectable = (overview?.assets ?? []).filter(
    (asset) => !asset.returnTask && !asset.returnedAt,
  );
  const selectableLoans = (overview?.loans ?? []).filter(
    (loan) => !loan.returnTask && !loan.returned,
  );
  const selectableLicenses = (overview?.licenses ?? []).filter(
    (license) => !license.revokeTask && !license.released,
  );
  const selectableCount =
    selectable.length + selectableLoans.length + selectableLicenses.length;
  const toggle = (
    setter: (update: (current: string[]) => string[]) => void,
    id: string,
    checked: boolean,
  ) =>
    setter((current) =>
      checked ? [...current, id] : current.filter((entry) => entry !== id),
    );
  return (
    <details
      className="onboarding__details onboarding__returns"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Rückgaben und Lizenzen</summary>
      {error ? (
        <p
          className="onboarding__message onboarding__message--error"
          role="alert"
        >
          {error}
        </p>
      ) : null}
      {notice ? (
        <p
          className="onboarding__message onboarding__message--success"
          role="status"
        >
          {notice}
        </p>
      ) : null}
      {!overview ? (
        <p className="onboarding__hint" aria-busy={busy}>
          {busy ? "Geräte werden geladen …" : ""}
        </p>
      ) : (
        <>
          {showPicker ? (
            <div className="onboarding__returns-picker">
              <p className="onboarding__hint">
                {overview.matches.length > 1
                  ? tn(
                      `Mehrere Personen heissen «${entry.employeeName}». Bitte wähle die richtige Person aus.`,
                      `Mehrere Personen heissen «${entry.employeeName}». Bitte wählen Sie die richtige Person aus.`,
                    )
                  : tn(
                      `Zu «${entry.employeeName}» wurde keine Person mit Geräten gefunden. Bitte wähle die Person aus, deren Geräte zurückgegeben werden.`,
                      `Zu «${entry.employeeName}» wurde keine Person mit Geräten gefunden. Bitte wählen Sie die Person aus, deren Geräte zurückgegeben werden.`,
                    )}
              </p>
              <label>
                Person
                <select
                  disabled={busy}
                  value={requesterId ?? ""}
                  onChange={(event) => {
                    const next = event.target.value || null;
                    setRequesterId(next);
                    setSelected([]);
                    void load(next);
                  }}
                >
                  <option value="">Person auswählen …</option>
                  {pickerOptions.map((requester) => (
                    <option key={requester.id} value={requester.id}>
                      {requesterLabel(requester)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          ) : null}
          {overview.assets.length ? (
            <ul className="onboarding__returns-list">
              {overview.assets.map((asset) => {
                const state = returnStateLabel(asset);
                const checkable = !asset.returnTask && !asset.returnedAt;
                return (
                  <li key={asset.assignmentId}>
                    <label>
                      <input
                        checked={selected.includes(asset.assignmentId)}
                        disabled={!checkable || busy}
                        onChange={(event) =>
                          setSelected((current) =>
                            event.target.checked
                              ? [...current, asset.assignmentId]
                              : current.filter(
                                  (id) => id !== asset.assignmentId,
                                ),
                          )
                        }
                        type="checkbox"
                      />
                      <span>
                        <strong>{asset.name}</strong>
                        <small>
                          {[
                            asset.inventoryNumber
                              ? `Inventar ${asset.inventoryNumber}`
                              : null,
                            asset.serialNumber
                              ? `Seriennummer ${asset.serialNumber}`
                              : null,
                            `zugewiesen seit ${dateLabel(asset.assignedAt.slice(0, 10))}`,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </small>
                      </span>
                    </label>
                    {state ? (
                      <em
                        className={
                          asset.returnedAt ||
                          asset.returnTask?.status === "completed"
                            ? "is-done"
                            : ""
                        }
                      >
                        {state}
                      </em>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : requesterId ? (
            <p className="onboarding__hint">
              Dieser Person sind keine Geräte zugewiesen.
            </p>
          ) : null}
          {overview.loans.length ? (
            <>
              <h4 className="onboarding__returns-heading">
                Offene Shop-Ausleihen
              </h4>
              <ul className="onboarding__returns-list">
                {overview.loans.map((loan) => {
                  const state = linkedTaskLabel(
                    loan.returnTask,
                    loan.returned,
                    "Zurückgegeben",
                    "Rückgabe-Aufgabe",
                  );
                  const checkable = !loan.returnTask && !loan.returned;
                  return (
                    <li key={loan.lineId}>
                      <label>
                        <input
                          checked={selectedLoans.includes(loan.lineId)}
                          disabled={!checkable || busy}
                          onChange={(event) =>
                            toggle(
                              setSelectedLoans,
                              loan.lineId,
                              event.target.checked,
                            )
                          }
                          type="checkbox"
                        />
                        <span>
                          <strong>
                            {loan.quantity > 1 ? `${loan.quantity} × ` : ""}
                            {loan.itemName}
                          </strong>
                          <small>
                            {[
                              loan.orderNumber
                                ? `Bestellung ${loan.orderNumber}`
                                : null,
                              loan.loanUntil
                                ? `Rückgabe bis ${dateLabel(loan.loanUntil)}`
                                : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </small>
                        </span>
                      </label>
                      {state ? (
                        <em
                          className={
                            loan.returned ||
                            loan.returnTask?.status === "completed"
                              ? "is-done"
                              : ""
                          }
                        >
                          {state}
                        </em>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </>
          ) : null}
          {overview.licenses.length ? (
            <>
              <h4 className="onboarding__returns-heading">Lizenzen</h4>
              <ul className="onboarding__returns-list">
                {overview.licenses.map((license) => {
                  const state = linkedTaskLabel(
                    license.revokeTask,
                    license.released,
                    "Entzogen",
                    "Entzug",
                  );
                  const checkable = !license.revokeTask && !license.released;
                  return (
                    <li key={license.assignmentId}>
                      <label>
                        <input
                          checked={selectedLicenses.includes(
                            license.assignmentId,
                          )}
                          disabled={!checkable || busy}
                          onChange={(event) =>
                            toggle(
                              setSelectedLicenses,
                              license.assignmentId,
                              event.target.checked,
                            )
                          }
                          type="checkbox"
                        />
                        <span>
                          <strong>{license.licenseTitle}</strong>
                          <small>
                            zugewiesen seit{" "}
                            {dateLabel(license.assignedAt.slice(0, 10))}
                          </small>
                        </span>
                      </label>
                      {state ? (
                        <em
                          className={
                            license.released ||
                            license.revokeTask?.status === "completed"
                              ? "is-done"
                              : ""
                          }
                        >
                          {state}
                        </em>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </>
          ) : null}
          {selectableCount && overview.locations.length ? (
            <div className="onboarding__returns-picker">
              <label>
                Rücknahme an Lagerort
                <select
                  disabled={busy}
                  onChange={(event) =>
                    setLocationId(event.target.value || null)
                  }
                  value={locationId ?? ""}
                >
                  <option value="">Standard-Lagerort bzw. Herkunftsort</option>
                  {overview.locations.map((location) => (
                    <option key={location.id} value={location.id}>
                      {location.name}
                      {location.id === overview.defaultLocationId
                        ? " (Standard)"
                        : ""}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          ) : null}
          {selectableCount ? (
            <div className="onboarding__actions">
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() => {
                  const all = selectedCount === selectableCount;
                  setSelected(
                    all ? [] : selectable.map((asset) => asset.assignmentId),
                  );
                  setSelectedLoans(
                    all ? [] : selectableLoans.map((loan) => loan.lineId),
                  );
                  setSelectedLicenses(
                    all
                      ? []
                      : selectableLicenses.map(
                          (license) => license.assignmentId,
                        ),
                  );
                }}
                type="button"
              >
                {selectedCount === selectableCount
                  ? "Auswahl aufheben"
                  : "Alle auswählen"}
              </button>
              <button
                className="primary-button"
                disabled={busy || !selectedCount}
                onClick={() => void createTasks()}
                type="button"
              >
                {busy ? "Wird erstellt …" : "Aufgaben erstellen"}
              </button>
            </div>
          ) : null}
          <p className="onboarding__hint">
            Die Aufgaben sind am Austrittsdatum fällig und gehen an die
            ICT-Verantwortung. Sobald eine Rückgabe erledigt ist, gilt das Gerät
            bzw. die Ausleihe als zurückgegeben und wird an den gewählten
            Lagerort gebucht; erledigte Lizenz-Aufgaben geben die Lizenz frei.
          </p>
        </>
      )}
    </details>
  );
}

/** Tage von heute (Zürich) bis zu einem Datum (YYYY-MM-DD); negativ = vorbei. */
function daysUntil(value: string, today: Date = new Date()): number {
  const local = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Zurich",
  }).format(today);
  return Math.round(
    (Date.parse(`${value}T00:00:00Z`) - Date.parse(`${local}T00:00:00Z`)) /
      86_400_000,
  );
}

/** «heute», «morgen», «in 12 Tagen», «vor 3 Tagen». */
export function relativeDays(days: number): string {
  if (days === 0) return "heute";
  if (days === 1) return "morgen";
  if (days === -1) return "gestern";
  return days > 0 ? `in ${days} Tagen` : `vor ${-days} Tagen`;
}

function shortDate(value: string) {
  return new Intl.DateTimeFormat("de-CH", {
    timeZone: "Europe/Zurich",
    day: "numeric",
    month: "short",
  }).format(new Date(`${value}T00:00:00Z`));
}

function initials(name: string) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}

type TaskGroup = { key: string; title: string; tasks: Task[] };

/** Unterpunkte pro Aufgabe (nur, wenn die übergeordnete Aufgabe vorhanden ist). */
export function subtasksByParent(tasks: Task[]): Map<string, Task[]> {
  const ids = new Set(tasks.map((task) => task.id));
  const children = new Map<string, Task[]>();
  for (const task of tasks) {
    if (task.parentTaskId && ids.has(task.parentTaskId)) {
      children.set(task.parentTaskId, [
        ...(children.get(task.parentTaskId) ?? []),
        task,
      ]);
    }
  }
  return children;
}

/**
 * Offene Aufgaben nach Fälligkeit gruppiert, erledigte am Schluss.
 * Unterpunkte stehen nicht selbst in den Gruppen, sondern unter ihrer
 * Aufgabe; eine erledigte Aufgabe mit offenem Unterpunkt gilt als offen
 * (Fälligkeit des Unterpunkts).
 */
export function groupTasks(
  tasks: Task[],
  today: Date = new Date(),
): TaskGroup[] {
  const children = subtasksByParent(tasks);
  const effective = (task: Task) => {
    const family = [task, ...(children.get(task.id) ?? [])];
    const open = family.filter((member) => member.status !== "completed");
    return {
      done: open.length === 0,
      dueOn: open.length
        ? open.map((member) => member.dueOn).sort()[0]!
        : task.dueOn,
    };
  };
  const ids = new Set(tasks.map((task) => task.id));
  const topLevel = tasks.filter(
    (task) => !task.parentTaskId || !ids.has(task.parentTaskId),
  );
  const byDue = [...topLevel].sort(
    (a, b) =>
      effective(a).dueOn.localeCompare(effective(b).dueOn) ||
      a.title.localeCompare(b.title),
  );
  const open = byDue.filter((task) => !effective(task).done);
  const days = (task: Task) => daysUntil(effective(task).dueOn, today);
  const groups: TaskGroup[] = [
    {
      key: "overdue",
      title: "Überfällig",
      tasks: open.filter((task) => days(task) < 0),
    },
    {
      key: "soon",
      title: "Nächste 7 Tage",
      tasks: open.filter((task) => days(task) >= 0 && days(task) <= 7),
    },
    {
      key: "later",
      title: "Später",
      tasks: open.filter((task) => days(task) > 7),
    },
    {
      key: "done",
      title: "Erledigt",
      tasks: byDue.filter((task) => effective(task).done),
    },
  ];
  return groups.filter((group) => group.tasks.length > 0);
}

function progress(tasks: Task[]) {
  const done = tasks.filter((task) => task.status === "completed").length;
  return {
    done,
    total: tasks.length,
    percent: tasks.length ? Math.round((done / tasks.length) * 100) : 0,
  };
}

export type EntryFilter = "open" | "done" | "all";

/**
 * Auswahl «ICT-Verantwortung»: die Agenten der Teams der Abteilung; eine
 * bisherige Person ausserhalb davon bleibt sichtbar. «Nicht zugewiesen»
 * steht immer davor (leere ID).
 */
export function assignOptions(
  agents: readonly { id: string; displayName: string }[],
  allowedIds: readonly string[] | undefined,
  currentId: string | null | undefined,
  currentName: string,
): { id: string; displayName: string }[] {
  const allowed = allowedIds ? new Set(allowedIds) : null;
  const options = agents.filter((agent) => !allowed || allowed.has(agent.id));
  const current =
    currentId && !options.some((agent) => agent.id === currentId)
      ? [{ id: currentId, displayName: currentName }]
      : [];
  return [{ id: "", displayName: "Nicht zugewiesen" }, ...current, ...options];
}

/** Art des Vorgangs für den Filter «Alle / Eintritte / Austritte / Mutationen». */
export type EntryKindFilter = "all" | "onboarding" | "offboarding" | "change";

/** Datumsbereiche (JJJJ-MM-TT, leer = offen) für Eintrittsdatum und Meldung. */
export type EntryDateFilter = {
  startsFrom: string;
  startsTo: string;
  reportedFrom: string;
  reportedTo: string;
};
export const emptyEntryDateFilter: EntryDateFilter = {
  startsFrom: "",
  startsTo: "",
  reportedFrom: "",
  reportedTo: "",
};
export function activeEntryDateFilters(dates: EntryDateFilter): number {
  return (
    (dates.startsFrom || dates.startsTo ? 1 : 0) +
    (dates.reportedFrom || dates.reportedTo ? 1 : 0)
  );
}
const zurichDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Zurich",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
/** Kalendertag (Zürich) eines Zeitpunkts als JJJJ-MM-TT. */
function dayOf(value: string | null | undefined): string | null {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : zurichDay.format(date);
}
function inRange(day: string | null, from: string, to: string): boolean {
  if (!from && !to) return true;
  if (!day) return false;
  return (!from || day >= from) && (!to || day <= to);
}

/** Ein Eintritt ist erledigt, wenn alle seine Aufgaben erledigt sind. */
export function entryDone(tasks: readonly { status: string }[]): boolean {
  return tasks.length > 0 && tasks.every((task) => task.status === "completed");
}

/**
 * Filter «Offen / Erledigt / Alle» und Suche über Name, Abteilung, Ort,
 * Führung, ICT-Verantwortung und Ticketnummer der Eintrittsmeldung.
 */
export function filterEntries<
  T extends {
    employeeName: string;
    organisationUnit: string | null;
    location: string | null;
    managerName: string;
    ictResponsibleName: string;
    sourceTicketNumber?: string | null;
    startsOn?: string;
    createdAt?: string | null;
    kind?: string;
    tasks: readonly { status: string }[];
  },
>(
  entries: readonly T[],
  filter: EntryFilter,
  query: string,
  dates: EntryDateFilter = emptyEntryDateFilter,
  kind: EntryKindFilter = "all",
): T[] {
  const words = query.toLocaleLowerCase("de-CH").split(/\s+/).filter(Boolean);
  return entries.filter((entry) => {
    const done = entryDone(entry.tasks);
    if (kind !== "all" && (entry.kind ?? "onboarding") !== kind) return false;
    if (filter === "open" && done) return false;
    if (filter === "done" && !done) return false;
    if (!inRange(dayOf(entry.startsOn), dates.startsFrom, dates.startsTo))
      return false;
    if (!inRange(dayOf(entry.createdAt), dates.reportedFrom, dates.reportedTo))
      return false;
    if (!words.length) return true;
    const text = [
      entry.employeeName,
      entry.organisationUnit,
      entry.location,
      entry.managerName,
      entry.ictResponsibleName,
      entry.sourceTicketNumber,
    ]
      .filter(Boolean)
      .join(" ")
      .toLocaleLowerCase("de-CH");
    return words.every((word) => text.includes(word));
  });
}

export function Onboarding({
  focusEntryId,
  tenantId,
}: {
  focusEntryId?: string | undefined;
  tenantId: string;
}) {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [editor, setEditor] = useState(false);
  const [departmentConfig, setDepartmentConfig] = useState(false);
  const [notice, setNotice] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [draft, setDraft] = useState(emptyDraft);
  const [exceptionTarget, setExceptionTarget] = useState<{
    entryId: string;
    taskId: string;
    taskTitle: string;
  } | null>(null);
  const [ticketNumber, setTicketNumber] = useState("");
  const [exceptionReason, setExceptionReason] = useState("");
  // Aus der globalen Suche geöffnet: alle zeigen, damit der Eintritt sichtbar ist.
  const [entryFilter, setEntryFilter] = useState<EntryFilter>(
    focusEntryId ? "all" : "open",
  );
  const [entryQuery, setEntryQuery] = useState("");
  const [entryKind, setEntryKind] = useState<EntryKindFilter>("all");
  const [entryDates, setEntryDates] =
    useState<EntryDateFilter>(emptyEntryDateFilter);
  const [dateFilterOpen, setDateFilterOpen] = useState(false);
  // Alle Ein- und Austritte sind eingeklappt; nur der aus der Suche geöffnete
  // ist aufgeklappt.
  const [expandedEntryIds, setExpandedEntryIds] = useState<Set<string>>(
    () => new Set(focusEntryId ? [focusEntryId] : []),
  );
  const toggleEntry = (entryId: string) =>
    setExpandedEntryIds((current) => {
      const next = new Set(current);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  // Öffnet die Eintrittsmeldung (PDF) über eine kurz gültige Adresse. Das
  // Fenster wird sofort geöffnet, damit der Browser es nicht blockiert.
  const openDocument = async (entryId: string) => {
    if (!supabase) return;
    const target = window.open("", "_blank");
    try {
      const { data, error } = await supabase.functions.invoke("onboarding", {
        body: { type: "documentUrl", tenantId, entryId },
      });
      if (error) throw error;
      const url =
        data && typeof data === "object" && "data" in data
          ? (data as { data?: { url?: unknown } }).data?.url
          : null;
      if (typeof url !== "string") throw new Error("document_unavailable");
      if (target) {
        target.opener = null;
        target.location.href = url;
      } else {
        window.location.assign(url);
      }
    } catch (nextError) {
      target?.close();
      setErrorMessage(
        await functionErrorMessage(
          nextError,
          "Die Eintrittsmeldung konnte nicht geöffnet werden.",
        ),
      );
    }
  };
  const load = async (preserve = false) => {
    if (!supabase) return;
    setLoading(true);
    if (!preserve) setErrorMessage("");
    try {
      const { data, error } = await supabase.functions.invoke("onboarding", {
        body: {
          type: "listWorkspace",
          tenantId,
          ...(focusEntryId ? { focusEntryId } : {}),
        },
      });
      if (error) throw error;
      const value =
        data && typeof data === "object"
          ? (data as { data?: unknown }).data
          : null;
      if (!isWorkspace(value)) throw new Error("invalid_onboarding_workspace");
      setWorkspace(value);
    } catch (error) {
      setErrorMessage(
        await functionErrorMessage(
          error,
          tn(
            "Die Eintritte konnten nicht geladen werden. Bitte versuche es erneut.",
            "Die Eintritte konnten nicht geladen werden. Bitte versuchen Sie es erneut.",
          ),
        ),
      );
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void load();
  }, [focusEntryId, tenantId]);
  // Abacus-Import (Adaxes-Report): ohne Berechtigung bleibt die Übersicht leer.
  const abacus = useAbacusOverview(tenantId, workspace);
  const abacusBadges = useMemo(
    () =>
      new Map(
        (abacus.overview?.badges ?? []).map((badge) => [badge.entryId, badge]),
      ),
    [abacus.overview],
  );
  const abacusUpcoming = useMemo(
    () => new Set(abacus.overview?.upcomingWithoutImport ?? []),
    [abacus.overview],
  );
  const openEntryFromAbacus = (entryId: string) => {
    setEntryFilter("all");
    setEntryQuery("");
    setEntryKind("all");
    setEntryDates(emptyEntryDateFilter);
    setExpandedEntryIds((current) => new Set([...current, entryId]));
    window.requestAnimationFrame(() =>
      document
        .getElementById(`onboarding-entry-${entryId}`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" }),
    );
  };
  useEffect(() => {
    if (
      !focusEntryId ||
      !workspace?.entries.some((entry) => entry.id === focusEntryId)
    ) {
      return;
    }
    setExpandedEntryIds((current) =>
      current.has(focusEntryId) ? current : new Set([...current, focusEntryId]),
    );
    const frame = window.requestAnimationFrame(() => {
      document
        .getElementById(`onboarding-entry-${focusEntryId}`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusEntryId, workspace?.entries]);
  useEffect(() => {
    if (!workspace) return;
    setDraft((current) => ({
      ...current,
      templateId: current.templateId || workspace.templates[0]?.id || "",
    }));
  }, [workspace]);
  const counts = useMemo(() => {
    const entries = workspace?.entries ?? [];
    const tasks = entries.flatMap((entry) => entry.tasks);
    return {
      entries: entries.length,
      due: tasks.filter(
        (task) =>
          task.status !== "completed" &&
          task.dueOn <=
            new Intl.DateTimeFormat("en-CA", {
              timeZone: "Europe/Zurich",
            }).format(new Date()),
      ).length,
      completed: tasks.filter((task) => task.status === "completed").length,
    };
  }, [workspace]);
  async function createEntry(event: FormEvent) {
    event.preventDefault();
    if (!supabase) return;
    const isChange = draft.kind === "change";
    if (isChange) {
      if (!draft.changeTypes.length) {
        setErrorMessage(
          tn(
            "Bitte wähle mindestens eine Mutationsart.",
            "Bitte wählen Sie mindestens eine Mutationsart.",
          ),
        );
        return;
      }
      const missing = missingChangeTypes(
        draft.changeTypes,
        draft.changeDetails,
      );
      if (missing.length) {
        setErrorMessage(
          `Bitte die neue Angabe ergänzen: ${missing
            .map((type) => CHANGE_TYPE_LABELS[type])
            .join(", ")}.`,
        );
        return;
      }
    }
    if (
      !draft.employeeName.trim() ||
      !draft.startsOn ||
      !draft.managerUserId ||
      !draft.departmentId ||
      (!isChange && !draft.templateId)
    ) {
      setErrorMessage(
        tn(
          "Bitte fülle Name, Datum, Führungsperson, Abteilung und Vorlage aus.",
          "Bitte füllen Sie Name, Datum, Führungsperson, Abteilung und Vorlage aus.",
        ),
      );
      return;
    }
    setPending(true);
    setErrorMessage("");
    try {
      const { error } = await supabase.functions.invoke("onboarding", {
        body: {
          type: "createEntry",
          tenantId,
          employeeName: draft.employeeName,
          startsOn: draft.startsOn,
          organisationUnit: draft.organisationUnit.trim() || null,
          location: draft.location.trim() || null,
          managerUserId: draft.managerUserId,
          ictResponsibleUserId: draft.ictResponsibleUserId || null,
          departmentId: draft.departmentId || null,
          kind: draft.kind,
          ...(isChange
            ? {
                changeTypes: draft.changeTypes,
                changeDetails: changeDetailsFor(
                  draft.changeTypes,
                  draft.changeDetails,
                ),
              }
            : { templateId: draft.templateId }),
        },
      });
      if (error) throw error;
      setDraft(emptyDraft());
      setEditor(false);
      setNotice(
        draft.kind === "offboarding"
          ? "Der Austritt wurde geplant. Die Aufgaben sind relativ zum Austrittsdatum terminiert."
          : draft.kind === "change"
            ? "Die Mutation wurde geplant. Die Aufgaben sind relativ zum Stichtag terminiert."
            : "Der Eintritt wurde geplant. Die Aufgaben sind relativ zum Eintrittsdatum terminiert.",
      );
      await load(true);
    } catch (error) {
      setErrorMessage(
        await functionErrorMessage(
          error,
          tn(
            "Der Eintritt konnte nicht erstellt werden. Bitte versuche es erneut.",
            "Der Eintritt konnte nicht erstellt werden. Bitte versuchen Sie es erneut.",
          ),
        ),
      );
    } finally {
      setPending(false);
    }
  }
  async function deleteEntry(entryId: string, name: string, kind: EntryKind) {
    if (!supabase) return;
    const label = entryKindLabel(kind);
    const withArticle = entryKindWithArticle(kind);
    if (
      !(await confirmDialog(
        `${label} von «${name}» endgültig löschen? Alle Aufgaben, Ausnahmetickets und die gespeicherte Meldung werden ebenfalls entfernt.`,
        { confirmLabel: "Löschen", tone: "danger" },
      ))
    ) {
      return;
    }
    setPending(true);
    setErrorMessage("");
    setNotice("");
    try {
      const { error } = await supabase.functions.invoke("onboarding", {
        body: { type: "deleteEntry", tenantId, entryId },
      });
      if (error) throw error;
      setNotice(`${withArticle} von «${name}» wurde gelöscht.`);
      await load(true);
    } catch (error) {
      setErrorMessage(
        await functionErrorMessage(
          error,
          `${withArticle} konnte nicht gelöscht werden.`,
        ),
      );
    } finally {
      setPending(false);
    }
  }
  async function assignEntry(entry: Entry, value: string) {
    const userId = value || null;
    if (!supabase || userId === (entry.ictResponsibleUserId ?? null)) return;
    const label = entryKindWithArticle(entry.kind);
    setPending(true);
    setErrorMessage("");
    setNotice("");
    try {
      const { data, error } = await supabase.functions.invoke("onboarding", {
        body: { type: "assignEntry", tenantId, entryId: entry.id, userId },
      });
      if (error) throw error;
      const result =
        data && typeof data === "object" && "data" in data
          ? ((data as { data: Record<string, unknown> }).data ?? {})
          : {};
      const assignedName =
        typeof result.assignedName === "string" ? result.assignedName : null;
      const requestedName =
        typeof result.requestedName === "string" ? result.requestedName : null;
      setNotice(
        userId === null
          ? `${label} von «${entry.employeeName}» ist nicht mehr zugewiesen.`
          : result.redirected === true && assignedName
            ? `${requestedName ?? "Die gewählte Person"} ist abwesend. ${label} von «${entry.employeeName}» ging an die Stellvertretung ${assignedName}.`
            : `${label} von «${entry.employeeName}» ist jetzt ${assignedName ?? "der gewählten Person"} zugewiesen.`,
      );
      await load(true);
    } catch (error) {
      setErrorMessage(
        await functionErrorMessage(
          error,
          `${label} konnte nicht zugewiesen werden.`,
        ),
      );
    } finally {
      setPending(false);
    }
  }
  async function changeTask(taskId: string, status: TaskStatus) {
    if (!supabase) return;
    setPending(true);
    setErrorMessage("");
    try {
      const { error } = await supabase.functions.invoke("onboarding", {
        body: { type: "updateTaskStatus", tenantId, taskId, status },
      });
      if (error) throw error;
      await load(true);
    } catch (error) {
      setErrorMessage(
        await functionErrorMessage(
          error,
          "Der Aufgabenstatus konnte nicht aktualisiert werden.",
        ),
      );
    } finally {
      setPending(false);
    }
  }
  async function linkException(event: FormEvent) {
    event.preventDefault();
    if (!supabase || !exceptionTarget) return;
    setPending(true);
    setErrorMessage("");
    try {
      const { error } = await supabase.functions.invoke("onboarding", {
        body: {
          type: "linkExceptionTicket",
          tenantId,
          entryId: exceptionTarget.entryId,
          taskId: exceptionTarget.taskId,
          ticketNumber,
          reason: exceptionReason,
        },
      });
      if (error) throw error;
      setNotice(
        "Das Ausnahmeticket wurde mit der Onboarding-Aufgabe verknüpft.",
      );
      setExceptionTarget(null);
      setTicketNumber("");
      setExceptionReason("");
      await load(true);
    } catch (error) {
      setErrorMessage(
        await functionErrorMessage(
          error,
          "Das Ausnahmeticket konnte nicht verknüpft werden.",
        ),
      );
    } finally {
      setPending(false);
    }
  }
  if (loading && !workspace)
    return (
      <section className="onboarding panel" aria-busy="true">
        <p className="empty-state">Eintritte werden geladen …</p>
      </section>
    );
  const allEntries = workspace?.entries ?? [];
  const entries = filterEntries(
    allEntries,
    entryFilter,
    entryQuery,
    entryDates,
    entryKind,
  );
  // Die Zahlen bei «Offen / Erledigt / Alle» berücksichtigen Datums- und Artfilter.
  const datedEntries = filterEntries(
    allEntries,
    "all",
    "",
    entryDates,
    entryKind,
  );
  const entryCounts = {
    open: datedEntries.filter((entry) => !entryDone(entry.tasks)).length,
    done: datedEntries.filter((entry) => entryDone(entry.tasks)).length,
    all: datedEntries.length,
  };
  const activeDateFilters = activeEntryDateFilters(entryDates);
  const canRequest = workspace?.permissions.canRequest ?? false;
  return (
    <section className="onboarding" aria-labelledby="onboarding-heading">
      <header className="onboarding__hero panel">
        <div>
          <p className="eyebrow">Planung statt Ticket</p>
          <h2 id="onboarding-heading">Ein-/Austritte</h2>
          <p>
            Ein- und Austritte werden mit klaren Verantwortlichkeiten
            vorbereitet. Die beteiligten Abteilungen erhalten ihre Teilaufgaben
            automatisch. Tickets entstehen nur bewusst bei Ausnahmen oder
            Verzögerungen.
          </p>
        </div>
        <div className="onboarding__actions">
          {canRequest ? (
            <button
              className="primary-button"
              onClick={() => {
                // Nur eine Abteilung mit Teams: gleich vorwählen.
                const departments = workspace?.departments ?? [];
                setDraft((current) =>
                  current.departmentId || departments.length !== 1
                    ? current
                    : { ...current, departmentId: departments[0]!.id },
                );
                setEditor(true);
              }}
              type="button"
            >
              <Plus size={17} /> Eintritt, Austritt oder Mutation planen
            </button>
          ) : null}
          {workspace?.permissions.canManage ? (
            <button
              className="secondary-button"
              onClick={() => setDepartmentConfig((current) => !current)}
              type="button"
            >
              Abteilungsaufgaben
            </button>
          ) : null}
        </div>
      </header>
      {departmentConfig && workspace?.permissions.canManage ? (
        <OnboardingDepartmentTasks tenantId={tenantId} />
      ) : null}
      <div className="onboarding__metrics">
        <article>
          <UserRound size={18} />
          <span>Geplante Eintritte</span>
          <strong>{counts.entries}</strong>
        </article>
        <article>
          <CalendarDays size={18} />
          <span>Offene Fälligkeiten</span>
          <strong>{counts.due}</strong>
        </article>
        <article>
          <CheckCircle2 size={18} />
          <span>Erledigte Aufgaben</span>
          <strong>{counts.completed}</strong>
        </article>
      </div>
      {abacus.overview && workspace ? (
        <AbacusImportPanel
          entries={workspace.entries.map((entry) => ({
            id: entry.id,
            employeeName: entry.employeeName,
            kind: entry.kind ?? "onboarding",
            kindLabel: entryKindLabel(entry.kind),
          }))}
          onOpenEntry={openEntryFromAbacus}
          onPlanEntry={(name, kind) => {
            setDraft({ ...emptyDraft(), employeeName: name, kind });
            setEditor(true);
          }}
          onReload={abacus.reload}
          overview={abacus.overview}
          tenantId={tenantId}
        />
      ) : null}
      {errorMessage ? (
        <p
          className="onboarding__message onboarding__message--error"
          role="alert"
        >
          {errorMessage}
        </p>
      ) : null}
      {notice ? (
        <p
          className="onboarding__message onboarding__message--success"
          role="status"
        >
          {notice}
        </p>
      ) : null}
      {editor && canRequest ? (
        <FormDialog
          eyebrow={draft.kind === "change" ? "Neue Mutation" : "Neuer Eintritt"}
          error={errorMessage}
          onClose={() => setEditor(false)}
          onSubmit={createEntry}
          side={
            <FormSummary
              eyebrow={entryKindLabel(draft.kind)}
              rows={[
                [
                  draft.kind === "offboarding"
                    ? "Austrittsdatum"
                    : draft.kind === "change"
                      ? "Gültig ab"
                      : "Datum",
                  draft.startsOn,
                ],
                ["Abteilung", draft.organisationUnit],
                ["Standort", draft.location],
                draft.kind === "change"
                  ? [
                      "Art",
                      draft.changeTypes
                        .map((type) => CHANGE_TYPE_LABELS[type])
                        .join(", "),
                    ]
                  : [
                      "Vorlage",
                      workspace?.templates.find(
                        (template) => template.id === draft.templateId,
                      )?.name ?? "",
                    ],
              ]}
              title={draft.employeeName}
            />
          }
          submitLabel={
            draft.kind === "change"
              ? "Mutation planen"
              : draft.kind === "offboarding"
                ? "Austritt planen"
                : "Eintritt planen"
          }
          submitting={pending}
          title={
            draft.kind === "change" ? "Mutation planen" : "Onboarding planen"
          }
        >
          <FormCard title="Person">
            <FormGrid cols={3}>
              <FormField label="Art" required>
                <select
                  value={draft.kind}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      kind:
                        event.target.value === "offboarding" ||
                        event.target.value === "change"
                          ? event.target.value
                          : "onboarding",
                    })
                  }
                >
                  <option value="onboarding">Eintritt</option>
                  <option value="offboarding">Austritt</option>
                  <option value="change">Mutation</option>
                </select>
              </FormField>
              <FormField label="Name" required>
                <input
                  required
                  minLength={2}
                  maxLength={160}
                  value={draft.employeeName}
                  onChange={(event) =>
                    setDraft({ ...draft, employeeName: event.target.value })
                  }
                  placeholder={
                    draft.kind === "change"
                      ? "Bisheriger Name"
                      : "Vor- und Nachname"
                  }
                />
              </FormField>
              <FormField
                label={
                  draft.kind === "offboarding"
                    ? "Austrittsdatum"
                    : draft.kind === "change"
                      ? "Gültig ab"
                      : "Eintrittsdatum"
                }
                required
              >
                <input
                  required
                  type="date"
                  value={draft.startsOn}
                  onChange={(event) =>
                    setDraft({ ...draft, startsOn: event.target.value })
                  }
                />
              </FormField>
            </FormGrid>
          </FormCard>
          {draft.kind === "change" ? (
            <FormCard title="Mutation">
              <div
                aria-label="Mutationsarten"
                className="onboarding__change-types"
                role="group"
              >
                {CHANGE_TYPES.map((type) => {
                  const checked = draft.changeTypes.includes(type);
                  return (
                    <label
                      className={`onboarding__change-type${checked ? " is-checked" : ""}`}
                      key={type}
                    >
                      <input
                        checked={checked}
                        onChange={() =>
                          setDraft({
                            ...draft,
                            changeTypes: checked
                              ? draft.changeTypes.filter(
                                  (candidate) => candidate !== type,
                                )
                              : CHANGE_TYPES.filter(
                                  (candidate) =>
                                    candidate === type ||
                                    draft.changeTypes.includes(candidate),
                                ),
                          })
                        }
                        type="checkbox"
                      />
                      {CHANGE_TYPE_LABELS[type]}
                    </label>
                  );
                })}
              </div>
              {draft.changeTypes.map((type) => (
                <div className="onboarding__change-fields" key={type}>
                  <h5>{CHANGE_TYPE_LABELS[type]}</h5>
                  <FormGrid cols={CHANGE_FIELDS[type].length > 1 ? 2 : 1}>
                    {CHANGE_FIELDS[type].map((field) => (
                      <FormField key={field.key} label={field.label}>
                        <input
                          maxLength={200}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              changeDetails: {
                                ...draft.changeDetails,
                                [field.key]: event.target.value,
                              },
                            })
                          }
                          placeholder={field.placeholder}
                          value={draft.changeDetails[field.key] ?? ""}
                        />
                      </FormField>
                    ))}
                  </FormGrid>
                </div>
              ))}
              <FormField label="Bemerkung">
                <textarea
                  maxLength={1000}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      changeDetails: {
                        ...draft.changeDetails,
                        note: event.target.value,
                      },
                    })
                  }
                  rows={2}
                  value={draft.changeDetails.note ?? ""}
                />
              </FormField>
            </FormCard>
          ) : null}
          <FormCard
            title={draft.kind === "change" ? "Aktueller Einsatz" : "Einsatz"}
          >
            <FormGrid cols={2}>
              <FormField label="Abteilung / Angebot" required>
                <input
                  required
                  minLength={2}
                  maxLength={160}
                  value={draft.organisationUnit}
                  onChange={(event) =>
                    setDraft({ ...draft, organisationUnit: event.target.value })
                  }
                  placeholder="z. B. Schule oder ICT"
                />
              </FormField>
              <FormField label="Standort" required>
                <input
                  required
                  minLength={2}
                  maxLength={160}
                  value={draft.location}
                  onChange={(event) =>
                    setDraft({ ...draft, location: event.target.value })
                  }
                  placeholder="Standort"
                />
              </FormField>
            </FormGrid>
          </FormCard>
          <FormCard title="Verantwortung">
            <FormGrid cols={2}>
              <FormField label="Führungsperson" required>
                <select
                  required
                  value={draft.managerUserId}
                  onChange={(event) =>
                    setDraft({ ...draft, managerUserId: event.target.value })
                  }
                >
                  <option value="">Person auswählen …</option>
                  {workspace?.people.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.displayName}
                    </option>
                  ))}
                </select>
              </FormField>
              <FormField label="Zuständige Abteilung" required>
                <select
                  required
                  value={draft.departmentId}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      departmentId: event.target.value,
                      ictResponsibleUserId: "",
                    })
                  }
                >
                  <option value="">Abteilung auswählen …</option>
                  {workspace?.departments?.map((department) => (
                    <option key={department.id} value={department.id}>
                      {department.name}
                    </option>
                  ))}
                </select>
              </FormField>
              <FormField label="ICT-Verantwortung">
                <select
                  disabled={!draft.departmentId}
                  value={draft.ictResponsibleUserId}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      ictResponsibleUserId: event.target.value,
                    })
                  }
                >
                  {assignOptions(
                    workspace?.agents ?? [],
                    workspace?.departments?.find(
                      (department) => department.id === draft.departmentId,
                    )?.agentIds ?? [],
                    null,
                    "",
                  ).map((person) => (
                    <option key={person.id || "none"} value={person.id}>
                      {person.displayName}
                    </option>
                  ))}
                </select>
              </FormField>
            </FormGrid>
          </FormCard>
          {draft.kind === "change" ? (
            <FormNote>
              Die Aufgaben kommen aus der Vorlage pro Mutationsart und aus den
              Abteilungsaufgaben der Art «Mutation» und werden relativ zum
              Stichtag «Gültig ab» terminiert.
            </FormNote>
          ) : (
            <FormCard title="Vorlage">
              <FormField label="Onboarding-Vorlage" required>
                <select
                  required
                  value={draft.templateId}
                  onChange={(event) =>
                    setDraft({ ...draft, templateId: event.target.value })
                  }
                >
                  {workspace?.templates.map((template) => (
                    <option key={template.id} value={template.id}>
                      {template.name}
                    </option>
                  ))}
                </select>
              </FormField>
              <FormNote>
                Die Aufgaben werden jetzt einmalig relativ zum Eintrittsdatum
                terminiert. Es gibt keinen Scheduler und keine automatische
                Ticketanlage.
              </FormNote>
            </FormCard>
          )}
        </FormDialog>
      ) : null}
      {exceptionTarget ? (
        <FormDialog
          eyebrow="Bewusste Ausnahme"
          error={errorMessage}
          onClose={() => setExceptionTarget(null)}
          onSubmit={linkException}
          submitLabel="Ticket verknüpfen"
          submitting={pending}
          title="Ausnahmeticket verknüpfen"
        >
          <FormCard title="Ausnahmeticket">
            <FormNote>
              {tn(
                <>
                  Erstelle das Ticket zuerst bewusst im Bereich «Tickets».
                  Danach verknüpfst du dessen Ticketnummer mit «
                  {exceptionTarget.taskTitle}».
                </>,
                <>
                  Erstellen Sie das Ticket zuerst bewusst im Bereich «Tickets».
                  Danach verknüpfen Sie dessen Ticketnummer mit «
                  {exceptionTarget.taskTitle}».
                </>,
              )}
            </FormNote>
            <FormGrid cols={2}>
              <FormField label="Ticketnummer" required>
                <input
                  required
                  minLength={2}
                  maxLength={80}
                  value={ticketNumber}
                  onChange={(event) => setTicketNumber(event.target.value)}
                  placeholder="z. B. ICT-2026-000123"
                />
              </FormField>
              <FormField label="Grund der Ausnahme" required>
                <input
                  required
                  minLength={3}
                  maxLength={500}
                  value={exceptionReason}
                  onChange={(event) => setExceptionReason(event.target.value)}
                  placeholder="z. B. Lieferverzögerung Gerät"
                />
              </FormField>
            </FormGrid>
          </FormCard>
        </FormDialog>
      ) : null}
      <section className="onboarding__workspace panel">
        <div className="onboarding__workspace-heading">
          <div>
            <p className="eyebrow">Fortschritt</p>
            <h3>Meine sichtbaren Eintritte</h3>
          </div>
          <ClipboardList size={22} />
        </div>
        <div className="onboarding__filters">
          <div
            aria-label="Eintritte filtern"
            className="onboarding__filter-group"
            role="group"
          >
            {(
              [
                ["open", "Offen"],
                ["done", "Erledigt"],
                ["all", "Alle"],
              ] as const
            ).map(([key, label]) => (
              <button
                aria-pressed={entryFilter === key}
                className={entryFilter === key ? "is-active" : undefined}
                key={key}
                onClick={() => setEntryFilter(key)}
                type="button"
              >
                {label} ({entryCounts[key]})
              </button>
            ))}
          </div>
          <div
            aria-label="Nach Art filtern"
            className="onboarding__filter-group"
            role="group"
          >
            {(
              [
                ["all", "Alle Arten"],
                ["onboarding", "Eintritte"],
                ["offboarding", "Austritte"],
                ["change", "Mutationen"],
              ] as const
            ).map(([key, label]) => (
              <button
                aria-pressed={entryKind === key}
                className={entryKind === key ? "is-active" : undefined}
                key={key}
                onClick={() => setEntryKind(key)}
                type="button"
              >
                {label}
              </button>
            ))}
          </div>
          <div className="onboarding__search-wrap">
            <input
              aria-label="Eintritte durchsuchen"
              className="onboarding__search"
              onChange={(event) => setEntryQuery(event.target.value)}
              placeholder="Name, Abteilung, Ort, Ticketnummer …"
              type="search"
              value={entryQuery}
            />
            <button
              aria-controls="onboarding-date-filter"
              aria-expanded={dateFilterOpen}
              aria-label={
                activeDateFilters
                  ? `Datumsfilter (${activeDateFilters} aktiv)`
                  : "Datumsfilter"
              }
              className={`onboarding__filter-button${activeDateFilters ? " is-active" : ""}`}
              onClick={() => setDateFilterOpen((open) => !open)}
              title="Nach Datum des Ein- oder Austritts oder nach Eingang der Meldung filtern"
              type="button"
            >
              <Filter aria-hidden="true" size={16} />
              {activeDateFilters ? (
                <span className="onboarding__filter-count">
                  {activeDateFilters}
                </span>
              ) : null}
            </button>
          </div>
        </div>
        {dateFilterOpen ? (
          <div className="onboarding__date-filter" id="onboarding-date-filter">
            <fieldset>
              <legend>Datum des Ein- oder Austritts</legend>
              <label>
                <span>Von</span>
                <input
                  max={entryDates.startsTo || undefined}
                  onChange={(event) =>
                    setEntryDates((current) => ({
                      ...current,
                      startsFrom: event.target.value,
                    }))
                  }
                  type="date"
                  value={entryDates.startsFrom}
                />
              </label>
              <label>
                <span>Bis</span>
                <input
                  min={entryDates.startsFrom || undefined}
                  onChange={(event) =>
                    setEntryDates((current) => ({
                      ...current,
                      startsTo: event.target.value,
                    }))
                  }
                  type="date"
                  value={entryDates.startsTo}
                />
              </label>
            </fieldset>
            <fieldset>
              <legend>Meldung eingegangen</legend>
              <label>
                <span>Von</span>
                <input
                  max={entryDates.reportedTo || undefined}
                  onChange={(event) =>
                    setEntryDates((current) => ({
                      ...current,
                      reportedFrom: event.target.value,
                    }))
                  }
                  type="date"
                  value={entryDates.reportedFrom}
                />
              </label>
              <label>
                <span>Bis</span>
                <input
                  min={entryDates.reportedFrom || undefined}
                  onChange={(event) =>
                    setEntryDates((current) => ({
                      ...current,
                      reportedTo: event.target.value,
                    }))
                  }
                  type="date"
                  value={entryDates.reportedTo}
                />
              </label>
            </fieldset>
            <button
              className="text-button"
              disabled={!activeDateFilters}
              onClick={() => setEntryDates(emptyEntryDateFilter)}
              type="button"
            >
              Filter zurücksetzen
            </button>
          </div>
        ) : null}
        {entries.length ? (
          <div className="onboarding__list">
            {entries.map((entry) => {
              const state = progress(entry.tasks);
              const expanded = expandedEntryIds.has(entry.id);
              return (
                <article
                  className={`onboarding__entry${expanded ? " is-expanded" : " is-collapsed"}${focusEntryId === entry.id ? " global-search-target" : ""}`}
                  id={`onboarding-entry-${entry.id}`}
                  key={entry.id}
                >
                  <header
                    className="onboarding__entry-head"
                    onClick={(event) => {
                      if (
                        (event.target as HTMLElement).closest(
                          "button, a, input, select",
                        )
                      )
                        return;
                      toggleEntry(entry.id);
                    }}
                  >
                    <span aria-hidden="true" className="onboarding__avatar">
                      {initials(entry.employeeName)}
                    </span>
                    <div className="onboarding__entry-title">
                      <h4>
                        {entry.employeeName}
                        <span
                          className={`onboarding__kind onboarding__kind--${entry.kind ?? "onboarding"}`}
                        >
                          {entryKindLabel(entry.kind)}
                        </span>
                        <AbacusEntryBadges
                          badge={abacusBadges.get(entry.id)}
                          upcomingWithoutImport={abacusUpcoming.has(entry.id)}
                        />
                        {entry.delegatedFor ? (
                          <span
                            className="onboarding__delegated"
                            title={tn(
                              "Du siehst diesen Eintritt als Stellvertretung.",
                              "Sie sehen diesen Eintritt als Stellvertretung.",
                            )}
                          >
                            Stellvertretung für {entry.delegatedFor}
                          </span>
                        ) : null}
                      </h4>
                      <p className="onboarding__entry-when">
                        <CalendarDays aria-hidden="true" size={14} />
                        {dateLabel(entry.startsOn)}
                        <strong>
                          {relativeDays(daysUntil(entry.startsOn))}
                        </strong>
                      </p>
                      <ul className="onboarding__facts">
                        {entry.organisationUnit ? (
                          <li>
                            <Users aria-hidden="true" size={13} />
                            {entry.organisationUnit}
                          </li>
                        ) : null}
                        {entry.location ? (
                          <li>
                            <MapPin aria-hidden="true" size={13} />
                            {entry.location}
                          </li>
                        ) : null}
                        <li>
                          <UserRound aria-hidden="true" size={13} />
                          Führung: {entry.managerName}
                        </li>
                        <li>
                          <UserRound aria-hidden="true" size={13} />
                          ICT:{" "}
                          {entry.ictResponsibleUserId ? (
                            entry.ictResponsibleName
                          ) : (
                            <strong className="onboarding__unassigned">
                              Nicht zugewiesen
                            </strong>
                          )}
                        </li>
                      </ul>
                      {entry.kind === "change" && entry.changeTypes?.length ? (
                        <ul
                          aria-label="Mutation"
                          className="onboarding__change-summary"
                        >
                          {changeSummary(
                            entry.changeTypes,
                            entry.details ?? {},
                            entry.employeeName,
                          ).map((row) => (
                            <li key={row.type}>
                              <strong>{row.label}</strong>
                              {row.text ? ` ${row.text}` : ""}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                    <div
                      className={`onboarding__entry-progress${state.total > 0 && state.done === state.total ? " is-done" : ""}`}
                    >
                      <strong>
                        {state.done}
                        <span> / {state.total}</span>
                      </strong>
                      <small>Aufgaben erledigt</small>
                      <div
                        aria-label={`${state.percent}% erledigt`}
                        className="onboarding__progress"
                        role="img"
                      >
                        <span style={{ width: `${state.percent}%` }} />
                      </div>
                    </div>
                    <button
                      aria-controls={`onboarding-entry-body-${entry.id}`}
                      aria-expanded={expanded}
                      aria-label={`${expanded ? "Aufgaben ausblenden" : "Aufgaben anzeigen"}: ${entry.employeeName}`}
                      className="onboarding__entry-toggle"
                      onClick={() => toggleEntry(entry.id)}
                      title={expanded ? "Einklappen" : "Aufklappen"}
                      type="button"
                    >
                      <ChevronDown aria-hidden="true" size={18} />
                    </button>
                  </header>
                  {expanded ? (
                    <div id={`onboarding-entry-body-${entry.id}`}>
                      {departmentProgress(entry.tasks).length > 1 ? (
                        <ul
                          aria-label="Fortschritt pro Abteilung"
                          className="onboarding__departments"
                        >
                          {departmentProgress(entry.tasks).map((department) => (
                            <li
                              className={
                                department.done === department.total
                                  ? "is-done"
                                  : ""
                              }
                              key={department.name}
                            >
                              <span>{department.name}</span>
                              <span
                                aria-hidden="true"
                                className="onboarding__department-bar"
                              >
                                <span
                                  style={{
                                    width: `${Math.round((department.done / department.total) * 100)}%`,
                                  }}
                                />
                              </span>
                              <strong>
                                {department.done}/{department.total}
                              </strong>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      <div className="onboarding__task-groups">
                        {groupTasks(entry.tasks).map((group) => {
                          const subtasks = subtasksByParent(entry.tasks);
                          const rows = (
                            <ul className="onboarding__tasks">
                              {group.tasks
                                .flatMap((parent) => [
                                  parent,
                                  ...(subtasks.get(parent.id) ?? []),
                                ])
                                .map((task) => {
                                  const days = daysUntil(task.dueOn);
                                  const done = task.status === "completed";
                                  const due = done
                                    ? "erledigt"
                                    : days < 0
                                      ? `${-days} ${-days === 1 ? "Tag" : "Tage"} überfällig`
                                      : relativeDays(days);
                                  const dueTone = done
                                    ? "done"
                                    : days < 0
                                      ? "overdue"
                                      : days <= 7
                                        ? "soon"
                                        : "later";
                                  return (
                                    <li
                                      className={`onboarding__task onboarding__task--${task.status}${task.parentTaskId ? " onboarding__task--sub" : ""}`}
                                      key={task.id}
                                    >
                                      {task.canUpdate ? (
                                        <button
                                          aria-label={
                                            done
                                              ? `«${task.title}» wieder öffnen`
                                              : `«${task.title}» als erledigt markieren`
                                          }
                                          aria-pressed={done}
                                          className="onboarding__check"
                                          disabled={pending}
                                          onClick={() =>
                                            void changeTask(
                                              task.id,
                                              done ? "open" : "completed",
                                            )
                                          }
                                          type="button"
                                        >
                                          {done ? (
                                            <Check
                                              aria-hidden="true"
                                              size={15}
                                            />
                                          ) : null}
                                        </button>
                                      ) : (
                                        <span
                                          aria-hidden="true"
                                          className={`onboarding__check is-static${done ? " is-done" : ""}`}
                                        >
                                          {done ? <Check size={15} /> : null}
                                        </span>
                                      )}
                                      <div className="onboarding__task-text">
                                        <strong>{task.title}</strong>
                                        {task.detail ? (
                                          <em className="onboarding__task-detail">
                                            {task.detail}
                                          </em>
                                        ) : null}
                                        <span>
                                          {[
                                            task.departmentName,
                                            task.responsibleName,
                                          ]
                                            .filter(
                                              (part, index, parts) =>
                                                Boolean(part) &&
                                                parts.indexOf(part) === index,
                                            )
                                            .join(" · ")}
                                        </span>
                                        {task.exception ? (
                                          <small>
                                            <TriangleAlert
                                              aria-hidden="true"
                                              size={12}
                                            />
                                            Ausnahmeticket{" "}
                                            {task.exception.ticketNumber}
                                          </small>
                                        ) : null}
                                      </div>
                                      <span
                                        className={`onboarding__due onboarding__due--${dueTone}`}
                                        title={`Fällig am ${dateLabel(task.dueOn)}`}
                                      >
                                        <span>{shortDate(task.dueOn)}</span>
                                        <small>{due}</small>
                                      </span>
                                      {task.canUpdate ? (
                                        <label className="onboarding__status">
                                          <span className="sr-only">
                                            Status für {task.title}
                                          </span>
                                          <select
                                            value={task.status}
                                            disabled={pending}
                                            onChange={(event) =>
                                              void changeTask(
                                                task.id,
                                                event.target
                                                  .value as TaskStatus,
                                              )
                                            }
                                          >
                                            {Object.entries(statuses).map(
                                              ([key, label]) => (
                                                <option key={key} value={key}>
                                                  {label}
                                                </option>
                                              ),
                                            )}
                                          </select>
                                        </label>
                                      ) : (
                                        <em className="onboarding__status">
                                          {statuses[task.status]}
                                        </em>
                                      )}
                                      {task.canUpdate &&
                                      !task.exception &&
                                      !done ? (
                                        <button
                                          aria-label={`Ausnahmeticket für «${task.title}» verknüpfen`}
                                          className="onboarding__exception-button"
                                          disabled={pending}
                                          onClick={() =>
                                            setExceptionTarget({
                                              entryId: entry.id,
                                              taskId: task.id,
                                              taskTitle: task.title,
                                            })
                                          }
                                          title="Ausnahme oder Verzögerung: Ticket verknüpfen"
                                          type="button"
                                        >
                                          <Wrench
                                            aria-hidden="true"
                                            size={15}
                                          />
                                        </button>
                                      ) : (
                                        <span aria-hidden="true" />
                                      )}
                                    </li>
                                  );
                                })}
                            </ul>
                          );
                          return group.key === "done" ? (
                            <details
                              className="onboarding__task-group onboarding__task-group--done"
                              key={group.key}
                            >
                              <summary>
                                {group.title}
                                <span>{group.tasks.length}</span>
                              </summary>
                              {rows}
                            </details>
                          ) : (
                            <section
                              className={`onboarding__task-group onboarding__task-group--${group.key}`}
                              key={group.key}
                            >
                              <h5>
                                {group.title}
                                <span>{group.tasks.length}</span>
                              </h5>
                              {rows}
                            </section>
                          );
                        })}
                      </div>
                      {entry.kind === "offboarding" && entry.canEdit ? (
                        <AssetReturnsPanel
                          entry={entry}
                          onCreated={() => load(true)}
                          tenantId={tenantId}
                        />
                      ) : null}
                      <footer className="onboarding__entry-foot">
                        {entry.canAssign ? (
                          <label className="onboarding__assign">
                            <span>ICT-Verantwortung</span>
                            <select
                              disabled={pending}
                              onChange={(event) =>
                                void assignEntry(entry, event.target.value)
                              }
                              value={entry.ictResponsibleUserId ?? ""}
                            >
                              {assignOptions(
                                workspace?.agents ?? [],
                                entry.assignableAgentIds,
                                entry.ictResponsibleUserId,
                                entry.ictResponsibleName,
                              ).map((person) => (
                                <option
                                  key={person.id || "none"}
                                  value={person.id}
                                >
                                  {person.displayName}
                                </option>
                              ))}
                            </select>
                          </label>
                        ) : null}
                        {entry.hasDocument ? (
                          <button
                            className="text-button onboarding__document"
                            onClick={() => void openDocument(entry.id)}
                            type="button"
                          >
                            <FileText aria-hidden="true" size={15} />
                            Eintrittsmeldung (PDF) öffnen
                          </button>
                        ) : null}
                        {entry.source === "email" ? (
                          <details className="onboarding__details">
                            <summary>
                              Angaben aus der Eintrittsmeldung
                              {entry.sourceTicketNumber
                                ? ` (E-Mail ${entry.sourceTicketNumber})`
                                : ""}
                            </summary>
                            <dl>
                              {entryDetailRows(entry.details).map((row) => (
                                <div key={row.label}>
                                  <dt>{row.label}</dt>
                                  <dd>{row.value}</dd>
                                </div>
                              ))}
                            </dl>
                          </details>
                        ) : null}
                        <div className="onboarding__foot-row">
                          <p className="onboarding__exception">
                            <Wrench aria-hidden="true" size={13} />
                            {tn(
                              "Verzögert sich eine Aufgabe, verknüpfst du über den Schraubenschlüssel ein Ausnahmeticket. Aus dem Onboarding entstehen nie automatisch Tickets.",
                              "Verzögert sich eine Aufgabe, verknüpfen Sie über den Schraubenschlüssel ein Ausnahmeticket. Aus dem Onboarding entstehen nie automatisch Tickets.",
                            )}
                          </p>
                          {workspace?.permissions.canManage ? (
                            <button
                              className="text-button onboarding__delete"
                              disabled={pending}
                              onClick={() =>
                                void deleteEntry(
                                  entry.id,
                                  entry.employeeName,
                                  entry.kind ?? "onboarding",
                                )
                              }
                              type="button"
                            >
                              <Trash2 aria-hidden="true" size={15} />
                              {`${entryKindLabel(entry.kind)} löschen`}
                            </button>
                          ) : null}
                        </div>
                      </footer>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        ) : allEntries.length ? (
          <p className="empty-state">
            {entryQuery.trim() || activeDateFilters || entryKind !== "all"
              ? "Kein Eintritt passt zur Suche oder zu den Filtern."
              : entryFilter === "open"
                ? tn(
                    "Keine offenen Eintritte. Erledigte findest du unter «Erledigt».",
                    "Keine offenen Eintritte. Erledigte finden Sie unter «Erledigt».",
                  )
                : "Keine erledigten Eintritte."}
          </p>
        ) : (
          <div className="onboarding__empty">
            <BadgeCheck size={25} />
            <div>
              <strong>Noch keine Eintritte sichtbar</strong>
              <p>
                {tn(
                  "Plane einen Eintritt, damit Zuständigkeiten und Fälligkeiten vorbereitet sind.",
                  "Planen Sie einen Eintritt, damit Zuständigkeiten und Fälligkeiten vorbereitet sind.",
                )}
              </p>
            </div>
          </div>
        )}
      </section>
    </section>
  );
}
