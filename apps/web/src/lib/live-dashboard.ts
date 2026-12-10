import { formatPersonDisplayName } from "./person-display-name";
import { slaPausedLabel } from "./sla-pause";
import { supabase } from "./supabase";
import { parseTicketSearch } from "./ticket-search";
import {
  mergeDrilldownArguments,
  ticketDrilldownRpcArguments,
  type TicketDrilldown,
} from "./ticket-drilldown";
import type {
  DashboardMetrics,
  DashboardTicket,
  Period,
  ServiceHealth,
  TimelineItem,
} from "../dashboard-data";

const TICKET_PAGE_SIZE = 50;

export interface TenantOption {
  id: string;
  name: string;
  slug: string;
}

export type TicketAgentOption = {
  displayName: string;
  id: string;
};

export type TicketDepartmentOption = {
  id: string;
  key: string;
  label: string;
};

export type TicketFilterCatalog = {
  /** Labels of the statuses that count as solved or closed. */
  closedStatuses?: string[];
  departments: TicketDepartmentOption[];
  priorities: string[];
  statuses: string[];
};

export type LiveTicketListRefinement = {
  agent: string;
  department: string;
  priority: string;
  sortBy: "updated" | "agent" | "status" | "department" | "priority";
  sortDirection: "asc" | "desc";
  status: string;
};

/** Mehrfachauswahl wird als "A|B" gespeichert; "all" = kein Filter. */
export const STATUS_FILTER_SEPARATOR = "|";

export function splitStatusFilter(value: string): string[] {
  if (!value || value === "all") return [];
  return value
    .split(STATUS_FILTER_SEPARATOR)
    .map((label) => label.trim())
    .filter(Boolean);
}

export function joinStatusFilter(labels: readonly string[]): string {
  const unique = [...new Set(labels)];
  return unique.length ? unique.join(STATUS_FILTER_SEPARATOR) : "all";
}

/**
 * The tiles «Meine offenen», «Nicht zugewiesene» and «Offene Tickets» show
 * only open work. When the status filter asks for solved or closed tickets,
 * such a tile would always leave the list empty, so the list falls back to
 * all visible tickets («Meine offenen» keeps the own tickets via the agent
 * filter).
 */
export function scopeForStatusFilter(
  scope: LiveTicketScope,
  status: string,
  closedStatuses: readonly string[],
): { agentMine: boolean; scope: LiveTicketScope } {
  const selected = splitStatusFilter(status);
  const asksForClosed = selected.some((label) =>
    closedStatuses.includes(label),
  );
  if (!asksForClosed || !["mine", "unassigned", "open"].includes(scope)) {
    return { agentMine: false, scope };
  }
  return { agentMine: scope === "mine", scope: "all" };
}

export type LiveTicketScope =
  "all" | "mine" | "unassigned" | "open" | "closed" | "delegated";

export type LiveTicketListControls = {
  /** Report drilldown («Aus Bericht: …»), filtered server-side. */
  drilldown?: TicketDrilldown | null;
  metricTicketIds: string[] | null;
  query: string;
  queue: string;
  scope: LiveTicketScope;
  /** Support level queue (1st/2nd/3rd Level); null or missing = all. */
  supportLevel?: 1 | 2 | 3 | null;
};

export interface LiveDashboardSnapshot {
  activity: TimelineItem[];
  hasMoreTickets: boolean;
  metrics: DashboardMetrics;
  period: Period;
  serviceHealth: ServiceHealth[];
  ticketCount: number;
  ticketAgents: TicketAgentOption[];
  ticketFilterCatalog: TicketFilterCatalog;
  ticketListNote?: string;
  tenantId: string;
  tickets: DashboardTicket[];
  updatedAt: string;
}

interface TicketStatusRecord {
  id: string;
  key?: string;
  is_closed: boolean;
  label: string;
  sort_order: number;
}

interface TicketPriorityRecord {
  id: string;
  label: string;
  sort_order: number;
}

interface DepartmentRecord {
  id: string;
  key: string;
  name: string;
}

interface TicketListRecord {
  assigned_agent_id: string | null;
  created_at: string;
  department_id: string;
  department_key: string;
  department_name: string;
  id: string;
  priority_id: string;
  priority_label: string;
  priority_sort_order: number;
  requester_id: string;
  resolution_due_at: string | null;
  status_id: string;
  status_is_closed: boolean;
  status_label: string;
  status_sort_order: number;
  subject: string;
  ticket_number: string;
  updated_at: string;
  matching_ticket_count: number;
}

