/**
 * Abschluss-Regel: Ein Ticket lässt sich erst lösen oder schliessen, wenn in
 * der Unterhaltung mindestens eine Antwort oder interne Notiz von einer Person
 * des Teams steht. Nicht mit: Nachrichten der anfragenden bzw. betroffenen
 * Person (Portal oder E-Mail) und automatische Einträge von Dienstkonten
 * (E-Mail-Dienst, Monitoring – sie haben keine Mitgliedschaft im Mandanten).
 */

// deno-lint-ignore no-explicit-any
type Admin = any;
type Row = Record<string, unknown>;

export const CONVERSATION_REQUIRED_MESSAGE =
  "Bitte zuerst in der Unterhaltung eine Antwort an die anfragende Person oder eine interne Notiz erfassen. Danach lässt sich das Ticket lösen oder schliessen.";

export type GateTicket = {
  id: string;
  requesterId: string | null;
  affectedUserId: string | null;
};

export type GateComment = {
  ticketId: string;
  authorId: string | null;
  visibility: string;
  requesterContactId: string | null;
};

/** Zählt dieser Eintrag als Antwort bzw. Notiz des Teams? */
export function countsAsTeamEntry(
  ticket: GateTicket,
  comment: GateComment,
  memberIds: ReadonlySet<string>,
): boolean {
  if (!comment.authorId || !memberIds.has(comment.authorId)) return false;
  if (comment.requesterContactId) return false;
  if (comment.visibility === "internal") return true;
  return (
    comment.authorId !== ticket.requesterId &&
    comment.authorId !== ticket.affectedUserId
  );
}

/** Tickets ohne Antwort oder Notiz des Teams (reine Funktion). */
export function ticketsWithoutTeamEntry(
  tickets: readonly GateTicket[],
  comments: readonly GateComment[],
  memberIds: ReadonlySet<string>,
): string[] {
  const byId = new Map(tickets.map((ticket) => [ticket.id, ticket]));
  const answered = new Set<string>();
  for (const comment of comments) {
    const ticket = byId.get(comment.ticketId);
    if (ticket && countsAsTeamEntry(ticket, comment, memberIds)) {
      answered.add(ticket.id);
    }
  }
  return tickets.map((ticket) => ticket.id).filter((id) => !answered.has(id));
}

/**
 * Tickets (aus `ticketIds`), die noch keine Antwort oder Notiz des Teams
 * haben; null, wenn die Abfrage scheitert.
 */
export async function ticketIdsWithoutTeamEntry(
  admin: Admin,
  tenantId: string,
  ticketIds: readonly string[],
): Promise<string[] | null> {
  if (ticketIds.length === 0) return [];
  const [tickets, comments] = await Promise.all([
    admin
      .from("tickets")
      .select("id, requester_id, affected_user_id")
      .eq("tenant_id", tenantId)
      .in("id", ticketIds),
    admin
      .from("ticket_comments")
      .select("ticket_id, author_id, visibility, requester_contact_id")
      .in("ticket_id", ticketIds),
  ]);
  if (tickets.error || comments.error) return null;
  const commentRows = ((comments.data ?? []) as Row[]).map((row) => ({
    ticketId: String(row.ticket_id),
    authorId: typeof row.author_id === "string" ? row.author_id : null,
    visibility: String(row.visibility ?? ""),
    requesterContactId:
      typeof row.requester_contact_id === "string"
        ? row.requester_contact_id
        : null,
  }));
  const authorIds = [
    ...new Set(
      commentRows
        .map((comment) => comment.authorId)
        .filter((id): id is string => id !== null),
    ),
  ];
  const memberIds = new Set<string>();
  if (authorIds.length > 0) {
    const members = await admin
      .from("tenant_memberships")
      .select("user_id")
      .eq("tenant_id", tenantId)
      .in("user_id", authorIds);
    if (members.error) return null;
    for (const row of (members.data ?? []) as Row[]) {
      if (typeof row.user_id === "string") memberIds.add(row.user_id);
    }
  }
  return ticketsWithoutTeamEntry(
    ((tickets.data ?? []) as Row[]).map((row) => ({
      id: String(row.id),
      requesterId:
        typeof row.requester_id === "string" ? row.requester_id : null,
      affectedUserId:
        typeof row.affected_user_id === "string" ? row.affected_user_id : null,
    })),
    commentRows,
    memberIds,
  );
}
