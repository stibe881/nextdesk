import { resolveReporterAccount } from "../_shared/onboarding-reporter.ts";
import { msg } from "../_shared/formality.ts";
import { type SupabaseContext, withSupabase } from "@supabase/server";
import { resolveUserFeatureStates } from "../_shared/tenant-features.ts";
import {
  ExtrasDatabaseError,
  licenseRevocationTaskTitle,
  loanReturnTaskTitle,
  offboardingExtras as loadOffboardingExtras,
} from "./offboarding-extras.ts";

const APP_ORIGIN = "https://app.nextdesk.ch";
const MAX_REQUEST_BYTES = 48 * 1024;

type Client = SupabaseContext["supabase"];
type Admin = SupabaseContext["supabaseAdmin"];
type Row = Record<string, unknown>;
type TaskStatus = "open" | "in_progress" | "blocked" | "completed";
type EntryKind = "onboarding" | "offboarding" | "change";
/** Mutationsarten einer Mutation (kind «change»). */
const CHANGE_TYPES = ["name", "department", "function", "location_workload"] as const;
type ChangeType = (typeof CHANGE_TYPES)[number];
/** Bisherige und neue Werte einer Mutation (in «details»). */
const CHANGE_DETAIL_KEYS = [
  "newName",
  "previousDepartment",
  "newDepartment",
  "previousFunction",
  "newFunction",
  "previousLocation",
  "newLocation",
  "workload",
  "note",
] as const;
/** Pflichtangabe pro Mutationsart. */
const CHANGE_REQUIRED: Record<ChangeType, readonly string[]> = {
  name: ["newName"],
  department: ["newDepartment"],
  function: ["newFunction"],
  location_workload: ["newLocation", "workload"],
};
function entryKindOf(value: unknown): EntryKind {
  return value === "offboarding" || value === "change" ? value : "onboarding";
}
function parseChange(
  types: unknown,
  details: unknown,
): { changeTypes: ChangeType[]; changeDetails: Record<string, string> } | null {
  if (!Array.isArray(types) || types.length < 1 || types.length > 4) return null;
  if (!types.every((type) => (CHANGE_TYPES as readonly string[]).includes(String(type))))
    return null;
  const changeTypes = [...new Set(types as ChangeType[])];
  if (typeof details !== "object" || details === null || Array.isArray(details))
    return null;
  const changeDetails: Record<string, string> = {};
  for (const [key, value] of Object.entries(details as Record<string, unknown>)) {
    if (!(CHANGE_DETAIL_KEYS as readonly string[]).includes(key)) return null;
    if (value === null || value === undefined || value === "") continue;
    const text = safeText(value, 1, key === "note" ? 1000 : 200);
    if (text === null) return null;
    changeDetails[key] = text;
  }
  // Pro Mutationsart muss mindestens eine der Angaben vorhanden sein.
  for (const type of changeTypes) {
    if (!CHANGE_REQUIRED[type].some((key) => changeDetails[key])) return null;
  }
  return { changeTypes, changeDetails };
}
type Action =
  | { type: "navigationSummary"; tenantId: string }
  | { type: "listWorkspace"; tenantId: string; focusEntryId?: string }
  | { type: "documentUrl"; tenantId: string; entryId: string }
  | {
      type: "createEntry";
      tenantId: string;
      employeeName: string;
      startsOn: string;
      organisationUnit: string | null;
      location: string | null;
      managerUserId: string;
      ictResponsibleUserId: string | null;
      departmentId: string | null;
      templateId: string | null;
      kind: EntryKind;
      changeTypes?: ChangeType[];
      changeDetails?: Record<string, string>;
    }
  | { type: "listDepartmentTasks"; tenantId: string }
  | {
      type: "saveDepartmentTask";
      tenantId: string;
      id: string | null;
      kind: EntryKind;
      departmentId: string;
      title: string;
      dueOffsetDays: number;
      active: boolean;
    }
  | { type: "deleteDepartmentTask"; tenantId: string; id: string }
  | { type: "deleteEntry"; tenantId: string; entryId: string }
  | { type: "assignEntry"; tenantId: string; entryId: string; userId: string | null }
  | {
      type: "updateTaskStatus";
      tenantId: string;
      taskId: string;
      status: TaskStatus;
    }
  | {
      type: "linkExceptionTicket";
      tenantId: string;
      entryId: string;
      taskId: string | null;
      ticketNumber: string;
      reason: string;
    }
  | {
      type: "offboardingAssets";
      tenantId: string;
      entryId: string;
      requesterId: string | null;
    }
  | {
      type: "createReturnTasks";
      tenantId: string;
      entryId: string;
      assignmentIds: string[];
      /** Offene Shop-Ausleihen (Bestellpositionen), die zurückkommen. */
      loanLineIds?: string[];
      /** Lizenzzuweisungen, die beim Austritt entzogen werden. */
      licenseAssignmentIds?: string[];
      /** Lagerort für die Rücknahme; ohne Angabe der Standard-Lagerort. */
      returnLocationId?: string;
    };

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    )
  );
}
function safeText(
  value: unknown,
  minimum: number,
  maximum: number,
): string | null {
  if (
    typeof value !== "string" ||
    !value.isWellFormed() ||
    value.includes("\u0000")
  )
    return null;
  const normalized = value.trim().replace(/\s+/g, " ");
  const length = Array.from(normalized).length;
  return length >= minimum && length <= maximum ? normalized : null;
}
function nullableText(
  value: unknown,
  minimum: number,
  maximum: number,
): string | null | undefined {
  if (value === null || value === undefined || value === "") return null;
  return safeText(value, minimum, maximum) ?? undefined;
}
function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value
  );
}
const MAX_RETURN_TASKS = 50;
/** Compares person names case-insensitively with normalized whitespace. */


/**
 * Eintritte aus einer Mail, die mangels Konto der meldenden Person auf die
 * verantwortliche Person zeigen: Konto anlegen (Entra) und eintragen.
 */
async function repairReporterManagers(
  admin: Admin,
  tenantId: string,
  entries: Row[],
  actorId: string,
): Promise<boolean> {
  let changed = false;
  for (const entry of entries.slice(0, 20)) {
    const details = entry.details as Record<string, unknown> | null;
    const reporter = typeof details?.supervisor === "string" ? details.supervisor : null;
    if (
      entry.source !== "email" ||
      !reporter ||
      typeof details?.reporterUserId === "string" ||
      entry.manager_user_id !== entry.ict_responsible_user_id
    ) {
      continue;
    }
    const reporterUserId = await resolveReporterAccount(
      admin,
      tenantId,
      {
        email: typeof details?.reporterEmail === "string" ? details.reporterEmail : null,
        name: reporter,
      },
      actorId,
    );
    if (!reporterUserId || reporterUserId === entry.manager_user_id) continue;
    const nextDetails = { ...details, reporterUserId };
    const { error } = await admin
      .from("onboarding_entries")
      .update({ manager_user_id: reporterUserId, details: nextDetails })
      .eq("tenant_id", tenantId)
      .eq("id", entry.id);
    if (error) continue;
    entry.manager_user_id = reporterUserId;
    entry.details = nextDetails;
    changed = true;
  }
  return changed;
}

