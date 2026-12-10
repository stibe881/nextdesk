import { describe, expect, it } from "vitest";

import {
  formatOrderDate,
  parseGoodsReceipt,
} from "../lib/inventory-goods-receipt-model";

describe("parseGoodsReceipt", () => {
  it("liest offene Bestellungen mit Vorschlag und übergeht unvollständige", () => {
    const orders = parseGoodsReceipt({
      data: {
        orders: [
          {
            orderId: "o1",
            itemId: "i1",
            itemName: "Monitor",
            quantity: 8,
            unit: "stk",
            supplier: "Brack",
            orderedOn: "2026-12-10",
            suggestedLocationId: "l1",
            suggestedLocationName: "G01.01.01",
            suggestionReason: "history",
          },
          { orderId: "o2", itemId: "i2", itemName: "X", quantity: 0 },
          { itemId: "i3" },
        ],
      },
    });
    expect(orders).toHaveLength(1);
    expect(orders?.[0]).toMatchObject({
      orderId: "o1",
      quantity: 8,
      supplier: "Brack",
      suggestedLocationId: "l1",
      suggestionReason: "history",
      serialTracked: false,
      expectedOn: null,
    });
  });

  it("gibt ohne Liste null zurück und kennt nur gültige Gründe", () => {
    expect(parseGoodsReceipt({ data: {} })).toBeNull();
    const [order] =
      parseGoodsReceipt({
        orders: [
          {
            orderId: "o",
            itemId: "i",
            itemName: "A",
            quantity: 1,
            suggestionReason: "irgendwas",
          },
        ],
      }) ?? [];
    expect(order.suggestionReason).toBeNull();
    expect(order.unit).toBe("each");
  });
});

describe("formatOrderDate", () => {
  it("formatiert ISO-Daten schweizerisch", () => {
    expect(formatOrderDate("2026-12-10")).toBe("10.12.2026");
    expect(formatOrderDate(null)).toBeNull();
  });
});
