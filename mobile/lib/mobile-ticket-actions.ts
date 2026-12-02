import {
  invokeNextDesk,
  loadCurrentTenant,
  requireNextDesk,
} from "@/lib/nextdesk-client";
import type { MobileTicket } from "@/lib/nextdesk-tickets";
import { tn } from "./formality";
import { parseMergePreview, type MergePreview } from "./ticket-merge-preview";
import { isHttpResponse } from "@/lib/http-response";

export function followUpTitle(ticket: MobileTicket): string {
  return (
    Array.from(`${ticket.ticketNumber}: ${ticket.subject}`.trim())
      .slice(0, 240)
      .join("") || "Ticket-Erinnerung"
  );
}

export function dueToday(): string {
  const due = new Date();
  due.setHours(23, 59, 59, 999);
  return due.toISOString();
}

const deleteErrorMessages = (): Record<string, string> => ({
  bulk_ticket_delete_permission_denied: tn(
    "Du hast keine Berechtigung, dieses Ticket zu löschen.",
    "Sie haben keine Berechtigung, dieses Ticket zu löschen.",
  ),
  bulk_ticket_delete_legal_hold:
    "Dieses Ticket unterliegt einer Aufbewahrungssperre und kann nicht gelöscht werden.",
  bulk_ticket_delete_dependency_blocked:
    "Dieses Ticket ist mit anderen Daten verknüpft und kann nicht gelöscht werden.",
  bulk_ticket_delete_target_missing: "Dieses Ticket ist nicht mehr verfügbar.",
});

async function deleteErrorMessage(error: unknown): Promise<string> {
  const context =
    typeof error === "object" && error !== null && "context" in error
      ? (error as { context?: unknown }).context
      : undefined;
  if (isHttpResponse(context)) {
    const payload: unknown = await context
      .clone()
      .json()
      .catch(() => null);
    const code =
      typeof payload === "object" &&
      payload !== null &&
      "error" in payload &&
      typeof (payload as { error?: unknown }).error === "object" &&
      (payload as { error: { code?: unknown } | null }).error !== null
        ? (payload as { error: { code?: unknown } }).error.code
        : undefined;
    const known =
      typeof code === "string" ? deleteErrorMessages()[code] : undefined;
    if (known) return known;
  }
  return "Das Ticket konnte nicht gelöscht werden.";
}

/**
 * Löscht ein Ticket über dieselbe serverseitig geprüfte Funktion wie die
 * Web-App. Die Berechtigung "ticket.delete" wird auf dem Server erzwungen.
 */
export async function deleteMobileTicket(ticketId: string): Promise<void> {
  const tenant = await loadCurrentTenant();
  const { data, error } = await requireNextDesk().functions.invoke(
    "ticket-bulk-status",
    {
      body: {
        type: "deleteTickets",
        tenantId: tenant.id,
        ticketIds: [ticketId],
        confirmDelete: true,
      },
    },
  );
  if (error) throw new Error(await deleteErrorMessage(error));
  const deleted =
    typeof data === "object" &&
    data !== null &&
    "data" in data &&
    typeof (data as { data?: { deleted?: unknown } }).data?.deleted === "number"
      ? (data as { data: { deleted: number } }).data.deleted
      : 0;
  if (deleted < 1) throw new Error("Das Ticket konnte nicht gelöscht werden.");
}

/** Weist ein Ticket der angemeldeten Person zu (Berechtigung wird serverseitig geprüft). */
export async function assignTicketToMe(
  ticketId: string,
  userId: string,
): Promise<void> {
  const tenant = await loadCurrentTenant();
  await invokeNextDesk("ticket-operations", {
    type: "updateTicket",
    tenantId: tenant.id,
    ticketId,
    assignedAgentId: userId,
  });
}

export type BulkResult = { failed: number; succeeded: number };

