// Text of e-mail notifications (same events as push notifications).
// Pure: no database or network access, see notification-email.test.ts.

import { type Formality, tone } from "./formality.ts";

type Payload = Record<string, unknown>;

export type NotificationEmailInput = {
  kind: string;
  payload: Payload;
  ticketNumber: string | null;
  ticketSubject: string | null;
  /** Form of address of the tenant; «du» when omitted. */
  formality?: Formality;
};

export type NotificationEmailText = {
  /** Mail subject (without portal name). */
  subject: string;
  /** Plain text body, one or more paragraphs. */
  body: string;
  /** Headline of the event (e.g. «Ticket zugewiesen»). */
  title: string;
  /** The message without the hint why the mail was sent. */
  message: string;
  /** Why the person receives this mail. */
  hint: string;
};

function text(value: unknown, max = 120): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!cleaned) return null;
  const characters = Array.from(cleaned);
  return characters.length <= max
    ? cleaned
    : `${characters.slice(0, max - 1).join("")}…`;
}

function day(value: unknown): string | null {
  const match =
    typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})/.exec(value) : null;
  return match ? `${match[3]}.${match[2]}.${match[1]}` : null;
}

function shopEvents(formality: Formality): Record<string, [string, string]> {
  return {
    approval_requested: [
      "Freigabe für Bestellung",
      tone(
        formality,
        "Eine Bestellung wartet auf deine Freigabe.",
        "Eine Bestellung wartet auf Ihre Freigabe.",
      ),
    ],
    placed_for_you: [
      tone(formality, "Bestellung für dich erfasst", "Bestellung für Sie erfasst"),
      tone(
        formality,
        "Der Support hat eine Bestellung für dich erfasst.",
        "Der Support hat eine Bestellung für Sie erfasst.",
      ),
    ],
    submitted: ["Neue Bestellung", "Eine Bestellung ist eingegangen."],
    approved: [
      "Bestellung freigegeben",
      tone(
        formality,
        "Deine Bestellung wurde freigegeben.",
        "Ihre Bestellung wurde freigegeben.",
      ),
    ],
    in_progress: [
      "Bestellung in Bearbeitung",
      tone(
        formality,
        "Deine Bestellung wird vorbereitet.",
        "Ihre Bestellung wird vorbereitet.",
      ),
    ],
    ready: [
      "Bereit zur Abholung",
      tone(
        formality,
        "Deine Bestellung liegt für dich bereit.",
        "Ihre Bestellung liegt für Sie bereit.",
      ),
    ],
    issued: [
      "Bestellung ausgegeben",
      tone(
        formality,
        "Deine Bestellung wurde ausgegeben.",
        "Ihre Bestellung wurde ausgegeben.",
      ),
    ],
    returned: ["Rückgabe bestätigt", "Die Ausleihe wurde zurückgenommen."],
    loan_due: [
      "Ausleihe endet bald",
      tone(
        formality,
        "Deine Ausleihe endet in zwei Tagen. Bitte gib das Gerät rechtzeitig zurück.",
        "Ihre Ausleihe endet in zwei Tagen. Bitte geben Sie das Gerät rechtzeitig zurück.",
      ),
    ],
    loan_overdue: [
      "Ausleihe überfällig",
      tone(
        formality,
        "Deine Ausleihe ist überfällig. Bitte gib das Gerät zurück.",
        "Ihre Ausleihe ist überfällig. Bitte geben Sie das Gerät zurück.",
      ),
    ],
    approval_reminder: [
      "Freigabe ausstehend",
      tone(
        formality,
        "Eine Bestellung wartet noch auf deine Freigabe.",
        "Eine Bestellung wartet noch auf Ihre Freigabe.",
      ),
    ],
    rejected: [
      "Bestellung abgelehnt",
      tone(
        formality,
        "Deine Bestellung wurde abgelehnt.",
        "Ihre Bestellung wurde abgelehnt.",
      ),
    ],
    cancelled: ["Bestellung storniert", "Die Bestellung wurde storniert."],
  };
}

