import { describe, expect, it } from "vitest";

import {
  locationCodeRange,
  locationOccupants,
  parseInventoryWorkspace,
  parseMutationReceipt,
  parseLocationCodes,
  parseSourceReservationRules,
  locationAreaPositions,
  locationListSegments,
  matchLocationByText,
  areaSummaryTitle,
  nextBoxCodes,
  relocationEntries,
  relocationMoves,
  withBoxesBelowPlaces,
} from "./inventory";

const tenantId = "00000000-0000-4000-8000-000000000001";
const itemId = "00000000-0000-4000-8000-000000000002";
const locationId = "00000000-0000-4000-8000-000000000003";
const eventRuleId = "00000000-0000-4000-8000-000000000004";
const onboardingRuleId = "00000000-0000-4000-8000-000000000005";
const templateId = "00000000-0000-4000-8000-000000000006";
const templateTaskId = "00000000-0000-4000-8000-000000000007";

const workspace = {
  data: {
    permissions: {
      canRead: true,
      canManage: false,
      canMove: true,
      canAdjust: false,
      canCloseInventoryCount: false,
    },
    summary: {
      criticalItemCount: 1,
      openReservationCount: 2,
      activeCountSessionCount: 0,
    },
    items: [
      {
        id: "item-1",
        name: "HDMI-Kabel",
        articleNumber: "HDMI-2M",
        unit: "Stück",
        trackingMode: "quantity",
        physicalQuantity: 8,
        reservedQuantity: 3,
        availableQuantity: 5,
        minQuantity: 4,
        targetQuantity: 12,
        locationName: "Hauptlager",
        active: true,
        hasPrimaryImage: false,
      },
    ],
    locations: [
      { id: "location-1", name: "Hauptlager", code: "A-01", active: true },
    ],
    recentEvents: [
      {
        id: "event-1",
        type: "receipt",
        occurredAt: "2026-10-28T12:00:00.000Z",
        itemName: "HDMI-Kabel",
        physicalDelta: 8,
        reservedDelta: 0,
        locationName: "Hauptlager",
      },
    ],
    lowStockItems: [],
  },
};

describe("parseInventoryWorkspace", () => {
  it("liest das Recht zum Ausbuchen und bleibt mit älteren Servern verträglich", () => {
    // Ältere Server senden canIssue nicht: dann darf niemand von Hand ausbuchen.
    expect(parseInventoryWorkspace(workspace)?.permissions.canIssue).toBe(
      false,
    );
    expect(
      parseInventoryWorkspace({
        data: {
          ...workspace.data,
          permissions: { ...workspace.data.permissions, canIssue: true },
        },
      })?.permissions.canIssue,
    ).toBe(true);
    expect(
      parseInventoryWorkspace({
        data: {
          ...workspace.data,
          permissions: { ...workspace.data.permissions, canIssue: "ja" },
        },
      }),
    ).toBeNull();
  });
  it("akzeptiert nur den datenminimalen serverautorisierten Lagervertrag", () => {
    expect(parseInventoryWorkspace(workspace)).toMatchObject({
      permissions: { canRead: true, canMove: true },
      summary: { criticalItemCount: 1 },
      items: [{ id: "item-1", availableQuantity: 5 }],
    });
  });

  it("übernimmt Abteilungen der Artikel und die Abteilungsauswahl", () => {
    const departmentId = "6f9619ff-8b86-4011-b42d-00c04fc964ff";
    const parsed = parseInventoryWorkspace({
      data: {
        ...workspace.data,
        items: [{ ...workspace.data.items[0], departmentId }],
        departments: [{ id: departmentId, name: "ICT" }],
      },
    });
    expect(parsed?.items[0]?.departmentId).toBe(departmentId);
    expect(parsed?.departments).toEqual([{ id: departmentId, name: "ICT" }]);
    expect(parseInventoryWorkspace(workspace)?.departments).toEqual([]);
    expect(
      parseInventoryWorkspace({
        data: {
          ...workspace.data,
          departments: [{ id: departmentId, name: "ICT", kind: "ict" }],
        },
      }),
    ).toBeNull();
    expect(
      parseInventoryWorkspace({
        data: {
          ...workspace.data,
          items: [{ ...workspace.data.items[0], departmentId: "ict" }],
        },
      }),
    ).toBeNull();
  });

  it("weist fehlende Leseberechtigung, Zusatzfelder und inkonsistente Mengen zurück", () => {
    expect(
      parseInventoryWorkspace({
        data: {
          ...workspace.data,
          permissions: { ...workspace.data.permissions, canRead: false },
        },
      }),
    ).toBeNull();
    expect(
      parseInventoryWorkspace({
        data: {
          ...workspace.data,
          items: [{ ...workspace.data.items[0], reservedQuantity: 9 }],
        },
      }),
    ).toBeNull();
    expect(
      parseInventoryWorkspace({
        data: {
          ...workspace.data,
          items: [
            { ...workspace.data.items[0], internalNote: "Nicht anzeigen" },
          ],
        },
      }),
    ).toBeNull();
  });
});

