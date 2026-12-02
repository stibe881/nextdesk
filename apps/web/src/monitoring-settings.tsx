import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  Activity,
  BellRing,
  Copy,
  KeyRound,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";

import { tn } from "./lib/formality";
import { functionErrorMessage } from "./lib/function-error";
import { supabase } from "./lib/supabase";

type CreateOn = "down" | "down_and_warning";

export type MonitoringConfig = {
  configured: boolean;
  enabled: boolean;
  teamId: string | null;
  createOn: CreateOn;
  setServiceStatus: boolean;
  realertMinutes: number;
  groupDependencies: boolean;
  suppressInMaintenance: boolean;
  /** Publish outages that affect services (banner, status page). */
  publishIncidents: boolean;
  hasToken: boolean;
  tokenRotatedAt: string | null;
  lastReceivedAt: string | null;
};

export type MonitoringAlert = {
  id: string;
  deviceName: string | null;
  sensorName: string | null;
  ticketNumber: string | null;
  state: "open" | "resolved";
  lastStatus: string | null;
  lastMessage: string | null;
  eventCount: number;
  openedAt: string;
  resolvedAt: string | null;
};

type Option = { id: string; name: string };
type TeamOption = { id: string; name: string; departmentId: string | null };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function responseData(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || !isRecord(value.data)) {
    throw new Error("Die Serverantwort ist unvollständig.");
  }
  return value.data;
}

export function parseMonitoringConfig(value: unknown): MonitoringConfig | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.enabled !== "boolean" ||
    typeof value.setServiceStatus !== "boolean" ||
    typeof value.hasToken !== "boolean" ||
    (value.createOn !== "down" && value.createOn !== "down_and_warning")
  ) {
    return null;
  }
  const text = (entry: unknown) => (typeof entry === "string" ? entry : null);
  return {
    configured: value.configured === true,
    enabled: value.enabled,
    teamId: text(value.teamId),
    createOn: value.createOn,
    setServiceStatus: value.setServiceStatus,
    realertMinutes:
      typeof value.realertMinutes === "number" ? value.realertMinutes : 15,
    groupDependencies: value.groupDependencies !== false,
    suppressInMaintenance: value.suppressInMaintenance !== false,
    publishIncidents: value.publishIncidents === true,
    hasToken: value.hasToken,
    tokenRotatedAt: text(value.tokenRotatedAt),
    lastReceivedAt: text(value.lastReceivedAt),
  };
}

function parseAlerts(value: unknown): MonitoringAlert[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string") return [];
    const text = (field: unknown) => (typeof field === "string" ? field : null);
    return [
      {
        id: entry.id,
        deviceName: text(entry.deviceName),
        sensorName: text(entry.sensorName),
        ticketNumber: text(entry.ticketNumber),
        state: entry.state === "resolved" ? "resolved" : "open",
        lastStatus: text(entry.lastStatus),
        lastMessage: text(entry.lastMessage),
        eventCount: typeof entry.eventCount === "number" ? entry.eventCount : 1,
        openedAt: text(entry.openedAt) ?? "",
        resolvedAt: text(entry.resolvedAt),
      },
    ];
  });
}

function dateLabel(value: string | null): string {
  if (!value) return "noch nie";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "unbekannt"
    : date.toLocaleString("de-CH", {
        dateStyle: "medium",
        timeStyle: "short",
      });
}

function invokeMonitoring(options: { body: Record<string, unknown> }) {
  if (!supabase) {
    throw new Error("Die Verbindung zu nextDesk ist nicht konfiguriert.");
  }
  return supabase.functions.invoke<unknown>("monitoring-integrations", options);
}

async function copyText(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.append(textarea);
  textarea.select();
  document.execCommand("copy");
  textarea.remove();
}

function parseTeams(payload: Record<string, unknown>): {
  departments: Option[];
  teams: TeamOption[];
} {
  const list = (value: unknown) =>
    (Array.isArray(value) ? value : []).filter(
      (entry): entry is Record<string, unknown> =>
        isRecord(entry) &&
        typeof entry.id === "string" &&
        typeof entry.name === "string",
    );
  return {
    departments: list(payload.departments).map((entry) => ({
      id: entry.id as string,
      name: entry.name as string,
    })),
    teams: list(payload.teams).map((entry) => ({
      id: entry.id as string,
      name: entry.name as string,
      departmentId:
        typeof entry.departmentId === "string" ? entry.departmentId : null,
    })),
  };
}

