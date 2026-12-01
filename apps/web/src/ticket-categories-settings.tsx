import {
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

type Overview = {
  departments: Department[];
  categories: Category[];
  uncategorizedInPeriod: number;
};

type CategoryTicket = {
  id: string;
  ticketNumber: string | null;
  subject: string | null;
  createdAt: string;
  resolvedAt: string | null;
  statusLabel: string | null;
  statusClosed: boolean;
  subcategoryName: string | null;
  requesterName: string | null;
};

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
  const [message, setMessage] = useState("");
  const [newName, setNewName] = useState("");
  const [ticketList, setTicketList] = useState<Category | null>(null);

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
            disabled={category.ticketsInPeriod === 0}
            onClick={() => setTicketList(category)}
            title="Tickets im Zeitraum anzeigen"
            type="button"
          >
            <strong>{numberFormat.format(category.ticketsInPeriod)}</strong>
            <span>
              {category.ticketsInPeriod === 1 ? "Ticket" : "Tickets"}
              {category.openInPeriod > 0
                ? ` · ${numberFormat.format(category.openInPeriod)} offen`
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
          category={ticketList}
          from={fromIso}
          onClose={() => setTicketList(null)}
          onOpenTicket={onOpenTicket}
          periodLabel={`${dateFormat.format(period.from)} – ${dateFormat.format(
            new Date(period.to.getTime() - 60_001),
          )}`}
          tenantId={tenantId}
          to={toIso}
        />
      ) : null}
    </section>
  );
}

function CategoryTicketsDialog({
  category,
  from,
  to,
  periodLabel,
  tenantId,
  onClose,
  onOpenTicket,
}: {
  category: Category;
  from: string;
  to: string;
  periodLabel: string;
  tenantId: string;
  onClose: () => void;
  onOpenTicket?: ((ticketId: string) => void) | undefined;
}) {
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; message: string }
    | { status: "ready"; total: number; tickets: CategoryTicket[] }
  >({ status: "loading" });

  useEffect(() => {
    let active = true;
    if (!supabase) return;
    void supabase
      .rpc("admin_ticket_category_tickets", {
        p_tenant_id: tenantId,
        p_category_id: category.id,
        p_from: from,
        p_to: to,
      })
      .then(({ data, error }) => {
        if (!active) return;
        if (error) setState({ status: "error", message: errorText(error) });
        else setState({ status: "ready", ...parseTickets(data) });
      });
    return () => {
      active = false;
    };
  }, [tenantId, category.id, from, to]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector(".ticket-detail"))
        onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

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
              {category.parentId ? "Unterkategorie" : "Kategorie"} ·{" "}
              {periodLabel}
            </p>
            <h3 id="ticket-categories-dialog-title">{category.name}</h3>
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
        {state.status === "loading" ? (
          <p className="ticket-categories__empty">Tickets werden geladen …</p>
        ) : state.status === "error" ? (
          <p className="error" role="alert">
            {state.message}
          </p>
        ) : state.tickets.length === 0 ? (
          <p className="ticket-categories__empty">Keine Tickets gefunden.</p>
        ) : (
          <>
            <p className="ticket-categories__dialog-note">
              {state.total > state.tickets.length
                ? `Die neuesten ${numberFormat.format(state.tickets.length)} von ${numberFormat.format(state.total)} Tickets`
                : `${numberFormat.format(state.total)} ${state.total === 1 ? "Ticket" : "Tickets"}`}
            </p>
            <ul className="ticket-categories__tickets">
              {state.tickets.map((ticket) => {
                const title = (
                  <>
                    {ticket.ticketNumber ? (
                      <span>{ticket.ticketNumber}</span>
                    ) : null}
                    <strong>{ticket.subject || "Ohne Betreff"}</strong>
                  </>
                );
                return (
                  <li key={ticket.id}>
                    <div className="ticket-categories__ticket-head">
                      {onOpenTicket ? (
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
                        ticket.subcategoryName && !category.parentId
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
          </>
        )}
      </section>
    </div>
  );
}
