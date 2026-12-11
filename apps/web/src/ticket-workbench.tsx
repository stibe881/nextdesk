import { tn } from "./lib/formality";
import { formatSlaRemaining } from "./lib/live-dashboard";
import { slaPausedLabel } from "./lib/sla-pause";
import {
  AlertCircle,
  BookOpenCheck,
  Check,
  ChevronDown,
  CircleCheck,
  Clock3,
  Lightbulb,
  LoaderCircle,
  MessageSquareMore,
  RefreshCw,
  RotateCcw,
  UserRoundCheck,
  UsersRound,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "./lib/supabase";
import {
  parseStoredReplyDraft,
  pickReplyDraftToRestore,
  replyDraftRestoredLabel,
  serializeStoredReplyDraft,
  type ServerReplyDraft,
  type StoredReplyDraft,
} from "./lib/reply-draft-sync";
import "./ticket-workbench.css";

export type WorkbenchPerson = {
  id: string;
  displayName: string;
};

export type WorkbenchCategory = {
  id: string;
  name: string;
  parentId: string | null;
};

export type WorkbenchPriority = {
  id: string;
  label: string;
};

export type WorkbenchTicket = {
  id: string;
  ticketNumber: string;
  subject: string;
  statusLabel: string;
  priorityLabel: string;
  requesterName: string;
  isClosed: boolean;
  isResolved: boolean;
};

type Macro = {
  id: string;
  name: string;
  responseText: string | null;
  categoryId: string | null;
  subcategoryId: string | null;
  priorityId: string | null;
};

type MacroPreview = Pick<
  Macro,
  "responseText" | "categoryId" | "subcategoryId" | "priorityId"
>;

type AssigneeSuggestion = {
  userId: string;
  displayName: string | null;
  score: number;
  reasons: string[];
};

type PublicTimelineItem =
  | { type: "event"; id: string; eventType: string; occurredAt: string }
  | {
      type: "comment";
      id: string;
      body: string;
      occurredAt: string;
      authorDisplayName: string | null;
    };

type ReopenRequest = {
  id: string;
  ticketId: string;
  requestedBy: string;
  reason: string;
  status: "pending" | "accepted" | "declined";
  createdAt: string;
  decidedAt: string | null;
};

type SlaExpectation = {
  responseDueAt: string | null;
  resolutionDueAt: string | null;
  /** Start of a running SLA pause (waiting status). */
  slaPausedAt?: string | null;
  message: string;
};

type AgentContext = {
  requesterTickets: Array<Record<string, unknown>>;
  assets: Array<Record<string, unknown>>;
  assetHistory: Array<Record<string, unknown>>;
  resolutionConfirmations: Array<Record<string, unknown>>;
  requesterAvailability: string | null;
  sla: SlaExpectation | null;
  watchers: string[];
};

type TicketWatcher = {
  createdAt: string | null;
  displayName: string | null;
  userId: string;
};

type Availability = "checking" | "available" | "unavailable";

type TicketWorkbenchProps = {
  tenantId: string;
  currentUserId: string | null;
  ticket: WorkbenchTicket;
  isRequester: boolean;
  hasAgentAccess: boolean;
  canAssign: boolean;
  canUpdate: boolean;
  canUseInternalNotes: boolean;
  people: readonly WorkbenchPerson[];
  categories: readonly WorkbenchCategory[];
  priorities: readonly WorkbenchPriority[];
  onApplyMacro: (preview: MacroPreview) => Promise<void>;
  onPrefillAssignee: (agentId: string) => void;
};

type TicketMentionPickerProps = {
  disabled: boolean;
  enabled: boolean;
  people: readonly WorkbenchPerson[];
  selectedIds: readonly string[];
  onChange: (personIds: string[]) => void;
  onInsertMention: (displayName: string) => void;
  /** Bei Antworten an Kunden: nur benachrichtigen, nichts in den Text einfügen. */
  notifyOnly?: boolean;
};

type DraftOptions = {
  body: string;
  onRestore: (body: string) => void;
  /**
   * Server draft sync: `undefined` while the ticket loads (restore waits),
   * `null` for browser-only drafts, otherwise the stored server draft and a
   * save function (an empty body discards the server draft).
   */
  remote?:
    | {
        draft: ServerReplyDraft | null;
        save: (body: string) => Promise<void>;
      }
    | null
    | undefined;
  tenantId: string;
  ticketId: string;
  userId: string | null;
  visibility: "external" | "internal";
};

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && uuidPattern.test(value);
}

function isTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    !value.includes("\u0000") &&
    Number.isFinite(Date.parse(value))
  );
}

function functionErrorStatus(error: unknown): number | null {
  const value = asRecord(error);
  if (!value) return null;
  if (typeof value.status === "number") return value.status;
  if (value.context instanceof Response) return value.context.status;
  const context = asRecord(value.context);
  return typeof context?.status === "number" ? context.status : null;
}

function isUnavailable(error: unknown): boolean {
  const status = functionErrorStatus(error);
  return status === null || status === 401 || status === 403 || status === 404;
}