async function loadMonitoringSettings(tenantId: string) {
  const { data, error } = await invokeMonitoring({
    body: { type: "get", tenantId },
  });
  if (error) throw error;
  const payload = responseData(data);
  const config = parseMonitoringConfig(payload.config);
  if (!config) throw new Error("Die Konfiguration ist unvollständig.");
  return { config, payload };
}

async function saveMonitoringConfig(
  tenantId: string,
  config: MonitoringConfig,
  // Only the alerting form sets this; the notices are published in the name
  // of whoever switches it on, so the PRTG form must not resend it.
  publishIncidents?: boolean,
): Promise<MonitoringConfig | null> {
  const { data, error } = await invokeMonitoring({
    body: {
      type: "save",
      tenantId,
      config: {
        enabled: config.enabled,
        teamId: config.teamId,
        createOn: config.createOn,
        setServiceStatus: config.setServiceStatus,
        realertMinutes: config.realertMinutes,
        groupDependencies: config.groupDependencies,
        suppressInMaintenance: config.suppressInMaintenance,
        ...(publishIncidents === undefined ? {} : { publishIncidents }),
      },
    },
  });
  if (error) throw error;
  return parseMonitoringConfig(responseData(data).config);
}

/**
 * Alerting for incidents from monitoring: who is alerted, when an incident
 * opens and how it affects the system status. One setting for the own
 * monitoring (probes) and for PRTG.
 */