describe("parseSourceReservationRules", () => {
  const sourceRules = {
    data: {
      canManageEventRules: true,
      canManageOnboardingRules: true,
      rules: [
        {
          id: eventRuleId,
          sourceKind: "event_space_equipment",
          equipmentKey: "projector",
          itemId,
          locationId,
          quantity: 1.5,
          enabled: false,
        },
        {
          id: onboardingRuleId,
          sourceKind: "onboarding_template_task",
          templateId,
          templateTaskId,
          itemId,
          locationId,
          quantity: 2,
          enabled: true,
        },
      ],
      onboardingTemplateTasks: [
        {
          templateId,
          templateTitle: "ICT",
          templateTaskId,
          templateTaskTitle: "Gerät bereitstellen",
        },
      ],
    },
  };

  it("akzeptiert nur die datenminimale, serverautorisierte Regelantwort", () => {
    expect(parseSourceReservationRules(sourceRules)).toEqual({
      canManageEventRules: true,
      canManageOnboardingRules: true,
      rules: [
        {
          id: eventRuleId,
          sourceKind: "event_space_equipment",
          equipmentKey: "projector",
          itemId,
          locationId,
          quantity: 1.5,
          enabled: false,
        },
        {
          id: onboardingRuleId,
          sourceKind: "onboarding_template_task",
          templateId,
          templateTaskId,
          itemId,
          locationId,
          quantity: 2,
          enabled: true,
        },
      ],
      onboardingTemplateTasks: [
        {
          templateId,
          templateTitle: "ICT",
          templateTaskId,
          templateTaskTitle: "Gerät bereitstellen",
        },
      ],
    });
  });

  it("weist nicht autorisierte Quellen, Reservierungen und Zusatzfelder fail-closed zurück", () => {
    expect(
      parseSourceReservationRules({
        data: {
          ...sourceRules.data,
          canManageEventRules: false,
        },
      }),
    ).toBeNull();
    expect(
      parseSourceReservationRules({
        data: {
          ...sourceRules.data,
          rules: [
            {
              ...sourceRules.data.rules[0],
              reservationId: tenantId,
            },
          ],
          onboardingTemplateTasks: [],
        },
      }),
    ).toBeNull();
    expect(
      parseSourceReservationRules({
        data: {
          ...sourceRules.data,
          onboardingTemplateTasks: [
            {
              ...sourceRules.data.onboardingTemplateTasks[0],
              internalNote: "Nicht anzeigen",
            },
          ],
        },
      }),
    ).toBeNull();
    expect(
      parseSourceReservationRules({
        data: {
          ...sourceRules.data,
          rules: [
            {
              ...sourceRules.data.rules[0],
              quantity: 1.2345,
            },
          ],
          onboardingTemplateTasks: [],
          currentReservations: [],
        },
      }),
    ).toBeNull();
  });
});

describe("Lagerplätze mehrfach erfassen", () => {
  it("liest eine Liste ohne Leerzeilen und Doppelte", () => {
    expect(
      parseLocationCodes("WSICT.01.01\n\nwsict.01.01, WSICT.01.02;bad code\n"),
    ).toEqual({ codes: ["WSICT.01.01", "WSICT.01.02"], invalid: ["bad code"] });
  });

  it("erzeugt einen Bereich mit führenden Nullen", () => {
    expect(locationCodeRange("WSICT.01.", "01", "03")).toEqual([
      "WSICT.01.01",
      "WSICT.01.02",
      "WSICT.01.03",
    ]);
    expect(locationCodeRange("A", "9", "11")).toEqual(["A9", "A10", "A11"]);
    expect(locationCodeRange("A", "5", "2")).toEqual([]);
    expect(locationCodeRange("A", "1", "500")).toEqual([]);
  });
});