export function normalizePersonName(value: unknown): string {
  return typeof value === "string"
    ? value
        .normalize("NFC")
        .trim()
        .replace(/\s+/g, " ")
        .toLocaleLowerCase("de-CH")
    : "";
}
export function namesMatch(left: unknown, right: unknown): boolean {
  const normalized = normalizePersonName(left);
  return normalized.length > 0 && normalized === normalizePersonName(right);
}
/** Title of the return task: «Rückgabe: <Gerät> (<Inventarnummer oder Seriennummer>)». */
export function returnTaskTitle(asset: {
  name: unknown;
  inventoryNumber: unknown;
  serialNumber: unknown;
}): string {
  const clean = (value: unknown) =>
    typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  const reference =
    clean(asset.inventoryNumber) || clean(asset.serialNumber) || "";
  const name = clean(asset.name) || "Gerät";
  const suffix = reference
    ? ` (${Array.from(reference).slice(0, 80).join("")})`
    : "";
  const room = 240 - "Rückgabe: ".length - Array.from(suffix).length;
  const shortName =
    Array.from(name).length > room
      ? `${Array.from(name)
          .slice(0, room - 1)
          .join("")}…`
      : name;
  return `Rückgabe: ${shortName}${suffix}`;
}
function onlyKeys(value: Row, keys: string[]) {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}
export function parseAction(value: unknown): Action | null {
  if (!isRecord(value) || typeof value.type !== "string") return null;
  if (value.type === "navigationSummary") {
    return isUuid(value.tenantId) && onlyKeys(value, ["type", "tenantId"])
      ? { type: value.type, tenantId: value.tenantId.toLowerCase() }
      : null;
  }
  if (value.type === "documentUrl") {
    return isUuid(value.tenantId) &&
      isUuid(value.entryId) &&
      onlyKeys(value, ["type", "tenantId", "entryId"])
      ? {
          type: value.type,
          tenantId: value.tenantId.toLowerCase(),
          entryId: value.entryId.toLowerCase(),
        }
      : null;
  }
  if (value.type === "listWorkspace") {
    return isUuid(value.tenantId) &&
      (value.focusEntryId === undefined || isUuid(value.focusEntryId)) &&
      onlyKeys(value, ["type", "tenantId", "focusEntryId"])
      ? {
          type: value.type,
          tenantId: value.tenantId.toLowerCase(),
          ...(typeof value.focusEntryId === "string"
            ? { focusEntryId: value.focusEntryId.toLowerCase() }
            : {}),
        }
      : null;
  }
  if (value.type === "createEntry") {
    const employeeName = safeText(value.employeeName, 2, 160);
    const organisationUnit = safeText(value.organisationUnit, 2, 160);
    const location = safeText(value.location, 2, 160);
    const isChange = value.kind === "change";
    const change = isChange
      ? parseChange(value.changeTypes, value.changeDetails)
      : null;
    return isUuid(value.tenantId) &&
      employeeName !== null &&
      validDate(value.startsOn) &&
      organisationUnit !== null &&
      location !== null &&
      isUuid(value.managerUserId) &&
      (value.ictResponsibleUserId === undefined ||
        value.ictResponsibleUserId === null ||
        isUuid(value.ictResponsibleUserId)) &&
      (value.departmentId === undefined ||
        value.departmentId === null ||
        isUuid(value.departmentId)) &&
      (isChange
        ? change !== null &&
          (value.templateId === undefined || value.templateId === null)
        : isUuid(value.templateId) &&
          value.changeTypes === undefined &&
          value.changeDetails === undefined) &&
      onlyKeys(value, [
        "type",
        "tenantId",
        "employeeName",
        "startsOn",
        "organisationUnit",
        "location",
        "managerUserId",
        "ictResponsibleUserId",
        "departmentId",
        "templateId",
        "kind",
        "changeTypes",
        "changeDetails",
      ]) &&
      (value.kind === undefined ||
        value.kind === "onboarding" ||
        value.kind === "offboarding" ||
        value.kind === "change")
      ? {
          type: value.type,
          tenantId: value.tenantId.toLowerCase(),
          employeeName,
          startsOn: value.startsOn,
          organisationUnit,
          location,
          managerUserId: value.managerUserId.toLowerCase(),
          ictResponsibleUserId: isUuid(value.ictResponsibleUserId)
            ? value.ictResponsibleUserId.toLowerCase()
            : null,
          departmentId: isUuid(value.departmentId)
            ? value.departmentId.toLowerCase()
            : null,
          templateId: isChange ? null : String(value.templateId).toLowerCase(),
          kind: isChange
            ? "change"
            : value.kind === "offboarding"
              ? "offboarding"
              : "onboarding",
          ...(change ? change : {}),
        }
      : null;
  }
  if (value.type === "listDepartmentTasks") {
    return isUuid(value.tenantId) && onlyKeys(value, ["type", "tenantId"])
      ? { type: value.type, tenantId: value.tenantId.toLowerCase() }
      : null;
  }
  if (value.type === "saveDepartmentTask") {
    const title = safeText(value.title, 2, 240);
    return isUuid(value.tenantId) &&
      (value.id === null || isUuid(value.id)) &&
      (value.kind === "onboarding" ||
        value.kind === "offboarding" ||
        value.kind === "change") &&
      isUuid(value.departmentId) &&
      title !== null &&
      Number.isInteger(value.dueOffsetDays) &&
      Number(value.dueOffsetDays) >= -60 &&
      Number(value.dueOffsetDays) <= 90 &&
      typeof value.active === "boolean" &&
      onlyKeys(value, [
        "type",
        "tenantId",
        "id",
        "kind",
        "departmentId",
        "title",
        "dueOffsetDays",
        "active",
      ])
      ? {
          type: value.type,
          tenantId: value.tenantId.toLowerCase(),
          id: typeof value.id === "string" ? value.id.toLowerCase() : null,
          kind: value.kind,
          departmentId: value.departmentId.toLowerCase(),
          title,
          dueOffsetDays: Number(value.dueOffsetDays),
          active: value.active,
        }
      : null;
  }
  if (value.type === "deleteDepartmentTask") {
    return isUuid(value.tenantId) &&
      isUuid(value.id) &&
      onlyKeys(value, ["type", "tenantId", "id"])
      ? {
          type: value.type,
          tenantId: value.tenantId.toLowerCase(),
          id: value.id.toLowerCase(),
        }
      : null;
  }
  if (value.type === "assignEntry") {
    return isUuid(value.tenantId) &&
      isUuid(value.entryId) &&
      (value.userId === null || isUuid(value.userId)) &&
      onlyKeys(value, ["type", "tenantId", "entryId", "userId"])
      ? {
          type: value.type,
          tenantId: value.tenantId.toLowerCase(),
          entryId: value.entryId.toLowerCase(),
          userId: value.userId === null ? null : String(value.userId).toLowerCase(),
        }
      : null;
  }
  if (value.type === "deleteEntry") {
    return isUuid(value.tenantId) &&
      isUuid(value.entryId) &&
      onlyKeys(value, ["type", "tenantId", "entryId"])
      ? {
          type: value.type,
          tenantId: value.tenantId.toLowerCase(),
          entryId: value.entryId.toLowerCase(),
        }
      : null;
  }
  if (value.type === "updateTaskStatus") {
    return isUuid(value.tenantId) &&
      isUuid(value.taskId) &&
      ["open", "in_progress", "blocked", "completed"].includes(
        String(value.status),
      ) &&
      onlyKeys(value, ["type", "tenantId", "taskId", "status"])
      ? {
          type: value.type,
          tenantId: value.tenantId.toLowerCase(),
          taskId: value.taskId.toLowerCase(),
          status: value.status as TaskStatus,
        }
      : null;
  }
  if (value.type === "linkExceptionTicket") {
    const reason = safeText(value.reason, 3, 500);
    const taskId =
      value.taskId === null
        ? null
        : isUuid(value.taskId)
          ? value.taskId.toLowerCase()
          : undefined;
    const ticketNumber = safeText(value.ticketNumber, 2, 80);
    return isUuid(value.tenantId) &&
      isUuid(value.entryId) &&
      taskId !== undefined &&
      ticketNumber !== null &&
      reason !== null &&
      onlyKeys(value, [
        "type",
        "tenantId",
        "entryId",
        "taskId",
        "ticketNumber",
        "reason",
      ])
      ? {
          type: value.type,
          tenantId: value.tenantId.toLowerCase(),
          entryId: value.entryId.toLowerCase(),
          taskId,
          ticketNumber,
          reason,
        }
      : null;
  }
  if (value.type === "offboardingAssets") {
    return isUuid(value.tenantId) &&
      isUuid(value.entryId) &&
      (value.requesterId === undefined ||
        value.requesterId === null ||
        isUuid(value.requesterId)) &&
      onlyKeys(value, ["type", "tenantId", "entryId", "requesterId"])
      ? {
          type: value.type,
          tenantId: value.tenantId.toLowerCase(),
          entryId: value.entryId.toLowerCase(),
          requesterId:
            typeof value.requesterId === "string"
              ? value.requesterId.toLowerCase()
              : null,
        }
      : null;
  }
  if (value.type === "createReturnTasks") {
    const ids = Array.isArray(value.assignmentIds) ? value.assignmentIds : [];
    const optionalIds = (entry: unknown): string[] | null =>
      entry === undefined
        ? []
        : Array.isArray(entry) && entry.every(isUuid)
          ? [...new Set(entry.map((id) => String(id).toLowerCase()))]
          : null;
    const loanLineIds = optionalIds(value.loanLineIds);
    const licenseAssignmentIds = optionalIds(value.licenseAssignmentIds);
    const uniqueIds = [...new Set(ids.map((id) => String(id).toLowerCase()))];
    const total =
      uniqueIds.length +
      (loanLineIds?.length ?? 0) +
      (licenseAssignmentIds?.length ?? 0);
    return isUuid(value.tenantId) &&
      isUuid(value.entryId) &&
      Array.isArray(value.assignmentIds) &&
      ids.every(isUuid) &&
      loanLineIds !== null &&
      licenseAssignmentIds !== null &&
      total >= 1 &&
      ids.length +
        (loanLineIds?.length ?? 0) +
        (licenseAssignmentIds?.length ?? 0) <=
        MAX_RETURN_TASKS &&
      (value.returnLocationId === undefined ||
        value.returnLocationId === null ||
        isUuid(value.returnLocationId)) &&
      onlyKeys(value, [
        "type",
        "tenantId",
        "entryId",
        "assignmentIds",
        "loanLineIds",
        "licenseAssignmentIds",
        "returnLocationId",
      ])
      ? {
          type: value.type,
          tenantId: value.tenantId.toLowerCase(),
          entryId: value.entryId.toLowerCase(),
          assignmentIds: uniqueIds,
          ...(loanLineIds?.length ? { loanLineIds } : {}),
          ...(licenseAssignmentIds?.length ? { licenseAssignmentIds } : {}),
          ...(isUuid(value.returnLocationId)
            ? { returnLocationId: value.returnLocationId.toLowerCase() }
            : {}),
        }
      : null;
  }
  return null;
}

function corsHeaders(request: Request) {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    Vary: "Origin",
  });
  if (request.headers.get("origin") === APP_ORIGIN) {
    headers.set("Access-Control-Allow-Origin", APP_ORIGIN);
    headers.set(
      "Access-Control-Allow-Headers",
      "authorization, apikey, content-type, x-client-info",
    );
    headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  }
  return headers;
}
function json(request: Request, body: Record<string, unknown>, status = 200) {
  const headers = corsHeaders(request);
  if (status === 405) headers.set("Allow", "POST, OPTIONS");
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers,
  });
}
function failure(request: Request, error: HttpError) {
  return json(
    request,
    { error: { code: error.code, message: error.message } },
    error.status,
  );
}
async function requestJson(request: Request): Promise<unknown> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > MAX_REQUEST_BYTES) {
    throw new HttpError(413, "invalid_request", "Die Anfrage ist zu gross.");
  }
  if (!request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_REQUEST_BYTES) {
      await reader.cancel();
      throw new HttpError(413, "invalid_request", "Die Anfrage ist zu gross.");
    }
    text += decoder.decode(value, { stream: true });
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    return null;
  }
}
function databaseFailure(error: { code?: string }): never {
  switch (error.code) {
    case "23503":
      throw new HttpError(
        422,
        "onboarding_reference_invalid",
        "Die gewählte Person, Vorlage oder Ticketreferenz ist nicht mehr verfügbar.",
      );
    case "23505":
      throw new HttpError(
        409,
        "onboarding_conflict",
        "Diese Verknüpfung besteht bereits.",
      );
    case "42501":
      throw new HttpError(
        403,
        "onboarding_permission_denied",
        "Für diese Aktion fehlt die erforderliche Berechtigung.",
      );
    case "22001":
    case "22023":
    case "22P02":
    case "23502":
    case "23514":
      throw new HttpError(
        422,
        "onboarding_input_invalid",
        "Die Eingaben sind unvollständig oder ungültig.",
      );
    case "42P01":
    case "42883":
    case "PGRST202":
    case "PGRST204":
      throw new HttpError(
        503,
        "onboarding_service_unavailable",
        "Das Onboarding ist derzeit nicht verfügbar.",
      );
    default:
      throw new HttpError(
        500,
        "onboarding_operation_failed",
        "Die Aktion konnte nicht abgeschlossen werden.",
      );
  }
}
async function requireMembership(client: Client, tenantId: string) {
  const { data, error } = await client.rpc("is_active_tenant_member", {
    p_tenant_id: tenantId,
  });
  if (error || typeof data !== "boolean")
    throw new HttpError(
      503,
      "authorization_check_failed",
      "Die Berechtigung konnte nicht geprüft werden.",
    );
  if (!data)
    throw new HttpError(
      403,
      "tenant_membership_required",
      "Für diese Anfrage ist eine aktive Mandantenmitgliedschaft erforderlich.",
    );
}
async function hasPermission(
  client: Client,
  tenantId: string,
  code: "onboarding.request" | "onboarding.manage",
) {
  const { data, error } = await client.rpc("has_onboarding_permission", {
    p_tenant_id: tenantId,
    p_permission_code: code,
  });
  if (error || typeof data !== "boolean")
    throw new HttpError(
      503,
      "authorization_check_failed",
      "Die Berechtigung konnte nicht geprüft werden.",
    );
  return data;
}
async function requirePermission(
  client: Client,
  tenantId: string,
  code: "onboarding.request" | "onboarding.manage",
) {
  if (!(await hasPermission(client, tenantId, code)))
    throw new HttpError(
      403,
      "onboarding_permission_denied",
      "Für diese Aktion fehlt die erforderliche Berechtigung.",
    );
}
async function audit(
  admin: Admin,
  tenantId: string,
  actorId: string,
  action: string,
  entityType: string,
  entityId: string,
  metadata: Record<string, string | number | boolean | null>,
) {
  const { error } = await admin.from("audit_logs").insert({
    tenant_id: tenantId,
    actor_id: actorId,
    action,
    entity_type: entityType,
    entity_id: entityId,
    severity: "info",
    metadata,
  });
  if (error) databaseFailure(error);
}

