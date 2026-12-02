import {
  ArrowRightLeft,
  ChevronDown,
  ChevronRight,
  FolderTree,
  LoaderCircle,
  Pencil,
  Plus,
  Power,
  Trash2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";

import { confirmDialog, promptDialog } from "./app-dialog";
import { tn } from "./lib/formality";
import { supabase } from "./lib/supabase";
import "./ticket-categories-settings.css";

type Department = { id: string; name: string };

type Category = {
  id: string;
  departmentId: string;
  parentId: string | null;
  name: string;
  active: boolean;
  ticketsInPeriod: number;
  openInPeriod: number;
  ticketsTotal: number;
};

type UncategorizedCount = {
  departmentId: string;
  ticketsInPeriod: number;
  openInPeriod: number;
};

type Overview = {
  departments: Department[];
  categories: Category[];
  uncategorizedInPeriod: number;
  uncategorized: UncategorizedCount[];
};

/** Was die Ticketliste zeigt: eine (Unter-)Kategorie oder «Ohne Kategorie». */
type ListTarget = {
  categoryId: string | null;
  departmentId: string;
  name: string;
  isSubcategory: boolean;
  /** Nur Tickets der Kategorie selbst, ohne Unterkategorie (aufgeklappt). */
  directOnly: boolean;
};

type CategoryTicket = {
  id: string;
  ticketNumber: string | null;
  subject: string | null;
  createdAt: string;
  resolvedAt: string | null;
  statusLabel: string | null;
  statusClosed: boolean;
  categoryId: string | null;
  subcategoryId: string | null;
  subcategoryName: string | null;
  requesterName: string | null;
};

/** Auswahlwert «+ Neue (Unter-)Kategorie …» im Verschiebe-Dialog. */
const NEW_OPTION = "__new__";

type PresetKey = "7" | "30" | "90" | "365" | "custom";

const PRESETS: ReadonlyArray<readonly [PresetKey, string]> = [
  ["7", "7 Tage"],
  ["30", "30 Tage"],
  ["90", "90 Tage"],
  ["365", "12 Monate"],
  ["custom", "Eigener Zeitraum"],
];

const numberFormat = new Intl.NumberFormat("de-CH");
const dateFormat = new Intl.DateTimeFormat("de-CH", {
  dateStyle: "medium",
  timeZone: "Europe/Zurich",
});
const dateTimeFormat = new Intl.DateTimeFormat("de-CH", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Europe/Zurich",
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toDateInput(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Start (inklusive) und Ende (exklusive) des gewählten Zeitraums. */
export function categoryPeriod(
  preset: PresetKey,
  customFrom: string,
  customTo: string,
  now: Date = new Date(),
): { from: Date; to: Date } | null {
  if (preset !== "custom") {
    const to = new Date(now.getTime() + 60_000);
    const from = new Date(now);
    from.setHours(0, 0, 0, 0);
    from.setDate(from.getDate() - Number(preset) + 1);
    return { from, to };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(customFrom)) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(customTo)) return null;
  const from = new Date(`${customFrom}T00:00:00`);
  const to = new Date(`${customTo}T00:00:00`);
  to.setDate(to.getDate() + 1);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return null;
  return to > from ? { from, to } : null;
}

function parseOverview(value: unknown): Overview {
  const data = isRecord(value) ? value : {};
  const departments = Array.isArray(data.departments)
    ? data.departments.flatMap((entry) =>
        isRecord(entry) &&
        typeof entry.id === "string" &&
        typeof entry.name === "string"
          ? [{ id: entry.id, name: entry.name }]
          : [],
      )
    : [];
  const count = (entry: Record<string, unknown>, key: string) =>
    typeof entry[key] === "number" ? (entry[key] as number) : 0;
  const categories = Array.isArray(data.categories)
    ? data.categories.flatMap((entry): Category[] =>
        isRecord(entry) &&
        typeof entry.id === "string" &&
        typeof entry.departmentId === "string" &&
        typeof entry.name === "string"
          ? [
              {
                id: entry.id,
                departmentId: entry.departmentId,
                parentId:
                  typeof entry.parentId === "string" ? entry.parentId : null,
                name: entry.name,
                active: entry.active !== false,
                ticketsInPeriod: count(entry, "ticketsInPeriod"),
                openInPeriod: count(entry, "openInPeriod"),
                ticketsTotal: count(entry, "ticketsTotal"),
              },
            ]
          : [],
      )
    : [];
  return {
    departments,
    categories,
    uncategorizedInPeriod:
      typeof data.uncategorizedInPeriod === "number"
        ? data.uncategorizedInPeriod
        : 0,
    uncategorized: Array.isArray(data.uncategorized)
      ? data.uncategorized.flatMap((entry): UncategorizedCount[] =>
          isRecord(entry) && typeof entry.departmentId === "string"
            ? [
                {
                  departmentId: entry.departmentId,
                  ticketsInPeriod: count(entry, "ticketsInPeriod"),
                  openInPeriod: count(entry, "openInPeriod"),
                },
              ]
            : [],
        )
      : [],
  };
}

function parseTickets(value: unknown): {
  total: number;
  tickets: CategoryTicket[];
} {
  const data = isRecord(value) ? value : {};
  const text = (entry: Record<string, unknown>, key: string) =>
    typeof entry[key] === "string" ? (entry[key] as string) : null;
  const tickets = Array.isArray(data.tickets)
    ? data.tickets.flatMap((entry): CategoryTicket[] =>
        isRecord(entry) &&
        typeof entry.id === "string" &&
        typeof entry.createdAt === "string"
          ? [
              {
                id: entry.id,
                ticketNumber: text(entry, "ticketNumber"),
                subject: text(entry, "subject"),
                createdAt: entry.createdAt,
                resolvedAt: text(entry, "resolvedAt"),
                statusLabel: text(entry, "statusLabel"),
                statusClosed: entry.statusClosed === true,
                categoryId: text(entry, "categoryId"),
                subcategoryId: text(entry, "subcategoryId"),
                subcategoryName: text(entry, "subcategoryName"),
                requesterName: text(entry, "requesterName"),
              },
            ]
          : [],
      )
    : [];
  return {
    total: typeof data.total === "number" ? data.total : tickets.length,
    tickets,
  };
}

function errorText(error: { message?: string } | null): string {
  const message = error?.message ?? "";
  if (message.includes("department_manage_required")) {
    return tn(
      "Dir fehlt die Berechtigung, Kategorien zu verwalten.",
      "Ihnen fehlt die Berechtigung, Kategorien zu verwalten.",
    );
  }
  if (message.includes("category_name_taken")) {
    return "Dieser Name ist auf dieser Ebene bereits vergeben.";
  }
  if (message.includes("invalid_category_name")) {
    return "Der Name braucht 2 bis 120 Zeichen.";
  }
  if (message.includes("category_in_use")) {
    return "Die Kategorie ist Tickets zugeordnet und kann nur deaktiviert werden.";
  }
  if (message.includes("category_has_subcategories")) {
    return "Die Kategorie hat noch Unterkategorien.";
  }
  if (message.includes("invalid_ticket_category")) {
    return "Die Zielkategorie ist nicht (mehr) aktiv.";
  }
  if (message.includes("invalid_ticket_selection")) {
    return "Bitte 1 bis 500 Tickets auswählen.";
  }
  if (message.includes("invalid_period")) {
    return "Der Zeitraum ist ungültig.";
  }
  return "Die Aktion ist fehlgeschlagen. Bitte versuche es erneut.";
}

/**
 * Kategorien und Unterkategorien je Abteilung verwalten und pro Kategorie die
 * Tickets eines vordefinierten oder eigenen Zeitraums ansehen.
 */
export function TicketCategoriesSettings({
  tenantId,
  onOpenTicket,
}: {
  tenantId: string;
  onOpenTicket?: ((ticketId: string) => void) | undefined;
}) {
  const today = useMemo(() => toDateInput(new Date()), []);
  const [preset, setPreset] = useState<PresetKey>("30");
  const [customFrom, setCustomFrom] = useState(() => {
    const start = new Date();
    start.setDate(start.getDate() - 29);
    return toDateInput(start);
  });
  const [customTo, setCustomTo] = useState(today);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [departmentId, setDepartmentId] = useState("");
  const [showInactive, setShowInactive] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Fehler stehen oben im Bereich: beim Auftreten ins Bild holen, damit sie
  // auch beim Arbeiten weiter unten in der Liste sichtbar sind.
  const noticeRef = useRef<HTMLDivElement | null>(null);
  const [message, setMessage] = useState("");
  const [newName, setNewName] = useState("");
  const [ticketList, setTicketList] = useState<ListTarget | null>(null);

  // Einmal pro Auswahl berechnen: ein neues «jetzt» bei jedem Rendern würde
  // die Übersicht endlos neu laden.
  const period = useMemo(
    () => categoryPeriod(preset, customFrom, customTo),
    [preset, customFrom, customTo],
  );
  const fromIso = period?.from.toISOString() ?? null;
  const toIso = period?.to.toISOString() ?? null;

  const load = useCallback(async () => {
    if (!supabase || !fromIso || !toIso) return;
    setLoading(true);
    const { data, error: loadError } = await supabase.rpc(
      "admin_ticket_category_overview",
      { p_tenant_id: tenantId, p_from: fromIso, p_to: toIso },
    );
    setLoading(false);
    if (loadError) {
      setError(errorText(loadError));
      return;
    }
    setError("");
    const parsed = parseOverview(data);
    setOverview(parsed);
    setDepartmentId((current) =>
      parsed.departments.some((department) => department.id === current)
        ? current
        : (parsed.departments[0]?.id ?? ""),
    );
  }, [tenantId, fromIso, toIso]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!error) return;
    noticeRef.current?.scrollIntoView?.({
      behavior: "smooth",
      block: "center",
    });
  }, [error]);

  const categories = useMemo(
    () =>
      (overview?.categories ?? []).filter(
        (category) =>
          category.departmentId === departmentId &&
          (showInactive || category.active),
      ),
    [overview, departmentId, showInactive],
  );
  const roots = categories.filter((category) => category.parentId === null);
  const childrenOf = (id: string) =>
    categories.filter((category) => category.parentId === id);
  const uncategorized =
    overview?.uncategorized.find(
      (entry) => entry.departmentId === departmentId,
    ) ?? null;
  const inactiveCount = (overview?.categories ?? []).filter(
    (category) => category.departmentId === departmentId && !category.active,
  ).length;
  const periodTotal = roots.reduce(
    (sum, category) => sum + category.ticketsInPeriod,
    0,
  );

  async function save(
    input: {
      id?: string;
      parentId?: string | null;
      name: string;
      active?: boolean;
    },
    success: string,
  ): Promise<boolean> {
    if (!supabase) return false;
    setBusy(true);
    setMessage("");
    const { error: saveError } = await supabase.rpc(
      "admin_save_ticket_category",
      {
        p_tenant_id: tenantId,
        p_id: input.id ?? null,
        p_department_id: departmentId,
        p_parent_id: input.parentId ?? null,
        p_name: input.name,
        p_active: input.active ?? true,
      },
    );
    setBusy(false);
    if (saveError) {
      setError(errorText(saveError));
      return false;
    }
    setError("");
    setMessage(success);
    await load();
    return true;
  }

  async function createRoot(event: FormEvent) {
    event.preventDefault();
    const name = newName.trim();
    if (!name) return;
    if (await save({ name }, `Kategorie «${name}» angelegt.`)) setNewName("");
  }

  async function createChild(parent: Category) {
    const name = (
      await promptDialog(`Neue Unterkategorie in «${parent.name}»:`, {
        confirmLabel: "Anlegen",
        multiline: false,
      })
    )?.trim();
    if (!name) return;
    setCollapsed((current) => {
      const next = new Set(current);
      next.delete(parent.id);
      return next;
    });
    await save(
      { parentId: parent.id, name },
      `Unterkategorie «${name}» angelegt.`,
    );
  }

  async function rename(category: Category) {
    const name = (
      await promptDialog("Neuer Name:", {
        confirmLabel: "Umbenennen",
        defaultValue: category.name,
        multiline: false,
      })
    )?.trim();
    if (!name || name === category.name) return;
    await save(
      { id: category.id, name, active: category.active },
      `«${category.name}» heisst jetzt «${name}».`,
    );
  }

  async function toggleActive(category: Category) {
    if (category.active) {
      const confirmed = await confirmDialog(
        `«${category.name}» deaktivieren?\nDie Kategorie steht danach beim Erfassen und Bearbeiten von Tickets nicht mehr zur Auswahl. Bestehende Tickets und Auswertungen bleiben erhalten.`,
        { confirmLabel: "Deaktivieren" },
      );
      if (!confirmed) return;
    }
    await save(
      { id: category.id, name: category.name, active: !category.active },
      category.active
        ? `«${category.name}» ist deaktiviert.`
        : `«${category.name}» ist wieder aktiv.`,
    );
  }

  async function remove(category: Category) {
    if (!supabase) return;
    const confirmed = await confirmDialog(
      `«${category.name}» endgültig löschen?`,
      { confirmLabel: "Löschen", tone: "danger" },
    );
    if (!confirmed) return;
    setBusy(true);
    setMessage("");
    const { error: deleteError } = await supabase.rpc(
      "admin_delete_ticket_category",
      { p_tenant_id: tenantId, p_id: category.id },
    );
    setBusy(false);
    if (deleteError) {
      setError(errorText(deleteError));
      return;
    }
    setError("");
    setMessage(`«${category.name}» ist gelöscht.`);
    await load();
  }

  function renderRow(category: Category, level: 0 | 1) {
    const children = level === 0 ? childrenOf(category.id) : [];
    const hasChildren =
      level === 0 &&
      (overview?.categories ?? []).some(
        (entry) => entry.parentId === category.id,
      );
    const open = !collapsed.has(category.id);
    const deletable = category.ticketsTotal === 0 && !hasChildren;
    // Zugeklappt: Kategorie inkl. Unterkategorien. Aufgeklappt: nur die
    // Tickets der Kategorie selbst; die übrigen stehen bei den Unterkategorien.
    const directOnly = level === 0 && children.length > 0 && open;
    const allChildren =
      level === 0
        ? (overview?.categories ?? []).filter(
            (entry) => entry.parentId === category.id,
          )
        : [];
    const shownTickets = directOnly
      ? Math.max(
          0,
          category.ticketsInPeriod -
            allChildren.reduce((sum, child) => sum + child.ticketsInPeriod, 0),
        )
      : category.ticketsInPeriod;
    const shownOpen = directOnly
      ? Math.max(
          0,
          category.openInPeriod -
            allChildren.reduce((sum, child) => sum + child.openInPeriod, 0),
        )
      : category.openInPeriod;
    return (
      <li key={category.id}>
        <div
          className={`ticket-categories__row ticket-categories__row--level-${level}${
            category.active ? "" : " is-inactive"
          }`}
        >
          <div className="ticket-categories__name">
            {level === 0 && children.length > 0 ? (
              <button
                aria-expanded={open}
                aria-label={open ? "Zuklappen" : "Aufklappen"}
                className="ticket-categories__toggle"
                onClick={() =>
                  setCollapsed((current) => {
                    const next = new Set(current);
                    if (next.has(category.id)) next.delete(category.id);
                    else next.add(category.id);
                    return next;
                  })
                }
                type="button"
              >
                {open ? (
                  <ChevronDown aria-hidden="true" size={16} />
                ) : (
                  <ChevronRight aria-hidden="true" size={16} />
                )}
              </button>
            ) : (
              <span className="ticket-categories__toggle-spacer" />
            )}
            <strong>{category.name}</strong>
            {level === 0 && children.length > 0 ? (
              <span className="ticket-categories__meta">
                {children.length}{" "}
                {children.length === 1 ? "Unterkategorie" : "Unterkategorien"}
              </span>
            ) : null}
            {category.active ? null : (
              <span className="ticket-categories__badge">Inaktiv</span>
            )}
          </div>
          <button
            className="ticket-categories__count"
            disabled={shownTickets === 0}
            onClick={() =>
              setTicketList({
                categoryId: category.id,
                departmentId: category.departmentId,
                name: directOnly
                  ? `${category.name} (ohne Unterkategorie)`
                  : category.name,
                isSubcategory: category.parentId !== null,
                directOnly,
              })
            }
            title={
              directOnly
                ? "Tickets ohne Unterkategorie im Zeitraum anzeigen"
                : "Tickets im Zeitraum anzeigen"
            }
            type="button"
          >
            <strong>{numberFormat.format(shownTickets)}</strong>
            <span>
              {shownTickets === 1 ? "Ticket" : "Tickets"}
              {shownOpen > 0
                ? ` · ${numberFormat.format(shownOpen)} offen`
                : ""}
            </span>
          </button>
          <div className="ticket-categories__actions">
            {level === 0 && category.active ? (
              <button
                aria-label={`Unterkategorie in «${category.name}» anlegen`}
                className="icon-button"
                disabled={busy}
                onClick={() => void createChild(category)}
                title="Unterkategorie anlegen"
                type="button"
              >
                <Plus aria-hidden="true" size={16} />
              </button>
            ) : null}
            <button
              aria-label={`«${category.name}» umbenennen`}
              className="icon-button"
              disabled={busy}
              onClick={() => void rename(category)}
              title="Umbenennen"
              type="button"
            >
              <Pencil aria-hidden="true" size={16} />
            </button>
            <button
              aria-label={
                category.active
                  ? `«${category.name}» deaktivieren`
                  : `«${category.name}» aktivieren`
              }
              className="icon-button"
              disabled={busy}
              onClick={() => void toggleActive(category)}
              title={category.active ? "Deaktivieren" : "Aktivieren"}
              type="button"
            >
              <Power aria-hidden="true" size={16} />
            </button>
            <button
              aria-label={`«${category.name}» löschen`}
              className="icon-button"
              disabled={busy || !deletable}
              onClick={() => void remove(category)}
              title={
                deletable
                  ? "Löschen"
                  : hasChildren
                    ? "Zuerst die Unterkategorien entfernen"
                    : "Tickets zugeordnet – nur Deaktivieren möglich"
              }
              type="button"
            >
              <Trash2 aria-hidden="true" size={16} />
            </button>
          </div>
        </div>
        {level === 0 && children.length > 0 && open ? (
          <ul className="ticket-categories__children">
            {children.map((child) => renderRow(child, 1))}
          </ul>
        ) : null}
      </li>
    );
  }

  return (
    <section
      aria-labelledby="ticket-categories-heading"
      className="tenant-admin-settings__section ticket-categories"
    >
      <div className="tenant-admin-settings__section-heading">
        <div>
          <p className="eyebrow">TICKETS</p>
          <h2 id="ticket-categories-heading">Kategorien</h2>
          <p>
            {tn(
              "Lege Kategorien und Unterkategorien pro Abteilung an, benenne sie um oder deaktiviere sie. Die Zahl neben jeder Kategorie zeigt die Tickets im gewählten Zeitraum; ein Klick öffnet die Liste.",
              "Legen Sie Kategorien und Unterkategorien pro Abteilung an, benennen Sie sie um oder deaktivieren Sie sie. Die Zahl neben jeder Kategorie zeigt die Tickets im gewählten Zeitraum; ein Klick öffnet die Liste.",
            )}
          </p>
        </div>
        <FolderTree aria-hidden="true" size={22} />
      </div>

      <div className="ticket-categories__toolbar">
        {(overview?.departments.length ?? 0) > 1 ? (
          <label className="ticket-categories__field">
            Abteilung
            <select
              onChange={(event) => setDepartmentId(event.target.value)}
              value={departmentId}
            >
              {overview?.departments.map((department) => (
                <option key={department.id} value={department.id}>
                  {department.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <div
          aria-label="Zeitraum"
          className="segmented ticket-categories__periods"
          role="group"
        >
          {PRESETS.map(([key, label]) => (
            <button
              aria-pressed={preset === key}
              className={preset === key ? "selected" : undefined}
              key={key}
              onClick={() => setPreset(key)}
              type="button"
            >
              {label}
            </button>
          ))}
        </div>
        {preset === "custom" ? (
          <div className="ticket-categories__custom">
            <label className="ticket-categories__field">
              Von
              <input
                max={customTo || today}
                onChange={(event) => setCustomFrom(event.target.value)}
                type="date"
                value={customFrom}
              />
            </label>
            <label className="ticket-categories__field">
              Bis
              <input
                max={today}
                min={customFrom}
                onChange={(event) => setCustomTo(event.target.value)}
                type="date"
                value={customTo}
              />
            </label>
          </div>
        ) : null}
      </div>

      <p className="ticket-categories__summary">
        {period
          ? `${dateFormat.format(period.from)} – ${dateFormat.format(
              new Date(period.to.getTime() - 60_001),
            )}: ${numberFormat.format(periodTotal)} ${
              periodTotal === 1 ? "Ticket" : "Tickets"
            } mit Kategorie${
              overview && overview.uncategorizedInPeriod > 0
                ? `, ${numberFormat.format(overview.uncategorizedInPeriod)} ohne Kategorie (alle Abteilungen)`
                : ""
            }`
          : "Bitte einen gültigen Zeitraum wählen."}
        {loading ? (
          <LoaderCircle
            aria-label="Wird geladen"
            className="ticket-categories__spinner"
            size={14}
          />
        ) : null}
      </p>

      <div ref={noticeRef} />
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="success" role="status">
          {message}
        </p>
      ) : null}

      <form className="ticket-categories__create" onSubmit={createRoot}>
        <input
          aria-label="Name der neuen Kategorie"
          disabled={busy || !departmentId}
          maxLength={120}
          minLength={2}
          onChange={(event) => setNewName(event.target.value)}
          placeholder="Neue Kategorie, z. B. Hardware"
          value={newName}
        />
        <button
          className="primary-button"
          disabled={busy || !departmentId || newName.trim().length < 2}
          type="submit"
        >
          <Plus aria-hidden="true" size={16} /> Kategorie anlegen
        </button>
      </form>

      {overview && roots.length === 0 && !loading ? (
        <p className="ticket-categories__empty">
          In dieser Abteilung gibt es noch keine Kategorien.
        </p>
      ) : (
        <ul className="ticket-categories__list">
          {roots.map((category) => renderRow(category, 0))}
        </ul>
      )}

      {uncategorized && uncategorized.ticketsInPeriod > 0 ? (
        <div className="ticket-categories__row ticket-categories__row--uncategorized">
          <div className="ticket-categories__name">
            <span className="ticket-categories__toggle-spacer" />
            <strong>Ohne Kategorie</strong>
            <span className="ticket-categories__meta">
              zum Einordnen öffnen und verschieben
            </span>
          </div>
          <button
            className="ticket-categories__count"
            onClick={() =>
              setTicketList({
                categoryId: null,
                departmentId,
                name: "Ohne Kategorie",
                isSubcategory: false,
                directOnly: false,
              })
            }
            title="Tickets ohne Kategorie anzeigen"
            type="button"
          >
            <strong>
              {numberFormat.format(uncategorized.ticketsInPeriod)}
            </strong>
            <span>
              {uncategorized.ticketsInPeriod === 1 ? "Ticket" : "Tickets"}
              {uncategorized.openInPeriod > 0
                ? ` · ${numberFormat.format(uncategorized.openInPeriod)} offen`
                : ""}
            </span>
          </button>
          <div className="ticket-categories__actions" />
        </div>
      ) : null}

      {inactiveCount > 0 ? (
        <label className="ticket-categories__inactive-toggle">
          <input
            checked={showInactive}
            onChange={(event) => setShowInactive(event.target.checked)}
            type="checkbox"
          />
          Inaktive Kategorien anzeigen ({inactiveCount})
        </label>
      ) : null}

      {ticketList && fromIso && toIso && period ? (
        <CategoryTicketsDialog
          from={fromIso}
          moveTargets={(overview?.categories ?? []).filter(
            (category) =>
              category.departmentId === ticketList.departmentId &&
              category.active,
          )}
          onClose={() => setTicketList(null)}
          onCreateCategory={async (name, parentId) => {
            if (!supabase) return null;
            const { data, error: createError } = await supabase.rpc(
              "admin_save_ticket_category",
              {
                p_tenant_id: tenantId,
                p_id: null,
                p_department_id: ticketList.departmentId,
                p_parent_id: parentId,
                p_name: name,
                p_active: true,
              },
            );
            if (createError) throw new Error(errorText(createError));
            await load();
            return typeof data === "string" ? data : null;
          }}
          onMoved={() => void load()}
          onOpenTicket={onOpenTicket}
          periodLabel={`${dateFormat.format(period.from)} – ${dateFormat.format(
            new Date(period.to.getTime() - 60_001),
          )}`}
          target={ticketList}
          tenantId={tenantId}
          to={toIso}
        />
      ) : null}
    </section>
  );
}

function CategoryTicketsDialog({
  target,
  moveTargets,
  from,
  to,
  periodLabel,
  tenantId,
  onClose,
  onCreateCategory,
  onMoved,
  onOpenTicket,
}: {
  target: ListTarget;
  moveTargets: Category[];
  from: string;
  to: string;
  periodLabel: string;
  tenantId: string;
  onClose: () => void;
  /** Legt eine Kategorie (parentId null) oder Unterkategorie an; liefert die ID. */
  onCreateCategory: (
    name: string,
    parentId: string | null,
  ) => Promise<string | null>;
  onMoved: () => void;
  onOpenTicket?: ((ticketId: string) => void) | undefined;
}) {
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; message: string }
    | { status: "ready"; total: number; tickets: CategoryTicket[] }
  >({ status: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [mode, setMode] = useState<"view" | "move">(
    target.categoryId === null ? "move" : "view",
  );
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [targetCategoryId, setTargetCategoryId] = useState("");
  const [targetSubcategoryId, setTargetSubcategoryId] = useState("");
  const [moving, setMoving] = useState(false);
  const [moveError, setMoveError] = useState("");
  const [moveMessage, setMoveMessage] = useState("");

  useEffect(() => {
    let active = true;
    if (!supabase) return;
    void supabase
      .rpc("admin_ticket_category_tickets", {
        p_tenant_id: tenantId,
        p_category_id: target.categoryId,
        p_department_id: target.departmentId,
        p_direct_only: target.directOnly,
        p_from: from,
        p_to: to,
      })
      .then(({ data, error }) => {
        if (!active) return;
        if (error) setState({ status: "error", message: errorText(error) });
        else {
          const parsed = parseTickets(data);
          setState({ status: "ready", ...parsed });
          // Nur sichtbare Tickets bleiben ausgewählt.
          setSelected((current) => {
            const visible = new Set(parsed.tickets.map((ticket) => ticket.id));
            return new Set([...current].filter((id) => visible.has(id)));
          });
        }
      });
    return () => {
      active = false;
    };
  }, [
    tenantId,
    target.categoryId,
    target.departmentId,
    target.directOnly,
    from,
    to,
    reloadKey,
  ]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector(".ticket-detail"))
        onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const roots = moveTargets.filter((category) => category.parentId === null);
  const subcategories = moveTargets.filter(
    (category) => category.parentId === targetCategoryId,
  );
  const tickets = state.status === "ready" ? state.tickets : [];
  const allSelected =
    tickets.length > 0 && tickets.every((ticket) => selected.has(ticket.id));
  const targetName = [
    roots.find((category) => category.id === targetCategoryId)?.name,
    subcategories.find((category) => category.id === targetSubcategoryId)?.name,
  ]
    .filter(Boolean)
    .join(" › ");

  function toggle(ticketId: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(ticketId)) next.delete(ticketId);
      else next.add(ticketId);
      return next;
    });
  }

  /** Neue (Unter-)Kategorie direkt aus dem Verschiebe-Dialog anlegen und wählen. */
  async function createTarget(parentId: string | null) {
    const parentName = parentId
      ? roots.find((category) => category.id === parentId)?.name
      : null;
    const name = (
      await promptDialog(
        parentName
          ? `Neue Unterkategorie in «${parentName}»:`
          : "Neue Kategorie:",
        { confirmLabel: "Anlegen", multiline: false },
      )
    )?.trim();
    if (!name) return;
    setMoving(true);
    setMoveError("");
    try {
      const id = await onCreateCategory(name, parentId);
      if (!id) throw new Error("Die Kategorie konnte nicht angelegt werden.");
      if (parentId) setTargetSubcategoryId(id);
      else {
        setTargetCategoryId(id);
        setTargetSubcategoryId("");
      }
      setMoveMessage(
        parentId
          ? `Unterkategorie «${name}» angelegt und gewählt.`
          : `Kategorie «${name}» angelegt und gewählt.`,
      );
    } catch (createError) {
      setMoveError(
        createError instanceof Error
          ? createError.message
          : "Die Kategorie konnte nicht angelegt werden.",
      );
    } finally {
      setMoving(false);
    }
  }

  async function move() {
    if (!supabase || !targetCategoryId || selected.size === 0) return;
    const count = selected.size;
    const confirmed = await confirmDialog(
      `${numberFormat.format(count)} ${count === 1 ? "Ticket" : "Tickets"} nach «${targetName}» verschieben?\nDie Änderung erscheint im Verlauf jedes Tickets.`,
      { confirmLabel: "Verschieben" },
    );
    if (!confirmed) return;
    setMoving(true);
    setMoveError("");
    setMoveMessage("");
    const { data, error } = await supabase.rpc("admin_move_ticket_categories", {
      p_tenant_id: tenantId,
      p_ticket_ids: [...selected],
      p_category_id: targetCategoryId,
      p_subcategory_id: targetSubcategoryId || null,
    });
    setMoving(false);
    if (error) {
      setMoveError(errorText(error));
      return;
    }
    const result = isRecord(data) ? data : {};
    const moved = typeof result.moved === "number" ? result.moved : 0;
    const unchanged =
      typeof result.unchanged === "number" ? result.unchanged : 0;
    const skipped = typeof result.skipped === "number" ? result.skipped : 0;
    setMoveMessage(
      [
        `${numberFormat.format(moved)} ${moved === 1 ? "Ticket" : "Tickets"} nach «${targetName}» verschoben.`,
        unchanged > 0
          ? `${numberFormat.format(unchanged)} waren bereits dort.`
          : "",
        skipped > 0
          ? `${numberFormat.format(skipped)} übersprungen (andere Abteilung oder gelöscht).`
          : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
    setSelected(new Set());
    setReloadKey((value) => value + 1);
    onMoved();
  }

  return (
    <div
      className="ticket-categories__backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      role="presentation"
    >
      <section
        aria-labelledby="ticket-categories-dialog-title"
        aria-modal="true"
        className="ticket-categories__dialog"
        role="dialog"
      >
        <header className="ticket-categories__dialog-head">
          <div>
            <p>
              {target.categoryId === null
                ? "Tickets ohne Kategorie"
                : target.isSubcategory
                  ? "Unterkategorie"
                  : "Kategorie"}{" "}
              · {periodLabel}
            </p>
            <h3 id="ticket-categories-dialog-title">{target.name}</h3>
          </div>
          <button
            aria-label="Schliessen"
            className="ticket-categories__close"
            onClick={onClose}
            type="button"
          >
            <X aria-hidden="true" size={18} />
          </button>
        </header>

        <div className="ticket-categories__dialog-bar">
          <div
            aria-label="Ansicht"
            className="segmented ticket-categories__mode"
            role="group"
          >
            <button
              aria-pressed={mode === "view"}
              className={mode === "view" ? "selected" : undefined}
              onClick={() => setMode("view")}
              type="button"
            >
              Ansehen
            </button>
            <button
              aria-pressed={mode === "move"}
              className={mode === "move" ? "selected" : undefined}
              onClick={() => setMode("move")}
              type="button"
            >
              <ArrowRightLeft aria-hidden="true" size={15} /> Verschieben
            </button>
          </div>
          {state.status === "ready" && tickets.length > 0 ? (
            <p className="ticket-categories__dialog-note">
              {state.total > tickets.length
                ? `Die neuesten ${numberFormat.format(tickets.length)} von ${numberFormat.format(state.total)} Tickets`
                : `${numberFormat.format(state.total)} ${state.total === 1 ? "Ticket" : "Tickets"}`}
            </p>
          ) : null}
        </div>

        {mode === "move" ? (
          <div className="ticket-categories__move">
            <label className="ticket-categories__select-all">
              <input
                checked={allSelected}
                disabled={tickets.length === 0 || moving}
                onChange={() =>
                  setSelected(
                    allSelected
                      ? new Set()
                      : new Set(tickets.map((ticket) => ticket.id)),
                  )
                }
                type="checkbox"
              />
              Alle auswählen ({numberFormat.format(selected.size)} gewählt)
            </label>
            <label className="ticket-categories__field">
              Nach Kategorie
              <select
                disabled={moving}
                onChange={(event) => {
                  if (event.target.value === NEW_OPTION) {
                    void createTarget(null);
                    return;
                  }
                  setTargetCategoryId(event.target.value);
                  setTargetSubcategoryId("");
                }}
                value={targetCategoryId}
              >
                <option value="">Kategorie wählen …</option>
                {roots.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                  </option>
                ))}
                <option value={NEW_OPTION}>+ Neue Kategorie …</option>
              </select>
            </label>
            <label className="ticket-categories__field">
              Unterkategorie
              <select
                disabled={moving || !targetCategoryId}
                onChange={(event) => {
                  if (event.target.value === NEW_OPTION) {
                    void createTarget(targetCategoryId);
                    return;
                  }
                  setTargetSubcategoryId(event.target.value);
                }}
                value={targetSubcategoryId}
              >
                <option value="">Ohne Unterkategorie</option>
                {subcategories.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                  </option>
                ))}
                <option value={NEW_OPTION}>+ Neue Unterkategorie …</option>
              </select>
            </label>
            <button
              className="primary-button"
              disabled={moving || !targetCategoryId || selected.size === 0}
              onClick={() => void move()}
              type="button"
            >
              {moving ? (
                <LoaderCircle
                  aria-hidden="true"
                  className="ticket-categories__spinner"
                  size={16}
                />
              ) : (
                <ArrowRightLeft aria-hidden="true" size={16} />
              )}
              {selected.size > 0
                ? `${numberFormat.format(selected.size)} verschieben`
                : "Verschieben"}
            </button>
          </div>
        ) : null}
        {moveError ? (
          <p className="error" role="alert">
            {moveError}
          </p>
        ) : null}
        {moveMessage ? (
          <p className="success" role="status">
            {moveMessage}
          </p>
        ) : null}

        {state.status === "loading" ? (
          <p className="ticket-categories__empty">Tickets werden geladen …</p>
        ) : state.status === "error" ? (
          <p className="error" role="alert">
            {state.message}
          </p>
        ) : tickets.length === 0 ? (
          <p className="ticket-categories__empty">Keine Tickets gefunden.</p>
        ) : (
          <ul className="ticket-categories__tickets">
            {tickets.map((ticket) => {
              const title = (
                <>
                  {ticket.ticketNumber ? (
                    <span>{ticket.ticketNumber}</span>
                  ) : null}
                  <strong>{ticket.subject || "Ohne Betreff"}</strong>
                </>
              );
              const checked = selected.has(ticket.id);
              return (
                <li
                  className={
                    mode === "move" && checked ? "is-selected" : undefined
                  }
                  key={ticket.id}
                >
                  <div className="ticket-categories__ticket-head">
                    {mode === "move" ? (
                      <label className="ticket-categories__ticket-pick">
                        <input
                          checked={checked}
                          disabled={moving}
                          onChange={() => toggle(ticket.id)}
                          type="checkbox"
                        />
                        {title}
                      </label>
                    ) : onOpenTicket ? (
                      <button
                        className="ticket-categories__ticket-open"
                        onClick={() => onOpenTicket(ticket.id)}
                        type="button"
                      >
                        {title}
                      </button>
                    ) : (
                      <span className="ticket-categories__ticket-open">
                        {title}
                      </span>
                    )}
                    {ticket.statusLabel ? (
                      <span
                        className={`ticket-categories__status${
                          ticket.statusClosed ? " is-closed" : ""
                        }`}
                      >
                        {ticket.statusLabel}
                      </span>
                    ) : null}
                  </div>
                  <p className="ticket-categories__ticket-meta">
                    {[
                      ticket.requesterName,
                      ticket.subcategoryName && !target.isSubcategory
                        ? ticket.subcategoryName
                        : null,
                      `Erstellt ${dateTimeFormat.format(new Date(ticket.createdAt))}`,
                      ticket.resolvedAt
                        ? `Gelöst ${dateTimeFormat.format(new Date(ticket.resolvedAt))}`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