describe("Quittung einer Lagerbuchung", () => {
  const id = "00000000-0000-4000-8000-0000000000aa";
  it("akzeptiert den Wareneingang auf einen Platzbereich", () => {
    expect(
      parseMutationReceipt({
        data: { accepted: true, id, area: "GL01.01.01–04" },
      }),
    ).toEqual({ accepted: true, id });
    expect(parseMutationReceipt({ data: { accepted: true, id } })).toEqual({
      accepted: true,
      id,
    });
    expect(
      parseMutationReceipt({ data: { accepted: true, id, other: 1 } }),
    ).toBeNull();
  });
});

describe("Bestand auf mehreren Lagerplätzen", () => {
  it("zeigt einen Bereich auf allen belegten Plätzen", () => {
    const occupants = locationOccupants([
      {
        active: true,
        articleNumber: "2015507",
        availableQuantity: 8,
        departmentId: null,
        hasPrimaryImage: false,
        id: "item",
        locationName: "GL01.01.01–04",
        minQuantity: 0,
        name: "Monitor",
        physicalQuantity: 8,
        reservedQuantity: 0,
        stock: [
          {
            locationId: "a",
            label: "GL01.01.01–04",
            physicalQuantity: 8,
            availableQuantity: 8,
            locationIds: ["a", "b", "c", "d"],
          },
        ],
        targetQuantity: 0,
        trackingMode: "quantity",
        unit: "stk",
      },
    ]);
    expect([...occupants.keys()]).toEqual(["a", "b", "c", "d"]);
    expect(occupants.get("c")?.[0]).toMatchObject({
      itemName: "Monitor",
      label: "GL01.01.01–04",
      area: true,
    });
  });
});

describe("locationAreaPositions", () => {
  const occupant = (label: string, area: boolean) => ({
    area,
    itemName: "Monitor",
    label,
    quantity: "8 stk",
  });
  it("verbindet aufeinanderfolgende Plätze desselben Bereichs", () => {
    const occupants = new Map([
      ["a", [occupant("G01.01.01–04", true)]],
      ["b", [occupant("G01.01.01–04", true)]],
      ["c", [occupant("G01.01.01–04", true)]],
      ["d", [occupant("G01.02.01–04", true)]],
      ["e", [occupant("G01.02.01–04", true)]],
      ["f", [occupant("G01.03.01", false)]],
    ]);
    const result = locationAreaPositions(
      ["a", "b", "c", "d", "e", "f", "g"],
      occupants,
    );
    expect(result.get("a")).toEqual({
      label: "G01.01.01–04",
      position: "first",
      size: 3,
    });
    expect(result.get("b")?.position).toBe("middle");
    expect(result.get("c")?.position).toBe("last");
    expect(result.get("d")?.position).toBe("first");
    expect(result.get("e")?.position).toBe("last");
    expect(result.has("f")).toBe(false);
    expect(result.has("g")).toBe(false);
  });
});

describe("Boxen auf Lagerplätzen", () => {
  const location = (
    id: string,
    name: string,
    parentLocationId: string | null = null,
  ) => ({
    id,
    name,
    parentLocationId,
  });
  it("stellt die Boxen direkt unter ihren Lagerplatz", () => {
    const ordered = withBoxesBelowPlaces([
      location("b2", "G01.01.01.B2", "p1"),
      location("p2", "G01.01.02"),
      location("b1", "G01.01.01.B1", "p1"),
      location("p1", "G01.01.01"),
      location("x", "X.B1", "unbekannt"),
    ]);
    expect(ordered.map((entry) => entry.id)).toEqual([
      "p1",
      "b1",
      "b2",
      "p2",
      "x",
    ]);
  });
  it("schlägt fortlaufende freie Codes vor", () => {
    expect(
      nextBoxCodes("G01.01.01", ["G01.01.01.B1", "g01.01.01.b3"], 3),
    ).toEqual(["G01.01.01.B2", "G01.01.01.B4", "G01.01.01.B5"]);
  });
});

