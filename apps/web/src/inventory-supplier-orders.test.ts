import { describe, expect, it } from "vitest";

import {
  parseGoodsReceipt,
  parseOpenSupplierOrders,
  parseSupplierOrders,
  parseSupplierUrl,
} from "./inventory-supplier-orders";

describe("parseSupplierOrders", () => {
  it("liest Bestellungen und überspringt unvollständige", () => {
    expect(
      parseSupplierOrders({
        data: {
          orders: [
            {
              id: "a",
              source: "manual",
              quantity: 10,
              orderedOn: "2026-12-10",
              supplier: "Brack",
              reference: null,
              expectedOn: null,
              note: null,
              orderedByName: "Max Muster",
              deletable: true,
            },
            { id: "b" },
          ],
        },
      }),
    ).toEqual([
      {
        id: "a",
        source: "manual",
        quantity: 10,
        orderedOn: "2026-12-10",
        supplier: "Brack",
        reference: null,
        expectedOn: null,
        note: null,
        orderedByName: "Max Muster",
        receivedAt: null,
        deletable: true,
      },
    ]);
  });

  it("lehnt eine Antwort ohne Liste ab", () => {
    expect(parseSupplierOrders({ data: {} })).toBeNull();
  });
});

describe("parseSupplierUrl", () => {
  it("nimmt nur http- und https-Links", () => {
    expect(
      parseSupplierUrl({ data: { supplierUrl: "https://brack.ch/x" } }),
    ).toBe("https://brack.ch/x");
    expect(
      parseSupplierUrl({ data: { supplierUrl: "javascript:alert(1)" } }),
    ).toBeNull();
    expect(parseSupplierUrl({ data: {} })).toBeNull();
  });
});

describe("parseOpenSupplierOrders", () => {
  it("liest offene Bestellungen je Artikel", () => {
    const result = parseOpenSupplierOrders({
      data: {
        items: [
          {
            itemId: "a",
            quantity: 8,
            expectedOn: "2026-12-12",
            lastOrderedOn: "2026-12-05",
          },
          {
            itemId: "b",
            quantity: 0,
            expectedOn: null,
            lastOrderedOn: "2026-12-01",
          },
        ],
      },
    });
    expect([...result.keys()]).toEqual(["a"]);
    expect(result.get("a")?.quantity).toBe(8);
  });
});

describe("parseGoodsReceipt", () => {
  it("liest offene Bestellungen mit Vorschlag", () => {
    const [order] = parseGoodsReceipt({
      data: {
        orders: [
          {
            orderId: "o1",
            itemId: "i1",
            itemName: "Monitor",
            quantity: 5,
            unit: "stk",
            suggestedLocationId: "l1",
            suggestedLocationName: "G01.01.01",
            suggestionReason: "history",
          },
        ],
      },
    })!;
    expect(order?.suggestedLocationId).toBe("l1");
    expect(order?.suggestionReason).toBe("history");
    expect(order?.serialTracked).toBe(false);
  });
});
