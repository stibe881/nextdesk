import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  BadgeCheck,
  CheckCircle2,
  Clock,
  EyeOff,
  IdCard,
  Link2,
  Mail,
  Plus,
  RefreshCw,
  Send,
  Settings,
  UserRoundSearch,
} from "lucide-react";

import { confirmDialog } from "./app-dialog";
import { supabase } from "./lib/supabase";

/**
 * Ein-/Austritte: Auswertung des täglichen Adaxes-Reports der Schnittstelle
 * Abacus → Adaxes (Migration 0414). Neu importierte Personen und
 * Importfehler erscheinen als Badges beim Eintrag, angepasste Personen als
 * Karte «Mutation aus Abacus» bis zur Bestätigung.
 */

/** Letzte Meldung an HR («HR melden», Migration 0422). */
export type AbacusHrNotice = {
  sentAt: string;
  sentByName: string | null;
  recipient: string;
  message: string;
  confirmedAt: string | null;
};

export type AbacusBadge = {
  entryId: string;
  importedAt: string | null;
  errorAt: string | null;
  errorStreak: number;
  errorOpen: boolean;
};

export type AbacusChange = {
  id: string;
  personName: string;
  displayName: string | null;
  email: string | null;
  jobTitle: string | null;
  department: string | null;
  inDirectory: boolean;
  entryId: string | null;
  receivedAt: string;
  status: "open" | "confirmed";
  confirmedAt: string | null;
  confirmedByName: string | null;
  hrNotice: AbacusHrNotice | null;
};

export type AbacusUnmatched = {
  id: string;
  /** «badge»: Mail «Ein neuer Badge wurde hinzugefügt» ohne passenden Eintritt. */
  section: "imported" | "error" | "badge";
  badgeNumber?: string | null;
  personName: string;
  inDirectory: boolean;
  receivedAt: string;
  hrNotice?: AbacusHrNotice | null;
};

export type AbacusOverview = {
  canReview: boolean;
  /** Adresse der Personalabteilung für «HR melden» (null: nicht hinterlegt). */
  hrEmail: string | null;
  lastRun: {
    receivedAt: string;
    imported: number;
    changed: number;
    errors: number;
  } | null;
  reportMissing: boolean;
  badges: AbacusBadge[];
  changes: AbacusChange[];
  unmatched: AbacusUnmatched[];
  upcomingWithoutImport: string[];
};

type Row = Record<string, unknown>;

function isRow(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter(isRow) : [];
}

function hrNotice(value: unknown): AbacusHrNotice | null {
  if (!isRow(value)) return null;
  const sentAt = text(value.sentAt);
  const recipient = text(value.recipient);
  const message = text(value.message);
  return sentAt && recipient && message
    ? {
        sentAt,
        sentByName: text(value.sentByName),
        recipient,
        message,
        confirmedAt: text(value.confirmedAt),
      }
    : null;
}

/** Antwort von `abacus_import_overview` (tolerant, fehlerhafte Zeilen fallen weg). */
export function parseAbacusOverview(value: unknown): AbacusOverview | null {
  if (!isRow(value)) return null;
  const last = isRow(value.lastRun) ? value.lastRun : null;
  return {
    canReview: value.canReview === true,
    hrEmail: text(value.hrEmail),
    lastRun:
      last && text(last.receivedAt)
        ? {
            receivedAt: text(last.receivedAt)!,
            imported: Number(last.imported) || 0,
            changed: Number(last.changed) || 0,
            errors: Number(last.errors) || 0,
          }
        : null,
    reportMissing: value.reportMissing === true,
    badges: rows(value.badges).flatMap((row): AbacusBadge[] =>
      text(row.entryId)
        ? [
            {
              entryId: text(row.entryId)!,
              importedAt: text(row.importedAt),
              errorAt: text(row.errorAt),
              errorStreak: Number(row.errorStreak) || 0,
              errorOpen: row.errorOpen === true,
            },
          ]
        : [],
    ),
    changes: rows(value.changes).flatMap((row): AbacusChange[] =>
      text(row.id) && text(row.personName) && text(row.receivedAt)
        ? [
            {
              id: text(row.id)!,
              personName: text(row.personName)!,
              displayName: text(row.displayName),
              email: text(row.email),
              jobTitle: text(row.jobTitle),
              department: text(row.department),
              inDirectory: row.inDirectory === true,
              entryId: text(row.entryId),
              receivedAt: text(row.receivedAt)!,
              status: row.status === "confirmed" ? "confirmed" : "open",
              confirmedAt: text(row.confirmedAt),
              confirmedByName: text(row.confirmedByName),
              hrNotice: hrNotice(row.hrNotice),
            },
          ]
        : [],
    ),
    unmatched: rows(value.unmatched)
      .flatMap((row): AbacusUnmatched[] =>
        text(row.id) &&
        text(row.personName) &&
        text(row.receivedAt) &&
        (row.section === "imported" || row.section === "error")
          ? [
              {
                id: text(row.id)!,
                section: row.section,
                personName: text(row.personName)!,
                inDirectory: row.inDirectory === true,
                receivedAt: text(row.receivedAt)!,
                hrNotice: hrNotice(row.hrNotice),
              },
            ]
          : [],
      )
      .concat(
        rows(value.unmatchedBadges).flatMap((row): AbacusUnmatched[] =>
          text(row.id) &&
          text(row.personName) &&
          text(row.badgeNumber) &&
          text(row.receivedAt)
            ? [
                {
                  id: text(row.id)!,
                  section: "badge",
                  personName: text(row.personName)!,
                  badgeNumber: text(row.badgeNumber),
                  inDirectory: false,
                  receivedAt: text(row.receivedAt)!,
                },
              ]
            : [],
        ),
      ),
    upcomingWithoutImport: Array.isArray(value.upcomingWithoutImport)
      ? value.upcomingWithoutImport.filter(
          (id): id is string => typeof id === "string",
        )
      : [],
  };
}

