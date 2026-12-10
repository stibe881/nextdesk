// Wareneingang in der App: offene Bestellungen beim Lieferanten mit dem
// Lagerplatz-Vorschlag des Servers (inventory: listGoodsReceipt).

export type MobileGoodsReceiptOrder = {
  orderId: string;
  itemId: string;
  itemName: string;
  articleNumber: string | null;
  unit: string;
  serialTracked: boolean;
  quantity: number;
  orderedOn: string | null;
  expectedOn: string | null;
  supplier: string | null;
  orderedByName: string | null;
  suggestedLocationId: string | null;
  suggestedLocationName: string | null;
  suggestionReason: "stock" | "history" | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** Tolerant: unvollständige Einträge werden übergangen; ohne Liste null. */
export function parseGoodsReceipt(
  value: unknown,
): MobileGoodsReceiptOrder[] | null {
  const data = isRecord(value) && "data" in value ? value.data : value;
  if (!isRecord(data) || !Array.isArray(data.orders)) return null;
  return data.orders.flatMap((entry): MobileGoodsReceiptOrder[] => {
    if (
      !isRecord(entry) ||
      typeof entry.orderId !== "string" ||
      typeof entry.itemId !== "string" ||
      typeof entry.itemName !== "string" ||
      typeof entry.quantity !== "number" ||
      !(entry.quantity > 0)
    ) {
      return [];
    }
    return [
      {
        orderId: entry.orderId,
        itemId: entry.itemId,
        itemName: entry.itemName,
        articleNumber: text(entry.articleNumber),
        unit: text(entry.unit) ?? "each",
        serialTracked: entry.serialTracked === true,
        quantity: entry.quantity,
        orderedOn: text(entry.orderedOn),
        expectedOn: text(entry.expectedOn),
        supplier: text(entry.supplier),
        orderedByName: text(entry.orderedByName),
        suggestedLocationId: text(entry.suggestedLocationId),
        suggestedLocationName: text(entry.suggestedLocationName),
        suggestionReason:
          entry.suggestionReason === "stock" ||
          entry.suggestionReason === "history"
            ? entry.suggestionReason
            : null,
      },
    ];
  });
}

/** «10.12.2026» aus «2026-12-10». */
export function formatOrderDate(value: string | null): string | null {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : value;
}
