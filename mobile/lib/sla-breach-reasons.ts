import { tn } from "@/lib/formality";
import { invokeNextDesk } from "@/lib/nextdesk-client";

/** Ursachen einer SLA-Verletzung (gleich wie im Web). */
export const SLA_BREACH_REASON_OPTIONS = [
  { code: "third_party", label: "Drittanbieter" },
  { code: "wrong_routing", label: "Falsches Team / Weiterleitung" },
  {
    code: "missing_requester_info",
    label: "Fehlende Infos von meldender Person",
  },
  { code: "capacity", label: "Kapazität / Überlastung" },
  { code: "complexity", label: "Komplexität" },
  { code: "other", label: "Sonstiges" },
] as const;

export type SlaBreachReasonCode =
  (typeof SLA_BREACH_REASON_OPTIONS)[number]["code"];

export const SLA_BREACH_NOTE_MAX = 500;

/** Fehlercode des Servers, wenn vor dem Lösen eine Ursache fehlt. */
export const SLA_BREACH_REASON_REQUIRED = "sla_breach_reason_required";

/** Prüft die Eingabe; gibt eine Fehlermeldung oder null zurück. */
export function validateSlaBreachReason(
  code: SlaBreachReasonCode | "",
  note: string,
): string | null {
  if (!code)
    return tn("Bitte wähle eine Ursache.", "Bitte wählen Sie eine Ursache.");
  const trimmed = note.trim();
  if (code === "other" && !trimmed)
    return tn(
      "Bitte beschreibe die Ursache kurz.",
      "Bitte beschreiben Sie die Ursache kurz.",
    );
  if ([...trimmed].length > SLA_BREACH_NOTE_MAX)
    return `Die Notiz darf höchstens ${SLA_BREACH_NOTE_MAX} Zeichen lang sein.`;
  return null;
}

/** Speichert die Ursache für alle offenen SLA-Verletzungen des Tickets. */
export async function recordSlaBreachReason(input: {
  tenantId: string;
  ticketId: string;
  reasonCode: SlaBreachReasonCode;
  note: string;
  /** Nur diese Ziele (sonst alle offenen Verletzungen). */
  kinds?: ("response" | "resolution")[];
}): Promise<void> {
  await invokeNextDesk<unknown>("sla-breach-reasons", {
    type: "record",
    tenantId: input.tenantId,
    ticketId: input.ticketId,
    reasonCode: input.reasonCode,
    note: input.note.trim() || null,
    ...(input.kinds?.length ? { kinds: input.kinds } : {}),
  });
}

export type RecordedSlaBreach = {
  kind: "response" | "resolution";
  /** Frist des verletzten Ziels. */
  dueAt: string | null;
  /** Erklärung aus dem Ticketverlauf (Zuweisung, Teamwechsel, Antwort). */
  facts: string[];
  reasonLabel: string | null;
  note: string | null;
};

/** Verletzungen mit erfasster Ursache; bei Fehlern eine leere Liste. */
export async function listSlaBreachReasons(
  tenantId: string,
  ticketId: string,
): Promise<{ breaches: RecordedSlaBreach[]; canRecord: boolean }> {
  try {
    const body = await invokeNextDesk<unknown>("sla-breach-reasons", {
      type: "list",
      tenantId,
      ticketId,
    });
    const data =
      typeof body === "object" && body !== null && "data" in body
        ? (body as { data?: unknown }).data
        : null;
    if (typeof data !== "object" || data === null) {
      return { breaches: [], canRecord: false };
    }
    const record = data as { breaches?: unknown; canRecord?: unknown };
    const breaches = Array.isArray(record.breaches)
      ? record.breaches.flatMap((entry): RecordedSlaBreach[] => {
          if (typeof entry !== "object" || entry === null) return [];
          const row = entry as {
            kind?: unknown;
            reason?: unknown;
            dueAt?: unknown;
            facts?: unknown;
          };
          if (row.kind !== "response" && row.kind !== "resolution") return [];
          const reason =
            typeof row.reason === "object" && row.reason !== null
              ? (row.reason as { label?: unknown; note?: unknown })
              : null;
          return [
            {
              kind: row.kind,
              dueAt: typeof row.dueAt === "string" ? row.dueAt : null,
              facts: Array.isArray(row.facts)
                ? row.facts.filter(
                    (fact): fact is string => typeof fact === "string",
                  )
                : [],
              reasonLabel:
                typeof reason?.label === "string" ? reason.label : null,
              note: typeof reason?.note === "string" ? reason.note : null,
            },
          ];
        })
      : [];
    return { breaches, canRecord: record.canRecord === true };
  } catch {
    return { breaches: [], canRecord: false };
  }
}