async function invokeWorkbench(
  functionName: "agent-workbench" | "requester-portal",
  body: Record<string, unknown>,
): Promise<unknown> {
  if (!supabase) throw new Error("Supabase ist nicht konfiguriert.");
  const { data, error } = await supabase.functions.invoke(functionName, {
    body,
  });
  if (error) throw error;
  return data;
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Zeitpunkt nicht verfügbar";
  return new Intl.DateTimeFormat("de-CH", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function eventLabel(value: string): string {
  const labels: Record<string, string> = {
    "ticket.closed": "Ticket abgeschlossen",
    "ticket.comment.external": "Externe Nachricht",
    "ticket.created": "Ticket erstellt",
    "ticket.resolved": "Ticket gelöst",
    "ticket.sla.paused": "SLA pausiert",
    "ticket.sla.resumed": "SLA fortgesetzt",
    "ticket.status_changed": "Status geändert",
  };
  return (
    labels[value] ??
    value
      .replaceAll(/[._-]+/g, " ")
      .replace(/^./, (character) => character.toLocaleUpperCase("de-CH"))
  );
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : value === null ? null : null;
}

function toMacro(value: unknown): Macro | null {
  const row = asRecord(value);
  if (!row || !isUuid(row.id) || typeof row.name !== "string") return null;
  const responseText =
    typeof row.response_text === "string"
      ? row.response_text
      : typeof row.responseText === "string"
        ? row.responseText
        : row.response_text === null || row.responseText === null
          ? null
          : null;
  const categoryId = stringOrNull(row.category_id ?? row.categoryId);
  const subcategoryId = stringOrNull(row.subcategory_id ?? row.subcategoryId);
  const priorityId = stringOrNull(row.priority_id ?? row.priorityId);
  if (
    (categoryId !== null && !isUuid(categoryId)) ||
    (subcategoryId !== null && !isUuid(subcategoryId)) ||
    (priorityId !== null && !isUuid(priorityId))
  ) {
    return null;
  }
  return {
    id: row.id,
    name: row.name.trim(),
    responseText,
    categoryId,
    subcategoryId,
    priorityId,
  };
}

function parseMacros(value: unknown): Macro[] | null {
  const data = asRecord(asRecord(value)?.data);
  if (!data || !Array.isArray(data.macros) || data.macros.length > 500)
    return null;
  const macros = data.macros.map(toMacro);
  return macros.every((macro): macro is Macro => macro !== null)
    ? macros
    : null;
}

function parseMacroPreview(value: unknown): MacroPreview | null {
  const data = asRecord(asRecord(value)?.data);
  const preview = asRecord(data?.preview);
  if (!preview || data?.applied !== false) return null;
  const responseText = stringOrNull(
    preview.responseText ?? preview.response_text,
  );
  const categoryId = stringOrNull(preview.categoryId ?? preview.category_id);
  const subcategoryId = stringOrNull(
    preview.subcategoryId ?? preview.subcategory_id,
  );
  const priorityId = stringOrNull(preview.priorityId ?? preview.priority_id);
  if (
    (categoryId !== null && !isUuid(categoryId)) ||
    (subcategoryId !== null && !isUuid(subcategoryId)) ||
    (priorityId !== null && !isUuid(priorityId))
  ) {
    return null;
  }
  return { responseText, categoryId, subcategoryId, priorityId };
}

function parseSuggestions(value: unknown): {
  suggestions: AssigneeSuggestion[];
  notice: string;
} | null {
  const data = asRecord(asRecord(value)?.data);
  if (
    !data ||
    !Array.isArray(data.suggestions) ||
    typeof data.notice !== "string"
  )
    return null;
  const suggestions = data.suggestions.map((value) => {
    const item = asRecord(value);
    if (
      !item ||
      !isUuid(item.userId) ||
      typeof item.score !== "number" ||
      !Number.isFinite(item.score) ||
      !Array.isArray(item.reasons) ||
      !item.reasons.every((reason) => typeof reason === "string") ||
      item.automaticAssignment !== false
    ) {
      return null;
    }
    return {
      userId: item.userId,
      displayName:
        typeof item.displayName === "string" && item.displayName.trim()
          ? item.displayName.trim().slice(0, 160)
          : null,
      score: item.score,
      reasons: item.reasons,
    };
  });
  return suggestions.every(
    (suggestion): suggestion is AssigneeSuggestion => suggestion !== null,
  )
    ? { suggestions, notice: data.notice }
    : null;
}

function parseAgentContext(value: unknown): AgentContext | null {
  const data = asRecord(asRecord(value)?.data);
  if (
    !data ||
    !Array.isArray(data.requesterTickets) ||
    !Array.isArray(data.assets) ||
    !Array.isArray(data.assetHistory) ||
    !Array.isArray(data.resolutionConfirmations)
  ) {
    return null;
  }
  const toRecords = (
    items: unknown[],
  ): Array<Record<string, unknown>> | null => {
    const records = items.map(asRecord);
    return records.every(
      (item): item is Record<string, unknown> => item !== null,
    )
      ? records
      : null;
  };
  const requesterTickets = toRecords(data.requesterTickets);
  const assets = toRecords(data.assets);
  const assetHistory = toRecords(data.assetHistory);
  const resolutionConfirmations = toRecords(data.resolutionConfirmations);
  const requesterAvailability = stringOrNull(data.requesterAvailability);
  const watchers = data.watchers;
  if (
    !requesterTickets ||
    !assets ||
    !assetHistory ||
    !resolutionConfirmations ||
    (requesterAvailability !== null &&
      (requesterAvailability.trim().length === 0 ||
        Array.from(requesterAvailability).length > 300)) ||
    !Array.isArray(watchers) ||
    watchers.length > 200 ||
    !watchers.every(
      (watcher) =>
        typeof watcher === "string" &&
        watcher.trim().length > 0 &&
        Array.from(watcher.trim()).length <= 160,
    )
  ) {
    return null;
  }
  const ticket = asRecord(data.ticket);
  const sla = ticket
    ? parseSlaExpectation({
        data: {
          expectation: {
            responseDueAt: ticket.response_due_at ?? null,
            resolutionDueAt: ticket.resolution_due_at ?? null,
            slaPausedAt: ticket.sla_paused_at ?? null,
            message: "SLA-Zeiten aus den Ticketdaten.",
          },
        },
      })
    : null;
  return {
    requesterTickets,
    assets,
    assetHistory,
    resolutionConfirmations,
    requesterAvailability: requesterAvailability?.trim() ?? null,
    sla,
    watchers: [...new Set(watchers.map((watcher) => watcher.trim()))],
  };
}

function parseSlaExpectation(value: unknown): SlaExpectation | null {
  const data = asRecord(asRecord(value)?.data);
  const expectation = asRecord(data?.expectation);
  if (!expectation || typeof expectation.message !== "string") return null;
  const responseDueAt = stringOrNull(expectation.responseDueAt);
  const resolutionDueAt = stringOrNull(expectation.resolutionDueAt);
  const slaPausedAt = stringOrNull(expectation.slaPausedAt);
  if (
    (responseDueAt !== null && !isTimestamp(responseDueAt)) ||
    (resolutionDueAt !== null && !isTimestamp(resolutionDueAt))
  ) {
    return null;
  }
  return {
    responseDueAt,
    resolutionDueAt,
    slaPausedAt:
      slaPausedAt !== null && isTimestamp(slaPausedAt) ? slaPausedAt : null,
    message: expectation.message,
  };
}

function parseTimeline(value: unknown): PublicTimelineItem[] | null {
  const data = asRecord(asRecord(value)?.data);
  if (!data || !Array.isArray(data.timeline) || data.timeline.length > 500)
    return null;
  const timeline = data.timeline.map((value) => {
    const item = asRecord(value);
    if (!item || !isUuid(item.id) || !isTimestamp(item.occurredAt)) return null;
    if (item.type === "event" && typeof item.eventType === "string") {
      return {
        type: "event" as const,
        id: item.id,
        eventType: item.eventType,
        occurredAt: item.occurredAt,
      };
    }
    if (
      item.type === "comment" &&
      typeof item.body === "string" &&
      (typeof item.authorDisplayName === "string" ||
        item.authorDisplayName === null)
    ) {
      return {
        type: "comment" as const,
        id: item.id,
        body: item.body,
        occurredAt: item.occurredAt,
        authorDisplayName: item.authorDisplayName,
      };
    }
    return null;
  });
  return timeline.every((item): item is PublicTimelineItem => item !== null)
    ? timeline
    : null;
}

function toReopenRequest(value: unknown): ReopenRequest | null {
  const item = asRecord(value);
  if (
    !item ||
    !isUuid(item.id) ||
    !isUuid(item.ticket_id ?? item.ticketId) ||
    !isUuid(item.requested_by ?? item.requestedBy) ||
    typeof item.reason !== "string" ||
    (item.status !== "pending" &&
      item.status !== "accepted" &&
      item.status !== "declined") ||
    !isTimestamp(item.created_at ?? item.createdAt)
  ) {
    return null;
  }
  const decidedAt = stringOrNull(item.decided_at ?? item.decidedAt);
  if (decidedAt !== null && !isTimestamp(decidedAt)) return null;
  return {
    id: item.id,
    ticketId: (item.ticket_id ?? item.ticketId) as string,
    requestedBy: (item.requested_by ?? item.requestedBy) as string,
    reason: item.reason,
    status: item.status,
    createdAt: (item.created_at ?? item.createdAt) as string,
    decidedAt,
  };
}

function parseReopenRequests(value: unknown): ReopenRequest[] | null {
  const data = asRecord(asRecord(value)?.data);
  if (
    !data ||
    !Array.isArray(data.reopenRequests) ||
    data.reopenRequests.length > 200
  )
    return null;
  const requests = data.reopenRequests.map(toReopenRequest);
  return requests.every((request): request is ReopenRequest => request !== null)
    ? requests
    : null;
}

function parseTicketWatchers(value: unknown): TicketWatcher[] | null {
  const data = asRecord(asRecord(value)?.data);
  if (!data || !Array.isArray(data.watchers) || data.watchers.length > 200)
    return null;
  const watchers = data.watchers.map((value) => {
    const watcher = asRecord(value);
    const createdAt = stringOrNull(watcher?.createdAt);
    const displayName = stringOrNull(watcher?.displayName);
    if (
      !watcher ||
      !isUuid(watcher.userId) ||
      (createdAt !== null && !isTimestamp(createdAt)) ||
      (displayName !== null &&
        (displayName.trim().length === 0 ||
          Array.from(displayName).length > 160))
    ) {
      return null;
    }
    return {
      createdAt,
      displayName: displayName?.trim() ?? null,
      userId: watcher.userId,
    };
  });
  if (
    !watchers.every((watcher): watcher is TicketWatcher => watcher !== null) ||
    new Set(watchers.map((watcher) => watcher.userId)).size !== watchers.length
  ) {
    return null;
  }
  return watchers;
}

function parseRemovedWatcherId(value: unknown): string | null {
  const data = asRecord(asRecord(value)?.data);
  return data && isUuid(data.removedWatcherId) ? data.removedWatcherId : null;
}

function contextLabel(
  value: Record<string, unknown>,
  keys: readonly string[],
  fallback: string,
): string {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  return fallback;
}

function relativeSlaLabel(dueAt: string | null, now: number): string | null {
  if (!dueAt) return null;
  const due = Date.parse(dueAt);
  if (Number.isNaN(due)) return null;
  const differenceMinutes = Math.round((due - now) / 60_000);
  const absolute = Math.abs(differenceMinutes);
  // Same rule as the ticket list: minutes below 1 h, hours below 24 h,
  // otherwise days.
  const hours = Math.floor(absolute / 60);
  const days = Math.floor(hours / 24);
  if (differenceMinutes >= 0) {
    if (absolute < 60) return `noch ${absolute} Min.`;
    if (hours < 24) return `noch ${hours} Std.`;
    return days === 1 ? "noch 1 Tag" : `noch ${days} Tage`;
  }
  return `seit ${formatSlaRemaining(absolute)} überfällig`;
}

function useNow(interval = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), interval);
    return () => window.clearInterval(timer);
  }, [interval]);
  return now;
}