export type TicketTeamOption = {
  id: string;
  name: string;
  departmentId: string | null;
};

export function ticketTeamsFromResponse(value: unknown): TicketTeamOption[] {
  const data =
    value && typeof value === "object"
      ? (value as { data?: { teams?: unknown } }).data
      : null;
  if (!data || !Array.isArray(data.teams)) return [];
  return data.teams.flatMap((team: unknown) => {
    if (!team || typeof team !== "object") return [];
    const row = team as Record<string, unknown>;
    return typeof row.id === "string" && typeof row.name === "string"
      ? [
          {
            id: row.id,
            name: row.name,
            departmentId:
              typeof row.departmentId === "string" ? row.departmentId : null,
          },
        ]
      : [];
  });
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function ticketListRpcArguments(
  tenantId: string,
  refinement: LiveTicketListRefinement | undefined,
  userId: string | undefined,
  statuses: TicketStatusRecord[],
  priorities: TicketPriorityRecord[],
  departments: DepartmentRecord[],
  ticketPage: number,
  controls: LiveTicketListControls | undefined,
  agentSortOrder: string[],
) {
  const emptyId = "00000000-0000-0000-0000-000000000000";
  const activeRefinement: LiveTicketListRefinement = refinement ?? {
    agent: "all",
    department: "all",
    priority: "all",
    sortBy: "updated",
    sortDirection: "desc",
    status: "all",
  };
  const activeControls: LiveTicketListControls = controls ?? {
    metricTicketIds: null,
    query: "",
    queue: "alle",
    scope: "all",
  };
  const search = parseTicketSearch(activeControls.query);
  const safeTerms = (values: string[], minimumLength = 1) =>
    values
      .map((value) => value.trim())
      .filter((value) => value.length >= minimumLength && value.length <= 120)
      .slice(0, 12);
  const idsForLabel = <Record extends { id: string; label: string }>(
    records: Record[],
    selectedLabel: string,
  ) =>
    selectedLabel === "all"
      ? null
      : records
          .filter((record) => record.label === selectedLabel)
          .map((record) => record.id);
  const selectedStatusLabels = splitStatusFilter(activeRefinement.status);
  const statusIds = selectedStatusLabels.length
    ? statuses
        .filter((record) => selectedStatusLabels.includes(record.label))
        .map((record) => record.id)
    : null;
  const priorityIds = idsForLabel(priorities, activeRefinement.priority);
  const departmentIds =
    activeRefinement.department === "all"
      ? null
      : departments
          .filter(
            (department) => department.key === activeRefinement.department,
          )
          .map((department) => department.id);
  const selectedAgentId =
    activeRefinement.agent === "mine"
      ? (userId ?? emptyId)
      : UUID_PATTERN.test(activeRefinement.agent)
        ? activeRefinement.agent
        : null;

  const base = {
    p_assigned_agent_id: selectedAgentId,
    p_agent_sort_order: agentSortOrder
      .filter((agentId) => UUID_PATTERN.test(agentId))
      .slice(0, 1000),
    p_department_ids: departmentIds,
    p_limit: TICKET_PAGE_SIZE + 1,
    p_metric_ticket_ids: activeControls.metricTicketIds
      ? activeControls.metricTicketIds
          .filter((ticketId) => UUID_PATTERN.test(ticketId))
          .slice(0, 500)
      : null,
    p_offset: ticketPage * TICKET_PAGE_SIZE,
    p_only_unassigned: activeRefinement.agent === "unassigned",
    p_priority_ids: priorityIds,
    p_queue_key: activeControls.queue === "alle" ? null : activeControls.queue,
    p_scope: activeControls.scope,
    p_search_assignment: search.filters.assignment,
    p_search_free_text: safeTerms(search.freeText, 2),
    p_search_priorities: safeTerms(search.filters.priority),
    p_search_queues: safeTerms(search.filters.queue),
    p_search_risks: search.filters.risk,
    p_search_statuses: safeTerms(search.filters.status),
    p_search_ticket_numbers: safeTerms(search.filters.ticketNumber),
    p_sort_by: activeRefinement.sortBy,
    p_sort_direction: activeRefinement.sortDirection,
    p_status_ids: statusIds,
    p_tenant_id: tenantId,
  };
  return mergeDrilldownArguments(
    base,
    ticketDrilldownRpcArguments(
      activeControls.drilldown ?? null,
      statuses,
      priorities,
    ),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function ticketAgentsFromResponse(value: unknown): {
  agents: TicketAgentOption[];
  assignedAgentNames: Map<string, string>;
  departments: TicketDepartmentOption[];
} | null {
  if (!isRecord(value) || !isRecord(value.data)) return null;
  if (
    !Array.isArray(value.data.agents) ||
    !Array.isArray(value.data.departments) ||
    !isRecord(value.data.assignedAgentNames)
  ) {
    return null;
  }

  const agents: TicketAgentOption[] = [];
  for (const entry of value.data.agents) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      typeof entry.displayName !== "string" ||
      !UUID_PATTERN.test(entry.id) ||
      !entry.displayName.trim()
    ) {
      return null;
    }
    agents.push({ id: entry.id, displayName: entry.displayName.trim() });
  }

  const departments: TicketDepartmentOption[] = [];
  for (const entry of value.data.departments) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      typeof entry.key !== "string" ||
      typeof entry.label !== "string" ||
      !UUID_PATTERN.test(entry.id) ||
      !entry.key.trim() ||
      !entry.label.trim()
    ) {
      return null;
    }
    departments.push({
      id: entry.id,
      key: entry.key.trim(),
      label: entry.label.trim(),
    });
  }

  const assignedAgentNames = new Map<string, string>();
  for (const [id, displayName] of Object.entries(
    value.data.assignedAgentNames,
  )) {
    if (
      UUID_PATTERN.test(id) &&
      typeof displayName === "string" &&
      displayName.trim()
    ) {
      assignedAgentNames.set(id, displayName.trim());
    }
  }
  return { agents, assignedAgentNames, departments };
}