const dateFormat = new Intl.DateTimeFormat("de-CH", {
  day: "2-digit",
  month: "2-digit",
  timeZone: "Europe/Zurich",
});
const dateTimeFormat = new Intl.DateTimeFormat("de-CH", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Zurich",
});

export function shortDate(value: string): string {
  return dateFormat.format(new Date(value));
}

/**
 * Lädt die Abacus-Übersicht; ohne Berechtigung bleibt sie leer (null).
 * `refreshKey` lädt neu, sobald sich die Ein-/Austritte geändert haben
 * (null: noch nicht laden).
 */
export function useAbacusOverview(tenantId: string, refreshKey: unknown) {
  const [overview, setOverview] = useState<AbacusOverview | null>(null);
  const reload = useCallback(async () => {
    if (!supabase) return;
    const { data, error } = await supabase.rpc("abacus_import_overview", {
      p_tenant_id: tenantId,
    });
    setOverview(error ? null : parseAbacusOverview(data));
  }, [tenantId]);
  useEffect(() => {
    if (refreshKey === null) return;
    void reload();
  }, [refreshKey, reload]);
  return { overview, reload };
}

/** Badges beim Ein-/Austritt: «In Abacus erfasst», «Importfehler», Hinweis. */
export function AbacusEntryBadges({
  badge,
  upcomingWithoutImport,
}: {
  badge: AbacusBadge | undefined;
  upcomingWithoutImport: boolean;
}) {
  return (
    <>
      {badge?.importedAt ? (
        <span
          className="onboarding-abacus__badge onboarding-abacus__badge--ok"
          title="Laut Adaxes-Report von Abacus importiert"
        >
          <BadgeCheck aria-hidden="true" size={12} />
          In Abacus erfasst · {shortDate(badge.importedAt)}
        </span>
      ) : null}
      {badge?.errorAt && badge.errorOpen ? (
        <span
          className="onboarding-abacus__badge onboarding-abacus__badge--error"
          title="Im letzten Adaxes-Report unter «import errors» aufgeführt"
        >
          <AlertTriangle aria-hidden="true" size={12} />
          Importfehler
          {badge.errorStreak > 1
            ? ` seit ${badge.errorStreak} Reports`
            : ` · ${shortDate(badge.errorAt)}`}
        </span>
      ) : null}
      {upcomingWithoutImport ? (
        <span
          className="onboarding-abacus__badge onboarding-abacus__badge--warn"
          title="Der Eintritt ist bald, die Person ist aber noch nicht in Abacus erfasst."
        >
          <Clock aria-hidden="true" size={12} />
          Noch nicht in Abacus
        </span>
      ) : null}
    </>
  );
}

