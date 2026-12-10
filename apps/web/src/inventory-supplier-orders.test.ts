import { describe, expect, it } from "vitest";

import {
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