function requireSupabase() {
  if (!supabase) {
    throw new Error("Supabase ist nicht konfiguriert.");
  }
  return supabase;
}

export function isAssignedToCurrentUser(
  assignedAgentId: string | null,
  currentUserId: string | null | undefined,
): boolean {
  return typeof currentUserId === "string" && assignedAgentId === currentUserId;
}

function startDate(period: Period): string {
  const date = new Date();
  const days = period === "Heute" ? 1 : period === "7 Tage" ? 7 : 30;
  date.setDate(date.getDate() - days);
  return date.toISOString();
}

function formatAge(timestamp: string): string {
  const elapsedMinutes = Math.max(
    0,
    Math.floor((Date.now() - Date.parse(timestamp)) / 60_000),
  );
  if (elapsedMinutes < 60) return `${elapsedMinutes} min`;
  const hours = Math.floor(elapsedMinutes / 60);
  if (hours < 24) return `${hours} h ${elapsedMinutes % 60}`;
  return `${Math.floor(hours / 24)} T`;
}

export function formatDueAt(
  dueAt: string | null,
  slaPausedAt: string | null = null,
): {
  label: string;
  risk: DashboardTicket["risk"];
} {
  // A paused SLA (waiting status) shows its start instead of a countdown.
  const paused = slaPausedLabel(slaPausedAt);
  if (paused) return { label: paused, risk: "ok" };
  if (!dueAt) return { label: "kein SLA-Ziel", risk: "ok" };
  const difference = Date.parse(dueAt) - Date.now();
  if (difference <= 0) return { label: "SLA überfällig", risk: "kritisch" };
  const minutes = Math.ceil(difference / 60_000);
  return {
    label: `SLA in ${formatSlaRemaining(minutes)}`,
    risk: minutes <= 60 ? "kritisch" : minutes <= 240 ? "warnung" : "ok",
  };
}

/** Remaining SLA time in one unit: minutes below 1 h, hours below 24 h, else days. */
export function formatSlaRemaining(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 Tag" : `${days} Tagen`;
}

function normaliseEvent(eventType: string): string {
  const labels: Record<string, string> = {
    "ticket.created": "Ticket erstellt",
    "ticket.updated": "Ticket aktualisiert",
    "ticket.sla.paused": "SLA pausiert",
    "ticket.sla.resumed": "SLA fortgesetzt",
    "comment.external_added": "Externer Kommentar hinzugefügt",
    "comment.internal_added": "Interne Notiz hinzugefügt",
    "ticket.tag_added": "Einordnung aktualisiert",
    "ticket.tag_removed": "Einordnung aktualisiert",
    "ticket.category_changed": "Kategorie aktualisiert",
  };
  if (labels[eventType]) return labels[eventType];
  return eventType
    .replaceAll(/[._-]+/g, " ")
    .replace(/^./, (character) => character.toUpperCase());
}

