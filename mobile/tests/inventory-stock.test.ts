import { describe, expect, it } from "vitest";

import {
  bookingLocationChoices,
  isStoredAt,
  parseInventoryStock,
  stockPlacesText,
} from "../lib/inventory-stock";

const stock = parseInventoryStock([
  {
    locationId: "A1",
    label: "G01.01.01–04",
    physicalQuantity: 8,
    availableQuantity: 8,
    locationIds: ["A1", "A2", "A3", "A4"],
  },
  {
    locationId: "B1",
    label: "G01.02.01",
    physicalQuantity: 2,
    availableQuantity: 1,
  },
  { label: "kaputt" },
]);

describe("inventory stock", () => {
  it("parses entries leniently and keeps every place of an area", () => {
    expect(stock).toHaveLength(2);
    expect(stock[0].locationIds).toEqual(["a1", "a2", "a3", "a4"]);
    expect(stock[1].locationIds).toEqual(["b1"]);
    expect(parseInventoryStock(undefined)).toEqual([]);
  });

  it("finds an article on every place of an area", () => {
    const item = { locationName: null, stock };
    expect(isStoredAt(item, { id: "A3", name: "G01.01.03" })).toBe(true);
    expect(isStoredAt(item, { id: "b1", name: "G01.02.01" })).toBe(true);
    expect(isStoredAt(item, { id: "c1", name: "G01.03.01" })).toBe(false);
    expect(stockPlacesText(item)).toBe("G01.01.01–04, G01.02.01");
  });

  it("falls back to the location name of older servers", () => {
    const item = { locationName: "HL.A.01", stock: [] };
    expect(isStoredAt(item, { id: "x", name: "HL.A.01" })).toBe(true);
    expect(stockPlacesText(item)).toBe("HL.A.01");
  });
});

describe("bookingLocationChoices", () => {
  const locations = [
    { id: "a", name: "G01.01.01", warehouseName: "Lager ICT" },
    { id: "b", name: "G10.04.03", warehouseName: "Lager ICT" },
    { id: "c", name: "G10.04.04", warehouseName: "Lager ICT" },
  ];
  const item = {
    stock: parseInventoryStock([
      {
        locationId: "A",
        label: "G01.01.01",
        physicalQuantity: 2,
        availableQuantity: 2,
        locationIds: ["a"],
      },
    ]),
  };

  it("zeigt ohne Suche die Plätze mit Bestand", () => {
    expect(
      bookingLocationChoices(locations, item, "", null).choices.map(
        (location) => location.id,
      ),
    ).toEqual(["a"]);
  });

  it("filtert nach dem Code und stellt den gewählten Platz voran", () => {
    expect(
      bookingLocationChoices(locations, item, "g10.04", "a").choices.map(
        (location) => location.id,
      ),
    ).toEqual(["a", "b", "c"]);
  });
});
