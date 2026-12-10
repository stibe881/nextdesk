/**
 * Bestand eines Artikels je Lagerort (Feld `stock` der inventory-Funktion).
 * Ein Bereich (Buchung über mehrere Plätze) ist ein Eintrag mit allen Plätzen.
 */
export type MobileInventoryStock = {
  /** Lagerort der Buchung, beim Bereich der erste Platz. */
  locationId: string;
  /** «G01.01.01» oder beim Bereich «G01.01.01–04». */
  label: string;
  physicalQuantity: number;
  availableQuantity: number;
  /** Alle belegten Plätze (kleingeschrieben). */
  locationIds: string[];
};

type StockHolder = {
  locationName: string | null;
  stock: readonly MobileInventoryStock[];
};

function quantity(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

/** Tolerant: unbekannte oder fehlerhafte Einträge werden übergangen. */
export function parseInventoryStock(value: unknown): MobileInventoryStock[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): MobileInventoryStock[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const record = entry as Record<string, unknown>;
    if (
      typeof record.locationId !== "string" ||
      typeof record.label !== "string"
    ) {
      return [];
    }
    const ids = Array.isArray(record.locationIds)
      ? record.locationIds.filter((id): id is string => typeof id === "string")
      : [];
    return [
      {
        locationId: record.locationId,
        label: record.label,
        physicalQuantity: quantity(record.physicalQuantity),
        availableQuantity: quantity(record.availableQuantity),
        locationIds: (ids.length > 0 ? ids : [record.locationId]).map((id) =>
          id.toLowerCase(),
        ),
      },
    ];
  });
}

/** Liegt der Artikel an diesem Lagerplatz (auch als Teil eines Bereichs)? */
export function isStoredAt(
  item: StockHolder,
  location: { id: string; name: string },
): boolean {
  const id = location.id.toLowerCase();
  if (item.stock.some((entry) => entry.locationIds.includes(id))) return true;
  // Ältere Server liefern nur den Namen des einzigen Lagerorts.
  return item.stock.length === 0 && item.locationName === location.name;
}

/** «G01.01.01–04, G01.02.01–04» bzw. der einzelne Lagerort. */
export function stockPlacesText(item: StockHolder): string | null {
  if (item.stock.length > 0) {
    return item.stock.map((entry) => entry.label).join(", ");
  }
  return item.locationName;
}

type ChoiceLocation = {
  id: string;
  name: string;
  warehouseName?: string | null;
};

/** Höchstens so viele Treffer zeigt die Lagerortsuche auf einmal. */
export const BOOKING_LOCATION_LIMIT = 30;

/**
 * Lagerorte zur Auswahl beim Buchen: ohne Suchtext die Plätze, an denen der
 * Artikel liegt; mit Suchtext die passenden Codes bzw. Lager. Der gewählte
 * Platz steht immer zuoberst.
 */
export function bookingLocationChoices<T extends ChoiceLocation>(
  locations: readonly T[],
  item: { stock: readonly MobileInventoryStock[] },
  query: string,
  selectedId: string | null,
): { choices: T[]; hidden: number } {
  const needle = query.trim().toLowerCase();
  const stocked = new Set(
    item.stock.map((entry) => entry.locationId.toLowerCase()),
  );
  const matches = needle
    ? locations.filter(
        (location) =>
          location.name.toLowerCase().includes(needle) ||
          (location.warehouseName ?? "").toLowerCase().includes(needle),
      )
    : locations.filter((location) => stocked.has(location.id.toLowerCase()));
  const selected = locations.find((location) => location.id === selectedId);
  const ordered = [
    ...(selected ? [selected] : []),
    ...matches.filter((location) => location.id !== selectedId),
  ];
  return {
    choices: ordered.slice(0, BOOKING_LOCATION_LIMIT),
    hidden: Math.max(0, ordered.length - BOOKING_LOCATION_LIMIT),
  };
}