export async function loadActiveTenants(): Promise<TenantOption[]> {
  const client = requireSupabase();
  const { data, error } = await client
    .from("tenant_memberships")
    .select("tenant_id, tenants(id, name, slug)")
    .eq("status", "active");

  if (error) throw error;

  return (data ?? [])
    .map((membership) => membership.tenants as unknown as TenantOption | null)
    .filter((tenant): tenant is TenantOption => Boolean(tenant))
    .sort((left, right) => left.name.localeCompare(right.name, "de-CH"));
}

export async function loadProfileName(): Promise<string | null> {
  const client = requireSupabase();
  const { data, error } = await client
    .from("user_profiles")
    .select("display_name")
    .maybeSingle();
  if (error) throw error;
  return data?.display_name?.trim() || null;
}

const REFERENCE_TTL_MS = 5 * 60 * 1000;
const referenceDataCache = new Map<
  string,
  {
    agentDirectoryData: unknown;
    at: number;
    priorities: TicketPriorityRecord[];
    statuses: TicketStatusRecord[];
  }
>();

export function clearLiveDashboardReferenceCache(): void {
  referenceDataCache.clear();
}

export async function loadLiveDashboard(
  tenant: TenantOption,
  period: Period,
  ticketPage = 0,
  ticketListRefinement?: LiveTicketListRefinement,
  ticketListControls?: LiveTicketListControls,
): Promise<LiveDashboardSnapshot> {
  const client = requireSupabase();
  const since = startDate(period);
  // The user id only drives presentation; every query is authorised
  // server-side. getSession reads local storage instead of calling the auth
  // server (getUser) on each reload.
  const sessionPromise = client.auth.getSession();
  const cachedReference = referenceDataCache.get(tenant.id);
  let statuses: TicketStatusRecord[];
  let priorities: TicketPriorityRecord[];
  let agentDirectoryData: unknown;
  if (cachedReference && Date.now() - cachedReference.at < REFERENCE_TTL_MS) {
    ({ statuses, priorities, agentDirectoryData } = cachedReference);
  } else {
    const [statusesResult, prioritiesResult, agentDirectoryResult] =
      await Promise.all([
        client
          .from("ticket_statuses")
          .select("id, key, label, is_closed, sort_order")
          .eq("tenant_id", tenant.id),
        client
          .from("ticket_priorities")
          .select("id, label, sort_order")
          .eq("tenant_id", tenant.id),
        client.functions.invoke("ticket-agent-assignment", {
          body: {
            includeAgents: true,
            ticketIds: [],
            tenantId: tenant.id,
            type: "listForTenant",
          },
        }),
      ]);
    if (statusesResult.error) throw statusesResult.error;
    if (prioritiesResult.error) throw prioritiesResult.error;
    statuses = (statusesResult.data ?? []) as TicketStatusRecord[];
    priorities = (prioritiesResult.data ?? []) as TicketPriorityRecord[];
    agentDirectoryData = agentDirectoryResult.error
      ? null
      : agentDirectoryResult.data;
    // Status, priority and agent lists change rarely; filter and page changes
    // reuse them instead of repeating three requests (one an edge function).
    if (!agentDirectoryResult.error) {
      referenceDataCache.set(tenant.id, {
        agentDirectoryData,
        at: Date.now(),
        priorities,
        statuses,
      });
    }
  }
  const {
    data: { session },
    error: userError,
  } = await sessionPromise;
  if (userError) throw userError;
  const user = session?.user ?? null;

  let departments: DepartmentRecord[] = [];
  let ticketAgents: TicketAgentOption[] = [];
  if (agentDirectoryData) {
    const directory = ticketAgentsFromResponse(agentDirectoryData);
    if (directory) {
      ticketAgents = directory.agents;
      departments = directory.departments.map((department) => ({
        id: department.id,
        key: department.key,
        name: department.label,
      }));
    }
  }
  // The counts do not depend on the ticket page, so they run in parallel
  // with the list query instead of after it.
  const closedStatusIds = statuses
    .filter((status) => status.is_closed)
    .map((status) => status.id);
  // Security cases (phishing reports) are not counted with the tickets.
  const countsPromise = Promise.all([
    client
      .from("tickets")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", tenant.id)
      .eq("is_security_case", false),
    closedStatusIds.length > 0
      ? client
          .from("tickets")
          .select("id", { count: "exact", head: true })
          .eq("tenant_id", tenant.id)
          .eq("is_security_case", false)
          .in("status_id", closedStatusIds)
      : Promise.resolve({ count: 0, error: null }),
    // «Meine offenen Tickets»: the same count as the list behind the tile
    // (assigned to or requested by me, not solved or closed, no security
    // cases), taken from the list function itself so both always agree.
    user
      ? client
          .rpc("list_authorized_ticket_list_page_v2", {
            p_limit: 1,
            p_scope: "mine",
            p_tenant_id: tenant.id,
          })
          .then(({ data, error }) => ({
            count: Number(
              (Array.isArray(data) ? data[0] : null)?.matching_ticket_count ??
                0,
            ),
            error,
          }))
      : Promise.resolve({ count: 0, error: null }),
    client
      .from("tickets")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", tenant.id)
      .eq("is_security_case", false)
      .is("assigned_agent_id", null),
    client
      .from("ticket_events")
      .select("event_type, created_at, tickets!inner(tenant_id)")
      .eq("tickets.tenant_id", tenant.id)
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(3),
  ]);
  // Avoid an unhandled rejection if the list query throws first.
  countsPromise.catch(() => undefined);
  const supportLevel = ticketListControls?.supportLevel ?? null;
  // With a support level queue (1st/2nd/3rd Level) the tiles count only the
  // tickets of that level, like the list below them (0260).
  const levelCountsPromise = supportLevel
    ? client.rpc("ticket_level_counts", {
        p_tenant_id: tenant.id,
        p_support_level: supportLevel,
      })
    : null;
  levelCountsPromise?.then(undefined, () => undefined);
  // v2 (0232) carries the report drilldown filters and the support level
  // queue filter (0230) in one function.
  const ticketsResult = await client.rpc(
    "list_authorized_ticket_list_page_v2",
    {
      ...ticketListRpcArguments(
        tenant.id,
        ticketListRefinement,
        user?.id,
        statuses,
        priorities,
        departments,
        ticketPage,
        ticketListControls,
        ticketAgents.map((agent) => agent.id),
      ),
      ...(supportLevel ? { p_support_level: supportLevel } : {}),
    },
  );
  if (ticketsResult.error) throw ticketsResult.error;

  const tickets = (ticketsResult.data ?? []) as TicketListRecord[];

  const assignedAgentNames = new Map<string, string>(
    ticketAgents.map((agent) => [agent.id, agent.displayName]),
  );
  const missingAssignedAgentIds = [
    ...new Set(
      tickets
        .slice(0, TICKET_PAGE_SIZE)
        .map((ticket) => ticket.assigned_agent_id)
        .filter(
          (agentId): agentId is string =>
            typeof agentId === "string" && !assignedAgentNames.has(agentId),
        ),
    ),
  ];
  if (missingAssignedAgentIds.length > 0) {
    const { data: agentNamesData, error: agentNamesError } =
      await client.functions.invoke("ticket-agent-assignment", {
        body: {
          includeAgents: false,
          ticketIds: tickets
            .slice(0, TICKET_PAGE_SIZE)
            .map((ticket) => ticket.id),
          tenantId: tenant.id,
          type: "listForTenant",
        },
      });
    if (!agentNamesError) {
      const directory = ticketAgentsFromResponse(agentNamesData);
      if (directory) {
        for (const [agentId, displayName] of directory.assignedAgentNames) {
          assignedAgentNames.set(agentId, displayName);
        }
      }
    }
  }

  // Team of each listed ticket (not part of the list RPC) and the team names,
  // for the team chip in the list. Best effort: the list works without them.
  const listedTicketIds = tickets
    .slice(0, TICKET_PAGE_SIZE)
    .map((ticket) => ticket.id);
  const ticketTeamIds = new Map<string, string | null>();
  const slaPausedAt = new Map<string, string>();
  const teamNames = new Map<string, string>();
  const requesterNames = new Map<string, string>();
  const ticketsWithContact = new Set<string>();
  const ticketContactIds = new Map<string, string>();
  const affectedPeople = new Map<string, number>();
  if (listedTicketIds.length > 0) {
    const [teamRowsResult, teamsResult, requesterResult, mergedResult] =
      await Promise.all([
        client
          .from("tickets")
          .select("id, assigned_team_id, sla_paused_at, requester_contact_id")
          .in("id", listedTicketIds),
        client.functions.invoke("ticket-agent-assignment", {
          body: { tenantId: tenant.id, type: "listTeams" },
        }),
        // Requester names for the ticket cards (0250); best effort.
        client.rpc("ticket_requester_names", {
          p_tenant_id: tenant.id,
          p_ticket_ids: listedTicketIds,
        }),
        // Zusammengeführte Tickets je Haupt-Ticket für «N Personen betroffen».
        client
          .from("tickets")
          .select("merged_into_ticket_id, requester_contact_id")
          .in("merged_into_ticket_id", listedTicketIds)
          .is("deleted_at", null)
          .limit(500),
      ]);
    for (const row of (requesterResult.data ?? []) as {
      ticket_id: string;
      requester_name: string | null;
    }[]) {
      if (row.requester_name) {
        requesterNames.set(
          row.ticket_id,
          formatPersonDisplayName(row.requester_name),
        );
      }
    }
    for (const row of (teamRowsResult.data ?? []) as {
      id: string;
      assigned_team_id: string | null;
      sla_paused_at?: string | null;
      requester_contact_id?: string | null;
    }[]) {
      ticketTeamIds.set(row.id, row.assigned_team_id ?? null);
      if (row.requester_contact_id) {
        ticketsWithContact.add(row.id);
        ticketContactIds.set(row.id, row.requester_contact_id);
      }
      if (row.sla_paused_at) slaPausedAt.set(row.id, row.sla_paused_at);
    }
    const contactsByPrimary = new Map<string, Set<string>>();
    for (const row of (mergedResult.data ?? []) as {
      merged_into_ticket_id: string | null;
      requester_contact_id: string | null;
    }[]) {
      if (!row.merged_into_ticket_id || !row.requester_contact_id) continue;
      const contacts =
        contactsByPrimary.get(row.merged_into_ticket_id) ??
        new Set<string>(
          [ticketContactIds.get(row.merged_into_ticket_id)].filter(
            (id): id is string => Boolean(id),
          ),
        );
      contacts.add(row.requester_contact_id);
      contactsByPrimary.set(row.merged_into_ticket_id, contacts);
    }
    for (const [ticketId, contacts] of contactsByPrimary) {
      if (contacts.size > 1) affectedPeople.set(ticketId, contacts.size);
    }
    for (const team of ticketTeamsFromResponse(teamsResult.data)) {
      teamNames.set(team.id, team.name);
    }
  }

  const ticketRows = tickets.slice(0, TICKET_PAGE_SIZE).map((ticket) => {
    const pausedAt = ticket.status_is_closed
      ? null
      : (slaPausedAt.get(ticket.id) ?? null);
    const due = formatDueAt(ticket.resolution_due_at, pausedAt);
    return {
      age: formatAge(ticket.created_at),
      assignedAgentId: ticket.assigned_agent_id,
      assignedAgentName:
        ticket.assigned_agent_id === null
          ? null
          : (assignedAgentNames.get(ticket.assigned_agent_id) ?? null),
      assignedToCurrentUser: isAssignedToCurrentUser(
        ticket.assigned_agent_id,
        user?.id,
      ),
      assignedTeamId: ticketTeamIds.get(ticket.id) ?? null,
      assignedTeamName: (() => {
        const teamId = ticketTeamIds.get(ticket.id);
        return teamId ? (teamNames.get(teamId) ?? null) : null;
      })(),
      departmentId: ticket.department_id,
      createdAt: ticket.created_at,
      id: ticket.ticket_number,
      recordId: ticket.id,
      // Own tickets need no name (e.g. the list of an employee), unless a
      // requester contact is linked (e.g. ticket created via Gemini).
      requesterName:
        ticket.requester_id === user?.id && !ticketsWithContact.has(ticket.id)
          ? null
          : (requesterNames.get(ticket.id) ?? null),
      isClosed: ticket.status_is_closed,
      isUnassigned: ticket.assigned_agent_id === null,
      priority: ticket.priority_label,
      priorityOrder: ticket.priority_sort_order,
      queue: ticket.department_key,
      queueLabel: ticket.department_name,
      risk: due.risk,
      sla: due.label,
      slaPaused: pausedAt !== null,
      affectedPeople: affectedPeople.get(ticket.id) ?? null,
      state: ticket.status_label,
      statusOrder: ticket.status_sort_order,
      subject: ticket.subject,
      updatedAt: ticket.updated_at,
    } satisfies DashboardTicket;
  });

  const [
    totalCountResult,
    closedCountResult,
    mineCountResult,
    unassignedCountResult,
    eventsResult,
  ] = await countsPromise;

  if (totalCountResult.error) throw totalCountResult.error;
  if (closedCountResult.error) throw closedCountResult.error;
  if (mineCountResult.error) throw mineCountResult.error;
  if (unassignedCountResult.error) throw unassignedCountResult.error;
  if (eventsResult.error) throw eventsResult.error;

  let totalTicketCount = totalCountResult.count ?? 0;
  let closedCount = closedCountResult.count ?? 0;
  let mineCount = mineCountResult.count ?? 0;
  let unassignedCount = unassignedCountResult.count ?? 0;
  if (levelCountsPromise) {
    const levelCounts = await levelCountsPromise;
    if (levelCounts.error) throw levelCounts.error;
    const row = (
      Array.isArray(levelCounts.data) ? levelCounts.data[0] : levelCounts.data
    ) as Record<string, unknown> | null | undefined;
    totalTicketCount = Number(row?.total ?? 0);
    closedCount = Number(row?.closed ?? 0);
    mineCount = Number(row?.mine ?? 0);
    unassignedCount = Number(row?.unassigned ?? 0);
  }
  const matchingTicketCount = Number(tickets[0]?.matching_ticket_count ?? 0);
  const ticketListCount =
    Number.isSafeInteger(matchingTicketCount) && matchingTicketCount >= 0
      ? matchingTicketCount
      : 0;
  const openCount = Math.max(0, totalTicketCount - closedCount);
  const now = new Intl.DateTimeFormat("de-CH", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: "Europe/Zurich",
  }).format(new Date());
  const hasMoreTickets = tickets.length > TICKET_PAGE_SIZE;
  const ticketListNote =
    ticketListCount > ticketRows.length
      ? `Die Liste zeigt ${ticketRows.length} von ${ticketListCount} passenden Tickets.`
      : null;

  return {
    activity: (eventsResult.data ?? []).map((event) => ({
      text: normaliseEvent(event.event_type),
      time: new Intl.DateTimeFormat("de-CH", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "Europe/Zurich",
      }).format(new Date(event.created_at)),
      tone: "neutral" as const,
    })),
    hasMoreTickets,
    metrics: {
      closed: String(closedCount),
      closedDetail: "im aktuellen Bestand",
      mine: String(mineCount),
      mineDetail: "zugewiesen oder angefragt",
      open: String(openCount),
      openDetail: "aktuell offen",
      unassigned: String(unassignedCount),
      unassignedDetail: "ohne Bearbeiter",
    },
    serviceHealth: [
      {
        availability: "aktiv",
        detail: tenant.slug,
        name: "Mandantenkontext",
        state: "stabil",
      },
      {
        availability: String(ticketListCount),
        detail: "Autorisierte Tickets",
        name: "Datenzugriff",
        state: "stabil",
      },
      {
        availability: period,
        detail: `Stand ${now}`,
        name: "Auswertungszeitraum",
        state: "stabil",
      },
    ],
    period,
    ...(ticketListNote ? { ticketListNote } : {}),
    tenantId: tenant.id,
    ticketCount: ticketListCount,
    ticketAgents,
    ticketFilterCatalog: {
      departments: departments
        .map((department) => ({
          id: department.id,
          key: department.key,
          label: department.name,
        }))
        .sort((left, right) => left.label.localeCompare(right.label, "de-CH")),
      priorities: priorities
        .slice()
        .sort((left, right) => left.sort_order - right.sort_order)
        .map((priority) => priority.label),
      statuses: statuses
        .slice()
        .sort((left, right) => left.sort_order - right.sort_order)
        .map((status) => status.label),
      closedStatuses: statuses
        .filter((status) => status.is_closed)
        .map((status) => status.label),
    },
    tickets: ticketRows,
    updatedAt: now,
  };
}