export function useTicketReplyDraft({
  body,
  onRestore,
  remote,
  tenantId,
  ticketId,
  userId,
  visibility,
}: DraftOptions): {
  restored: boolean;
  restoredLabel: string;
  clearRestoredNotice: () => void;
  discard: () => void;
} {
  const [restored, setRestored] = useState(false);
  const [restoredAt, setRestoredAt] = useState<string | null>(null);
  const restoredKey = useRef<string | null>(null);
  const bodyRef = useRef(body);
  bodyRef.current = body;
  // Server sync («geräteübergreifend»): the last body known on the server,
  // a serialised save chain and a pending body flushed on unmount.
  const remoteSaveRef = useRef<((body: string) => Promise<void>) | null>(null);
  remoteSaveRef.current = remote ? remote.save : null;
  const remoteEnabled = Boolean(remote);
  const remoteReady = remote !== undefined;
  const lastSyncedRef = useRef("");
  const pendingRemoteRef = useRef<string | null>(null);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const storageKey = useMemo(
    () =>
      userId && isUuid(tenantId) && isUuid(ticketId)
        ? `nextdesk:ticket-reply-draft:${tenantId}:${ticketId}:${userId}:${visibility}`
        : null,
    [tenantId, ticketId, userId, visibility],
  );

  const queueRemoteSave = useCallback((next: string) => {
    const save = remoteSaveRef.current;
    if (!save) return;
    pendingRemoteRef.current = null;
    saveChainRef.current = saveChainRef.current
      .then(() => save(next))
      .then(() => {
        lastSyncedRef.current = next;
      })
      .catch(() => {
        // The browser copy stays; the next change retries the server save.
      });
  }, []);

  useEffect(() => {
    if (!storageKey || !remoteReady || restoredKey.current === storageKey) {
      return;
    }
    restoredKey.current = storageKey;
    setRestored(false);
    setRestoredAt(null);
    let local: StoredReplyDraft | null = null;
    try {
      const raw = window.localStorage.getItem(storageKey);
      local = parseStoredReplyDraft(raw);
      if (raw && !local) window.localStorage.removeItem(storageKey);
    } catch {
      // Storage is optional. A blocked or malformed local draft must not affect ticket work.
    }
    const server = remote ? remote.draft : null;
    lastSyncedRef.current = server?.body ?? "";
    const pick = pickReplyDraftToRestore(local, server);
    // Never overwrite text typed before the ticket finished loading.
    if (!pick || bodyRef.current.trim()) return;
    onRestore(pick.body);
    setRestored(true);
    setRestoredAt(pick.savedAt);
  }, [onRestore, remote, remoteReady, storageKey]);

  useEffect(() => {
    if (!storageKey || restoredKey.current !== storageKey) return;
    try {
      if (body) {
        window.localStorage.setItem(
          storageKey,
          serializeStoredReplyDraft(body, new Date().toISOString()),
        );
      } else {
        window.localStorage.removeItem(storageKey);
      }
    } catch {
      // Local draft storage may be unavailable in a restricted browser context.
    }
  }, [body, storageKey]);

  useEffect(() => {
    if (!storageKey || !remoteEnabled || restoredKey.current !== storageKey) {
      return;
    }
    if (body === lastSyncedRef.current) {
      pendingRemoteRef.current = null;
      return;
    }
    pendingRemoteRef.current = body;
    const timer = window.setTimeout(() => queueRemoteSave(body), 1_500);
    return () => window.clearTimeout(timer);
  }, [body, queueRemoteSave, remoteEnabled, storageKey]);

  useEffect(
    () => () => {
      // Leaving the ticket within the debounce window still syncs the draft.
      const pending = pendingRemoteRef.current;
      if (pending !== null) queueRemoteSave(pending);
    },
    [queueRemoteSave, storageKey],
  );

  const discard = useCallback(() => {
    onRestore("");
    setRestored(false);
    setRestoredAt(null);
    if (storageKey) {
      try {
        window.localStorage.removeItem(storageKey);
      } catch {
        // Optional storage.
      }
    }
    queueRemoteSave("");
  }, [onRestore, queueRemoteSave, storageKey]);

  return {
    restored,
    restoredLabel: replyDraftRestoredLabel(restoredAt),
    clearRestoredNotice: () => setRestored(false),
    discard,
  };
}

export type CopyRecipient = { email: string; displayName: string | null };

/** Personen im CC der E-Mails, mit denen das Ticket eingegangen ist. */
export async function loadTicketMailCc(
  tenantId: string,
  ticketId: string,
): Promise<string[]> {
  const value = await invokeWorkbench("agent-workbench", {
    type: "listMailCc",
    tenantId,
    ticketId,
  });
  const rows = asRecord(asRecord(value)?.data)?.cc;
  return Array.isArray(rows)
    ? rows.filter(
        (entry): entry is string =>
          typeof entry === "string" && copyEmailPattern.test(entry),
      )
    : [];
}

const copyEmailPattern = /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/;

/**
 * Weitere Empfänger einer Antwort an die anfragende Person: Mitarbeitende aus
 * dem Verzeichnis (Entra) oder beliebige E-Mail-Adressen. Sie erhalten eine
 * Kopie der Nachricht per E-Mail.
 */
