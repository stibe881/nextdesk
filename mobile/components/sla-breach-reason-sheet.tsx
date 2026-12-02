import { Ionicons } from "@expo/vector-icons";
import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";

import { tn } from "@/lib/formality";
import { formatSlaDate } from "@/lib/ticket-sla-model";
import {
  SLA_BREACH_NOTE_MAX,
  SLA_BREACH_REASON_OPTIONS,
  listSlaBreachReasons,
  recordSlaBreachReason,
  type RecordedSlaBreach,
  validateSlaBreachReason,
  type SlaBreachReasonCode,
} from "@/lib/sla-breach-reasons";
import { makeThemedStyles, useAppColors } from "@/lib/themed-styles";

/**
 * Fragt beim Lösen oder Schliessen nach der Ursache einer SLA-Verletzung.
 * Nach dem Speichern ruft `onSaved` den Statuswechsel erneut auf.
 */
export function SlaBreachReasonSheet({
  visible,
  tenantId,
  ticketId,
  statusLabel,
  mode = "resolve",
  onCancel,
  onSaved,
}: {
  visible: boolean;
  tenantId: string;
  ticketId: string;
  statusLabel: string;
  /**
   * «resolve»: Pflicht vor dem Lösen/Schliessen. «response»: direkt nach der
   * verspäteten ersten Antwort bzw. Übernahme, nur die Erstreaktion, mit
   * «Später».
   */
  mode?: "resolve" | "response";
  onCancel: () => void;
  onSaved: () => void;
}) {
  const colors = useAppColors();
  const styles = useStyles();
  const [code, setCode] = useState<SlaBreachReasonCode | "">("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [breaches, setBreaches] = useState<RecordedSlaBreach[] | null>(null);

  useEffect(() => {
    if (!visible) return;
    setCode("");
    setNote("");
    setError("");
    setBreaches(null);
    let cancelled = false;
    void listSlaBreachReasons(tenantId, ticketId).then((result) => {
      if (cancelled) return;
      const open = result.breaches.filter(
        (breach) =>
          !breach.reasonLabel &&
          (mode === "resolve" || breach.kind === "response"),
      );
      // Nach der ersten Antwort: nichts offen (oder keine Berechtigung) →
      // gar nicht erst nachfragen.
      if (mode === "response" && (!result.canRecord || open.length === 0)) {
        onCancel();
        return;
      }
      setBreaches(open);
    });
    return () => {
      cancelled = true;
    };
    // onCancel stammt aus dem Bildschirm und ändert sich bei jedem Rendern.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, tenantId, ticketId, mode]);

  async function save() {
    const message = validateSlaBreachReason(code, note);
    if (message || !code) {
      setError(message ?? "");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await recordSlaBreachReason({
        tenantId,
        ticketId,
        reasonCode: code,
        note,
        ...(mode === "response" ? { kinds: ["response" as const] } : {}),
      });
      onSaved();
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : "Die Ursache konnte nicht gespeichert werden.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      animationType="fade"
      onRequestClose={onCancel}
      transparent
      visible={visible}
    >
      <View style={styles.root}>
        <Pressable
          accessibilityLabel="Abbrechen"
          accessibilityRole="button"
          onPress={busy ? undefined : onCancel}
          style={styles.backdrop}
        />
        <ScrollView
          accessibilityViewIsModal
          bounces={false}
          contentContainerStyle={styles.card}
          keyboardShouldPersistTaps="handled"
          style={styles.scroll}
        >
          <View style={styles.icon}>
            <Ionicons color={colors.warning} name="alarm-outline" size={22} />
          </View>
          <Text style={styles.title}>
            {mode === "response"
              ? "Die Erstreaktion war verspätet"
              : "Ursache der SLA-Verletzung"}
          </Text>
          {breaches && breaches.length > 0 ? (
            breaches.map((breach) => (
              <View key={breach.kind} style={styles.breach}>
                <Text style={styles.breachTitle}>
                  {breach.kind === "response" ? "Erstreaktion" : "Lösungsziel"}{" "}
                  verletzt
                  {breach.dueAt
                    ? ` · fällig ${formatSlaDate(Date.parse(breach.dueAt))}`
                    : ""}
                </Text>
                {breach.facts.map((fact) => (
                  <View key={fact} style={styles.fact}>
                    <Text style={styles.factBullet}>•</Text>
                    <Text style={styles.factText}>{fact}</Text>
                  </View>
                ))}
              </View>
            ))
          ) : breaches === null ? (
            <ActivityIndicator color={colors.primary} />
          ) : null}
          <Text style={styles.text}>
            {mode === "response"
              ? tn(
                  "Was war der Hauptgrund? Die Antwort ist bereits gesendet. Die Angabe fliesst in die Teamauswertung ein; mit «Später» wird spätestens beim Lösen danach gefragt.",
                  "Was war der Hauptgrund? Die Antwort ist bereits gesendet. Die Angabe fliesst in die Teamauswertung ein; mit «Später» wird spätestens beim Lösen danach gefragt.",
                )
              : tn(
                  `Wähle den Hauptgrund, dann wird das Ticket auf «${statusLabel}» gesetzt. Die Angabe fliesst in die Teamauswertung ein.`,
                  `Wählen Sie den Hauptgrund, dann wird das Ticket auf «${statusLabel}» gesetzt. Die Angabe fliesst in die Teamauswertung ein.`,
                )}
          </Text>
          <View accessibilityRole="radiogroup" style={styles.options}>
            {SLA_BREACH_REASON_OPTIONS.map((option) => {
              const selected = code === option.code;
              return (
                <Pressable
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected, disabled: busy }}
                  disabled={busy}
                  key={option.code}
                  onPress={() => setCode(option.code)}
                  style={[styles.option, selected && styles.optionSelected]}
                >
                  <Text
                    style={[
                      styles.optionText,
                      selected && styles.optionTextSelected,
                    ]}
                  >
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text style={styles.label}>
            {code === "other"
              ? "Beschreibung (erforderlich)"
              : "Notiz (optional)"}
          </Text>
          <TextInput
            editable={!busy}
            maxLength={SLA_BREACH_NOTE_MAX}
            onChangeText={setNote}
            placeholder="z. B. «Lieferant meldete sich erst nach 3 Tagen»"
            placeholderTextColor={colors.muted}
            style={styles.input}
            value={note}
          />
          {error ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {error}
            </Text>
          ) : null}
          <Pressable
            accessibilityRole="button"
            disabled={busy || !code}
            onPress={() => void save()}
            style={[styles.primary, (busy || !code) && styles.disabled]}
          >
            <Text style={styles.primaryText}>
              {busy
                ? "Wird gespeichert …"
                : mode === "response"
                  ? "Ursache speichern"
                  : `Speichern und «${statusLabel}»`}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={onCancel}
            style={styles.cancel}
          >
            <Text style={styles.cancelText}>
              {mode === "response" ? "Später" : "Abbrechen"}
            </Text>
          </Pressable>
        </ScrollView>
      </View>
    </Modal>
  );
}

const useStyles = makeThemedStyles((c) => ({
  root: {
    alignItems: "center",
    backgroundColor: c.overlay,
    flex: 1,
    justifyContent: "center",
    padding: 24,
  },
  backdrop: { bottom: 0, left: 0, position: "absolute", right: 0, top: 0 },
  card: {
    alignItems: "stretch",
    backgroundColor: c.surface,
    borderRadius: 24,
    gap: 12,
    padding: 22,
  },
  icon: {
    alignItems: "center",
    backgroundColor: c.warningSoft,
    borderRadius: 17,
    height: 44,
    justifyContent: "center",
    width: 44,
  },
  scroll: { flexGrow: 0, maxHeight: "90%", maxWidth: 440, width: "100%" },
  title: { color: c.foreground, fontSize: 21, fontWeight: "900" },
  breach: {
    backgroundColor: c.errorSoft,
    borderRadius: 14,
    gap: 4,
    padding: 12,
  },
  breachTitle: { color: c.error, fontSize: 14, fontWeight: "900" },
  fact: { flexDirection: "row", gap: 6 },
  factBullet: { color: c.foreground, fontSize: 13, lineHeight: 19 },
  factText: { color: c.foreground, flex: 1, fontSize: 13, lineHeight: 19 },
  text: { color: c.muted, fontSize: 14, lineHeight: 21 },
  options: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  option: {
    borderColor: c.border,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  optionSelected: {
    backgroundColor: c.primarySoft,
    borderColor: c.primarySoftBorder,
  },
  optionText: { color: c.foreground, fontSize: 13, fontWeight: "700" },
  optionTextSelected: { color: c.primaryText },
  label: { color: c.foreground, fontSize: 13, fontWeight: "800" },
  input: {
    borderColor: c.border,
    borderRadius: 12,
    borderWidth: 1,
    color: c.foreground,
    fontSize: 15,
    minHeight: 46,
    paddingHorizontal: 12,
  },
  error: { color: c.error, fontSize: 13, fontWeight: "700" },
  primary: {
    alignItems: "center",
    backgroundColor: c.primary,
    borderRadius: 14,
    justifyContent: "center",
    marginTop: 4,
    minHeight: 50,
    paddingHorizontal: 16,
  },
  primaryText: { color: c.onPrimary, fontSize: 14, fontWeight: "900" },
  disabled: { opacity: 0.5 },
  cancel: { alignItems: "center", justifyContent: "center", minHeight: 40 },
  cancelText: { color: c.primaryText, fontSize: 13, fontWeight: "800" },
}));
