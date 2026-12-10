import { Ionicons } from "@expo/vector-icons";
import { StyleSheet, Text, View } from "react-native";

import type { MobileTicket } from "@/lib/nextdesk-tickets";
import { slaDueLabel, slaPausedLabel } from "@/lib/sla-pause";
import { formatTicketCreatedAt } from "@/lib/ticket-created-at";
import { useAppColors } from "@/lib/themed-styles";

type StatusTone = "error" | "info" | "primary" | "success" | "warning";

/**
 * Einheitliche Statussprache für Liste, Startseite und Kennzahlen:
 * gelöst = grün, neu = blau, wartend = gelb, in Bearbeitung = Markenfarbe.
 */
export function ticketStatusTone(
  ticket: Pick<MobileTicket, "resolved" | "status">,
): StatusTone {
  if (ticket.resolved) return "success";
  if (ticket.status === "Neu") return "info";
  if (ticket.status.startsWith("Wartend")) return "warning";
  return "primary";
}

const ICONS: Record<StatusTone, keyof typeof Ionicons.glyphMap> = {
  error: "alert-circle-outline",
  info: "sparkles-outline",
  primary: "time-outline",
  success: "checkmark-circle-outline",
  warning: "pause-circle-outline",
};

function useTonePalette(tone: StatusTone) {
  const colors = useAppColors();
  switch (tone) {
    case "success":
      return { bg: colors.successSoft, fg: colors.success };
    case "info":
      return { bg: colors.infoSoft, fg: colors.info };
    case "warning":
      return { bg: colors.warningSoft, fg: colors.warning };
    case "error":
      return { bg: colors.errorSoft, fg: colors.error };
    default:
      return { bg: colors.primarySoft, fg: colors.primaryText };
  }
}

export function TicketStatusBadge({
  ticket,
}: {
  ticket: Pick<MobileTicket, "resolved" | "status">;
}) {
  const tone = ticketStatusTone(ticket);
  const palette = useTonePalette(tone);
  return (
    <View
      accessibilityLabel={`Status: ${ticket.status}`}
      style={[styles.badge, { backgroundColor: palette.bg }]}
    >
      <Ionicons color={palette.fg} name={ICONS[tone]} size={13} />
      <Text style={[styles.text, { color: palette.fg }]}>{ticket.status}</Text>
    </View>
  );
}

/** Zeigt nur dringende oder hohe Prioritäten hervorgehoben; sonst schlichter Text. */
export function TicketPriorityText({
  priority,
}: {
  priority: MobileTicket["priority"];
}) {
  const colors = useAppColors();
  const urgent = priority === "Dringend";
  const high = priority === "Hoch";
  return (
    <View style={styles.priority}>
      {urgent || high ? (
        <Ionicons
          color={urgent ? colors.error : colors.warning}
          name={urgent ? "flame" : "arrow-up"}
          size={12}
        />
      ) : null}
      <Text
        style={[
          styles.priorityText,
          {
            color: urgent ? colors.error : high ? colors.warning : colors.muted,
            fontWeight: urgent || high ? "800" : "500",
          },
        ]}
      >
        {priority}
      </Text>
    </View>
  );
}

/** When the ticket was created (ticket cards); nothing when unknown. */
export function TicketCreatedText({
  createdAt,
}: {
  createdAt: MobileTicket["createdAt"];
}) {
  const colors = useAppColors();
  const label = formatTicketCreatedAt(createdAt);
  if (!label) return null;
  return (
    <View accessibilityLabel={label} style={styles.priority}>
      <Ionicons color={colors.muted} name="time-outline" size={12} />
      <Text style={[styles.createdText, { color: colors.muted }]}>{label}</Text>
    </View>
  );
}

/** «SLA pausiert seit …» while a waiting status stops the SLA. */
export function TicketSlaPauseText({
  pausedAt,
}: {
  pausedAt: MobileTicket["slaPausedAt"];
}) {
  const colors = useAppColors();
  const label = slaPausedLabel(pausedAt);
  if (!label) return null;
  return (
    <View accessibilityLabel={label} style={styles.priority}>
      <Ionicons color={colors.warning} name="pause-outline" size={12} />
      <Text style={[styles.createdText, { color: colors.warning }]}>
        {label}
      </Text>
    </View>
  );
}

/** SLA on ticket cards like the web: pause, «SLA in 3 h» or «SLA überfällig». */
export function TicketSlaText({
  ticket,
}: {
  ticket: Pick<MobileTicket, "resolved" | "resolutionDueAt" | "slaPausedAt">;
}) {
  const colors = useAppColors();
  const sla = slaDueLabel(ticket);
  if (!sla) return null;
  const paused = Boolean(ticket.slaPausedAt);
  const color = paused
    ? colors.warning
    : sla.risk === "kritisch"
      ? colors.error
      : sla.risk === "warnung"
        ? colors.warning
        : colors.muted;
  return (
    <View accessibilityLabel={sla.label} style={styles.priority}>
      <Ionicons
        color={color}
        name={paused ? "pause-outline" : "hourglass-outline"}
        size={12}
      />
      <Text
        style={[
          styles.createdText,
          { color, fontWeight: sla.risk === "ok" ? undefined : "700" },
        ]}
      >
        {sla.label}
      </Text>
    </View>
  );
}

/** Status «Terminiert»: the planned date. */
export function TicketScheduledText({
  scheduledFor,
}: {
  scheduledFor: string | null | undefined;
}) {
  const colors = useAppColors();
  if (!scheduledFor) return null;
  const date = new Date(scheduledFor);
  if (!Number.isFinite(date.getTime())) return null;
  const label = `Termin: ${new Intl.DateTimeFormat("de-CH", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date)}`;
  return (
    <View accessibilityLabel={label} style={styles.priority}>
      <Ionicons color={colors.primaryText} name="calendar-outline" size={12} />
      <Text style={[styles.createdText, { color: colors.primaryText }]}>
        {label}
      </Text>
    </View>
  );
}

/** Requesting person on ticket cards (agents); nothing for own tickets. */
export function TicketRequesterText({
  name,
}: {
  name: MobileTicket["requesterName"];
}) {
  const colors = useAppColors();
  if (!name) return null;
  return (
    <View
      accessibilityLabel={`Anfragende Person: ${name}`}
      style={styles.priority}
    >
      <Ionicons color={colors.muted} name="person-outline" size={12} />
      <Text
        numberOfLines={1}
        style={[styles.requesterText, { color: colors.text }]}
      >
        {name}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    alignItems: "center",
    alignSelf: "flex-end",
    borderRadius: 999,
    flexDirection: "row",
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  priority: { alignItems: "center", flexDirection: "row", gap: 3 },
  priorityText: { fontSize: 11 },
  createdText: { fontSize: 11 },
  requesterText: { flexShrink: 1, fontSize: 12, fontWeight: "600" },
  text: { fontSize: 11, fontWeight: "800" },
});