const INFRASTRUCTURE_REASONS: Record<string, string> = {
  warranty: "Die Garantie",
  support: "Der Herstellersupport",
  end_of_life: "Das End of Life",
  maintenance: "Die Wartung",
  replacement: "Der geplante Ersatz",
};

function ticketEvents(
  formality: Formality,
): Record<string, [string, string]> {
  return {
    "ticket.assigned": [
      "Ticket zugewiesen",
      tone(
        formality,
        "Dir wurde ein Ticket zugewiesen.",
        "Ihnen wurde ein Ticket zugewiesen.",
      ),
    ],
    "ticket.requester_reply": [
      "Neue Nachricht",
      "Die anfragende Person hat auf ein Ticket geantwortet.",
    ],
    "ticket.support_reply": [
      "Antwort vom Support",
      tone(
        formality,
        "Der Support hat auf dein Ticket geantwortet.",
        "Der Support hat auf Ihr Ticket geantwortet.",
      ),
    ],
    "ticket.requester_reminder": [
      tone(
        formality,
        "Wir warten auf deine Antwort",
        "Wir warten auf Ihre Antwort",
      ),
      tone(
        formality,
        "Der Support braucht noch eine Rückmeldung von dir.",
        "Der Support braucht noch eine Rückmeldung von Ihnen.",
      ),
    ],
    "ticket.mention": [
      tone(formality, "Du wurdest erwähnt", "Sie wurden erwähnt"),
      tone(
        formality,
        "Du wurdest in einem Ticket erwähnt. Bitte wirf einen Blick darauf.",
        "Sie wurden in einem Ticket erwähnt. Bitte werfen Sie einen Blick darauf.",
      ),
    ],
    "ticket.note_reply": [
      tone(formality, "Antwort auf deine Notiz", "Antwort auf Ihre Notiz"),
      tone(
        formality,
        "Jemand hat auf deine interne Notiz in einem Ticket geantwortet. Die Antwort findest du in nextDesk.",
        "Jemand hat auf Ihre interne Notiz in einem Ticket geantwortet. Die Antwort finden Sie in nextDesk.",
      ),
    ],
    "ticket.supervisor_request": [
      tone(formality, "Anfrage an dich", "Anfrage an Sie"),
      tone(
        formality,
        "Zu einem Ticket wird deine Einschätzung benötigt.",
        "Zu einem Ticket wird Ihre Einschätzung benötigt.",
      ),
    ],
    "ticket.supervisor_answer": [
      tone(
        formality,
        "Antwort auf deine Anfrage",
        "Antwort auf Ihre Anfrage",
      ),
      tone(
        formality,
        "Deine Rückfrage zu einem Ticket wurde beantwortet.",
        "Ihre Rückfrage zu einem Ticket wurde beantwortet.",
      ),
    ],
    "ticket.resolved": [
      "Ticket gelöst",
      "Ein Ticket wurde als gelöst markiert.",
    ],
    "ticket.kudos": [
      "Lob von Kund:innen",
      tone(
        formality,
        "Ein Ticket wurde sehr gut bewertet. Danke für deinen Einsatz!",
        "Ein Ticket wurde sehr gut bewertet. Danke für Ihren Einsatz!",
      ),
    ],
    "ticket.quality_review": [
      "Qualitätsprüfung",
      tone(
        formality,
        "Deine Teamleitung hat ein Ticket von dir bewertet. Die Rückmeldung findest du in nextDesk unter Mitteilungen.",
        "Ihre Teamleitung hat ein Ticket von Ihnen bewertet. Die Rückmeldung finden Sie in nextDesk unter Mitteilungen.",
      ),
    ],
    "ticket.approval.requested": [
      "Freigabe benötigt",
      tone(
        formality,
        "Eine Freigabe wartet auf deine Entscheidung.",
        "Eine Freigabe wartet auf Ihre Entscheidung.",
      ),
    ],
    "ticket.follow_up_due": [
      "Erinnerung fällig",
      "Eine Erinnerung ist fällig.",
    ],
    "ticket.rule_reminder": [
      "Erinnerung",
      tone(
        formality,
        "Ein Ticket braucht deine Aufmerksamkeit.",
        "Ein Ticket braucht Ihre Aufmerksamkeit.",
      ),
    ],
    "ticket.vendor_reminder": [
      "Drittanbieter nachfassen",
      "Der Drittanbieter hat sich zu einem Ticket noch nicht gemeldet.",
    ],
    "ticket.children_done": [
      "Teil-Tickets erledigt",
      "Alle Teil-Tickets sind erledigt.",
    ],
    "ticket.escalation_opened": [
      "Ticket eskaliert",
      "Ein Ticket wurde eskaliert.",
    ],
    "ticket.security_report": [
      "Phishing-Meldung",
      "Eine verdächtige E-Mail wurde gemeldet.",
    ],
    "contract.deadline": [
      "Vertragsfrist",
      tone(
        formality,
        "Eine Vertragsfrist erfordert deine Aufmerksamkeit.",
        "Eine Vertragsfrist erfordert Ihre Aufmerksamkeit.",
      ),
    ],
    "inventory.low_stock": [
      "Lagerunterbestand",
      "Ein Artikel hat den Mindestbestand erreicht.",
    ],
    "inventory.reorder": [
      "Nachbestellen",
      "Ein Artikel hat den Mindestbestand erreicht. Bitte nachbestellen.",
    ],
    "inventory.count_due": ["Inventur fällig", "Eine Inventur ist fällig."],
    "security.case_overdue": [
      "Phishing-/Junk-Fall überfällig",
      "Die Frist für das Urteil zu einem Phishing-/Junk-Fall ist abgelaufen. Bitte unter «Phishing / Junk» entscheiden.",
    ],
    "security.case_clicked": [
      "Melder hat geklickt",
      "Eine meldende Person hat angegeben, in der gemeldeten E-Mail einen Link oder Anhang geöffnet oder Daten eingegeben zu haben. Bitte Passwort zurücksetzen und Anmeldungen prüfen.",
    ],
    "security.campaign": [
      "Phishing-Kampagne",
      "Mehrere Personen haben dieselbe verdächtige E-Mail gemeldet.",
    ],
  };
}