function displayName(row: Row) {
  return typeof row.display_name === "string" && row.display_name.trim()
    ? row.display_name.trim()
    : "Ohne Namen";
}
async function peopleForTenant(admin: Admin, tenantId: string) {
  const { data: memberships, error: membershipsError } = await admin
    .from("tenant_memberships")
    .select("user_id")
    .eq("tenant_id", tenantId)
    .eq("status", "active")
    .limit(1000);
  if (membershipsError) databaseFailure(membershipsError);
  const ids = (memberships ?? [])
    .map((row: Row) => row.user_id)
    .filter((id): id is string => typeof id === "string");
  const { data: profiles, error: profilesError } = ids.length
    ? await admin
        .from("user_profiles")
        .select("id, display_name")
        .in("id", ids)
        .limit(ids.length)
    : { data: [], error: null };
  if (profilesError) databaseFailure(profilesError);
  const names = new Map(
    (profiles ?? [])
      .filter((row: Row) => typeof row.id === "string")
      .map((row: Row) => [String(row.id), displayName(row)]),
  );
  return {
    ids,
    names,
    people: ids
      .map((id) => ({ id, displayName: names.get(id) ?? "Ohne Namen" }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName, "de-CH")),
  };
}
/**
 * Number of upcoming entries nobody has started on yet (all tasks still
 * open). Only people who manage onboarding see the badge.
 */
async function navigationSummary(
  client: Client,
  admin: Admin,
  tenantId: string,
) {
  await requireMembership(client, tenantId);
  if (!(await hasPermission(client, tenantId, "onboarding.manage"))) {
    return { attentionCount: 0, canAccess: false };
  }
  // Badge: nicht zugewiesene Einträge, die noch nicht erledigt sind.
  const { data: entries, error } = await admin
    .from("onboarding_entries")
    .select("id")
    .eq("tenant_id", tenantId)
    .is("ict_responsible_user_id", null)
    .limit(500);
  if (error) databaseFailure(error);
  const ids = (entries ?? [])
    .map((row: Row) => row.id)
    .filter((id): id is string => typeof id === "string");
  if (ids.length === 0) return { attentionCount: 0, canAccess: true };
  const { data: open, error: tasksError } = await admin
    .from("onboarding_tasks")
    .select("entry_id")
    .eq("tenant_id", tenantId)
    .in("entry_id", ids)
    .neq("status", "completed")
    .limit(5000);
  if (tasksError) databaseFailure(tasksError);
  const openIds = new Set((open ?? []).map((row: Row) => String(row.entry_id)));
  return {
    attentionCount: ids.filter((id) => openIds.has(id)).length,
    canAccess: true,
  };
}

async function actorDepartmentIds(
  admin: Admin,
  tenantId: string,
  actorId: string,
): Promise<string[]> {
  const { data, error } = await admin
    .from("department_memberships")
    .select("department_id")
    .eq("tenant_id", tenantId)
    .eq("user_id", actorId)
    .eq("status", "active")
    .limit(200);
  if (error) databaseFailure(error);
  return (data ?? [])
    .map((row: Row) => row.department_id)
    .filter((id): id is string => typeof id === "string");
}
/** Abteilungen der aktiven Teams, denen die Person angehört. */
async function actorTeamDepartmentIds(
  admin: Admin,
  tenantId: string,
  actorId: string,
): Promise<string[]> {
  // Zwei einfache Abfragen: team_memberships hat zwei Verknüpfungen zu teams,
  // eine eingebettete Abfrage wäre mehrdeutig.
  const { data: memberships, error } = await admin
    .from("team_memberships")
    .select("team_id")
    .eq("tenant_id", tenantId)
    .eq("user_id", actorId)
    .limit(100);
  if (error) databaseFailure(error);
  const teamIds = (memberships ?? [])
    .map((row: Row) => row.team_id)
    .filter((id): id is string => typeof id === "string");
  if (!teamIds.length) return [];
  const { data: teams, error: teamsError } = await admin
    .from("teams")
    .select("department_id")
    .eq("tenant_id", tenantId)
    .eq("active", true)
    .in("id", teamIds)
    .limit(100);
  if (teamsError) databaseFailure(teamsError);
  return [
    ...new Set(
      (teams ?? [])
        .map((row: Row) => row.department_id)
        .filter((id): id is string => typeof id === "string"),
    ),
  ];
}
/** Zuweisbare Agenten pro Abteilung (Mitglieder der Teams der Abteilung). */
async function departmentAgents(
  admin: Admin,
  tenantId: string,
  departmentIds: string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  await Promise.all(
    departmentIds.map(async (departmentId) => {
      const { data } = await admin.rpc("onboarding_department_agent_ids", {
        p_tenant_id: tenantId,
        p_department_id: departmentId,
      });
      result.set(
        departmentId,
        Array.isArray(data) ? data.filter((id): id is string => typeof id === "string") : [],
      );
    }),
  );
  return result;
}
async function entryIdsForDepartments(
  admin: Admin,
  tenantId: string,
  departmentIds: string[],
): Promise<string[]> {
  const { data, error } = await admin
    .from("onboarding_tasks")
    .select("entry_id")
    .eq("tenant_id", tenantId)
    .in("department_id", departmentIds)
    .limit(1000);
  if (error) databaseFailure(error);
  return [
    ...new Set(
      (data ?? [])
        .map((row: Row) => row.entry_id)
        .filter((id): id is string => isUuid(id)),
    ),
  ].slice(0, 200);
}
async function departmentNamesForTenant(
  admin: Admin,
  tenantId: string,
): Promise<Map<string, string>> {
  const { data, error } = await admin
    .from("departments")
    .select("id, name")
    .eq("tenant_id", tenantId)
    .limit(500);
  if (error) databaseFailure(error);
  return new Map(
    (data ?? [])
      .filter((row: Row) => typeof row.id === "string")
      .map((row: Row) => [String(row.id), String(row.name)]),
  );
}
async function listDepartmentTasks(
  client: Client,
  admin: Admin,
  tenantId: string,
) {
  await requirePermission(client, tenantId, "onboarding.manage");
  const [{ data, error }, departments] = await Promise.all([
    admin
      .from("onboarding_department_tasks")
      .select(
        "id, kind, department_id, title, due_offset_days, active, position",
      )
      .eq("tenant_id", tenantId)
      .order("kind")
      .order("position")
      .limit(500),
    admin
      .from("departments")
      .select("id, name")
      .eq("tenant_id", tenantId)
      .eq("active", true)
      .order("name")
      .limit(500),
  ]);
  if (error) databaseFailure(error);
  if (departments.error) databaseFailure(departments.error);
  return {
    departments: (departments.data ?? []).map((row: Row) => ({
      id: String(row.id),
      name: String(row.name),
    })),
    tasks: (data ?? []).map((row: Row) => ({
      id: String(row.id),
      kind: entryKindOf(row.kind),
      departmentId: String(row.department_id),
      title: String(row.title),
      dueOffsetDays: Number(row.due_offset_days),
      active: row.active === true,
    })),
  };
}
async function saveDepartmentTask(
  client: Client,
  admin: Admin,
  actorId: string,
  action: Extract<Action, { type: "saveDepartmentTask" }>,
) {
  await requirePermission(client, action.tenantId, "onboarding.manage");
  const { data: department, error: departmentError } = await admin
    .from("departments")
    .select("id")
    .eq("tenant_id", action.tenantId)
    .eq("id", action.departmentId)
    .maybeSingle();
  if (departmentError) databaseFailure(departmentError);
  if (!department)
    throw new HttpError(
      422,
      "onboarding_department_invalid",
      "Die Abteilung gehört nicht zu diesem Mandanten.",
    );
  const values = {
    tenant_id: action.tenantId,
    kind: action.kind,
    department_id: action.departmentId,
    title: action.title,
    due_offset_days: action.dueOffsetDays,
    active: action.active,
    updated_at: new Date().toISOString(),
  };
  const result = action.id
    ? await admin
        .from("onboarding_department_tasks")
        .update(values)
        .eq("tenant_id", action.tenantId)
        .eq("id", action.id)
        .select("id")
        .maybeSingle()
    : await admin
        .from("onboarding_department_tasks")
        .insert({ ...values, created_by: actorId })
        .select("id")
        .single();
  if (result.error) databaseFailure(result.error);
  if (!result.data)
    throw new HttpError(
      404,
      "onboarding_department_task_not_found",
      "Die Teilaufgabe ist nicht mehr vorhanden.",
    );
  await audit(
    admin,
    action.tenantId,
    actorId,
    "onboarding.department_task.saved",
    "onboarding_department_task",
    String(result.data.id),
    { kind: action.kind, departmentId: action.departmentId },
  );
  return { id: String(result.data.id) };
}
async function deleteDepartmentTask(
  client: Client,
  admin: Admin,
  actorId: string,
  action: Extract<Action, { type: "deleteDepartmentTask" }>,
) {
  await requirePermission(client, action.tenantId, "onboarding.manage");
  const { error } = await admin
    .from("onboarding_department_tasks")
    .delete()
    .eq("tenant_id", action.tenantId)
    .eq("id", action.id);
  if (error) databaseFailure(error);
  await audit(
    admin,
    action.tenantId,
    actorId,
    "onboarding.department_task.deleted",
    "onboarding_department_task",
    action.id,
    {},
  );
}
/** Einträge mit einer Aufgabe, für die eine der Personen zuständig ist. */
async function entryIdsForResponsible(
  admin: Admin,
  tenantId: string,
  userIds: string[],
): Promise<string[]> {
  const { data, error } = await admin
    .from("onboarding_tasks")
    .select("entry_id")
    .eq("tenant_id", tenantId)
    .in("responsible_user_id", userIds)
    .neq("status", "completed")
    .limit(500);
  if (error) databaseFailure(error);
  return [
    ...new Set(
      (data ?? [])
        .map((row: Row) => row.entry_id)
        .filter((id): id is string => typeof id === "string" && isUuid(id)),
    ),
  ];
}

/** Name der vertretenen Person, wenn der Eintritt nur deshalb sichtbar ist. */
function delegatedForName(
  entry: Row,
  tasks: Row[],
  delegators: string[],
  actorId: string,
  names: Map<string, string>,
): string | null {
  if (!delegators.length) return null;
  const ict = String(entry.ict_responsible_user_id);
  if (ict !== actorId && delegators.includes(ict)) return names.get(ict) ?? null;
  if (
    [entry.created_by, entry.manager_user_id, entry.ict_responsible_user_id].includes(actorId) ||
    tasks.some((task) => task.responsible_user_id === actorId)
  )
    return null;
  const task = tasks.find((candidate) =>
    delegators.includes(String(candidate.responsible_user_id)),
  );
  return task ? (names.get(String(task.responsible_user_id)) ?? null) : null;
}

/**
 * Personen, die die angemeldete Person gerade vertritt (aktive
 * Stellvertretung). Ihre Eintritte und Aufgaben sieht und bearbeitet sie mit.
 */