export async function assignTicketsToMe(
  ticketIds: readonly string[],
  userId: string,
): Promise<BulkResult> {
  const result: BulkResult = { failed: 0, succeeded: 0 };
  for (const ticketId of ticketIds) {
    try {
      await assignTicketToMe(ticketId, userId);
      result.succeeded += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

export type BulkStatusKey = "in_progress" | "waiting" | "resolved" | "closed";

export const BULK_STATUS_OPTIONS: { key: BulkStatusKey; label: string }[] = [
  { key: "in_progress", label: "In Bearbeitung" },
  { key: "waiting", label: "Wartend" },
  { key: "resolved", label: "Gelöst" },
  { key: "closed", label: "Geschlossen" },
];

/** Setzt bis zu 50 Tickets auf einen Status; Schliessen verlangt eine Bestätigung. */
export async function bulkSetTicketStatus(
  ticketIds: readonly string[],
  statusKey: BulkStatusKey,
): Promise<void> {
  const tenant = await loadCurrentTenant();
  await invokeNextDesk("ticket-bulk-status", {
    type: "applyStatus",
    tenantId: tenant.id,
    ticketIds: [...ticketIds].slice(0, 50),
    statusKey,
    confirmClose: statusKey === "resolved" || statusKey === "closed",
  });
}

export async function bulkDeleteTickets(
  ticketIds: readonly string[],
): Promise<void> {
  const tenant = await loadCurrentTenant();
  await invokeNextDesk("ticket-bulk-status", {
    type: "deleteTickets",
    tenantId: tenant.id,
    ticketIds: [...ticketIds].slice(0, 50),
    confirmDelete: true,
  });
}

/** Stuft Tickets als Spam ein; die Absender werden gesperrt (künftige Tickets gehen in den Spam). */
export async function markTicketsSpam(
  ticketIds: readonly string[],
): Promise<void> {
  const tenant = await loadCurrentTenant();
  await invokeNextDesk("ticket-bulk-status", {
    type: "markSpam",
    tenantId: tenant.id,
    ticketIds: [...ticketIds].slice(0, 50),
    confirmSpam: true,
  });
}

export type SavedTicketView = {
  filters: {
    agent: string;
    department: string;
    priority: string;
    query: string;
    sortBy: string;
    sortDirection: string;
    status: string;
    ticketScope: string;
  };
  id: string;
  name: string;
};

/** Persönliche gespeicherte Ansichten aus der Web-App. */
export async function listSavedTicketViews(): Promise<SavedTicketView[]> {
  const tenant = await loadCurrentTenant();
  const body = await invokeNextDesk<unknown>("ticket-saved-views", {
    type: "listSavedViews",
    tenantId: tenant.id,
  });
  const views =
    typeof body === "object" &&
    body !== null &&
    "data" in body &&
    typeof (body as { data?: unknown }).data === "object" &&
    (body as { data: { savedViews?: unknown } | null }).data !== null
      ? (body as { data: { savedViews?: unknown } }).data.savedViews
      : null;
  if (!Array.isArray(views)) return [];
  const result: SavedTicketView[] = [];
  for (const view of views) {
    if (typeof view !== "object" || view === null) continue;
    const record = view as Record<string, unknown>;
    const filters =
      typeof record.filters === "object" && record.filters !== null
        ? (record.filters as Record<string, unknown>)
        : {};
    if (typeof record.id !== "string" || typeof record.name !== "string")
      continue;
    result.push({
      id: record.id,
      name: record.name,
      filters: {
        agent: typeof filters.agent === "string" ? filters.agent : "all",
        department:
          typeof filters.department === "string" ? filters.department : "all",
        priority:
          typeof filters.priority === "string" ? filters.priority : "all",
        sortBy: typeof filters.sortBy === "string" ? filters.sortBy : "updated",
        sortDirection:
          typeof filters.sortDirection === "string"
            ? filters.sortDirection
            : "desc",
        query: typeof filters.query === "string" ? filters.query : "",
        status: typeof filters.status === "string" ? filters.status : "all",
        ticketScope:
          typeof filters.ticketScope === "string" ? filters.ticketScope : "all",
      },
    });
  }
  return result;
}

/**
 * Tickets the signed-in person watches. Watching is stored on the server, so
 * web and app agree and watchers get notified about changes.
 */
export async function listWatchedTicketIds(userId: string): Promise<string[]> {
  const client = requireNextDesk();
  const { data, error } = await client
    .from("ticket_watchers")
    .select("ticket_id")
    .eq("user_id", userId)
    .limit(1000);
  if (error)
    throw new Error("Beobachtete Tickets konnten nicht geladen werden.");
  return (data ?? [])
    .map((row: { ticket_id: unknown }) => row.ticket_id)
    .filter((id): id is string => typeof id === "string");
}

export async function setTicketWatched(input: {
  tenantId: string;
  ticketId: string;
  watching: boolean;
}): Promise<void> {
  await invokeNextDesk("ticket-operations", {
    type: "toggleWatch",
    tenantId: input.tenantId,
    ticketId: input.ticketId,
    watching: input.watching,
  });
}

/**
 * Führt Tickets in ein Haupt-Ticket zusammen (wie im Web): Die übrigen
 * Tickets werden gelöst und verweisen auf das Haupt-Ticket. Zählt Erfolge
 * und Fehlschläge; ein einzelner Fehler bricht nicht ab.
 */
export async function mergeTicketsInto(
  tenantId: string,
  primaryTicketId: string,
  ticketIds: readonly string[],
): Promise<{ merged: number; failed: number; lastError: string | null }> {
  let merged = 0;
  let failed = 0;
  let lastError: string | null = null;
  for (const ticketId of ticketIds) {
    if (ticketId === primaryTicketId) continue;
    try {
      await invokeNextDesk("ticket-operations", {
        type: "markMerged",
        tenantId,
        ticketId,
        primaryTicketId,
        source: "bulk",
      });
      merged += 1;
    } catch (error) {
      failed += 1;
      lastError = error instanceof Error ? error.message : null;
    }
  }
  return { merged, failed, lastError };
}

/**
 * Vorschau einer Zusammenführung: vorgeschlagenes Haupt-Ticket und was
 * übernommen wird. Ohne Haupt-Ticket liefert der Server nur den Vorschlag.
 */
export async function loadMergePreview(
  tenantId: string,
  ticketIds: readonly string[],
  primaryTicketId: string | null,
): Promise<MergePreview | null> {
  const response = await invokeNextDesk<{ data?: unknown }>(
    "ticket-operations",
    {
      type: "mergePreview",
      tenantId,
      ticketId: primaryTicketId ?? ticketIds[0],
      ticketIds: [...ticketIds],
      primaryTicketId,
    },
  );
  return parseMergePreview(response?.data);
}

/**
 * Leitet die ursprüngliche Mail (oder eine Nachricht) des Tickets an
 * beliebige Adressen weiter. Die anfragende Person erhält nichts; in der
 * Unterhaltung erscheint eine interne Notiz «Weitergeleitet an …».
 */
export async function forwardTicket(input: {
  tenantId: string;
  ticketId: string;
  emails: string[];
  message: string;
  sourceCommentId?: string | null;
}): Promise<number> {
  const response = await invokeNextDesk<{ data?: { forwarded?: unknown } }>(
    "ticket-operations",
    {
      type: "forwardTicket",
      tenantId: input.tenantId,
      ticketId: input.ticketId,
      emails: input.emails,
      message: input.message,
      sourceCommentId: input.sourceCommentId ?? null,
    },
  );
  const count = Number(response?.data?.forwarded);
  return Number.isFinite(count) ? count : input.emails.length;
}

const FORWARD_EMAIL = /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/;

/** «a@b.ch; c@d.ch, …» → gültige und ungültige Adressen. */
export function parseForwardRecipients(value: string): {
  emails: string[];
  invalid: string[];
} {
  const parts = value
    .split(/[\s,;]+/)
    .map((part) => part.trim().replace(/^<|>$/g, ""))
    .filter(Boolean);
  return {
    emails: [
      ...new Set(
        parts
          .filter((part) => FORWARD_EMAIL.test(part))
          .map((part) => part.toLowerCase()),
      ),
    ],
    invalid: parts.filter((part) => !FORWARD_EMAIL.test(part)),
  };
}