const IPAM_TITLES: Record<string, string> = {
  "ipam.finding": "IP-Adressverwaltung",
  "monitoring.ipam_finding": "IP-Adressverwaltung",
  "ipam.agent_offline": "Netzwerkagent offline",
  "ipam.reservation_expiring": "Reservierung läuft ab",
};

export function notificationEmailText(
  input: NotificationEmailInput,
): NotificationEmailText {
  const { kind, payload } = input;
  const formality = input.formality ?? "du";
  const ticket = input.ticketNumber
    ? `${input.ticketNumber}${input.ticketSubject ? ` · ${text(input.ticketSubject)}` : ""}`
    : null;
  let title: string;
  let lines: string[];

  if (kind.startsWith("shop.order.team_")) {
    const team = text(payload.teamName, 120) ?? tone(formality, "Dein Team", "Ihr Team");
    const until = day(payload.endDate);
    const daysLeft = Number(payload.daysLeft);
    if (kind === "shop.order.team_ready") {
      title = `Team bereit: ${team}`;
      lines = [`Das Team «${team}» wurde in Microsoft Teams angelegt.`];
      if (Number(payload.warnings) > 0) {
        lines.push(
          "Einzelne Kanäle, Tabs oder Gäste konnten nicht ergänzt werden. Bitte in Teams prüfen oder den Support informieren.",
        );
      }
    } else if (kind === "shop.order.team_failed") {
      title = `Team konnte nicht angelegt werden: ${team}`;
      lines = [
        text(payload.reason, 300) ??
          "Beim Anlegen des Teams ist ein Fehler aufgetreten.",
      ];
    } else if (kind === "shop.order.team_expiring") {
      const when =
        daysLeft === 1
          ? "morgen"
          : Number.isInteger(daysLeft) && daysLeft > 1
            ? `in ${daysLeft} Tagen`
            : "bald";
      title = `Team läuft ${when} ab: ${team}`;
      lines = [
        `Das Team «${team}» endet ${when}${until ? ` (${until})` : ""}.`,
        tone(
          formality,
          "Möchtest du es weiterführen? Verlängere die Laufzeit um 1, 3, 6 oder 12 Monate unter «Teams». Ohne Verlängerung wird das Team nach Ablauf archiviert.",
          "Möchten Sie es weiterführen? Verlängern Sie die Laufzeit um 1, 3, 6 oder 12 Monate unter «Teams». Ohne Verlängerung wird das Team nach Ablauf archiviert.",
        ),
      ];
    } else {
      title = `Team archiviert: ${team}`;
      lines = [
        `Das Team «${team}» ist abgelaufen und wurde archiviert. Es bleibt lesbar und lässt sich in Teams wiederherstellen.`,
      ];
    }
  } else if (kind.startsWith("shop.order.")) {
    const [shopTitle, shopBody] = shopEvents(formality)[
      kind.slice("shop.order.".length)
    ] ?? ["Shop", "Es gibt eine Neuigkeit zu einer Bestellung."];
    const number = text(payload.orderNumber, 40);
    const event = kind.slice("shop.order.".length);
    const toDesk = payload.deliveryMethod === "desk";
    const deskLocation = text(payload.deliveryLocation, 200);
    title = number ? `${shopTitle}: ${number}` : shopTitle;
    lines = [shopBody];
    // Where the order is handed over, as chosen when ordering.
    if (event === "ready" && toDesk) {
      title = number
        ? `Bereit zur Lieferung: ${number}`
        : "Bereit zur Lieferung";
      lines = [
        tone(
          formality,
          `Deine Bestellung ist bereit und wird an deinen Arbeitsplatz gebracht${deskLocation ? `: ${deskLocation}` : ""}.`,
          `Ihre Bestellung ist bereit und wird an Ihren Arbeitsplatz gebracht${deskLocation ? `: ${deskLocation}` : ""}.`,
        ),
      ];
    } else if (event === "ready" && payload.deliveryMethod === "pickup") {
      lines = [
        tone(
          formality,
          "Deine Bestellung liegt für dich bereit.",
          "Ihre Bestellung liegt für Sie bereit.",
        ),
        "Übergabe: Abholung beim Support.",
      ];
    } else if (
      ["placed_for_you", "approved", "in_progress", "issued", "note"].includes(
        event,
      ) &&
      (payload.deliveryMethod === "pickup" || toDesk)
    ) {
      lines = [
        ...lines,
        toDesk
          ? `Übergabe: an den Arbeitsplatz${deskLocation ? ` (${deskLocation})` : ""}.`
          : "Übergabe: Abholung beim Support.",
      ];
    }
    // Eskalationen (0314): an Vorgesetzte bzw. Stellvertretung.
    if (kind === "shop.order.loan_overdue" && payload.audience === "manager") {
      lines = [
        tone(
          formality,
          "Eine Ausleihe einer Person aus deinem Team ist seit mehreren Tagen überfällig.",
          "Eine Ausleihe einer Person aus Ihrem Team ist seit mehreren Tagen überfällig.",
        ),
      ];
    } else if (
      kind === "shop.order.approval_reminder" &&
      (payload.audience === "deputy" || payload.audience === "manager")
    ) {
      lines = [
        tone(
          formality,
          "Eine Bestellung wartet seit mehreren Tagen auf Freigabe. Du erhältst diese Erinnerung als Stellvertretung.",
          "Eine Bestellung wartet seit mehreren Tagen auf Freigabe. Sie erhalten diese Erinnerung als Stellvertretung.",
        ),
      ];
    }
  } else if (kind === "onboarding.assigned") {
    const person = text(payload.employeeName);
    const label =
      payload.entryKind === "offboarding"
        ? "Austritt"
        : payload.entryKind === "change"
          ? "Mutation"
          : "Eintritt";
    const article = label === "Mutation" ? "Die" : "Der";
    const accusative = label === "Mutation" ? "die" : "den";
    const by = text(payload.actorName, 80);
    const standIn = text(payload.delegatedFor, 80);
    title = `${label} zugewiesen${person ? `: ${person}` : ""}`;
    lines = [
      standIn
        ? tone(
            formality,
            `${article} ${label}${person ? ` von ${person}` : ""} wurde dir als Stellvertretung für ${standIn} zugewiesen${by ? ` (von ${by})` : ""}.`,
            `${article} ${label}${person ? ` von ${person}` : ""} wurde Ihnen als Stellvertretung für ${standIn} zugewiesen${by ? ` (von ${by})` : ""}.`,
          )
        : tone(
            formality,
            `${by ? `${by} hat dir ${accusative}` : `Dir wurde ${article.toLowerCase()}`} ${label}${person ? ` von ${person}` : ""} zugewiesen. Du bist jetzt für die ICT-Aufgaben verantwortlich.`,
            `${by ? `${by} hat Ihnen ${accusative}` : `Ihnen wurde ${article.toLowerCase()}`} ${label}${person ? ` von ${person}` : ""} zugewiesen. Sie sind jetzt für die ICT-Aufgaben verantwortlich.`,
          ),
    ];
  } else if (kind === "project.member_added") {
    const project = text(payload.projectTitle) ?? "ein Projekt";
    const by = text(payload.actorName, 80);
    title = `Neues Projekt: ${project}`;
    lines = [
      by
        ? tone(
            formality,
            `${by} hat dich zum Projekt «${project}» hinzugefügt.`,
            `${by} hat Sie zum Projekt «${project}» hinzugefügt.`,
          )
        : tone(
            formality,
            `Du arbeitest jetzt im Projekt «${project}» mit.`,
            `Sie arbeiten jetzt im Projekt «${project}» mit.`,
          ),
    ];
  } else if (kind === "project.task_assigned") {
    const project = text(payload.projectTitle) ?? "ein Projekt";
    const task = text(payload.taskTitle);
    const count = Number(payload.taskCount);
    if (Number.isInteger(count) && count > 1) {
      title = `${count} Projektaufgaben zugewiesen`;
      lines = [
        tone(
          formality,
          `Dir wurden ${count} Aufgaben im Projekt «${project}» zugewiesen.`,
          `Ihnen wurden ${count} Aufgaben im Projekt «${project}» zugewiesen.`,
        ),
      ];
    } else {
      title = `Projektaufgabe zugewiesen${task ? `: ${task}` : ""}`;
      lines = [
        tone(
          formality,
          `${task ? `«${task}»` : "Eine Aufgabe"} im Projekt «${project}» wurde dir zugewiesen.`,
          `${task ? `«${task}»` : "Eine Aufgabe"} im Projekt «${project}» wurde Ihnen zugewiesen.`,
        ),
      ];
    }
  } else if (kind.startsWith("service_task.")) {
    const task = text(payload.title) ?? "Eine Serviceaufgabe";
    const overdue = kind === "service_task.overdue";
    const handedOver = overdue && payload.handover === "team";
    title = handedOver
      ? "Serviceaufgabe ans Team übergeben"
      : overdue
        ? "Serviceaufgabe überfällig"
        : "Serviceaufgabe fällig";
    lines = [
      handedOver
        ? `${task} ist überfällig und wurde ans Team übergeben.`
        : overdue
          ? `${task} ist überfällig.`
          : `${task} ist heute fällig.`,
    ];
  } else if (kind === "infrastructure.due") {
    const device = text(payload.assetName) ?? "Ein Gerät";
    const what = INFRASTRUCTURE_REASONS[String(payload.reason)] ?? "Eine Frist";
    const due = day(payload.dueOn);
    title = `Infrastruktur: ${device}`;
    lines = [`${what} von ${device} ist fällig${due ? ` (${due})` : ""}.`];
  } else if (IPAM_TITLES[kind]) {
    const where = text(payload.number, 60) ?? text(payload.address, 45);
    const what = text(payload.title, 200);
    title = IPAM_TITLES[kind]!;
    if (kind === "ipam.agent_offline") {
      const agent = text(payload.agentName) ?? where ?? "Ein Netzwerkagent";
      lines = [
        `${agent} hat sich seit über zwei Stunden nicht gemeldet.`,
        tone(
          formality,
          "Bitte prüfe den Dienst auf dem Server. Details unter «IP-Adressen → Discovery».",
          "Bitte prüfen Sie den Dienst auf dem Server. Details unter «IP-Adressen → Discovery».",
        ),
      ];
    } else if (kind === "ipam.reservation_expiring") {
      const until = day(payload.reservedUntil);
      title = where ? `${title}: ${where}` : title;
      lines = [
        `Die Reservierung${where ? ` von ${where}` : ""}${what ? ` (${what})` : ""} endet${until ? ` am ${until}` : " bald"}. Danach wird die Adresse automatisch freigegeben.`,
        "Verlängern oder freigeben unter «IP-Adressen».",
      ];
    } else {
      if (payload.severity === "critical") title = `${title}: kritischer Fund`;
      lines = [
        `${where ? `${where}: ` : ""}${what ?? "Neuer Fund in der IP-Adressverwaltung"}.`,
        "Details unter «IP-Adressen → Funde».",
      ];
    }
  } else if (kind.startsWith("monitoring.")) {
    const number = text(payload.number, 40);
    const name = text(payload.title, 200) ?? "Ein Gerät";
    const warning = payload.severity === "warning";
    const what = warning ? "Warnung" : "Störung";
    title =
      payload.reason === "realert"
        ? `Noch unbestätigt: ${what}`
        : payload.reason === "escalated"
          ? "Störung: jetzt Ausfall"
          : payload.reason === "reopened"
            ? `Erneut: ${what}`
            : what;
    if (number) title = `${title} ${number}`;
    if (payload.source === "external") {
      // Status feed of a provider (Microsoft 365, GitHub, Claude, …).
      const provider = text(payload.provider, 80) ?? "Ein externer Dienst";
      const update = text(payload.message, 1000);
      if (payload.reason === "updated") {
        title = `Update zur externen Störung: ${provider}${number ? ` (${number})` : ""}`;
        lines = [
          `${provider} hat die Meldung zu «${name}» ergänzt${update ? ":" : "."}`,
          ...(update ? [update] : []),
          "Details unter «Störungen».",
        ];
      } else if (payload.reason === "resolved") {
        title = `Externe Störung behoben: ${provider}${number ? ` (${number})` : ""}`;
        lines = [
          `${provider} meldet «${name}» als behoben. Die Störung wurde automatisch abgeschlossen.`,
        ];
      } else {
        title = `Externe Störung: ${provider}${number ? ` (${number})` : ""}`;
        lines = [
          `${provider} meldet eine Störung: ${name}.`,
          tone(
            formality,
            "Die Ursache liegt beim Anbieter, nicht in deinem Netz. Details unter «Störungen»; die Störung schliesst sich, sobald der Anbieter sie als behoben meldet.",
            "Die Ursache liegt beim Anbieter, nicht in Ihrem Netz. Details unter «Störungen»; die Störung schliesst sich, sobald der Anbieter sie als behoben meldet.",
          ),
        ];
      }
    } else
      lines = [
        `${warning ? "Die Überwachung meldet eine Warnung" : "Die Überwachung meldet einen Ausfall"}: ${name}.`,
        payload.reason === "realert"
          ? "Die Störung ist noch von niemandem bestätigt. Bitte unter «Störungen» bestätigen."
          : "Details und Bestätigen unter «Störungen».",
      ];
  } else if (kind === "ticket.sla.supervisor_no_response") {
    const agent = text(payload.agentName, 200);
    title = "Team: Ticket ohne Antwort";
    lines = [
      `Die Frist für die erste Antwort ist abgelaufen${agent ? ` (zuständig: ${agent})` : " (nicht zugewiesen)"}.`,
    ];
  } else if (kind === "ticket.sla.supervisor_risk") {
    const agent = text(payload.agentName, 200);
    title = "Team: SLA in Gefahr";
    lines = [
      `Das Ticket verletzt in weniger als einer Stunde die Lösungsfrist${agent ? ` (zuständig: ${agent})` : " (nicht zugewiesen)"}.`,
    ];
  } else if (kind.startsWith("ticket.sla.")) {
    title = "SLA-Hinweis";
    lines = ["Eine SLA-Frist eines Tickets ist betroffen."];
  } else if (kind.startsWith("ticket.watch.")) {
    title = "Änderung an beobachtetem Ticket";
    lines = [
      tone(
        formality,
        "An einem Ticket, das du beobachtest, hat sich etwas geändert.",
        "An einem Ticket, das Sie beobachten, hat sich etwas geändert.",
      ),
    ];
  } else {
    const [eventTitle, eventBody] = ticketEvents(formality)[kind] ?? [
      "Benachrichtigung",
      "Es gibt eine Neuigkeit in nextDesk.",
    ];
    title = eventTitle;
    lines = [eventBody];
    const rule =
      kind === "ticket.rule_reminder" ? text(payload.ruleName) : null;
    if (rule) title = `Erinnerung: ${rule}`;
    const vendor =
      kind === "ticket.vendor_reminder" ? text(payload.vendorName) : null;
    if (vendor) {
      lines = [`${vendor} hat sich zu einem Ticket noch nicht gemeldet.`];
    }
    if (kind === "security.campaign") {
      const count = payload.reporterCount ?? payload.count;
      if (typeof count === "number" && Number.isInteger(count) && count > 1) {
        lines = [
          `${count} Personen haben dieselbe verdächtige E-Mail gemeldet.`,
        ];
      }
    }
    if (
      kind === "security.case_overdue" &&
      (payload.stage === "supervisor" || payload.escalated === true)
    ) {
      title = "Phishing-/Junk-Fall: Eskalation";
      lines = [
        "Ein Phishing-/Junk-Fall wartet seit über 24 Stunden nach Fristablauf auf ein Urteil.",
      ];
    }
    if (kind === "ticket.security_report") {
      if (payload.event === "clicked") {
        title = "Melder hat geklickt";
        const reporter = text(payload.reporterEmail, 200);
        lines = [
          `${reporter ?? "Eine meldende Person"} hat angegeben, in der gemeldeten E-Mail einen Link oder Anhang geöffnet oder Daten eingegeben zu haben.`,
          "Bitte Passwort zurücksetzen und Anmeldungen prüfen.",
        ];
      } else {
        const risk = text(payload.riskLabel, 40);
        const score =
          typeof payload.riskScore === "number"
            ? ` (${payload.riskScore})`
            : "";
        lines = [
          tone(
            formality,
            // formality-ok: «Sie» ist hier das Pronomen für die E-Mail, keine Anrede.
            "Eine verdächtige E-Mail wurde gemeldet. Sie wartet unter «Phishing / Junk» auf dein Urteil.",
            "Eine verdächtige E-Mail wurde gemeldet. Sie wartet unter «Phishing / Junk» auf Ihr Urteil.",
          ),
          ...(risk ? [`Automatische Risikoeinschätzung: ${risk}${score}`] : []),
        ];
      }
    }
  }

  const message = lines.join("\n\n");
  if (ticket) lines.push(`Ticket: ${ticket}`);
  const hint = tone(
    formality,
    "Du erhältst diese E-Mail, weil du diese Benachrichtigung in nextDesk unter «Persönliche Einstellungen → Benachrichtigungen» per E-Mail eingeschaltet hast.",
    "Sie erhalten diese E-Mail, weil Sie diese Benachrichtigung in nextDesk unter «Persönliche Einstellungen → Benachrichtigungen» per E-Mail eingeschaltet haben.",
  );
  lines.push(hint);
  return {
    subject: input.ticketNumber ? `[${input.ticketNumber}] ${title}` : title,
    body: lines.join("\n\n"),
    title,
    message,
    hint,
  };
}

const NOTIFICATION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Query parameter the web app resolves (apps/web/src/lib/notification-link.ts). */
export const NOTIFICATION_LINK_PARAM = "benachrichtigung";

/**
 * Link of the button in a notification e-mail: opens exactly the object of
 * the notification in the web app. Only the opaque notification id is in the
 * address; the app checks access after sign-in. Without a valid id: start page.
 */
export function notificationLinkUrl(
  origin: string,
  notificationId: string | null | undefined,
): string {
  const url = new URL("/", origin);
  if (notificationId && NOTIFICATION_ID.test(notificationId)) {
    url.searchParams.set(NOTIFICATION_LINK_PARAM, notificationId.toLowerCase());
  }
  return url.toString();
}