async function delegatorsFor(
  admin: Admin,
  tenantId: string,
  actorId: string,
): Promise<string[]> {
  const { data, error } = await admin.rpc("active_delegators_for", {
    p_tenant_id: tenantId,
    p_user_id: actorId,
  });
  if (error || !Array.isArray(data)) return [];
  return data.filter((id): id is string => typeof id === "string");
}

/**
 * Weist einen Ein- oder Austritt einer anderen ICT-Verantwortung (Agent) zu.
 * Erlaubt mit onboarding.manage, der bisherigen ICT-Verantwortung oder ihrer
 * aktiven Stellvertretung. Die neue Person erhält eine Mitteilung.
 */
async function assignEntry(
  client: Client,
  admin: Admin,
  actorId: string,
  action: Extract<Action, { type: "assignEntry" }>,
) {
  await requireMembership(client, action.tenantId);
  const [canManage, delegators] = await Promise.all([
    hasPermission(client, action.tenantId, "onboarding.manage"),
    delegatorsFor(admin, action.tenantId, actorId),
  ]);
  const { data: entry, error: entryError } = await admin
    .from("onboarding_entries")
    .select("id, employee_name, kind, starts_on, ict_responsible_user_id, department_id, created_by")
    .eq("tenant_id", action.tenantId)
    .eq("id", action.entryId)
    .maybeSingle();
  if (entryError) databaseFailure(entryError);
  if (!entry)
    throw new HttpError(
      404,
      "onboarding_entry_not_found",
      "Der Eintritt ist nicht mehr verfügbar.",
    );
  const current = typeof entry.ict_responsible_user_id === "string"
    ? entry.ict_responsible_user_id
    : null;
  const teamDepartments = await actorTeamDepartmentIds(admin, action.tenantId, actorId);
  if (
    !canManage &&
    entry.created_by !== actorId &&
    (current === null || (current !== actorId && !delegators.includes(current))) &&
    !(typeof entry.department_id === "string" && teamDepartments.includes(entry.department_id))
  )
    throw new HttpError(
      403,
      "onboarding_permission_denied",
      msg(
        "Diesen Eintritt darfst du nicht zuweisen.",
        "Diesen Eintritt dürfen Sie nicht zuweisen.",
      ),
    );
  const { data, error } = await admin.rpc("onboarding_assign_entry", {
    p_tenant_id: action.tenantId,
    p_entry_id: action.entryId,
    p_user_id: action.userId,
    p_actor_id: actorId,
  });
  if (error) {
    if (String(error.message ?? "").includes("onboarding_assignee_invalid"))
      throw new HttpError(
        422,
        "onboarding_assignee_invalid",
        msg(
          "Zuweisen kannst du nur Agenten aus den Teams der Abteilung, über die der Eintritt gemeldet wurde.",
          "Zuweisen können Sie nur Agenten aus den Teams der Abteilung, über die der Eintritt gemeldet wurde.",
        ),
      );
    databaseFailure(error);
  }
  const result = (data ?? {}) as Row;
  const assignedTo = typeof result.assignedTo === "string" ? result.assignedTo : null;
  const people = await peopleForTenant(admin, action.tenantId);
  if (result.changed === true && assignedTo && assignedTo !== actorId) {
    try {
      await admin.from("ticket_notifications").insert({
        tenant_id: action.tenantId,
        user_id: assignedTo,
        ticket_id: null,
        kind: "onboarding.assigned",
        payload: {
          entryId: action.entryId,
          employeeName: String(entry.employee_name),
          entryKind: entryKindOf(entry.kind),
          startsOn: String(entry.starts_on),
          actorName: people.names.get(actorId) ?? null,
          ...(result.redirected === true && action.userId
            ? { delegatedFor: people.names.get(action.userId) ?? null }
            : {}),
        },
      });
    } catch {
      // Die Zuweisung ist gespeichert.
    }
  }
  return {
    assignedTo,
    assignedName: assignedTo ? (people.names.get(assignedTo) ?? null) : null,
    redirected: result.redirected === true && action.userId !== null,
    requestedName: action.userId ? (people.names.get(action.userId) ?? null) : null,
  };
}

/**
 * Löscht einen Ein- oder Austritt samt Aufgaben, Ausnahmetickets und
 * Rückgabeaufgaben (Fremdschlüssel mit ON DELETE CASCADE). Die gespeicherte
 * Eintrittsmeldung wird ebenfalls entfernt. Nur mit onboarding.manage.
 */
async function deleteEntry(
  client: Client,
  admin: Admin,
  actorId: string,
  action: Extract<Action, { type: "deleteEntry" }>,
) {
  await requirePermission(client, action.tenantId, "onboarding.manage");
  const { data: entry, error: readError } = await admin
    .from("onboarding_entries")
    .select("id, employee_name, kind, source_document_path")
    .eq("tenant_id", action.tenantId)
    .eq("id", action.entryId)
    .maybeSingle();
  if (readError) databaseFailure(readError);
  if (!entry) {
    throw new HttpError(404, "onboarding_entry_not_found", "Der Eintritt wurde nicht gefunden.");
  }
  const { error } = await admin
    .from("onboarding_entries")
    .delete()
    .eq("tenant_id", action.tenantId)
    .eq("id", action.entryId);
  if (error) databaseFailure(error);
  if (typeof entry.source_document_path === "string" && entry.source_document_path) {
    // Ein verwaistes PDF ist kein Grund, das Löschen scheitern zu lassen.
    await admin.storage
      .from("onboarding-documents")
      .remove([entry.source_document_path])
      .catch(() => undefined);
  }
  await audit(
    admin,
    action.tenantId,
    actorId,
    "onboarding.entry.deleted",
    "onboarding_entry",
    action.entryId,
    { employeeName: entry.employee_name, kind: entry.kind },
  );
}
/**
 * Kurz gültige Adresse der Eintrittsmeldung (PDF) eines Eintritts. Sehen darf
 * sie, wer den Eintritt in der Übersicht sieht.
 */
async function documentUrl(
  client: Client,
  admin: Admin,
  tenantId: string,
  actorId: string,
  entryId: string,
) {
  await requireMembership(client, tenantId);
  const { data: entry, error } = await admin
    .from("onboarding_entries")
    .select("id, created_by, manager_user_id, ict_responsible_user_id, source_document_path")
    .eq("tenant_id", tenantId)
    .eq("id", entryId)
    .maybeSingle();
  if (error) databaseFailure(error);
  if (!entry || typeof entry.source_document_path !== "string") {
    throw new HttpError(404, "document_not_found", "Zu diesem Eintritt ist keine Eintrittsmeldung gespeichert.");
  }
  const canManage = await hasPermission(client, tenantId, "onboarding.manage");
  let visible = canManage ||
    [entry.created_by, entry.manager_user_id, entry.ict_responsible_user_id].includes(actorId);
  if (!visible) {
    visible = (await delegatorsFor(admin, tenantId, actorId)).includes(
      String(entry.ict_responsible_user_id),
    );
  }
  if (!visible) {
    const departments = await actorDepartmentIds(admin, tenantId, actorId);
    visible = departments.length > 0 &&
      (await entryIdsForDepartments(admin, tenantId, departments)).includes(entryId);
  }
  if (!visible) {
    throw new HttpError(403, "onboarding_forbidden", "Diese Eintrittsmeldung ist nicht freigegeben.");
  }
  const signed = await admin.storage
    .from("onboarding-documents")
    .createSignedUrl(entry.source_document_path, 120, { download: false });
  if (signed.error || !signed.data?.signedUrl) {
    throw new HttpError(502, "document_unavailable", "Die Eintrittsmeldung konnte nicht geöffnet werden.");
  }
  return { url: signed.data.signedUrl };
}