describe("Lagerplatz löschen mit Umbuchung", () => {
  const item = {
    id: "i1",
    name: "Monitor",
    unit: "stk",
    stock: [
      {
        locationId: "a1",
        label: "G01.01.01–04",
        physicalQuantity: 8,
        availableQuantity: 8,
        locationIds: ["a1", "a2", "a3", "a4"],
      },
      {
        locationId: "p9",
        label: "G09",
        physicalQuantity: 2,
        availableQuantity: 2,
        locationIds: ["p9"],
      },
    ],
  } as unknown as Parameters<typeof relocationEntries>[0][number];
  it("findet Bestand am Platz und im Bereich, zu dem der Platz gehört", () => {
    expect(relocationEntries([item], ["a3"])).toEqual([
      {
        itemId: "i1",
        itemName: "Monitor",
        unit: "stk",
        fromLocationId: "a1",
        fromLocationName: "G01.01.01–04",
        quantity: 8,
      },
    ]);
    expect(relocationEntries([item], ["x"])).toEqual([]);
  });
  it("verteilt auf mehrere Lagerplätze und prüft die Summe", () => {
    const entries = relocationEntries([item], ["p9"]);
    expect(
      relocationMoves(entries, [
        [
          { toLocationId: "t1", quantity: "1,5" },
          { toLocationId: "t2", quantity: "0.5" },
        ],
      ]),
    ).toEqual({
      moves: [
        {
          itemId: "i1",
          fromLocationId: "p9",
          toLocationId: "t1",
          quantity: 1.5,
        },
        {
          itemId: "i1",
          fromLocationId: "p9",
          toLocationId: "t2",
          quantity: 0.5,
        },
      ],
    });
    expect(
      "error" in
        relocationMoves(entries, [[{ toLocationId: "t1", quantity: "1" }]]),
    ).toBe(true);
    expect(
      "error" in
        relocationMoves(entries, [[{ toLocationId: "", quantity: "2" }]]),
    ).toBe(true);
  });
});

describe("locationListSegments", () => {
  it("fasst die Plätze eines Bereichs samt Boxen zusammen", () => {
    const place = (id: string, parentLocationId: string | null = null) => ({
      id,
      parentLocationId,
    });
    const areas = new Map([
      ["a", { label: "G01.01.01–02", position: "first" as const, size: 2 }],
      ["b", { label: "G01.01.01–02", position: "last" as const, size: 2 }],
    ]);
    const segments = locationListSegments(
      [place("a"), place("b"), place("box", "b"), place("c")],
      areas,
    );
    expect(segments).toEqual([
      {
        kind: "area",
        key: "a",
        label: "G01.01.01–02",
        members: [place("a"), place("b"), place("box", "b")],
      },
      { kind: "place", location: place("c") },
    ]);
  });

  it("zeigt Artikel und Menge im Titel", () => {
    expect(
      areaSummaryTitle("G01.01.01–04", [
        { itemName: "Lenovo Monitor", quantity: "8 Stk" },
      ]),
    ).toBe("G01.01.01–04 – Lenovo Monitor – 8 Stk");
    expect(areaSummaryTitle("G01.01.01–04", [])).toBe("G01.01.01–04");
  });
});

describe("matchLocationByText", () => {
  const locations = [
    { id: "1", name: "G10.04.03" },
    { id: "2", name: "G10.04.04" },
    { id: "3", name: "WSICT.01" },
  ];
  it("wählt bei genauer Eingabe, auch ohne Gross-/Kleinschreibung", () => {
    expect(matchLocationByText(locations, "g10.04.04", false)?.id).toBe("2");
    expect(matchLocationByText(locations, "G10.04", false)).toBeNull();
  });
  it("nimmt beim Verlassen einen eindeutigen Teil", () => {
    expect(matchLocationByText(locations, "wsict", true)?.id).toBe("3");
    expect(matchLocationByText(locations, "G10.04", true)).toBeNull();
    expect(matchLocationByText(locations, "  ", true)).toBeNull();
  });
});
