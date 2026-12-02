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
}): Promise<void> {
  await invokeNextDesk<unknown>("sla-breach-reasons", {
    type: "record",
    tenantId: input.tenantId,
    ticketId: input.ticketId,
    reasonCode: input.reasonCode,
    note: input.note.trim() || null,
  });
}
