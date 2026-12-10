import { describe, expect, it } from "vitest";

import { parseSupplierOrders } from "./inventory-supplier-orders";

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
        deletable: true,
      },
    ]);
  });

  it("lehnt eine Antwort ohne Liste ab", () => {
    expect(parseSupplierOrders({ data: {} })).toBeNull();
  });
});