function rpcErrorText(error: unknown): string {
  const message =
    typeof error === "object" && error !== null && "message" in error
      ? String((error as { message: unknown }).message)
      : "";
  if (message.includes("abacus_review_denied"))
    return "Für Abacus-Importe fehlt die Berechtigung «Abacus-Importe prüfen und Mutationen bestätigen».";
  if (message.includes("abacus_hr_email_missing"))
    return "Es ist keine HR-Adresse hinterlegt. Bitte unter «Einstellungen» im Abacus-Import erfassen.";
  if (message.includes("abacus_hr_email_invalid"))
    return "Die HR-Adresse ist keine gültige E-Mail-Adresse.";
  if (message.includes("abacus_mail_channel_missing"))
    return "Es ist kein aktives Exchange-Postfach verbunden, über das die Mail gesendet werden kann.";
  if (message.includes("abacus_hr_message_invalid"))
    return "Bitte einen Text eingeben (höchstens 4000 Zeichen).";
  if (message.includes("abacus_item_not_found"))
    return "Dieser Eintrag ist nicht mehr offen. Bitte neu laden.";
  return "Die Aktion ist nicht gelungen. Bitte erneut versuchen.";
}

/** «HR melden»: Text erfassen und an die Personalabteilung senden. */
function AbacusHrNoticeAction({
  tenantId,
  itemId,
  personName,
  hrEmail,
  notice,
  onSent,
}: {
  tenantId: string;
  itemId: string;
  personName: string;
  hrEmail: string | null;
  notice: AbacusHrNotice | null | undefined;
  onSent: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function send() {
    if (!supabase || pending || !message.trim()) return;
    setPending(true);
    setError("");
    const { error: rpcError } = await supabase.rpc("send_abacus_hr_notice", {
      p_tenant_id: tenantId,
      p_item_id: itemId,
      p_message: message.trim(),
    });
    setPending(false);
    if (rpcError) {
      setError(rpcErrorText(rpcError));
      return;
    }
    setOpen(false);
    setMessage("");
    await onSent();
  }

  return (
    <div className="onboarding-abacus__hr">
      {notice && !open ? (
        <p className="onboarding-abacus__hr-sent">
          <Mail aria-hidden="true" size={14} />
          An HR gemeldet am {shortDate(notice.sentAt)}
          {notice.sentByName ? ` von ${notice.sentByName}` : ""} · wartet auf
          Bestätigung
        </p>
      ) : null}
      {open ? (
        <div className="onboarding-abacus__hr-form">
          <label>
            {`Was muss bei ${personName} angepasst werden?`}
            <textarea
              autoFocus
              disabled={pending}
              maxLength={4000}
              onChange={(event) => setMessage(event.target.value)}
              rows={4}
              value={message}
            />
          </label>
          <p className="onboarding-abacus__muted">
            {hrEmail
              ? `Geht an ${hrEmail}, mit dem Button «Anpassung bestätigen».`
              : "Es ist noch keine HR-Adresse hinterlegt (Einstellungen)."}
          </p>
          {error ? (
            <p className="form-message form-message--error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="onboarding-abacus__actions">
            <button
              className="primary-button"
              disabled={pending || !message.trim() || !hrEmail}
              onClick={() => void send()}
              type="button"
            >
              <Send aria-hidden="true" size={15} />
              {pending ? "Wird gesendet …" : "Senden"}
            </button>
            <button
              className="secondary-button"
              disabled={pending}
              onClick={() => {
                setOpen(false);
                setError("");
              }}
              type="button"
            >
              Abbrechen
            </button>
          </div>
        </div>
      ) : (
        <div className="onboarding-abacus__actions">
          <button
            className={notice ? "secondary-button" : "primary-button"}
            onClick={() => setOpen(true)}
            type="button"
          >
            <Mail aria-hidden="true" size={15} />
            {notice ? "Erneut an HR melden" : "HR melden"}
          </button>
        </div>
      )}
    </div>
  );
}

/** Einstellungen: HR-Adresse und Personen, die nie erscheinen. */
function AbacusImportSettings({
  tenantId,
  onSaved,
  onClose,
}: {
  tenantId: string;
  onSaved: () => Promise<void>;
  onClose: () => void;
}) {
  const [hrEmail, setHrEmail] = useState("");
  const [ignored, setIgnored] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!supabase) return;
    void supabase
      .rpc("abacus_import_settings_get", { p_tenant_id: tenantId })
      .then(({ data, error: loadError }) => {
        if (loadError) {
          setError(rpcErrorText(loadError));
          return;
        }
        const row = isRow(data) ? data : {};
        setHrEmail(text(row.hrEmail) ?? "");
        setIgnored(
          Array.isArray(row.ignoredNames)
            ? row.ignoredNames
                .filter((name): name is string => typeof name === "string")
                .join("\n")
            : "",
        );
        setLoaded(true);
      });
  }, [tenantId]);

  async function save() {
    if (!supabase || pending) return;
    setPending(true);
    setError("");
    const { error: saveError } = await supabase.rpc(
      "abacus_import_settings_save",
      {
        p_tenant_id: tenantId,
        p_hr_email: hrEmail.trim() || null,
        p_ignored_names: ignored
          .split("\n")
          .map((name) => name.trim())
          .filter(Boolean),
      },
    );
    setPending(false);
    if (saveError) {
      setError(rpcErrorText(saveError));
      return;
    }
    await onSaved();
    onClose();
  }

  return (
    <div className="onboarding-abacus__settings">
      <h4>Einstellungen</h4>
      <label>
        E-Mail-Adresse der Personalabteilung (HR)
        <input
          disabled={!loaded || pending}
          inputMode="email"
          onChange={(event) => setHrEmail(event.target.value)}
          placeholder="personal@example.ch"
          type="email"
          value={hrEmail}
        />
      </label>
      <label>
        Nie anzeigen (eine Person pro Zeile, Name wie im Report)
        <textarea
          disabled={!loaded || pending}
          onChange={(event) => setIgnored(event.target.value)}
          rows={3}
          value={ignored}
        />
      </label>
      {error ? (
        <p className="form-message form-message--error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="onboarding-abacus__actions">
        <button
          className="primary-button"
          disabled={!loaded || pending}
          onClick={() => void save()}
          type="button"
        >
          {pending ? "Wird gespeichert …" : "Speichern"}
        </button>
        <button
          className="secondary-button"
          disabled={pending}
          onClick={onClose}
          type="button"
        >
          Abbrechen
        </button>
      </div>
    </div>
  );
}

type EntryOption = {
  id: string;
  employeeName: string;
  kind: string;
  kindLabel: string;
};

/** Bereich «Abacus-Import» oberhalb der Liste der Ein-/Austritte. */
export function AbacusImportPanel({
  tenantId,
  overview,
  entries,
  onReload,
  onPlanEntry,
  onOpenEntry,
}: {
  tenantId: string;
  overview: AbacusOverview;
  entries: readonly EntryOption[];
  onReload: () => Promise<void>;
  /** Öffnet das Formular für einen Eintritt bzw. eine Mutation mit Namen. */
  onPlanEntry: (name: string, kind: "onboarding" | "change") => void;
  onOpenEntry: (entryId: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [showDone, setShowDone] = useState(false);
  const [assignFor, setAssignFor] = useState<string | null>(null);
  const [assignEntry, setAssignEntry] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);

  const run = async (
    key: string,
    call: () => PromiseLike<{ error: unknown }>,
  ) => {
    setBusy(key);
    setError("");
    const { error: rpcError } = await call();
    setBusy(null);
    if (rpcError) {
      setError(rpcErrorText(rpcError));
      return;
    }
    await onReload();
  };

  if (!supabase) return null;
  const client = supabase;
  const openChanges = overview.changes.filter(
    (change) => change.status === "open",
  );
  const doneChanges = overview.changes.filter(
    (change) => change.status === "confirmed",
  );
  const last = overview.lastRun;

  if (!last && overview.changes.length === 0 && overview.unmatched.length === 0)
    return null;

  return (
    <section
      aria-labelledby="onboarding-abacus-heading"
      className="onboarding-abacus"
    >
      <header className="onboarding-abacus__head">
        <div>
          <p className="eyebrow">Schnittstelle Abacus → Adaxes</p>
          <h3 id="onboarding-abacus-heading">Abacus-Import</h3>
          <p className="onboarding-abacus__status">
            {last
              ? `Letzter Report ${dateTimeFormat.format(new Date(last.receivedAt))}: ${last.imported} neu importiert, ${last.changed} angepasst, ${last.errors} mit Fehler.`
              : "Noch kein Report eingegangen."}
          </p>
        </div>
        <div className="onboarding-abacus__head-actions">
          {overview.canReview ? (
            <button
              aria-expanded={settingsOpen}
              aria-label="Einstellungen zum Abacus-Import"
              className="icon-button"
              onClick={() => setSettingsOpen((current) => !current)}
              title="Einstellungen (HR-Adresse, nie anzeigen)"
              type="button"
            >
              <Settings aria-hidden="true" size={15} />
            </button>
          ) : null}
          <button
            aria-label="Abacus-Import neu laden"
            className="icon-button"
            onClick={() => void onReload()}
            title="Neu laden"
            type="button"
          >
            <RefreshCw aria-hidden="true" size={15} />
          </button>
        </div>
      </header>
      {settingsOpen && overview.canReview ? (
        <AbacusImportSettings
          onClose={() => setSettingsOpen(false)}
          onSaved={onReload}
          tenantId={tenantId}
        />
      ) : null}

      {overview.reportMissing ? (
        <p className="onboarding-abacus__alert" role="status">
          <AlertTriangle aria-hidden="true" size={16} />
          Heute ist noch kein Adaxes-Report eingegangen. Bitte die Schnittstelle
          Abacus → Adaxes prüfen.
        </p>
      ) : null}
      {error ? (
        <p className="form-message form-message--error" role="alert">
          {error}
        </p>
      ) : null}

      {openChanges.length > 0 || doneChanges.length > 0 ? (
        <div className="onboarding-abacus__block">
          <h4>
            Mutationen aus Abacus{" "}
            <span className="onboarding-abacus__count">
              {openChanges.length} offen
            </span>
          </h4>
          <div className="onboarding-abacus__cards">
            {openChanges.map((change) => (
              <article className="onboarding-abacus__card" key={change.id}>
                <div className="onboarding-abacus__card-head">
                  <strong>{change.displayName ?? change.personName}</strong>
                  <span>angepasst am {shortDate(change.receivedAt)}</span>
                </div>
                {change.inDirectory ? (
                  <ul className="onboarding-abacus__facts">
                    {change.jobTitle ? <li>{change.jobTitle}</li> : null}
                    {change.department ? <li>{change.department}</li> : null}
                    {change.email ? <li>{change.email}</li> : null}
                  </ul>
                ) : (
                  <p className="onboarding-abacus__hint">
                    <UserRoundSearch aria-hidden="true" size={14} />
                    In Entra nicht gefunden (Name im Report: «
                    {change.personName}»).
                  </p>
                )}
                {overview.canReview ? (
                  <AbacusHrNoticeAction
                    hrEmail={overview.hrEmail}
                    itemId={change.id}
                    notice={change.hrNotice}
                    onSent={onReload}
                    personName={change.displayName ?? change.personName}
                    tenantId={tenantId}
                  />
                ) : null}
              </article>
            ))}
          </div>
          {doneChanges.length > 0 ? (
            <details
              className="onboarding-abacus__done"
              onToggle={(event) =>
                setShowDone((event.target as HTMLDetailsElement).open)
              }
              open={showDone}
            >
              <summary>Erledigt ({doneChanges.length})</summary>
              <ul>
                {doneChanges.map((change) => (
                  <li key={change.id}>
                    <CheckCircle2 aria-hidden="true" size={14} />
                    <span>
                      <strong>{change.displayName ?? change.personName}</strong>{" "}
                      · angepasst am {shortDate(change.receivedAt)} · bestätigt
                      {change.confirmedAt
                        ? ` am ${shortDate(change.confirmedAt)}`
                        : ""}
                      {change.confirmedByName
                        ? ` von ${change.confirmedByName}`
                        : change.hrNotice?.confirmedAt
                          ? " von HR"
                          : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}

      {overview.unmatched.length > 0 ? (
        <div className="onboarding-abacus__block">
          <h4>
            In nextDesk nicht gefunden{" "}
            <span className="onboarding-abacus__count onboarding-abacus__count--warn">
              {overview.unmatched.length}
            </span>
          </h4>
          <p className="onboarding-abacus__hint">
            Diese Personen stehen im Report oder in einer Badge-Meldung, haben
            aber keinen passenden Ein- oder Austritt in nextDesk.
          </p>
          <ul className="onboarding-abacus__unmatched">
            {overview.unmatched.map((item) => (
              <li key={item.id}>
                <div className="onboarding-abacus__unmatched-name">
                  <strong>{item.personName}</strong>
                  <span
                    className={`onboarding-abacus__badge onboarding-abacus__badge--${item.section === "error" ? "error" : "ok"}`}
                  >
                    {item.section === "badge" ? (
                      <>
                        <IdCard aria-hidden="true" size={12} />
                        Badge {item.badgeNumber}
                      </>
                    ) : item.section === "error" ? (
                      <>
                        <AlertTriangle aria-hidden="true" size={12} />
                        Importfehler
                      </>
                    ) : (
                      <>
                        <BadgeCheck aria-hidden="true" size={12} />
                        In Abacus erfasst
                      </>
                    )}{" "}
                    · {shortDate(item.receivedAt)}
                  </span>
                  {item.inDirectory ? (
                    <span className="onboarding-abacus__muted">
                      Konto in Entra vorhanden
                    </span>
                  ) : null}
                </div>
                {overview.canReview ? (
                  assignFor === item.id ? (
                    <div className="onboarding-abacus__actions">
                      <select
                        aria-label={`Ein- oder Austritt für ${item.personName} wählen`}
                        onChange={(event) => setAssignEntry(event.target.value)}
                        value={assignEntry}
                      >
                        <option value="">Ein-/Austritt wählen …</option>
                        {entries
                          .filter(
                            (entry) =>
                              item.section !== "badge" ||
                              entry.kind === "onboarding",
                          )
                          .map((entry) => (
                            <option key={entry.id} value={entry.id}>
                              {entry.employeeName} ({entry.kindLabel})
                            </option>
                          ))}
                      </select>
                      <button
                        className="primary-button"
                        disabled={!assignEntry || busy !== null}
                        onClick={() =>
                          void run(`assign:${item.id}`, () =>
                            item.section === "badge"
                              ? client.rpc("assign_onboarding_badge", {
                                  p_tenant_id: tenantId,
                                  p_event_id: item.id,
                                  p_entry_id: assignEntry,
                                })
                              : client.rpc("assign_abacus_item", {
                                  p_tenant_id: tenantId,
                                  p_item_id: item.id,
                                  p_entry_id: assignEntry,
                                }),
                          ).then(() => {
                            setAssignFor(null);
                            setAssignEntry("");
                          })
                        }
                        type="button"
                      >
                        Zuordnen
                      </button>
                      <button
                        className="secondary-button"
                        onClick={() => setAssignFor(null)}
                        type="button"
                      >
                        Abbrechen
                      </button>
                    </div>
                  ) : (
                    <div className="onboarding-abacus__actions">
                      {item.section !== "badge" ? (
                        <AbacusHrNoticeAction
                          hrEmail={overview.hrEmail}
                          itemId={item.id}
                          notice={item.hrNotice}
                          onSent={onReload}
                          personName={item.personName}
                          tenantId={tenantId}
                        />
                      ) : null}
                      <button
                        className="secondary-button"
                        disabled={entries.length === 0 || busy !== null}
                        onClick={() => {
                          setAssignFor(item.id);
                          setAssignEntry("");
                        }}
                        type="button"
                      >
                        <Link2 aria-hidden="true" size={15} />
                        Zuordnen
                      </button>
                      <button
                        className="secondary-button"
                        onClick={() =>
                          onPlanEntry(item.personName, "onboarding")
                        }
                        type="button"
                      >
                        <Plus aria-hidden="true" size={15} />
                        Eintritt planen
                      </button>
                      <button
                        className="secondary-button"
                        disabled={busy !== null}
                        onClick={() =>
                          void (async () => {
                            if (
                              await confirmDialog(
                                `«${item.personName}» ausblenden?\n\nDie Person erscheint nicht mehr unter «In nextDesk nicht gefunden». Das ist sinnvoll für Personen ohne IT-Konto.`,
                                { confirmLabel: "Ausblenden" },
                              )
                            ) {
                              await run(`dismiss:${item.id}`, () =>
                                item.section === "badge"
                                  ? client.rpc("dismiss_onboarding_badge", {
                                      p_tenant_id: tenantId,
                                      p_event_id: item.id,
                                    })
                                  : client.rpc("dismiss_abacus_item", {
                                      p_tenant_id: tenantId,
                                      p_item_id: item.id,
                                    }),
                              );
                            }
                          })()
                        }
                        type="button"
                      >
                        <EyeOff aria-hidden="true" size={15} />
                        Ausblenden
                      </button>
                    </div>
                  )
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {overview.upcomingWithoutImport.length > 0 ? (
        <div className="onboarding-abacus__block">
          <h4>
            Eintritte bald, aber noch nicht in Abacus{" "}
            <span className="onboarding-abacus__count onboarding-abacus__count--warn">
              {overview.upcomingWithoutImport.length}
            </span>
          </h4>
          <ul className="onboarding-abacus__upcoming">
            {overview.upcomingWithoutImport.map((entryId) => {
              const entry = entries.find((option) => option.id === entryId);
              return (
                <li key={entryId}>
                  <button
                    className="text-button"
                    onClick={() => onOpenEntry(entryId)}
                    type="button"
                  >
                    {entry?.employeeName ?? "Eintritt"}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