export function TicketCopyRecipients({
  disabled,
  onChange,
  mailCc = [],
  selected,
  tenantId,
  ticketId,
}: {
  disabled: boolean;
  onChange: (recipients: CopyRecipient[]) => void;
  /** Personen im CC der eingegangenen E-Mail: als Auswahl «Auch antworten an». */
  mailCc?: readonly string[];
  selected: readonly CopyRecipient[];
  tenantId: string;
  ticketId: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<CopyRecipient[]>([]);
  const [searching, setSearching] = useState(false);
  const [hint, setHint] = useState("");
  const trimmed = query.trim();
  const typedEmail = copyEmailPattern.test(trimmed)
    ? trimmed.toLowerCase()
    : null;
  const selectedEmails = useMemo(
    () => new Set(selected.map((entry) => entry.email)),
    [selected],
  );

  useEffect(() => {
    if (!expanded || trimmed.length < 2 || typedEmail) {
      setResults([]);
      setSearching(false);
      return;
    }
    let active = true;
    setHint("");
    setSearching(true);
    const timer = window.setTimeout(() => {
      invokeWorkbench("agent-workbench", {
        type: "searchRecipients",
        tenantId,
        ticketId,
        query: trimmed,
      })
        .then((value) => {
          if (!active) return;
          const rows = asRecord(asRecord(value)?.data)?.recipients;
          const next: CopyRecipient[] = [];
          if (Array.isArray(rows)) {
            for (const row of rows) {
              const record = asRecord(row);
              if (
                typeof record?.email === "string" &&
                typeof record.displayName === "string"
              )
                next.push({
                  email: record.email.toLowerCase(),
                  displayName: record.displayName,
                });
            }
          }
          setResults(next);
        })
        .catch(() => {
          if (active) {
            setResults([]);
            setHint("Die Suche ist gerade nicht verfügbar.");
          }
        })
        .finally(() => {
          if (active) setSearching(false);
        });
    }, 300);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [expanded, trimmed, typedEmail, tenantId, ticketId]);

  function add(recipient: CopyRecipient) {
    setHint("");
    if (selectedEmails.has(recipient.email)) return;
    if (selected.length >= 10) {
      setHint("Es sind höchstens 10 weitere Empfänger möglich.");
      return;
    }
    onChange([...selected, recipient]);
    setQuery("");
    setResults([]);
  }

  return (
    <section
      aria-label="Kopie per E-Mail"
      className="ticket-workbench__mentions"
    >
      {mailCc.length > 0 && (
        <fieldset className="ticket-workbench__mail-cc">
          <legend>Auch antworten an (im CC der Anfrage)</legend>
          {mailCc.map((email) => (
            <label key={email}>
              <input
                checked={selectedEmails.has(email)}
                disabled={disabled}
                onChange={(event) => {
                  if (event.target.checked) {
                    add({ email, displayName: null });
                  } else {
                    onChange(selected.filter((item) => item.email !== email));
                  }
                }}
                type="checkbox"
              />
              {email}
            </label>
          ))}
        </fieldset>
      )}
      <button
        aria-expanded={expanded}
        className="text-button ticket-workbench__mention-toggle"
        disabled={disabled}
        onClick={() => setExpanded((current) => !current)}
        type="button"
      >
        <MessageSquareMore aria-hidden="true" size={16} />
        Kopie per E-Mail senden
        {selected.length > 0 ? ` (${selected.length})` : ""}
        <ChevronDown aria-hidden="true" size={15} />
      </button>
      <small className="ticket-workbench__mention-hint">
        {tn(
          "Schickt deine Antwort zusätzlich per E-Mail an weitere Adressen, auch ausserhalb von nextDesk.",
          "Schickt Ihre Antwort zusätzlich per E-Mail an weitere Adressen, auch ausserhalb von nextDesk.",
        )}
      </small>
      {selected.length > 0 && (
        <ul className="ticket-workbench__copy-chips">
          {selected.map((entry) => (
            <li key={entry.email}>
              <span>{entry.displayName ?? entry.email}</span>
              {entry.displayName && <small>{entry.email}</small>}
              <button
                aria-label={`${entry.email} entfernen`}
                disabled={disabled}
                onClick={() =>
                  onChange(
                    selected.filter((item) => item.email !== entry.email),
                  )
                }
                type="button"
              >
                <X aria-hidden="true" size={13} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {expanded && (
        <div className="ticket-workbench__mention-picker">
          <p>
            Die Personen erhalten die Nachricht nach dem Senden zusätzlich per
            E-Mail. Suche nach Mitarbeitenden oder gib eine E-Mail-Adresse ein.
          </p>
          <div className="ticket-workbench__copy-input">
            <input
              aria-label="Mitarbeitende suchen oder E-Mail-Adresse eingeben"
              autoComplete="off"
              disabled={disabled}
              maxLength={254}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  if (typedEmail) add({ email: typedEmail, displayName: null });
                }
              }}
              placeholder="Name oder E-Mail-Adresse"
              type="text"
              value={query}
            />
            <button
              className="secondary-button"
              style={{ whiteSpace: "nowrap" }}
              disabled={disabled || !typedEmail}
              onClick={() =>
                typedEmail && add({ email: typedEmail, displayName: null })
              }
              type="button"
            >
              Hinzufügen
            </button>
          </div>
          {searching && (
            <p aria-busy="true" role="status">
              Suche …
            </p>
          )}
          {!searching &&
            !hint &&
            trimmed.length >= 2 &&
            !typedEmail &&
            results.length === 0 && <p>Keine passende Person gefunden.</p>}
          {results.length > 0 && (
            <ul className="ticket-workbench__copy-results">
              {results.map((person) => (
                <li key={person.email}>
                  <button
                    disabled={disabled || selectedEmails.has(person.email)}
                    onClick={() => add(person)}
                    type="button"
                  >
                    <strong>{person.displayName}</strong>
                    <small>{person.email}</small>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {hint && <p role="status">{hint}</p>}
        </div>
      )}
    </section>
  );
}

export function TicketMentionPicker({
  disabled,
  enabled,
  people,
  selectedIds,
  onChange,
  onInsertMention,
  notifyOnly = false,
}: TicketMentionPickerProps) {
  const [expanded, setExpanded] = useState(false);
  const selected = useMemo(() => new Set(selectedIds), [selectedIds]);

  useEffect(() => {
    if (!enabled) setExpanded(false);
  }, [enabled]);

  if (!enabled || people.length === 0) return null;

  return (
    <section
      className="ticket-workbench__mentions"
      aria-label={notifyOnly ? "Personen benachrichtigen" : "Personen erwähnen"}
    >
      <button
        aria-expanded={expanded}
        className="text-button ticket-workbench__mention-toggle"
        disabled={disabled}
        onClick={() => setExpanded((current) => !current)}
        type="button"
      >
        <MessageSquareMore aria-hidden="true" size={16} />
        {notifyOnly
          ? "Weitere Personen benachrichtigen"
          : "Personen mit @ erwähnen"}
        {selected.size > 0 ? ` (${selected.size})` : ""}
        <ChevronDown aria-hidden="true" size={15} />
      </button>
      <small className="ticket-workbench__mention-hint">
        {notifyOnly
          ? "Kolleginnen und Kollegen erhalten eine Mitteilung in nextDesk, ohne Kopie der Nachricht. Die anfragende Person sieht das nicht."
          : "Die gewählten Personen erhalten eine Mitteilung in nextDesk und stehen als @Name in der Notiz."}
      </small>
      {expanded && (
        <div className="ticket-workbench__mention-picker">
          <p>
            {notifyOnly
              ? "Die ausgewählten Personen werden erst nach dem Senden dieser Nachricht benachrichtigt. Die anfragende Person sieht davon nichts."
              : "Erwähnungen werden erst nach dem Speichern dieser internen Notiz an ausgewählte aktive Mandantenpersonen angelegt."}
          </p>
          <ul>
            {people.map((person) => {
              const checked = selected.has(person.id);
              return (
                <li key={person.id}>
                  <label>
                    <input
                      checked={checked}
                      disabled={disabled}
                      onChange={() => {
                        onChange(
                          checked
                            ? selectedIds.filter((id) => id !== person.id)
                            : [...selectedIds, person.id],
                        );
                        if (!checked && !notifyOnly)
                          onInsertMention(person.displayName);
                      }}
                      type="checkbox"
                    />
                    <span>{person.displayName}</span>
                  </label>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}

function SlaLine({ expectation }: { expectation: SlaExpectation | null }) {
  const now = useNow();
  const resolution = relativeSlaLabel(
    expectation?.resolutionDueAt ?? null,
    now,
  );
  const response = relativeSlaLabel(expectation?.responseDueAt ?? null, now);
  const value = resolution ?? response;
  // Waiting statuses stop the SLA: show since when instead of a countdown.
  const paused = slaPausedLabel(expectation?.slaPausedAt, now);
  return (
    <span className="ticket-workbench__context-value">
      <Clock3 aria-hidden="true" size={15} />
      {paused
        ? paused
        : value
          ? `SLA ${resolution ? "Lösung" : "Antwort"}: ${value}`
          : (expectation?.message ?? "SLA-Zeit nicht verfügbar")}
    </span>
  );
}

function TicketContextHeader({
  ticket,
  expectation,
}: {
  ticket: WorkbenchTicket;
  expectation: SlaExpectation | null;
}) {
  return (
    <section
      className="ticket-workbench__context-header"
      aria-label="Aktueller Ticketkontext"
    >
      <div className="ticket-workbench__context-ticket">
        <span>{ticket.ticketNumber}</span>
        <strong>{ticket.statusLabel}</strong>
      </div>
      <div className="ticket-workbench__context-meta">
        <span className="ticket-workbench__context-value">
          Priorität: {ticket.priorityLabel}
        </span>
        <span className="ticket-workbench__context-value">
          Anfragende Person: {ticket.requesterName}
        </span>
        <SlaLine expectation={expectation} />
      </div>
    </section>
  );
}

function MacroPanel({
  tenantId,
  ticket,
  categories,
  priorities,
  onApplyMacro,
}: {
  tenantId: string;
  ticket: WorkbenchTicket;
  categories: readonly WorkbenchCategory[];
  priorities: readonly WorkbenchPriority[];
  onApplyMacro: (preview: MacroPreview) => Promise<void>;
}) {
  const [availability, setAvailability] = useState<Availability>("checking");
  const [macros, setMacros] = useState<Macro[]>([]);
  const [selectedMacroId, setSelectedMacroId] = useState("");
  const [preview, setPreview] = useState<MacroPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [applying, setApplying] = useState(false);
  const [notice, setNotice] = useState("");
  const requestSequence = useRef(0);

  const selectedMacro = useMemo(
    () => macros.find((macro) => macro.id === selectedMacroId) ?? null,
    [macros, selectedMacroId],
  );
  const categoryName = useCallback(
    (id: string | null) =>
      id
        ? (categories.find((category) => category.id === id)?.name ??
          "Unbekannt")
        : "Keine Änderung",
    [categories],
  );
  const priorityName = useCallback(
    (id: string | null) =>
      id
        ? (priorities.find((priority) => priority.id === id)?.label ??
          "Unbekannt")
        : "Keine Änderung",
    [priorities],
  );

  const load = useCallback(async () => {
    const requestId = ++requestSequence.current;
    try {
      const result = parseMacros(
        await invokeWorkbench("agent-workbench", {
          type: "listMacros",
          tenantId,
        }),
      );
      if (!result) throw new Error("invalid_macro_response");
      if (requestId !== requestSequence.current) return;
      setMacros(result);
      setAvailability("available");
    } catch (error) {
      if (requestId !== requestSequence.current) return;
      setMacros([]);
      setAvailability(isUnavailable(error) ? "unavailable" : "unavailable");
    }
  }, [tenantId]);

  useEffect(() => {
    setAvailability("checking");
    setMacros([]);
    setSelectedMacroId("");
    setPreview(null);
    setNotice("");
    void load();
    return () => {
      requestSequence.current += 1;
    };
  }, [load, ticket.id]);

  async function previewSelectedMacro() {
    if (!selectedMacro || loadingPreview) return;
    setLoadingPreview(true);
    setNotice("");
    try {
      const result = parseMacroPreview(
        await invokeWorkbench("agent-workbench", {
          type: "previewMacro",
          tenantId,
          ticketId: ticket.id,
          macroId: selectedMacro.id,
        }),
      );
      if (!result) throw new Error("invalid_macro_preview");
      setPreview(result);
    } catch (error) {
      if (isUnavailable(error)) setAvailability("unavailable");
      else setNotice("Die Makrovorschau ist derzeit nicht verfügbar.");
    } finally {
      setLoadingPreview(false);
    }
  }

  async function applyPreview() {
    if (!preview || applying) return;
    setApplying(true);
    setNotice("");
    try {
      await onApplyMacro(preview);
      setPreview(null);
      setNotice(
        tn(
          "Makro wurde in den Antwortentwurf und die bestehenden Ticketfelder übernommen. Bitte prüfe und speichere deine Antwort getrennt.",
          "Makro wurde in den Antwortentwurf und die bestehenden Ticketfelder übernommen. Bitte prüfen und speichern Sie Ihre Antwort getrennt.",
        ),
      );
    } catch {
      setNotice(
        tn(
          "Das Makro konnte nicht übernommen werden. Bitte versuche es erneut.",
          "Das Makro konnte nicht übernommen werden. Bitte versuchen Sie es erneut.",
        ),
      );
    } finally {
      setApplying(false);
    }
  }

  if (availability === "unavailable") return null;

  return (
    <section
      className="ticket-workbench__panel"
      aria-labelledby="ticket-macro-heading"
    >
      <div className="ticket-workbench__panel-heading">
        <div>
          <p className="eyebrow">ANTWORTVORLAGE</p>
          <h3 id="ticket-macro-heading">Makro anwenden</h3>
        </div>
        <button
          aria-label="Makros aktualisieren"
          className="more-button"
          disabled={availability === "checking" || loadingPreview || applying}
          onClick={() => void load()}
          type="button"
        >
          <RefreshCw aria-hidden="true" size={16} />
        </button>
      </div>
      {availability === "checking" ? (
        <p className="data-caption" role="status">
          Makros werden geladen …
        </p>
      ) : macros.length === 0 ? (
        <p className="data-caption">
          Für diesen Mandanten sind keine Makros verfügbar.
        </p>
      ) : (
        <div className="ticket-workbench__macro-controls">
          <label>
            Makro auswählen
            <select
              disabled={loadingPreview || applying}
              onChange={(event) => {
                setSelectedMacroId(event.target.value);
                setPreview(null);
              }}
              value={selectedMacroId}
            >
              <option value="">Bitte wählen</option>
              {macros.map((macro) => (
                <option key={macro.id} value={macro.id}>
                  {macro.name}
                </option>
              ))}
            </select>
          </label>
          <button
            className="secondary-button"
            disabled={!selectedMacro || loadingPreview || applying}
            onClick={() => void previewSelectedMacro()}
            type="button"
          >
            {loadingPreview ? (
              <LoaderCircle
                aria-hidden="true"
                className="ticket-detail-spinner"
                size={16}
              />
            ) : (
              <Lightbulb aria-hidden="true" size={16} />
            )}
            Vorschau anzeigen
          </button>
        </div>
      )}
      {preview && (
        <div
          className="ticket-workbench__confirmation"
          role="group"
          aria-label="Makrovorschau bestätigen"
        >
          <strong>Änderungen prüfen</strong>
          <dl>
            <div>
              <dt>Antworttext</dt>
              <dd>{preview.responseText || "Keine Änderung"}</dd>
            </div>
            <div>
              <dt>Kategorie</dt>
              <dd>{categoryName(preview.categoryId)}</dd>
            </div>
            <div>
              <dt>Unterkategorie</dt>
              <dd>{categoryName(preview.subcategoryId)}</dd>
            </div>
            <div>
              <dt>Priorität</dt>
              <dd>{priorityName(preview.priorityId)}</dd>
            </div>
          </dl>
          <p>
            Das Makro weist niemanden zu, ändert keinen Status und schliesst
            kein Ticket.
          </p>
          <div className="ticket-workbench__actions">
            <button
              className="primary-button"
              disabled={applying}
              onClick={() => void applyPreview()}
              type="button"
            >
              {applying ? (
                <LoaderCircle
                  aria-hidden="true"
                  className="ticket-detail-spinner"
                  size={16}
                />
              ) : (
                <Check aria-hidden="true" size={16} />
              )}
              Übernehmen
            </button>
            <button
              className="secondary-button"
              disabled={applying}
              onClick={() => setPreview(null)}
              type="button"
            >
              Abbrechen
            </button>
          </div>
        </div>
      )}
      {notice && (
        <p className="ticket-workbench__notice" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}

function AssigneePanel({
  tenantId,
  ticketId,
  people,
  canAssign,
  onPrefillAssignee,
}: {
  tenantId: string;
  ticketId: string;
  people: readonly WorkbenchPerson[];
  canAssign: boolean;
  onPrefillAssignee: (agentId: string) => void;
}) {
  const [availability, setAvailability] = useState<Availability>("checking");
  const [suggestions, setSuggestions] = useState<AssigneeSuggestion[]>([]);
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false);

  const personById = useMemo(
    () => new Map(people.map((person) => [person.id, person])),
    [people],
  );

  const load = useCallback(async () => {
    if (!canAssign) return;
    setLoading(true);
    setNotice("");
    try {
      const result = parseSuggestions(
        await invokeWorkbench("agent-workbench", {
          type: "suggestAssignees",
          tenantId,
          ticketId,
        }),
      );
      if (!result) throw new Error("invalid_assignee_suggestions");
      setSuggestions(result.suggestions);
      setNotice(result.notice);
      setAvailability("available");
    } catch (error) {
      setSuggestions([]);
      setAvailability(isUnavailable(error) ? "unavailable" : "unavailable");
    } finally {
      setLoading(false);
    }
  }, [canAssign, tenantId, ticketId]);

  useEffect(() => {
    setAvailability(canAssign ? "checking" : "unavailable");
    setSuggestions([]);
    setNotice("");
    if (canAssign) void load();
  }, [canAssign, load]);

  if (!canAssign || availability === "unavailable") return null;

  return (
    <section
      className="ticket-workbench__panel"
      aria-labelledby="ticket-assignee-suggestions-heading"
    >
      <div className="ticket-workbench__panel-heading">
        <div>
          <p className="eyebrow">VORSCHLAG</p>
          <h3 id="ticket-assignee-suggestions-heading">Zuweisungsvorschläge</h3>
        </div>
        <button
          aria-label="Zuweisungsvorschläge aktualisieren"
          className="more-button"
          disabled={loading}
          onClick={() => void load()}
          type="button"
        >
          <RefreshCw aria-hidden="true" size={16} />
        </button>
      </div>
      {availability === "checking" ? (
        <p className="data-caption" role="status">
          Vorschläge werden vorbereitet …
        </p>
      ) : suggestions.length === 0 ? (
        <p className="data-caption">
          Derzeit liegt kein geeigneter Vorschlag vor.
        </p>
      ) : (
        <ol className="ticket-workbench__suggestions">
          {suggestions.map((suggestion) => {
            const person = personById.get(suggestion.userId);
            const absence = suggestion.reasons.some((reason) =>
              reason.toLocaleLowerCase("de-CH").includes("abwesend"),
            );
            return (
              <li key={suggestion.userId}>
                <div>
                  <strong>
                    {person?.displayName ??
                      suggestion.displayName ??
                      "Verfügbare Person"}
                  </strong>
                  <span>Bewertung: {Math.round(suggestion.score)} von 100</span>
                  <ul>
                    {suggestion.reasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                  {absence && (
                    <p className="ticket-workbench__absence">
                      Abwesenheit erfasst: Bitte Stellvertretung prüfen und die
                      Zuweisung bewusst bestätigen.
                    </p>
                  )}
                </div>
                <button
                  className="secondary-button"
                  disabled={!person || loading}
                  onClick={() => {
                    if (!person) return;
                    onPrefillAssignee(person.id);
                    setNotice(
                      `${person.displayName} ist in der bestehenden manuellen Zuweisung vorausgewählt. Es wurde noch nichts zugewiesen.`,
                    );
                  }}
                  type="button"
                >
                  <UserRoundCheck aria-hidden="true" size={16} />
                  Manuell vorwählen
                </button>
              </li>
            );
          })}
        </ol>
      )}
      <p className="ticket-workbench__notice" role="status">
        {notice || "Vorschläge führen nie zu einer automatischen Zuweisung."}
      </p>
    </section>
  );
}

function ContextPanel({
  tenantId,
  ticketId,
  enabled,
  onSla,
}: {
  tenantId: string;
  ticketId: string;
  enabled: boolean;
  onSla: (expectation: SlaExpectation | null) => void;
}) {
  const [availability, setAvailability] = useState<Availability>("checking");
  const [context, setContext] = useState<AgentContext | null>(null);

  const load = useCallback(async () => {
    if (!enabled) return;
    try {
      const result = parseAgentContext(
        await invokeWorkbench("agent-workbench", {
          type: "ticketContext",
          tenantId,
          ticketId,
        }),
      );
      if (!result) throw new Error("invalid_ticket_context");
      setContext(result);
      onSla(result.sla);
      setAvailability("available");
    } catch (error) {
      onSla(null);
      setContext(null);
      setAvailability(isUnavailable(error) ? "unavailable" : "unavailable");
    }
  }, [enabled, onSla, tenantId, ticketId]);

  useEffect(() => {
    setAvailability(enabled ? "checking" : "unavailable");
    setContext(null);
    if (enabled) void load();
  }, [enabled, load]);

  if (!enabled || availability === "unavailable") return null;

  return (
    <aside
      className="ticket-workbench__context-panel"
      aria-labelledby="ticket-context-heading"
    >
      <div className="ticket-workbench__panel-heading">
        <div>
          <p className="eyebrow">360°-KONTEXT</p>
          <h3 id="ticket-context-heading">Kontext zum Ticket</h3>
        </div>
        <button
          aria-label="Kontext aktualisieren"
          className="more-button"
          disabled={availability === "checking"}
          onClick={() => void load()}
          type="button"
        >
          <RefreshCw aria-hidden="true" size={16} />
        </button>
      </div>
      {availability === "checking" || !context ? (
        <p className="data-caption" role="status">
          Kontext wird geladen …
        </p>
      ) : (
        <div className="ticket-workbench__context-groups">
          <section>
            <h4>Erreichbarkeit der anfragenden Person</h4>
            <p>
              {context.requesterAvailability ??
                "Keine Erreichbarkeit hinterlegt."}
            </p>
          </section>
          <section>
            <h4>Beobachtende</h4>
            {context.watchers.length === 0 ? (
              <p>Keine Personen in Kopie.</p>
            ) : (
              <ul>
                {context.watchers.map((watcher) => (
                  <li key={watcher}>
                    <strong>{watcher}</strong>
                    <span>Erhält Informationen zum Ticket.</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section>
            <h4>Weitere Tickets der anfragenden Person</h4>
            {context.requesterTickets.length === 0 ? (
              <p>Keine weiteren sichtbaren Tickets.</p>
            ) : (
              <ul>
                {context.requesterTickets.slice(0, 5).map((item) => (
                  <li key={String(item.id)}>
                    <strong>
                      {contextLabel(
                        item,
                        ["ticket_number", "ticketNumber"],
                        "Ticket",
                      )}
                    </strong>
                    <span>
                      {contextLabel(item, ["subject"], "Ohne Betreff")}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section>
            <h4>Betroffene Assets</h4>
            {context.assets.length === 0 ? (
              <p>Keine betroffenen Assets verknüpft.</p>
            ) : (
              <ul>
                {context.assets.slice(0, 5).map((item) => (
                  <li key={String(item.id)}>
                    <strong>{contextLabel(item, ["name"], "Asset")}</strong>
                    <span>
                      {contextLabel(
                        item,
                        ["asset_tag", "lifecycle_state"],
                        "Status nicht verfügbar",
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section>
            <h4>Asset-Verlauf</h4>
            {context.assetHistory.length === 0 ? (
              <p>Kein Asset-Verlauf vorhanden.</p>
            ) : (
              <ul>
                {context.assetHistory.slice(0, 3).map((item, index) => (
                  <li key={`${String(item.asset_id)}-${index}`}>
                    <strong>
                      {contextLabel(
                        item,
                        ["next_state", "previous_state"],
                        "Statusänderung",
                      )}
                    </strong>
                    <span>
                      {contextLabel(item, ["reason"], "Ohne Begründung")}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section>
            <h4>Lösungsrückmeldungen</h4>
            {context.resolutionConfirmations.length === 0 ? (
              <p>Keine Rückmeldung zur Lösung vorhanden.</p>
            ) : (
              <ul>
                {context.resolutionConfirmations.slice(0, 3).map((item) => (
                  <li key={String(item.id)}>
                    <strong>
                      {item.confirmed === true
                        ? "Als gelöst bestätigt"
                        : "Noch nicht gelöst"}
                    </strong>
                    <span>
                      {typeof item.confirmed_at === "string"
                        ? formatDateTime(item.confirmed_at)
                        : "Zeitpunkt nicht verfügbar"}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </aside>
  );
}

function KnowledgeDraftButton({
  tenantId,
  ticket,
  canUpdate,
}: {
  tenantId: string;
  ticket: WorkbenchTicket;
  canUpdate: boolean;
}) {
  const [confirmation, setConfirmation] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [available, setAvailable] = useState(true);

  if (!canUpdate || !available) return null;

  async function createDraft() {
    setPending(true);
    setNotice("");
    try {
      const result = asRecord(
        asRecord(
          await invokeWorkbench("agent-workbench", {
            type: "knowledgeDraftFromTicket",
            tenantId,
            ticketId: ticket.id,
          }),
        )?.data,
      );
      const article = asRecord(result?.article);
      if (
        !article ||
        article.status !== "review" ||
        result?.published !== false
      ) {
        throw new Error("invalid_knowledge_draft");
      }
      setConfirmation(false);
      setNotice(
        "Wissensentwurf wurde zur Prüfung erstellt und nicht veröffentlicht.",
      );
    } catch (error) {
      if (isUnavailable(error)) setAvailable(false);
      else
        setNotice(
          tn(
            "Der Wissensentwurf konnte nicht erstellt werden. Bitte versuche es erneut.",
            "Der Wissensentwurf konnte nicht erstellt werden. Bitte versuchen Sie es erneut.",
          ),
        );
    } finally {
      setPending(false);
    }
  }

  return (
    <section
      className="ticket-workbench__knowledge"
      aria-label="Wissensentwurf"
    >
      <button
        className="secondary-button"
        disabled={pending}
        onClick={() => setConfirmation(true)}
        type="button"
      >
        <BookOpenCheck aria-hidden="true" size={16} />
        Wissensentwurf erstellen
      </button>
      {confirmation && (
        <div
          className="ticket-workbench__confirmation"
          role="group"
          aria-label="Wissensentwurf bestätigen"
        >
          <strong>Wissensentwurf aus Ticket erstellen?</strong>
          <p>
            Es wird ein interner Entwurf mit Prüfantrag erzeugt. Er wird nicht
            veröffentlicht und ändert dieses Ticket nicht.
          </p>
          <div className="ticket-workbench__actions">
            <button
              className="primary-button"
              disabled={pending}
              onClick={() => void createDraft()}
              type="button"
            >
              {pending ? (
                <LoaderCircle
                  aria-hidden="true"
                  className="ticket-detail-spinner"
                  size={16}
                />
              ) : (
                <Check aria-hidden="true" size={16} />
              )}{" "}
              Entwurf bestätigen
            </button>
            <button
              className="secondary-button"
              disabled={pending}
              onClick={() => setConfirmation(false)}
              type="button"
            >
              Abbrechen
            </button>
          </div>
        </div>
      )}
      {notice && (
        <p className="ticket-workbench__notice" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}

function TicketWatchers({
  tenantId,
  ticketId,
  enabled,
}: {
  tenantId: string;
  ticketId: string;
  enabled: boolean;
}) {
  const [availability, setAvailability] = useState<Availability>("checking");
  const [watchers, setWatchers] = useState<TicketWatcher[]>([]);
  const [pendingUserId, setPendingUserId] = useState<string | null>(null);
  const requestSequence = useRef(0);

  const load = useCallback(async () => {
    if (!enabled) return;
    const requestId = ++requestSequence.current;
    try {
      const result = parseTicketWatchers(
        await invokeWorkbench("requester-portal", {
          type: "listTicketWatchers",
          tenantId,
          ticketId,
        }),
      );
      if (!result) throw new Error("invalid_ticket_watchers");
      if (requestSequence.current !== requestId) return;
      setWatchers(result);
      setAvailability("available");
    } catch {
      if (requestSequence.current !== requestId) return;
      setWatchers([]);
      setAvailability("unavailable");
    }
  }, [enabled, tenantId, ticketId]);

  useEffect(() => {
    setAvailability(enabled ? "checking" : "unavailable");
    setWatchers([]);
    setPendingUserId(null);
    if (enabled) void load();
    return () => {
      requestSequence.current += 1;
    };
  }, [enabled, load]);

  async function removeWatcher(watcherId: string) {
    if (pendingUserId) return;
    setPendingUserId(watcherId);
    try {
      const removedWatcherId = parseRemovedWatcherId(
        await invokeWorkbench("requester-portal", {
          type: "removeTicketWatcher",
          tenantId,
          ticketId,
          watcherId,
        }),
      );
      if (removedWatcherId !== watcherId) {
        throw new Error("invalid_watcher_removal");
      }
      setWatchers((current) =>
        current.filter((watcher) => watcher.userId !== removedWatcherId),
      );
    } catch {
      // Inaccessible or unavailable portal areas are deliberately omitted.
      setAvailability("unavailable");
      setWatchers([]);
    } finally {
      setPendingUserId(null);
    }
  }

  if (!enabled || availability === "unavailable") return null;

  return (
    <section
      aria-labelledby="ticket-watchers-heading"
      className="ticket-workbench__watchers"
    >
      <div className="ticket-workbench__panel-heading">
        <div>
          <p className="eyebrow">KOPIE</p>
          <h3 id="ticket-watchers-heading">Beobachtende</h3>
        </div>
        <button
          aria-label="Beobachtende aktualisieren"
          className="more-button"
          disabled={availability === "checking" || pendingUserId !== null}
          onClick={() => void load()}
          type="button"
        >
          <RefreshCw aria-hidden="true" size={16} />
        </button>
      </div>
      {availability === "checking" ? (
        <p className="data-caption" role="status">
          Beobachtende werden geladen …
        </p>
      ) : watchers.length === 0 ? (
        <p className="data-caption">Für dieses Ticket ist niemand in Kopie.</p>
      ) : (
        <ul className="ticket-workbench__watcher-list">
          {watchers.map((watcher) => (
            <li key={watcher.userId}>
              <UsersRound aria-hidden="true" size={16} />
              <div>
                <strong>{watcher.displayName ?? "Aktive Person"}</strong>
                {watcher.createdAt && (
                  <span>Hinzugefügt: {formatDateTime(watcher.createdAt)}</span>
                )}
              </div>
              <button
                className="text-button"
                disabled={pendingUserId !== null}
                onClick={() => void removeWatcher(watcher.userId)}
                type="button"
              >
                {pendingUserId === watcher.userId
                  ? "Wird entfernt …"
                  : "Entfernen"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RequesterPortal({
  tenantId,
  ticket,
  enabled,
  onSla,
}: {
  tenantId: string;
  ticket: WorkbenchTicket;
  enabled: boolean;
  onSla: (expectation: SlaExpectation | null) => void;
}) {
  const [availability, setAvailability] = useState<Availability>("checking");
  const [timeline, setTimeline] = useState<PublicTimelineItem[]>([]);
  const [reason, setReason] = useState("");
  const [showReopen, setShowReopen] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    if (!enabled) return;
    try {
      const [timelineResponse, slaResponse] = await Promise.all([
        invokeWorkbench("requester-portal", {
          type: "myTicketTimeline",
          tenantId,
          ticketId: ticket.id,
        }),
        invokeWorkbench("requester-portal", {
          type: "slaExpectation",
          tenantId,
          ticketId: ticket.id,
        }),
      ]);
      const nextTimeline = parseTimeline(timelineResponse);
      const expectation = parseSlaExpectation(slaResponse);
      if (!nextTimeline || !expectation)
        throw new Error("invalid_requester_portal");
      setTimeline(nextTimeline);
      onSla(expectation);
      setAvailability("available");
    } catch (error) {
      setTimeline([]);
      onSla(null);
      setAvailability(isUnavailable(error) ? "unavailable" : "unavailable");
    }
  }, [enabled, onSla, tenantId, ticket.id]);

  useEffect(() => {
    setAvailability(enabled ? "checking" : "unavailable");
    setTimeline([]);
    setShowReopen(false);
    setReason("");
    setNotice("");
    if (enabled) void load();
  }, [enabled, load]);

  async function requestReopen() {
    const cleaned = reason.trim();
    if (cleaned.length < 3 || cleaned.length > 3_000 || pending) {
      setNotice(
        tn(
          "Bitte begründe die Wiedereröffnung mit 3 bis 3'000 Zeichen.",
          "Bitte begründen Sie die Wiedereröffnung mit 3 bis 3'000 Zeichen.",
        ),
      );
      return;
    }
    setPending(true);
    setNotice("");
    try {
      const result = asRecord(
        asRecord(
          await invokeWorkbench("requester-portal", {
            type: "requestReopen",
            tenantId,
            ticketId: ticket.id,
            reason: cleaned,
          }),
        )?.data,
      );
      if (!asRecord(result?.reopenRequest) || result?.ticketChanged !== false) {
        throw new Error("invalid_reopen_response");
      }
      setShowReopen(false);
      setReason("");
      setNotice(
        tn(
          "Deine Wiedereröffnungsanfrage wurde übermittelt. Der Ticketstatus wurde nicht automatisch geändert.",
          "Ihre Wiedereröffnungsanfrage wurde übermittelt. Der Ticketstatus wurde nicht automatisch geändert.",
        ),
      );
    } catch (error) {
      if (isUnavailable(error)) setAvailability("unavailable");
      else
        setNotice(
          tn(
            "Die Wiedereröffnungsanfrage konnte nicht übermittelt werden. Bitte versuche es erneut.",
            "Die Wiedereröffnungsanfrage konnte nicht übermittelt werden. Bitte versuchen Sie es erneut.",
          ),
        );
    } finally {
      setPending(false);
    }
  }

  if (!enabled || availability === "unavailable") return null;

  return (
    <section
      className="ticket-workbench__requester"
      aria-labelledby="ticket-public-timeline-heading"
    >
      <div className="ticket-workbench__panel-heading">
        <div>
          <p className="eyebrow">ÖFFENTLICHER VERLAUF</p>
          <h3 id="ticket-public-timeline-heading">
            {tn("Dein Ticketverlauf", "Ihr Ticketverlauf")}
          </h3>
        </div>
        <button
          aria-label="Ticketverlauf aktualisieren"
          className="more-button"
          disabled={availability === "checking" || pending}
          onClick={() => void load()}
          type="button"
        >
          <RefreshCw aria-hidden="true" size={16} />
        </button>
      </div>
      {availability === "checking" ? (
        <p className="data-caption" role="status">
          Verlauf wird geladen …
        </p>
      ) : timeline.length === 0 ? (
        <p className="data-caption">
          Noch keine öffentlichen Einträge vorhanden.
        </p>
      ) : (
        <ol className="ticket-workbench__public-timeline">
          {timeline.map((item) => (
            <li key={item.id}>
              <time dateTime={item.occurredAt}>
                {formatDateTime(item.occurredAt)}
              </time>
              {item.type === "event" ? (
                <span>{eventLabel(item.eventType)}</span>
              ) : (
                <div>
                  <strong>{item.authorDisplayName ?? "nextDesk"}</strong>
                  <p>{item.body}</p>
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
      <TicketWatchers
        enabled={enabled}
        tenantId={tenantId}
        ticketId={ticket.id}
      />
      {(ticket.isClosed || ticket.isResolved) && (
        <div className="ticket-workbench__reopen">
          {!showReopen ? (
            <button
              className="secondary-button"
              disabled={pending}
              onClick={() => setShowReopen(true)}
              type="button"
            >
              <RotateCcw aria-hidden="true" size={16} /> Wiedereröffnung
              beantragen
            </button>
          ) : (
            <div className="ticket-workbench__confirmation">
              <label>
                Begründung für die Wiedereröffnung
                <textarea
                  disabled={pending}
                  maxLength={3000}
                  onChange={(event) => setReason(event.target.value)}
                  placeholder="Was ist noch offen?"
                  rows={3}
                  value={reason}
                />
              </label>
              <p>
                Der Antrag ändert den Ticketstatus nicht automatisch. Ein
                berechtigter Agent entscheidet darüber.
              </p>
              <div className="ticket-workbench__actions">
                <button
                  className="primary-button"
                  disabled={pending || reason.trim().length < 3}
                  onClick={() => void requestReopen()}
                  type="button"
                >
                  {pending ? (
                    <LoaderCircle
                      aria-hidden="true"
                      className="ticket-detail-spinner"
                      size={16}
                    />
                  ) : (
                    <Check aria-hidden="true" size={16} />
                  )}{" "}
                  Antrag bestätigen
                </button>
                <button
                  className="secondary-button"
                  disabled={pending}
                  onClick={() => setShowReopen(false)}
                  type="button"
                >
                  Abbrechen
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      {notice && (
        <p className="ticket-workbench__notice" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}

function ReopenRequests({
  tenantId,
  ticketId,
  enabled,
}: {
  tenantId: string;
  ticketId: string;
  enabled: boolean;
}) {
  const [availability, setAvailability] = useState<Availability>("checking");
  const [requests, setRequests] = useState<ReopenRequest[]>([]);
  const [decision, setDecision] = useState<{
    id: string;
    value: "accepted" | "declined";
  } | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    if (!enabled) return;
    try {
      const result = parseReopenRequests(
        await invokeWorkbench("agent-workbench", {
          type: "listReopenRequests",
          tenantId,
        }),
      );
      if (!result) throw new Error("invalid_reopen_requests");
      setRequests(result.filter((request) => request.ticketId === ticketId));
      setAvailability("available");
    } catch (error) {
      setRequests([]);
      setAvailability(isUnavailable(error) ? "unavailable" : "unavailable");
    }
  }, [enabled, tenantId, ticketId]);

  useEffect(() => {
    setAvailability(enabled ? "checking" : "unavailable");
    setRequests([]);
    setDecision(null);
    setNotice("");
    if (enabled) void load();
  }, [enabled, load]);

  async function saveDecision() {
    if (!decision || pending) return;
    setPending(true);
    setNotice("");
    try {
      const data = asRecord(
        asRecord(
          await invokeWorkbench("agent-workbench", {
            type: "decideReopenRequest",
            tenantId,
            reopenRequestId: decision.id,
            decision: decision.value,
          }),
        )?.data,
      );
      if (
        !asRecord(data?.reopenRequest) ||
        data?.ticketReopened !== false ||
        typeof data?.notice !== "string"
      ) {
        throw new Error("invalid_reopen_decision");
      }
      setDecision(null);
      setNotice(data.notice);
      await load();
    } catch (error) {
      if (isUnavailable(error)) setAvailability("unavailable");
      else
        setNotice(
          tn(
            "Die Entscheidung konnte nicht gespeichert werden. Bitte versuche es erneut.",
            "Die Entscheidung konnte nicht gespeichert werden. Bitte versuchen Sie es erneut.",
          ),
        );
    } finally {
      setPending(false);
    }
  }

  if (!enabled || availability === "unavailable") return null;
  const pendingRequests = requests.filter(
    (request) => request.status === "pending",
  );
  if (availability === "checking")
    return (
      <p className="data-caption" role="status">
        Wiedereröffnungsanfragen werden geladen …
      </p>
    );
  if (pendingRequests.length === 0 && !notice) return null;

  return (
    <section
      className="ticket-workbench__reopen-requests"
      aria-labelledby="ticket-reopen-requests-heading"
    >
      <div className="ticket-workbench__panel-heading">
        <div>
          <p className="eyebrow">ANFRAGEN</p>
          <h3 id="ticket-reopen-requests-heading">Wiedereröffnungsanfragen</h3>
        </div>
        <button
          aria-label="Wiedereröffnungsanfragen aktualisieren"
          className="more-button"
          disabled={pending}
          onClick={() => void load()}
          type="button"
        >
          <RefreshCw aria-hidden="true" size={16} />
        </button>
      </div>
      {pendingRequests.map((request) => (
        <article key={request.id}>
          <p>{request.reason}</p>
          <span>Beantragt am {formatDateTime(request.createdAt)}</span>
          {decision?.id === request.id ? (
            <div className="ticket-workbench__confirmation">
              <strong>
                {decision.value === "accepted"
                  ? "Annahme bestätigen?"
                  : "Ablehnung bestätigen?"}
              </strong>
              <p>Dieser Entscheid ändert den Ticketstatus nicht automatisch.</p>
              <div className="ticket-workbench__actions">
                <button
                  className="primary-button"
                  disabled={pending}
                  onClick={() => void saveDecision()}
                  type="button"
                >
                  {pending ? (
                    <LoaderCircle
                      aria-hidden="true"
                      className="ticket-detail-spinner"
                      size={16}
                    />
                  ) : (
                    <Check aria-hidden="true" size={16} />
                  )}{" "}
                  Entscheidung bestätigen
                </button>
                <button
                  className="secondary-button"
                  disabled={pending}
                  onClick={() => setDecision(null)}
                  type="button"
                >
                  Abbrechen
                </button>
              </div>
            </div>
          ) : (
            <div className="ticket-workbench__actions">
              <button
                className="secondary-button"
                disabled={pending}
                onClick={() =>
                  setDecision({ id: request.id, value: "accepted" })
                }
                type="button"
              >
                Annahme vorbereiten
              </button>
              <button
                className="secondary-button"
                disabled={pending}
                onClick={() =>
                  setDecision({ id: request.id, value: "declined" })
                }
                type="button"
              >
                Ablehnung vorbereiten
              </button>
            </div>
          )}
        </article>
      ))}
      {notice && (
        <p className="ticket-workbench__notice" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}

export function TicketWorkbench({
  tenantId,
  currentUserId: _currentUserId,
  ticket,
  isRequester,
  hasAgentAccess,
  canAssign,
  canUpdate,
  canUseInternalNotes: _canUseInternalNotes,
  people,
  categories,
  priorities,
  onApplyMacro,
  onPrefillAssignee,
}: TicketWorkbenchProps) {
  const [slaExpectation, setSlaExpectation] = useState<SlaExpectation | null>(
    null,
  );
  const updateSla = useCallback((expectation: SlaExpectation | null) => {
    setSlaExpectation(expectation);
  }, []);
  const availablePeople = useMemo(
    () => people.filter((person) => isUuid(person.id)),
    [people],
  );

  return (
    <section className="ticket-workbench" aria-label="Ticketwerkbank">
      <TicketContextHeader expectation={slaExpectation} ticket={ticket} />
      {hasAgentAccess && (
        <div className="ticket-workbench__section-intro">
          <p className="eyebrow">ARBEITSKONTEXT</p>
          <p>
            Zuerst den Ticketzusammenhang prüfen, danach zuweisen und die
            nächste Antwort vorbereiten.
          </p>
        </div>
      )}
      <div className="ticket-workbench__grid">
        {hasAgentAccess && (
          <ContextPanel
            enabled={hasAgentAccess}
            onSla={updateSla}
            tenantId={tenantId}
            ticketId={ticket.id}
          />
        )}
        {hasAgentAccess && (
          <section
            className="ticket-workbench__action-group"
            aria-labelledby="ticket-workbench-preparation-heading"
          >
            <div className="ticket-workbench__group-heading">
              <p className="eyebrow">VORBEREITUNG</p>
              <h3 id="ticket-workbench-preparation-heading">
                Zuweisung und Antwort vorbereiten
              </h3>
            </div>
            <div className="ticket-workbench__main">
              <AssigneePanel
                canAssign={canAssign}
                onPrefillAssignee={onPrefillAssignee}
                people={availablePeople}
                tenantId={tenantId}
                ticketId={ticket.id}
              />
              <MacroPanel
                categories={categories}
                onApplyMacro={onApplyMacro}
                priorities={priorities}
                tenantId={tenantId}
                ticket={ticket}
              />
              <KnowledgeDraftButton
                canUpdate={canUpdate}
                tenantId={tenantId}
                ticket={ticket}
              />
            </div>
          </section>
        )}
        <div className="ticket-workbench__requester-stack">
          <RequesterPortal
            enabled={isRequester}
            onSla={updateSla}
            tenantId={tenantId}
            ticket={ticket}
          />
          <ReopenRequests
            enabled={hasAgentAccess && canUpdate}
            tenantId={tenantId}
            ticketId={ticket.id}
          />
        </div>
      </div>
    </section>
  );
}