async function listWorkspace(
  client: Client,
  admin: Admin,
  tenantId: string,
  actorId: string,
  focusEntryId?: string,
) {
  await requireMembership(client, tenantId);
  const [canRequest, canManage, delegators, agentIdsResult] = await Promise.all([
    hasPermission(client, tenantId, "onboarding.request"),
    hasPermission(client, tenantId, "onboarding.manage"),
    delegatorsFor(admin, tenantId, actorId),
    admin.rpc("tenant_ticket_agent_ids", { p_tenant_id: tenantId }),
  ]);
  const agentIds = new Set(
    Array.isArray(agentIdsResult.data)
      ? agentIdsResult.data.filter((id): id is string => typeof id === "string")
      : [],
  );
  let [templatesResult, peopleResult] = await Promise.all([
    admin
      .from("onboarding_templates")
      .select("id, template_key, name")
      .eq("tenant_id", tenantId)
      .eq("active", true)
      .order("name")
      .limit(20),
    peopleForTenant(admin, tenantId),
  ]);
  if (templatesResult.error) databaseFailure(templatesResult.error);
  let entriesQuery = admin
    .from("onboarding_entries")
    .select(
      "id, employee_name, starts_on, organisation_unit, location, manager_user_id, ict_responsible_user_id, created_by, template_id, source, details, source_ticket_number, source_document_path, kind, created_at, change_types, department_id",
    )
    .eq("tenant_id", tenantId)
    .order("starts_on")
    .order("created_at", { ascending: false })
    .limit(250);
  const [myDepartments, myTeamDepartments] = await Promise.all([
    actorDepartmentIds(admin, tenantId, actorId),
    actorTeamDepartmentIds(admin, tenantId, actorId),
  ]);
  if (!canManage) {
    // Entries with a sub-task of one of the person's departments are visible
    // to that department too.
    const departmentEntryIds = myDepartments.length
      ? await entryIdsForDepartments(admin, tenantId, myDepartments)
      : [];
    // Stellvertretung: Eintritte und Aufgaben der vertretenen Personen.
    const delegatedEntryIds = delegators.length
      ? await entryIdsForResponsible(admin, tenantId, delegators)
      : [];
    entriesQuery = entriesQuery.or(
      [
        `created_by.eq.${actorId}`,
        `manager_user_id.eq.${actorId}`,
        `ict_responsible_user_id.eq.${actorId}`,
        // Nicht zugewiesene Einträge der eigenen Team-Abteilungen.
        ...(myTeamDepartments.length
          ? [
            `and(ict_responsible_user_id.is.null,department_id.in.(${myTeamDepartments.join(",")}))`,
          ]
          : []),
        ...(delegators.length
          ? [`ict_responsible_user_id.in.(${delegators.join(",")})`]
          : []),
        ...(delegatedEntryIds.length
          ? [`id.in.(${delegatedEntryIds.join(",")})`]
          : []),
        ...(departmentEntryIds.length
          ? [`id.in.(${departmentEntryIds.join(",")})`]
          : []),
      ].join(","),
    );
  }
  const departmentNames = await departmentNamesForTenant(admin, tenantId);
  const { data: entryRows, error: entriesError } = await entriesQuery;
  if (entriesError) databaseFailure(entriesError);
  const entries = (entryRows ?? []).filter(
    (row: Row) => typeof row.id === "string",
  ) as Row[];
  if (focusEntryId && !entries.some((entry) => entry.id === focusEntryId)) {
    const { data: focusedEntry, error: focusedEntryError } = await admin
      .from("onboarding_entries")
      .select(
        "id, employee_name, starts_on, organisation_unit, location, manager_user_id, ict_responsible_user_id, created_by, template_id, source, details, source_ticket_number, source_document_path, kind, created_at, change_types, department_id",
      )
      .eq("tenant_id", tenantId)
      .eq("id", focusEntryId)
      .maybeSingle();
    if (focusedEntryError) databaseFailure(focusedEntryError);
    if (
      focusedEntry &&
      (canManage ||
        focusedEntry.created_by === actorId ||
        focusedEntry.manager_user_id === actorId ||
        focusedEntry.ict_responsible_user_id === actorId ||
        delegators.includes(String(focusedEntry.ict_responsible_user_id)))
    ) {
      entries.push(focusedEntry as Row);
    }
  }
  // Eintritte aus einer Mail, bei denen die meldende Person noch kein Konto
  // hatte: Konto aus Entra anlegen und sie als vorgesetzte Person eintragen.
  if (canManage && (await repairReporterManagers(admin, tenantId, entries, actorId))) {
    peopleResult = await peopleForTenant(admin, tenantId);
  }
  const entryIds = entries.map((row) => String(row.id));
  // Abteilungen mit Teams: Auswahl beim Erfassen und zuweisbare Agenten.
  const { data: teamRows } = await admin
    .from("teams")
    .select("department_id")
    .eq("tenant_id", tenantId)
    .eq("active", true)
    .not("department_id", "is", null)
    .limit(200);
  const teamDepartmentIds = [
    ...new Set(
      (teamRows ?? [])
        .map((row: Row) => row.department_id)
        .filter((id): id is string => typeof id === "string"),
    ),
  ];
  const agentsByDepartment = await departmentAgents(
    admin,
    tenantId,
    teamDepartmentIds,
  );
  const [tasksResult, exceptionsResult] = entryIds.length
    ? await Promise.all([
        admin
          .from("onboarding_tasks")
          .select(
            "id, entry_id, parent_task_id, detail, title, due_on, responsible_user_id, department_id, status, position",
          )
          .eq("tenant_id", tenantId)
          .in("entry_id", entryIds)
          .order("position")
          .limit(1500),
        admin
          .from("onboarding_exception_tickets")
          .select("entry_id, task_id, ticket_id, reason")
          .eq("tenant_id", tenantId)
          .in("entry_id", entryIds)
          .limit(500),
      ])
    : [
        { data: [], error: null },
        { data: [], error: null },
      ];
  if (tasksResult.error) databaseFailure(tasksResult.error);
  if (exceptionsResult.error) databaseFailure(exceptionsResult.error);
  const ticketIds = [
    ...new Set(
      (exceptionsResult.data ?? [])
        .map((row: Row) => row.ticket_id)
        .filter((id): id is string => typeof id === "string"),
    ),
  ];
  const { data: ticketRows, error: ticketError } = ticketIds.length
    ? await client
        .from("tickets")
        .select("id, ticket_number")
        .eq("tenant_id", tenantId)
        .in("id", ticketIds)
        .limit(ticketIds.length)
    : { data: [], error: null };
  if (ticketError) databaseFailure(ticketError);
  const ticketNumbers = new Map(
    (ticketRows ?? [])
      .filter((row: Row) => typeof row.id === "string")
      .map((row: Row) => [
        String(row.id),
        typeof row.ticket_number === "string" ? row.ticket_number : "Ticket",
      ]),
  );
  const tasksByEntry = new Map<string, Row[]>();
  for (const task of tasksResult.data ?? []) {
    if (typeof task.entry_id === "string")
      tasksByEntry.set(task.entry_id, [
        ...(tasksByEntry.get(task.entry_id) ?? []),
        task,
      ]);
  }
  const exceptionsByTask = new Map<
    string,
    { ticketNumber: string; reason: string }
  >();
  for (const exception of exceptionsResult.data ?? [])
    if (
      typeof exception.task_id === "string" &&
      typeof exception.ticket_id === "string" &&
      ticketNumbers.has(exception.ticket_id)
    )
      exceptionsByTask.set(exception.task_id, {
        ticketNumber: ticketNumbers.get(exception.ticket_id) as string,
        reason:
          typeof exception.reason === "string" ? exception.reason : "Ausnahme",
      });
  return {
    permissions: { canRequest, canManage },
    people: peopleResult.people,
    agents: peopleResult.people.filter((person) => agentIds.has(person.id)),
    departments: teamDepartmentIds
      .map((id) => ({
        id,
        name: departmentNames.get(id) ?? "Abteilung",
        agentIds: agentsByDepartment.get(id) ?? [],
      }))
      .sort((a, b) => a.name.localeCompare(b.name, "de-CH")),
    templates: (templatesResult.data ?? []).map((row: Row) => ({
      id: String(row.id),
      key: String(row.template_key),
      name: String(row.name),
    })),
    entries: entries.map((entry) => ({
      id: String(entry.id),
      employeeName: String(entry.employee_name),
      startsOn: String(entry.starts_on),
      createdAt: typeof entry.created_at === "string" ? entry.created_at : null,
      organisationUnit:
        typeof entry.organisation_unit === "string"
          ? entry.organisation_unit
          : null,
      location: typeof entry.location === "string" ? entry.location : null,
      managerName:
        peopleResult.names.get(String(entry.manager_user_id)) ??
        "Führungsperson",
      ictResponsibleName:
        typeof entry.ict_responsible_user_id === "string"
          ? (peopleResult.names.get(entry.ict_responsible_user_id) ??
            "ICT-Verantwortung")
          : "Nicht zugewiesen",
      templateId: String(entry.template_id),
      kind: entryKindOf(entry.kind),
      ictResponsibleUserId:
        typeof entry.ict_responsible_user_id === "string"
          ? entry.ict_responsible_user_id
          : null,
      departmentId:
        typeof entry.department_id === "string" ? entry.department_id : null,
      departmentName:
        typeof entry.department_id === "string"
          ? (departmentNames.get(entry.department_id) ?? null)
          : null,
      // Zuweisbar sind die Agenten der Teams dieser Abteilung.
      assignableAgentIds:
        typeof entry.department_id === "string"
          ? (agentsByDepartment.get(entry.department_id) ?? [])
          : [...agentIds],
      changeTypes: Array.isArray(entry.change_types)
        ? entry.change_types.filter((type: unknown) =>
          (CHANGE_TYPES as readonly string[]).includes(String(type))
        )
        : [],
      canEdit:
        canManage ||
        [
          entry.created_by,
          entry.manager_user_id,
          entry.ict_responsible_user_id,
        ].includes(actorId) ||
        delegators.includes(String(entry.ict_responsible_user_id)),
      canAssign:
        canManage ||
        entry.created_by === actorId ||
        entry.ict_responsible_user_id === actorId ||
        delegators.includes(String(entry.ict_responsible_user_id)) ||
        (typeof entry.department_id === "string" &&
          myTeamDepartments.includes(entry.department_id)),
      // Sichtbar, weil die angemeldete Person die ICT-Verantwortung oder eine
      // zuständige Person gerade vertritt.
      delegatedFor: delegatedForName(
        entry,
        tasksByEntry.get(String(entry.id)) ?? [],
        delegators,
        actorId,
        peopleResult.names,
      ),
      source: entry.source === "email" ? "email" : "manual",
      sourceTicketNumber:
        typeof entry.source_ticket_number === "string"
          ? entry.source_ticket_number
          : null,
      hasDocument: typeof entry.source_document_path === "string",
      details:
        typeof entry.details === "object" &&
        entry.details !== null &&
        !Array.isArray(entry.details)
          ? entry.details
          : {},
      tasks: (tasksByEntry.get(String(entry.id)) ?? []).map((task) => ({
        id: String(task.id),
        title: String(task.title),
        // Unterpunkt (z. B. «Badge-ID im Printserver eingetragen») und
        // Zusatzangabe (z. B. «Badge-ID: 044D…»), Migration 0415.
        parentTaskId:
          typeof task.parent_task_id === "string" ? task.parent_task_id : null,
        detail: typeof task.detail === "string" ? task.detail : null,
        dueOn: String(task.due_on),
        responsibleName:
          typeof task.department_id === "string" && !task.responsible_user_id
            ? (departmentNames.get(task.department_id) ?? "Abteilung")
            : !task.responsible_user_id
              ? // Ohne Person ist die Abteilung des Eintritts zuständig.
                ((typeof entry.department_id === "string"
                  ? departmentNames.get(entry.department_id)
                  : null) ?? "Nicht zugewiesen")
              : (peopleResult.names.get(String(task.responsible_user_id)) ??
                "Verantwortliche Person"),
        departmentId:
          typeof task.department_id === "string" ? task.department_id : null,
        departmentName:
          typeof task.department_id === "string"
            ? (departmentNames.get(task.department_id) ?? "Abteilung")
            : null,
        status: String(task.status),
        canUpdate:
          canManage ||
          task.responsible_user_id === actorId ||
          delegators.includes(String(task.responsible_user_id)) ||
          (typeof task.department_id === "string" &&
            myDepartments.includes(task.department_id)) ||
          // Nicht zugewiesene ICT-Aufgabe: das Team der Abteilung.
          (!task.responsible_user_id &&
            typeof task.department_id !== "string" &&
            typeof entry.department_id === "string" &&
            myTeamDepartments.includes(entry.department_id)),
        exception: exceptionsByTask.get(String(task.id)) ?? null,
      })),
    })),
  };
}
async function createEntry(
  client: Client,
  admin: Admin,
  actorId: string,
  action: Extract<Action, { type: "createEntry" }>,
) {
  await requirePermission(client, action.tenantId, "onboarding.request");
  // Neu erfasste Einträge sind zuerst nicht zugewiesen; eine gewählte
  // ICT-Verantwortung wird danach wie «Zuweisen» gesetzt (Abteilung,
  // Stellvertretung und Mitteilung).
  const ictResponsibleUserId = null;
  const { data, error } = action.kind === "change"
    ? await admin.rpc("create_onboarding_change", {
      p_tenant_id: action.tenantId,
      p_employee_name: action.employeeName,
      p_starts_on: action.startsOn,
      p_organisation_unit: action.organisationUnit,
      p_location: action.location,
      p_manager_user_id: action.managerUserId,
      p_ict_responsible_user_id: ictResponsibleUserId,
      p_actor_id: actorId,
      p_change_types: action.changeTypes ?? [],
      p_details: action.changeDetails ?? {},
    })
    : await admin.rpc("create_onboarding_entry_with_kind", {
    p_tenant_id: action.tenantId,
    p_employee_name: action.employeeName,
    p_starts_on: action.startsOn,
    p_organisation_unit: action.organisationUnit,
    p_location: action.location,
    p_manager_user_id: action.managerUserId,
    p_ict_responsible_user_id: ictResponsibleUserId,
    p_template_id: action.templateId,
    p_actor_id: actorId,
    p_kind: action.kind,
  });
  if (error) databaseFailure(error);
  if (!isUuid(data))
    throw new HttpError(
      500,
      "onboarding_operation_failed",
      "Der Eintritt konnte nicht vollständig erstellt werden.",
    );
  if (action.departmentId) {
    const { error: departmentError } = await admin
      .from("onboarding_entries")
      .update({ department_id: action.departmentId })
      .eq("tenant_id", action.tenantId)
      .eq("id", data);
    if (departmentError) databaseFailure(departmentError);
  }
  if (action.ictResponsibleUserId) {
    await assignEntry(client, admin, actorId, {
      type: "assignEntry",
      tenantId: action.tenantId,
      entryId: data,
      userId: action.ictResponsibleUserId,
    });
  }
  return { entryId: data };
}
async function updateTaskStatus(
  client: Client,
  admin: Admin,
  actorId: string,
  action: Extract<Action, { type: "updateTaskStatus" }>,
) {
  await requireMembership(client, action.tenantId);
  const canManage = await hasPermission(
    client,
    action.tenantId,
    "onboarding.manage",
  );
  const { data: task, error: taskError } = await admin
    .from("onboarding_tasks")
    .select("id, responsible_user_id, department_id, entry_id")
    .eq("tenant_id", action.tenantId)
    .eq("id", action.taskId)
    .maybeSingle();
  if (taskError) databaseFailure(taskError);
  if (!task)
    throw new HttpError(
      404,
      "onboarding_task_not_found",
      "Die Onboarding-Aufgabe ist nicht mehr verfügbar.",
    );
  const departmentMember =
    typeof task.department_id === "string" &&
    (await actorDepartmentIds(admin, action.tenantId, actorId)).includes(
      task.department_id,
    );
  const delegate =
    !canManage &&
    task.responsible_user_id !== actorId &&
    !departmentMember &&
    (await delegatorsFor(admin, action.tenantId, actorId)).includes(
      String(task.responsible_user_id),
    );
  // Nicht zugewiesene ICT-Aufgabe: Mitglieder der Teams der Abteilung.
  let teamMember = false;
  if (
    !canManage &&
    !departmentMember &&
    !delegate &&
    !task.responsible_user_id &&
    typeof task.department_id !== "string"
  ) {
    const { data: entry } = await admin
      .from("onboarding_entries")
      .select("department_id")
      .eq("tenant_id", action.tenantId)
      .eq("id", task.entry_id)
      .maybeSingle();
    teamMember =
      typeof entry?.department_id === "string" &&
      (await actorTeamDepartmentIds(admin, action.tenantId, actorId)).includes(
        entry.department_id,
      );
  }
  if (
    !canManage &&
    task.responsible_user_id !== actorId &&
    !departmentMember &&
    !delegate &&
    !teamMember
  )
    throw new HttpError(
      403,
      "onboarding_permission_denied",
      msg(
        "Für diese Aufgabe fehlt dir die erforderliche Berechtigung.",
        "Für diese Aufgabe fehlt Ihnen die erforderliche Berechtigung.",
      ),
    );
  const { error } = await admin
    .from("onboarding_tasks")
    .update({
      status: action.status,
      completed_at:
        action.status === "completed" ? new Date().toISOString() : null,
      // Wer abschliesst, bucht Rücknahmen ins Lager (Trigger 0314).
      completed_by: action.status === "completed" ? actorId : null,
    })
    .eq("tenant_id", action.tenantId)
    .eq("id", action.taskId);
  if (error) databaseFailure(error);
  await audit(
    admin,
    action.tenantId,
    actorId,
    "onboarding.task.status_changed",
    "onboarding_task",
    action.taskId,
    { status: action.status },
  );
  // Erste erledigte ICT-Aufgabe eines Eintritts ohne ICT-Verantwortung: wer
  // sie abhakt, wird ICT-Verantwortung (nur Agenten aus den Teams der
  // Abteilung; sonst bleibt der Eintritt unverändert).
  if (
    action.status === "completed" &&
    !task.responsible_user_id &&
    typeof task.department_id !== "string"
  ) {
    await assignIctOnFirstTask(admin, action.tenantId, String(task.entry_id), actorId);
  }
}

