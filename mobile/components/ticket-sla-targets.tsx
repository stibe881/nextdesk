import { Ionicons } from "@expo/vector-icons";
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";

import {
  listSlaBreachReasons,
  type RecordedSlaBreach,
} from "@/lib/sla-breach-reasons";
import {
  ticketSlaTargets,
  type SlaTargetState,
  type TicketSlaInput,
} from "@/lib/ticket-sla-model";
import { makeThemedStyles, useAppColors } from "@/lib/themed-styles";

/**
 * SLA-Ziele in den Ticketdetails: Erstreaktion und Lösungsziel mit Frist,
 * Stand und – bei einer Verletzung – der erfassten Ursache.
 */
export function TicketSlaTargets({
  tenantId,
  ticketId,
  sla,
  refreshKey,
}: {
  tenantId: string;
  ticketId: string;
  sla: TicketSlaInput;
  /** Ändert sich nach dem Speichern, damit die Ursachen neu geladen werden. */
  refreshKey?: string | number;
}) {
  const colors = useAppColors();
  const styles = useStyles();
  const targets = useMemo(() => ticketSlaTargets(sla), [sla]);
  const hasBreach = targets.some((target) => target.state === "breached");
  const [reasons, setReasons] = useState<{
    breaches: RecordedSlaBreach[];
    canRecord: boolean;
  } | null>(null);

  useEffect(() => {
    if (!hasBreach) {
      setReasons(null);
      return;
    }
    let cancelled = false;
    void listSlaBreachReasons(tenantId, ticketId).then((result) => {
      if (!cancelled) setReasons(result);
    });
    return () => {
      cancelled = true;
    };
  }, [hasBreach, tenantId, ticketId, refreshKey]);

  if (targets.length === 0) return null;

  const tone: Record<SlaTargetState, { color: string; background: string }> = {
    met: { color: colors.success, background: colors.successSoft },
    breached: { color: colors.error, background: colors.errorSoft },
    overdue: { color: colors.error, background: colors.errorSoft },
    open: { color: colors.primaryText, background: colors.primarySoft },
    paused: { color: colors.warning, background: colors.warningSoft },
  };

  return (
    <View style={styles.root}>
      <Text style={styles.heading}>SLA-ZIELE</Text>
      {targets.map((target) => {
        const recorded = reasons?.breaches.find(
          (breach) => breach.kind === target.kind,
        );
        return (
          <View
            accessibilityLabel={`${target.label}: ${target.stateLabel}. ${target.detail}`}
            key={target.kind}
            style={styles.row}
          >
            <View style={styles.head}>
              <Text style={styles.label}>{target.label}</Text>
              <View
                style={[
                  styles.badge,
                  { backgroundColor: tone[target.state].background },
                ]}
              >
                <Text
                  style={[
                    styles.badgeText,
                    { color: tone[target.state].color },
                  ]}
                >
                  {target.stateLabel}
                </Text>
              </View>
            </View>
            <Text style={styles.detail}>{target.detail}</Text>
            {target.state === "breached"
              ? recorded?.facts.map((fact) => (
                  <Text key={fact} style={styles.detail}>
                    • {fact}
                  </Text>
                ))
              : null}
            {target.state === "breached" && recorded?.reasonLabel ? (
              <Text style={styles.reason}>
                Ursache: {recorded.reasonLabel}
                {recorded.note ? ` – ${recorded.note}` : ""}
              </Text>
            ) : null}
            {target.state === "breached" &&
            reasons?.canRecord &&
            !recorded?.reasonLabel ? (
              <View style={styles.missing}>
                <Ionicons
                  color={colors.error}
                  name="alert-circle-outline"
                  size={14}
                />
                <Text style={[styles.reason, { color: colors.error }]}>
                  Ursache noch nicht erfasst – wird beim Lösen abgefragt.
                </Text>
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

const useStyles = makeThemedStyles((c) => ({
  root: { gap: 10, paddingVertical: 12 },
  heading: {
    color: c.muted,
    fontSize: 12,
    fontWeight: "800",
    letterSpacing: 1.2,
  },
  row: { gap: 3 },
  head: {
    alignItems: "center",
    flexDirection: "row",
    gap: 8,
    justifyContent: "space-between",
  },
  label: { color: c.foreground, fontSize: 16, fontWeight: "800" },
  badge: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 3 },
  badgeText: { fontSize: 12, fontWeight: "800" },
  detail: { color: c.muted, fontSize: 13, lineHeight: 18 },
  reason: { color: c.foreground, fontSize: 13, lineHeight: 18 },
  missing: { alignItems: "center", flexDirection: "row", gap: 5 },
}));