export function MonitoringAlertingSettings({ tenantId }: { tenantId: string }) {
  const [loaded, setLoaded] = useState<MonitoringConfig | null>(null);
  const [departments, setDepartments] = useState<Option[]>([]);
  const [teams, setTeams] = useState<TeamOption[]>([]);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [teamId, setTeamId] = useState("");
  const [createOn, setCreateOn] = useState<CreateOn>("down");
  const [setServiceStatus, setSetServiceStatus] = useState(false);
  const [realertMinutes, setRealertMinutes] = useState(15);
  const [groupDependencies, setGroupDependencies] = useState(true);
  const [suppressInMaintenance, setSuppressInMaintenance] = useState(true);
  const [publishIncidents, setPublishIncidents] = useState(false);

  const apply = useCallback((next: MonitoringConfig) => {
    setLoaded(next);
    setTeamId(next.teamId ?? "");
    setCreateOn(next.createOn);
    setSetServiceStatus(next.setServiceStatus);
    setRealertMinutes(next.realertMinutes);
    setGroupDependencies(next.groupDependencies);
    setSuppressInMaintenance(next.suppressInMaintenance);
    setPublishIncidents(next.publishIncidents);
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadMonitoringSettings(tenantId)
      .then(({ config, payload }) => {
        if (cancelled) return;
        apply(config);
        const options = parseTeams(payload);
        setDepartments(options.departments);
        setTeams(options.teams);
      })
      .catch(async (error) => {
        const text = await functionErrorMessage(
          error,
          "Die Alarmierung konnte nicht geladen werden.",
        );
        if (!cancelled) setMessage(text);
      });
    return () => {
      cancelled = true;
    };
  }, [apply, tenantId]);

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setMessage("");
    try {
      // «PRTG-Meldungen verarbeiten» belongs to the PRTG form; keep it.
      const current = await loadMonitoringSettings(tenantId);
      const next = await saveMonitoringConfig(
        tenantId,
        {
          ...current.config,
          teamId: teamId || null,
          createOn,
          setServiceStatus,
          realertMinutes,
          groupDependencies,
          suppressInMaintenance,
          publishIncidents,
        },
        publishIncidents,
      );
      if (next) apply(next);
      setMessage("Die Alarmierung wurde gespeichert.");
    } catch (error) {
      setMessage(
        await functionErrorMessage(
          error,
          "Die Alarmierung konnte nicht gespeichert werden.",
        ),
      );
    } finally {
      setSaving(false);
    }
  }

  const departmentNames = new Map(
    departments.map((department) => [department.id, department.name]),
  );
  return (
    <section
      aria-busy={loaded === null || saving}
      aria-labelledby="monitoring-alerting-heading"
      className="asset-intune-settings monitoring-settings panel"
    >
      <div className="panel-heading asset-intune-settings__heading">
        <div>
          <span className="eyebrow">MONITORING</span>
          <h2 id="monitoring-alerting-heading">Alarmierung</h2>
          <p>
            Gilt für Störungen aus der eigenen Überwachung (Sonden): wer
            alarmiert wird, wann eine Störung geöffnet wird und wie sie den
            Systemstatus verändert.
          </p>
        </div>
        <BellRing aria-hidden="true" size={25} />
      </div>
      {loaded === null && !message ? <p>Konfiguration wird geladen …</p> : null}
      {loaded ? (
        <form className="asset-intune-settings__form" onSubmit={save}>
          <div className="monitoring-settings__grid">
            <label>
              Team für die Alarmierung
              <select
                disabled={saving}
                onChange={(event) => setTeamId(event.target.value)}
                value={teamId}
              >
                <option value="">Kein Team (alle Agenten)</option>
                {teams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {team.name}
                    {team.departmentId && departmentNames.get(team.departmentId)
                      ? ` (${departmentNames.get(team.departmentId)})`
                      : ""}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Störung öffnen bei
              <select
                disabled={saving}
                onChange={(event) =>
                  setCreateOn(event.target.value as CreateOn)
                }
                value={createOn}
              >
                <option value="down">Down</option>
                <option value="down_and_warning">Down und Warning</option>
              </select>
            </label>
            <label>
              Erneut alarmieren, solange unbestätigt
              <select
                disabled={saving}
                onChange={(event) =>
                  setRealertMinutes(Number(event.target.value))
                }
                value={realertMinutes}
              >
                {[5, 10, 15, 30, 60].map((minutes) => (
                  <option key={minutes} value={minutes}>
                    alle {minutes} Minuten
                  </option>
                ))}
                {[0, 5, 10, 15, 30, 60].includes(realertMinutes) ? null : (
                  <option value={realertMinutes}>
                    alle {realertMinutes} Minuten
                  </option>
                )}
                <option value={0}>Nie</option>
              </select>
            </label>
          </div>
          <label className="asset-intune-settings__check">
            <input
              checked={groupDependencies}
              disabled={saving}
              onChange={(event) => setGroupDependencies(event.target.checked)}
              type="checkbox"
            />
            Folgestörungen bündeln: Fällt ein Gerät hinter einem bereits
            gestörten Gerät aus (Uplink in der Infrastruktur), wird es als
            Folgestörung angehängt und nicht separat alarmiert
          </label>
          <label className="asset-intune-settings__check">
            <input
              checked={suppressInMaintenance}
              disabled={saving}
              onChange={(event) =>
                setSuppressInMaintenance(event.target.checked)
              }
              type="checkbox"
            />
            Während einer Wartung im Systemstatus nicht alarmieren (die Störung
            wird trotzdem erfasst)
          </label>
          <label className="asset-intune-settings__check">
            <input
              checked={setServiceStatus}
              disabled={saving}
              onChange={(event) => setSetServiceStatus(event.target.checked)}
              type="checkbox"
            />
            Systemstatus des verknüpften Dienstes anpassen (Down: teilweiser
            Ausfall, Warning: eingeschränkt)
          </label>
          <label className="asset-intune-settings__check">
            <input
              checked={publishIncidents}
              disabled={saving}
              onChange={(event) => setPublishIncidents(event.target.checked)}
              type="checkbox"
            />
            Ausfälle mit betroffenen Diensten automatisch veröffentlichen:
            Banner für alle und Meldung auf der Statusseite, sofort beim Ausfall
            und ohne Bestätigung durch das Team (Warnungen werden nicht
            veröffentlicht; die Meldung schliesst sich mit der Störung)
          </label>
          <div className="asset-intune-settings__actions">
            <button disabled={saving} type="submit">
              {saving ? "Wird gespeichert …" : "Alarmierung speichern"}
            </button>
          </div>
        </form>
      ) : null}
      {message ? (
        <p
          aria-live="polite"
          className="asset-intune-settings__message"
          role="status"
        >
          {message}
        </p>
      ) : null}
    </section>
  );
}