async function assignIctOnFirstTask(
  admin: Admin,
  tenantId: string,
  entryId: string,
  actorId: string,
) {
  const { data: entry, error } = await admin
    .from("onboarding_entries")
    .select("ict_responsible_user_id")
    .eq("tenant_id", tenantId)
    .eq("id", entryId)
    .maybeSingle();
  if (error || !entry || typeof entry.ict_responsible_user_id === "string") return;
  const { error: assignError } = await admin.rpc("onboarding_assign_entry", {
    p_tenant_id: tenantId,
    p_entry_id: entryId,
    p_user_id: actorId,
    p_actor_id: actorId,
  });
  // onboarding_assignee_invalid: Person gehört nicht zu den Teams der
  // Abteilung (z. B. Administrator) – dann bleibt «Nicht zugewiesen».
  if (assignError && !String(assignError.message ?? "").includes("onboarding_assignee_invalid")) {
    console.warn("onboarding_ict_auto_assign_failed", assignError.message);
  }
}
async function linkExceptionTicket(
  client: Client,
  admin: Admin,
  actorId: string,
  action: Extract<Action, { type: "linkExceptionTicket" }>,
) {
  await requireMembership(client, action.tenantId);
  const canManage = await hasPermission(
    client,
    action.tenantId,
    "onboarding.manage",
  );
  const { data: entry, error: entryError } = await admin
    .from("onboarding_entries")
    .select("id, created_by, manager_user_id, ict_responsible_user_id, department_id")
    .eq("tenant_id", action.tenantId)
    .eq("id", action.entryId)
    .maybeSingle();
  if (entryError) databaseFailure(entryError);
  if (!entry)
    throw new HttpError(
      404,
      "onboarding_entry_not_found",
      "Der Eintritt ist nicht mehr verfügbar.",
    );
  if (
    !canManage &&
    ![
      entry.created_by,
      entry.manager_user_id,
      entry.ict_responsible_user_id,
    ].includes(actorId) &&
    !(await delegatorsFor(admin, action.tenantId, actorId)).includes(
      String(entry.ict_responsible_user_id),
    ) &&
    !(
      !entry.ict_responsible_user_id &&
      typeof entry.department_id === "string" &&
      (await actorTeamDepartmentIds(admin, action.tenantId, actorId)).includes(
        entry.department_id,
      )
    )
  )
    throw new HttpError(
      403,
      "onboarding_permission_denied",
      msg(
        "Für diesen Eintritt fehlt dir die erforderliche Berechtigung.",
        "Für diesen Eintritt fehlt Ihnen die erforderliche Berechtigung.",
      ),
    );
  if (action.taskId) {
    const { data: task, error } = await admin
      .from("onboarding_tasks")
      .select("id")
      .eq("tenant_id", action.tenantId)
      .eq("id", action.taskId)
      .eq("entry_id", action.entryId)
      .maybeSingle();
    if (error) databaseFailure(error);
    if (!task)
      throw new HttpError(
        422,
        "onboarding_reference_invalid",
        "Die Aufgabe gehört nicht zu diesem Eintritt.",
      );
  }
  const { data: ticket, error: ticketError } = await client
    .from("tickets")
    .select("id")
    .eq("tenant_id", action.tenantId)
    .eq("ticket_number", action.ticketNumber)
    .maybeSingle();
  if (ticketError) databaseFailure(ticketError);
  if (!ticket)
    throw new HttpError(
      422,
      "onboarding_reference_invalid",
      "Das Ticket gehört nicht zu diesem Mandanten oder ist nicht mehr verfügbar.",
    );
  const { error } = await admin.from("onboarding_exception_tickets").insert({
    tenant_id: action.tenantId,
    entry_id: action.entryId,
    task_id: action.taskId,
    ticket_id: ticket.id,
    reason: action.reason,
    created_by: actorId,
  });
  if (error) databaseFailure(error);
  await audit(
    admin,
    action.tenantId,
    actorId,
    "onboarding.exception_ticket.linked",
    "onboarding_entry",
    action.entryId,
    { linkedToTask: action.taskId !== null },
  );
}

type ReturnEntry = {
  id: string;
  employeeName: string;
  startsOn: string;
  ictResponsibleUserId: string | null;
};
/**
 * Device returns belong to an offboarding entry. Like the other entry-level
 * writes, onboarding managers and the entry's creator, manager or ICT
 * responsible person may use them.
 */
async function requireOffboardingEntry(
  client: Client,
  admin: Admin,
  actorId: string,
  tenantId: string,
  entryId: string,
): Promise<ReturnEntry> {
  await requireMembership(client, tenantId);
  const canManage = await hasPermission(client, tenantId, "onboarding.manage");
  const { data: entry, error } = await admin
    .from("onboarding_entries")
    .select(
      "id, kind, employee_name, starts_on, created_by, manager_user_id, ict_responsible_user_id",
    )
    .eq("tenant_id", tenantId)
    .eq("id", entryId)
    .maybeSingle();
  if (error) databaseFailure(error);
  if (!entry)
    throw new HttpError(
      404,
      "onboarding_entry_not_found",
      "Der Austritt ist nicht mehr verfügbar.",
    );
  if (
    !canManage &&
    ![
      entry.created_by,
      entry.manager_user_id,
      entry.ict_responsible_user_id,
    ].includes(actorId)
  )
    throw new HttpError(
      403,
      "onboarding_permission_denied",
      msg(
        "Für diesen Austritt fehlt dir die erforderliche Berechtigung.",
        "Für diesen Austritt fehlt Ihnen die erforderliche Berechtigung.",
      ),
    );
  if (entry.kind !== "offboarding")
    throw new HttpError(
      422,
      "onboarding_not_offboarding",
      "Geräte-Rückgaben gibt es nur bei Austritten.",
    );
  return {
    id: String(entry.id),
    employeeName: String(entry.employee_name),
    startsOn: String(entry.starts_on),
    ictResponsibleUserId:
      typeof entry.ict_responsible_user_id === "string"
        ? entry.ict_responsible_user_id
        : null,
  };
}
function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}
type Requester = { id: string; displayName: string; email: string | null };
function asRequester(row: Row): Requester {
  return {
    id: String(row.id),
    displayName:
      typeof row.display_name === "string" && row.display_name.trim()
        ? row.display_name.trim()
        : "Ohne Namen",
    email: typeof row.email === "string" ? row.email : null,
  };
}
function chunks<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size)
    result.push(values.slice(index, index + size));
  return result;
}
async function requestersByIds(
  admin: Admin,
  tenantId: string,
  ids: string[],
): Promise<Requester[]> {
  const rows: Row[] = [];
  for (const part of chunks(ids, 200)) {
    const { data, error } = await admin
      .from("ticket_requesters")
      .select("id, display_name, email")
      .eq("tenant_id", tenantId)
      .in("id", part)
      .limit(part.length);
    if (error) databaseFailure(error);
    rows.push(...((data ?? []) as Row[]));
  }
  return rows.map(asRequester);
}
async function offboardingAssets(
  client: Client,
  admin: Admin,
  actorId: string,
  action: Extract<Action, { type: "offboardingAssets" }>,
) {
  const entry = await requireOffboardingEntry(
    client,
    admin,
    actorId,
    action.tenantId,
    action.entryId,
  );
  // Candidates by name: a broad ILIKE narrows the rows, the exact comparison
  // (trimmed, case-insensitive) decides.
  const pattern = `%${escapeLike(entry.employeeName.trim()).replace(/\s+/g, "%")}%`;
  const { data: nameRows, error: nameError } = await admin
    .from("ticket_requesters")
    .select("id, display_name, email")
    .eq("tenant_id", action.tenantId)
    .ilike("display_name", pattern)
    .limit(50);
  if (nameError) databaseFailure(nameError);
  const matches = ((nameRows ?? []) as Row[])
    .filter((row) => namesMatch(row.display_name, entry.employeeName))
    .map(asRequester);
  let selectedRequesterId: string | null = null;
  if (action.requesterId) {
    const known = await requestersByIds(admin, action.tenantId, [
      action.requesterId,
    ]);
    if (!known.length)
      throw new HttpError(
        422,
        "onboarding_reference_invalid",
        "Die gewählte Person ist nicht mehr verfügbar.",
      );
    selectedRequesterId = action.requesterId;
  } else if (matches.length === 1) {
    selectedRequesterId = matches[0].id;
  }
  // Without a unique name match the picker offers everybody who currently
  // holds a device.
  let requesters: Requester[] = [];
  if (matches.length !== 1) {
    const { data: holderRows, error: holderError } = await admin
      .from("asset_assignments")
      .select("requester_id")
      .eq("tenant_id", action.tenantId)
      .is("returned_at", null)
      .limit(5000);
    if (holderError) databaseFailure(holderError);
    const holderIds = [
      ...new Set(
        ((holderRows ?? []) as Row[])
          .map((row) => row.requester_id)
          .filter((id): id is string => isUuid(id)),
      ),
    ];
    requesters = (await requestersByIds(admin, action.tenantId, holderIds))
      .sort((a, b) => a.displayName.localeCompare(b.displayName, "de-CH"))
      .slice(0, 1000);
  }
  // Return tasks already created for this entry stay visible after the
  // device came back.
  const { data: entryTasks, error: entryTasksError } = await admin
    .from("onboarding_tasks")
    .select("id")
    .eq("tenant_id", action.tenantId)
    .eq("entry_id", entry.id)
    .limit(200);
  if (entryTasksError) databaseFailure(entryTasksError);
  const entryTaskIds = ((entryTasks ?? []) as Row[]).map((row) =>
    String(row.id),
  );
  const { data: entryLinks, error: entryLinksError } = entryTaskIds.length
    ? await admin
        .from("onboarding_asset_returns")
        .select("assignment_id")
        .eq("tenant_id", action.tenantId)
        .in("task_id", entryTaskIds)
        .limit(200)
    : { data: [], error: null };
  if (entryLinksError) databaseFailure(entryLinksError);
  const linkedAssignmentIds = ((entryLinks ?? []) as Row[]).map((row) =>
    String(row.assignment_id),
  );
  const assignmentRows: Row[] = [];
  if (selectedRequesterId) {
    const { data, error } = await admin
      .from("asset_assignments")
      .select("id, asset_id, requester_id, assigned_at, returned_at")
      .eq("tenant_id", action.tenantId)
      .eq("requester_id", selectedRequesterId)
      .is("returned_at", null)
      .order("assigned_at")
      .limit(200);
    if (error) databaseFailure(error);
    assignmentRows.push(...((data ?? []) as Row[]));
  }
  const missingLinked = linkedAssignmentIds.filter(
    (id) => !assignmentRows.some((row) => row.id === id),
  );
  if (missingLinked.length) {
    const { data, error } = await admin
      .from("asset_assignments")
      .select("id, asset_id, requester_id, assigned_at, returned_at")
      .eq("tenant_id", action.tenantId)
      .in("id", missingLinked)
      .limit(missingLinked.length);
    if (error) databaseFailure(error);
    assignmentRows.push(...((data ?? []) as Row[]));
  }
  const assignmentIds = assignmentRows.map((row) => String(row.id));
  const assetIds = [
    ...new Set(assignmentRows.map((row) => String(row.asset_id))),
  ];
  const [assetsResult, linksResult] = await Promise.all([
    assetIds.length
      ? admin
          .from("assets")
          .select("id, name, inventory_number, serial_number")
          .eq("tenant_id", action.tenantId)
          .in("id", assetIds)
          .limit(assetIds.length)
      : Promise.resolve({ data: [] as Row[], error: null }),
    assignmentIds.length
      ? admin
          .from("onboarding_asset_returns")
          .select("assignment_id, task_id")
          .eq("tenant_id", action.tenantId)
          .in("assignment_id", assignmentIds)
          .limit(assignmentIds.length)
      : Promise.resolve({ data: [] as Row[], error: null }),
  ]);
  if (assetsResult.error) databaseFailure(assetsResult.error);
  if (linksResult.error) databaseFailure(linksResult.error);
  const linkRows = (linksResult.data ?? []) as Row[];
  const linkTaskIds = linkRows.map((row) => String(row.task_id));
  const { data: linkTasks, error: linkTasksError } = linkTaskIds.length
    ? await admin
        .from("onboarding_tasks")
        .select("id, entry_id, status")
        .eq("tenant_id", action.tenantId)
        .in("id", linkTaskIds)
        .limit(linkTaskIds.length)
    : { data: [], error: null };
  if (linkTasksError) databaseFailure(linkTasksError);
  const tasksById = new Map(
    ((linkTasks ?? []) as Row[]).map((row) => [String(row.id), row]),
  );
  const taskByAssignment = new Map(
    linkRows.map((row) => [
      String(row.assignment_id),
      tasksById.get(String(row.task_id)),
    ]),
  );
  const assetsById = new Map(
    ((assetsResult.data ?? []) as Row[]).map((row) => [String(row.id), row]),
  );
  let extras: Awaited<ReturnType<typeof loadOffboardingExtras>>;
  try {
    extras = await loadOffboardingExtras(
      admin,
      action.tenantId,
      entry.id,
      entryTaskIds,
      selectedRequesterId,
    );
  } catch (cause) {
    if (cause instanceof ExtrasDatabaseError)
      databaseFailure(cause.databaseError as { code?: string });
    throw cause;
  }
  return {
    entry: { id: entry.id, employeeName: entry.employeeName },
    matches,
    requesters,
    selectedRequesterId,
    ...extras,
    assets: assignmentRows.map((row) => {
      const asset: Row = assetsById.get(String(row.asset_id)) ?? {};
      const task = taskByAssignment.get(String(row.id));
      return {
        assignmentId: String(row.id),
        assetId: String(row.asset_id),
        name: typeof asset.name === "string" ? asset.name : "Gerät",
        inventoryNumber:
          typeof asset.inventory_number === "string"
            ? asset.inventory_number
            : null,
        serialNumber:
          typeof asset.serial_number === "string" ? asset.serial_number : null,
        assignedAt: String(row.assigned_at),
        returnedAt:
          typeof row.returned_at === "string" ? row.returned_at : null,
        returnTask: task
          ? {
              taskId: String(task.id),
              status: String(task.status),
              sameEntry: task.entry_id === entry.id,
            }
          : null,
      };
    }),
  };
}
async function createReturnTasks(
  client: Client,
  admin: Admin,
  actorId: string,
  action: Extract<Action, { type: "createReturnTasks" }>,
) {
  const entry = await requireOffboardingEntry(
    client,
    admin,
    actorId,
    action.tenantId,
    action.entryId,
  );
  const loanLineIds = action.loanLineIds ?? [];
  const licenseIds = action.licenseAssignmentIds ?? [];
  const found: Row[] = [];
  if (action.assignmentIds.length) {
    const { data: assignments, error: assignmentsError } = await admin
      .from("asset_assignments")
      .select("id, asset_id")
      .eq("tenant_id", action.tenantId)
      .in("id", action.assignmentIds)
      .is("returned_at", null)
      .limit(action.assignmentIds.length);
    if (assignmentsError) databaseFailure(assignmentsError);
    found.push(...((assignments ?? []) as Row[]));
    if (found.length !== action.assignmentIds.length)
      throw new HttpError(
        422,
        "onboarding_assignment_invalid",
        "Mindestens eine Gerätezuweisung ist nicht mehr aktiv.",
      );
  }
  const loanLines: Row[] = [];
  if (loanLineIds.length) {
    const { data, error } = await admin
      .from("shop_order_lines")
      .select("id, order_id, item_name")
      .eq("tenant_id", action.tenantId)
      .in("id", loanLineIds)
      .eq("kind", "loan")
      .eq("status", "issued")
      .limit(loanLineIds.length);
    if (error) databaseFailure(error);
    loanLines.push(...((data ?? []) as Row[]));
    if (loanLines.length !== loanLineIds.length)
      throw new HttpError(
        422,
        "onboarding_loan_invalid",
        "Mindestens eine Ausleihe ist nicht mehr offen.",
      );
  }
  const seats: Row[] = [];
  if (licenseIds.length) {
    const { data, error } = await admin
      .from("license_assignments")
      .select("id, license_id")
      .eq("tenant_id", action.tenantId)
      .in("id", licenseIds)
      .is("released_at", null)
      .limit(licenseIds.length);
    if (error) databaseFailure(error);
    seats.push(...((data ?? []) as Row[]));
    if (seats.length !== licenseIds.length)
      throw new HttpError(
        422,
        "onboarding_license_invalid",
        "Mindestens eine Lizenzzuweisung ist nicht mehr aktiv.",
      );
  }
  if (action.returnLocationId) {
    const { data, error } = await admin
      .from("inventory_locations")
      .select("id")
      .eq("tenant_id", action.tenantId)
      .eq("id", action.returnLocationId)
      .eq("active", true)
      .maybeSingle();
    if (error) databaseFailure(error);
    if (!data)
      throw new HttpError(
        422,
        "onboarding_location_invalid",
        "Der gewählte Lagerort ist nicht mehr verfügbar.",
      );
  }
  const [existingAssets, existingLoans, existingSeats] = await Promise.all([
    action.assignmentIds.length
      ? admin
          .from("onboarding_asset_returns")
          .select("assignment_id")
          .eq("tenant_id", action.tenantId)
          .in("assignment_id", action.assignmentIds)
          .limit(action.assignmentIds.length)
      : Promise.resolve({ data: [] as Row[], error: null }),
    loanLineIds.length
      ? admin
          .from("onboarding_loan_returns")
          .select("order_line_id")
          .eq("tenant_id", action.tenantId)
          .in("order_line_id", loanLineIds)
          .limit(loanLineIds.length)
      : Promise.resolve({ data: [] as Row[], error: null }),
    licenseIds.length
      ? admin
          .from("onboarding_license_revocations")
          .select("license_assignment_id")
          .eq("tenant_id", action.tenantId)
          .in("license_assignment_id", licenseIds)
          .limit(licenseIds.length)
      : Promise.resolve({ data: [] as Row[], error: null }),
  ]);
  for (const result of [existingAssets, existingLoans, existingSeats])
    if (result.error) databaseFailure(result.error);
  const linked = new Set(
    ((existingAssets.data ?? []) as Row[]).map((row) =>
      String(row.assignment_id),
    ),
  );
  const linkedLoans = new Set(
    ((existingLoans.data ?? []) as Row[]).map((row) =>
      String(row.order_line_id),
    ),
  );
  const linkedSeats = new Set(
    ((existingSeats.data ?? []) as Row[]).map((row) =>
      String(row.license_assignment_id),
    ),
  );
  const skipped = linked.size + linkedLoans.size + linkedSeats.size;
  // Keep the order in which the devices were listed.
  const pendingAssignments = action.assignmentIds
    .filter((id) => !linked.has(id))
    .map((id) => found.find((row) => row.id === id) as Row);
  const pendingLoans = loanLineIds
    .filter((id) => !linkedLoans.has(id))
    .map((id) => loanLines.find((row) => row.id === id) as Row);
  const pendingSeats = licenseIds
    .filter((id) => !linkedSeats.has(id))
    .map((id) => seats.find((row) => row.id === id) as Row);
  const pendingCount =
    pendingAssignments.length + pendingLoans.length + pendingSeats.length;
  if (!pendingCount) return { created: 0, skipped };
  const assetIds = [
    ...new Set(pendingAssignments.map((row) => String(row.asset_id))),
  ];
  const orderIds = [
    ...new Set(pendingLoans.map((row) => String(row.order_id))),
  ];
  const titleLicenseIds = [
    ...new Set(pendingSeats.map((row) => String(row.license_id))),
  ];
  const [assetsResult, ordersResult, licensesResult, lastTask] =
    await Promise.all([
      assetIds.length
        ? admin
            .from("assets")
            .select("id, name, inventory_number, serial_number")
            .eq("tenant_id", action.tenantId)
            .in("id", assetIds)
            .limit(assetIds.length)
        : Promise.resolve({ data: [] as Row[], error: null }),
      orderIds.length
        ? admin
            .from("shop_orders")
            .select("id, order_number")
            .eq("tenant_id", action.tenantId)
            .in("id", orderIds)
            .limit(orderIds.length)
        : Promise.resolve({ data: [] as Row[], error: null }),
      titleLicenseIds.length
        ? admin
            .from("licenses")
            .select("id, title")
            .eq("tenant_id", action.tenantId)
            .in("id", titleLicenseIds)
            .limit(titleLicenseIds.length)
        : Promise.resolve({ data: [] as Row[], error: null }),
      admin
        .from("onboarding_tasks")
        .select("position")
        .eq("tenant_id", action.tenantId)
        .eq("entry_id", entry.id)
        .order("position", { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);
  for (const result of [assetsResult, ordersResult, licensesResult, lastTask])
    if (result.error) databaseFailure(result.error);
  const assetsById = new Map(
    ((assetsResult.data ?? []) as Row[]).map((row) => [String(row.id), row]),
  );
  const orderNumbers = new Map(
    ((ordersResult.data ?? []) as Row[]).map((row) => [
      String(row.id),
      String(row.order_number),
    ]),
  );
  const licenseTitles = new Map(
    ((licensesResult.data ?? []) as Row[]).map((row) => [
      String(row.id),
      String(row.title),
    ]),
  );
  const startPosition = Number(lastTask.data?.position ?? 0);
  if (startPosition + pendingCount > 100)
    throw new HttpError(
      422,
      "onboarding_task_limit",
      "Dieser Austritt hat zu viele Aufgaben für weitere Rückgaben.",
    );
  const task = (title: string, index: number) => ({
    id: crypto.randomUUID(),
    tenant_id: action.tenantId,
    entry_id: entry.id,
    title,
    due_on: entry.startsOn,
    responsible_user_id: entry.ictResponsibleUserId,
    position: startPosition + index + 1,
  });
  const assetTasks = pendingAssignments.map((assignment, index) => {
    const asset: Row = assetsById.get(String(assignment.asset_id)) ?? {};
    return task(
      returnTaskTitle({
        name: asset.name,
        inventoryNumber: asset.inventory_number,
        serialNumber: asset.serial_number,
      }),
      index,
    );
  });
  const loanTasks = pendingLoans.map((line, index) =>
    task(
      loanReturnTaskTitle(
        String(line.item_name),
        orderNumbers.get(String(line.order_id)) ?? null,
      ),
      pendingAssignments.length + index,
    ),
  );
  const seatTasks = pendingSeats.map((seat, index) =>
    task(
      licenseRevocationTaskTitle(
        licenseTitles.get(String(seat.license_id)) ?? "Lizenz",
      ),
      pendingAssignments.length + pendingLoans.length + index,
    ),
  );
  const tasks = [...assetTasks, ...loanTasks, ...seatTasks];
  const { error: tasksError } = await admin
    .from("onboarding_tasks")
    .insert(tasks);
  if (tasksError) databaseFailure(tasksError);
  const returnLocationId = action.returnLocationId ?? null;
  const linkResults = await Promise.all([
    assetTasks.length
      ? admin.from("onboarding_asset_returns").insert(
          assetTasks.map((created, index) => ({
            tenant_id: action.tenantId,
            task_id: created.id,
            assignment_id: String(pendingAssignments[index].id),
            asset_id: String(pendingAssignments[index].asset_id),
            return_location_id: returnLocationId,
          })),
        )
      : Promise.resolve({ error: null }),
    loanTasks.length
      ? admin.from("onboarding_loan_returns").insert(
          loanTasks.map((created, index) => ({
            tenant_id: action.tenantId,
            task_id: created.id,
            order_line_id: String(pendingLoans[index].id),
            return_location_id: returnLocationId,
          })),
        )
      : Promise.resolve({ error: null }),
    seatTasks.length
      ? admin.from("onboarding_license_revocations").insert(
          seatTasks.map((created, index) => ({
            tenant_id: action.tenantId,
            task_id: created.id,
            license_assignment_id: String(pendingSeats[index].id),
          })),
        )
      : Promise.resolve({ error: null }),
  ]);
  const linksError = linkResults.find((result) => result.error)?.error;
  if (linksError) {
    // A parallel request linked the same item first: remove the tasks of
    // this attempt so no unlinked task remains (links cascade with them).
    await admin
      .from("onboarding_tasks")
      .delete()
      .eq("tenant_id", action.tenantId)
      .in(
        "id",
        tasks.map((created) => created.id),
      );
    databaseFailure(linksError);
  }
  await audit(
    admin,
    action.tenantId,
    actorId,
    "onboarding.asset_return_tasks.created",
    "onboarding_entry",
    entry.id,
    {
      created: tasks.length,
      skipped,
      devices: assetTasks.length,
      loans: loanTasks.length,
      licenses: seatTasks.length,
    },
  );
  return { created: tasks.length, skipped };
}

const handler = withSupabase(
  { auth: "user", cors: "disabled", errors: { detailed: false } },
  async (request, context) => {
    try {
      if (request.method !== "POST")
        return json(request, { error: { code: "method_not_allowed" } }, 405);
      const actorId = context.userClaims?.id;
      if (!isUuid(actorId))
        throw new HttpError(
          401,
          "authentication_required",
          "Eine gültige Benutzeranmeldung ist erforderlich.",
        );
      const action = parseAction(await requestJson(request));
      if (!action)
        throw new HttpError(
          400,
          "invalid_request",
          "Die Anfrage enthält ungültige Felder.",
        );
      const moduleStates = await resolveUserFeatureStates(
        context.supabaseAdmin,
        action.tenantId,
        actorId,
        ["onboarding.entries"],
      );
      if (moduleStates?.["onboarding.entries"] !== true)
        throw new HttpError(
          403,
          "onboarding_feature_disabled",
          msg(
          "Die Eintritte sind für dich nicht eingeschaltet.",
          "Die Eintritte sind für Sie nicht eingeschaltet.",
        ),
        );
      if (action.type === "navigationSummary")
        return json(request, {
          data: await navigationSummary(
            context.supabase,
            context.supabaseAdmin,
            action.tenantId,
          ),
        });
      if (action.type === "documentUrl")
        return json(request, {
          data: await documentUrl(
            context.supabase,
            context.supabaseAdmin,
            action.tenantId,
            actorId,
            action.entryId,
          ),
        });
      if (action.type === "listWorkspace")
        return json(request, {
          data: await listWorkspace(
            context.supabase,
            context.supabaseAdmin,
            action.tenantId,
            actorId,
            action.focusEntryId,
          ),
        });
      if (action.type === "createEntry")
        return json(
          request,
          {
            data: await createEntry(
              context.supabase,
              context.supabaseAdmin,
              actorId,
              action,
            ),
          },
          201,
        );
      if (action.type === "listDepartmentTasks")
        return json(request, {
          data: await listDepartmentTasks(
            context.supabase,
            context.supabaseAdmin,
            action.tenantId,
          ),
        });
      if (action.type === "saveDepartmentTask")
        return json(request, {
          data: await saveDepartmentTask(
            context.supabase,
            context.supabaseAdmin,
            actorId,
            action,
          ),
        });
      if (action.type === "deleteDepartmentTask") {
        await deleteDepartmentTask(
          context.supabase,
          context.supabaseAdmin,
          actorId,
          action,
        );
        return json(request, { data: { deleted: true } });
      }
      if (action.type === "assignEntry")
        return json(request, {
          data: await assignEntry(
            context.supabase,
            context.supabaseAdmin,
            actorId,
            action,
          ),
        });
      if (action.type === "deleteEntry") {
        await deleteEntry(
          context.supabase,
          context.supabaseAdmin,
          actorId,
          action,
        );
        return json(request, { data: { deleted: true } });
      }
      if (action.type === "updateTaskStatus") {
        await updateTaskStatus(
          context.supabase,
          context.supabaseAdmin,
          actorId,
          action,
        );
        return json(request, { data: { updated: true } });
      }
      if (action.type === "offboardingAssets")
        return json(request, {
          data: await offboardingAssets(
            context.supabase,
            context.supabaseAdmin,
            actorId,
            action,
          ),
        });
      if (action.type === "createReturnTasks")
        return json(
          request,
          {
            data: await createReturnTasks(
              context.supabase,
              context.supabaseAdmin,
              actorId,
              action,
            ),
          },
          201,
        );
      await linkExceptionTicket(
        context.supabase,
        context.supabaseAdmin,
        actorId,
        action,
      );
      return json(request, { data: { linked: true } }, 201);
    } catch (error) {
      return failure(
        request,
        error instanceof HttpError
          ? error
          : new HttpError(
              500,
              "onboarding_operation_failed",
              "Die Aktion konnte nicht abgeschlossen werden.",
            ),
      );
    }
  },
);
export default {
  fetch(request: Request): Response | Promise<Response> {
    // withSupabase authenticates before its callback. Browser preflight requests
    // have no Bearer token, so they must be answered before entering that layer.
    if (request.method === "OPTIONS") return json(request, {}, 204);
    if (request.method !== "POST")
      return json(request, { error: { code: "method_not_allowed" } }, 405);
    if (!request.headers.get("authorization")?.trim())
      return failure(
        request,
        new HttpError(
          401,
          "authentication_required",
          "Eine gültige Benutzeranmeldung ist erforderlich.",
        ),
      );
    return handler(request);
  },
};
