import { tn } from "./lib/formality";
import {
  fetchGoodsReceipt,
  fetchOpenSupplierOrders,
  type GoodsReceiptOrder,
  InventorySupplierOrdersDialog,
  markSupplierOrderReceived,
  type OpenSupplierOrder,
} from "./inventory-supplier-orders";
import {
  createContext,
  Fragment,
  type FormEvent,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  Archive,
  ArrowLeftRight,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  ClipboardList,
  Box,
  MapPin,
  PackageCheck,
  Pencil,
  Plus,
  RefreshCw,
  PackageMinus,
  PackagePlus,
  RotateCcw,
  Search,
  ShieldCheck,
  ShoppingCart,
  Trash2,
  Warehouse,
  X,
} from "lucide-react";

import {
  AssetLabelDialog,
  LabelSelectionBar,
  type LabelBranding,
} from "./asset-label-dialog";
import { FormField, FormGrid } from "./form-kit";
import {
  inventoryLabelItem,
  inventoryLocationLabelItem,
} from "./lib/asset-labels";
import { filterInventoryItems } from "./lib/inventory-search";
import { InventoryAutomation } from "./inventory-automation";
import { InventoryProcurement } from "./inventory-procurement";
import { functionErrorMessage } from "./lib/function-error";
import { CatalogEditor, type EditorRequest, type StockEditor } from "./shop";
import { formatDate, shopApi } from "./lib/shop";
import { supabase } from "./lib/supabase";

import { alertDialog, confirmDialog } from "./app-dialog";
type TrackingMode = "quantity" | "serial";
type InventorySection =
  | "Übersicht"
  | "Artikel"
  | "Lagerorte"
  | "Bewegungen"
  | "Wareneingang"
  | "Reservationen"
  | "Inventur"
  | "Beschaffung"
  | "Automatik";

type InventoryPermissions = {
  canAdjust: boolean;
  canCloseInventoryCount: boolean;
  /** «Ausbuchen» by hand (permission inventory.issue, role «Lagerverwaltung»). */
  canIssue: boolean;
  canManage: boolean;
  canMove: boolean;
  canRead: true;
};

type InventorySummary = {
  activeCountSessionCount: number;
  criticalItemCount: number;
  openReservationCount: number;
};

export type InventoryItemSummary = {
  active: boolean;
  articleNumber: string | null;
  availableQuantity: number;
  /** Department of the item; null for items shared by all departments. */
  departmentId: string | null;
  hasPrimaryImage: boolean;
  id: string;
  /** Handed out and returned; the shop offers it as a loan article. */
  loanItem?: boolean;
  /** Wird nicht mehr bestellt (Auslaufartikel). */
  discontinued?: boolean;
  /** Nachfolgeartikel eines Auslaufartikels. */
  successorItemId?: string | null;
  locationName: string | null;
  minQuantity: number;
  name: string;
  physicalQuantity: number;
  reservedQuantity: number;
  /** Bestand je Lagerort; ein Bereich ist ein Eintrag mit allen Plätzen. */
  stock: InventoryItemStock[];
  targetQuantity: number;
  trackingMode: TrackingMode;
  unit: string;
};

export type InventoryItemStock = {
  /** Lagerort der Buchung (beim Bereich der erste Platz). */
  locationId: string;
  /** «GL01.01.01» oder beim Bereich «GL01.01.01–04». */
  label: string;
  physicalQuantity: number;
  availableQuantity: number;
  /** Alle belegten Plätze. */
  locationIds: string[];
};

/** Was an einem Lagerplatz liegt (für die Liste der Lagerorte). */
type LocationOccupant = {
  itemName: string;
  label: string;
  quantity: string;
  /** Teil eines Bereichs (mehrere Plätze). */
  area: boolean;
};

const LocationOccupantsContext = createContext<
  ReadonlyMap<string, LocationOccupant[]>
>(new Map());

/** Archivierte Lager bzw. Lagerplätze endgültig löschen (ohne Verlauf). */
type InventoryPurge = (
  kind: "location" | "warehouse",
  id: string,
  name: string,
) => Promise<void>;
const InventoryPurgeContext = createContext<InventoryPurge | null>(null);

/** Lagerplatz (mit seinen Boxen) löschen; fragt bei Bestand nach dem Umbuchen. */
type LocationDelete = (
  location: InventoryLocation,
  boxes: readonly InventoryLocation[],
) => Promise<void>;
const LocationDeleteContext = createContext<LocationDelete | null>(null);

/** Bestand eines Artikels an einem Lagerort, der vor dem Löschen weg muss. */
export type RelocationEntry = {
  itemId: string;
  itemName: string;
  unit: string;
  fromLocationId: string;
  fromLocationName: string;
  quantity: number;
};

/** Eine Umbuchung: Menge eines Eintrags an einen Ziel-Lagerort. */
export type RelocationMove = {
  itemId: string;
  fromLocationId: string;
  toLocationId: string;
  quantity: number;
};

/**
 * Bestand an den zu löschenden Lagerorten (nur dort gebuchter Bestand; bei
 * einem Bereich liegt er am ersten Platz).
 */
export function relocationEntries(
  items: readonly InventoryItemSummary[],
  locationIds: readonly string[],
): RelocationEntry[] {
  const ids = new Set(locationIds);
  const entries: RelocationEntry[] = [];
  for (const item of items) {
    for (const stock of item.stock) {
      // Ein Bereich belegt mehrere Plätze; sein Bestand ist am ersten Platz
      // gebucht und wird als Ganzes umgebucht.
      const touches =
        ids.has(stock.locationId) ||
        stock.locationIds.some((locationId) => ids.has(locationId));
      if (!touches || stock.physicalQuantity <= 0) continue;
      entries.push({
        itemId: item.id,
        itemName: item.name,
        unit: item.unit,
        fromLocationId: stock.locationId,
        fromLocationName: stock.label,
        quantity: stock.physicalQuantity,
      });
    }
  }
  return entries;
}

/**
 * Prüft die Verteilung: Jeder Eintrag muss vollständig auf gültige Ziele
 * verteilt sein. Liefert die Umbuchungen oder einen Fehlertext.
 */
export function relocationMoves(
  entries: readonly RelocationEntry[],
  plan: readonly (readonly { toLocationId: string; quantity: string }[])[],
): { moves: RelocationMove[] } | { error: string } {
  const moves: RelocationMove[] = [];
  for (const [index, entry] of entries.entries()) {
    const rows = plan[index] ?? [];
    let total = 0;
    for (const row of rows) {
      const quantity = Number(row.quantity.replace(",", "."));
      if (!row.toLocationId) {
        return {
          error: `Bitte für «${entry.itemName}» einen Lagerplatz wählen.`,
        };
      }
      if (!Number.isFinite(quantity) || quantity <= 0) {
        return {
          error: `Bitte für «${entry.itemName}» eine Menge über 0 angeben.`,
        };
      }
      total += quantity;
      const existing = moves.find(
        (move) =>
          move.itemId === entry.itemId &&
          move.fromLocationId === entry.fromLocationId &&
          move.toLocationId === row.toLocationId,
      );
      if (existing) existing.quantity += quantity;
      else
        moves.push({
          itemId: entry.itemId,
          fromLocationId: entry.fromLocationId,
          toLocationId: row.toLocationId,
          quantity,
        });
    }
    if (Math.abs(total - entry.quantity) > 0.0005) {
      return {
        error: `«${entry.itemName}»: verteilt sind ${formatAmount(total)} von ${formatAmount(entry.quantity)} ${entry.unit}.`,
      };
    }
  }
  return { moves };
}

function formatAmount(value: number): string {
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(3).replace(/0+$/, "");
}

/** Verständliche Meldung zu den Fehlern der Lösch-Funktionen. */
export function inventoryPurgeErrorMessage(message: string): string {
  if (message.includes("inventory_manage_required"))
    return "Für das endgültige Löschen fehlt die Berechtigung «Lager verwalten».";
  if (message.includes("not_archived"))
    return "Nur archivierte Lager und Lagerplätze lassen sich endgültig löschen.";
  if (message.includes("inventory_warehouse_has_history"))
    return "Einige Lagerplätze dieses Lagers haben Buchungen, Inventuren oder Reservationen. Das Lager bleibt deshalb im Archiv.";
  if (message.includes("inventory_location_has_history"))
    return "Dieser Lagerplatz hat Buchungen, Inventuren oder Reservationen und bleibt deshalb im Archiv.";
  if (message.includes("not_found"))
    return "Das Lager bzw. der Lagerplatz wurde bereits gelöscht.";
  return "Das endgültige Löschen ist nicht gelungen.";
}

/** Lagerplatz → Artikel mit Bestand dort, Bereiche auf allen Plätzen. */
export function locationOccupants(
  items: readonly InventoryItemSummary[],
): Map<string, LocationOccupant[]> {
  const result = new Map<string, LocationOccupant[]>();
  for (const item of items) {
    if (!item.active) continue;
    for (const entry of item.stock) {
      for (const locationId of entry.locationIds) {
        result.set(locationId, [
          ...(result.get(locationId) ?? []),
          {
            itemName: item.name,
            label: entry.label,
            quantity: quantity(entry.physicalQuantity, item.unit),
            area: entry.locationIds.length > 1,
          },
        ]);
      }
    }
  }
  return result;
}

/** Lage eines Lagerplatzes in einem Bereich (mehrere Plätze, ein Bestand). */
export type LocationAreaPosition = {
  /** Bezeichnung des Bereichs, z. B. «G01.01.01–04». */
  label: string;
  position: "first" | "middle" | "last";
  /** Anzahl der aufeinanderfolgenden Plätze dieses Bereichs. */
  size: number;
};

/**
 * Fasst aufeinanderfolgende Lagerplätze desselben Bereichs zusammen, damit
 * die Liste sie mit einer Klammer verbinden kann.
 */
export function locationAreaPositions(
  locationIds: readonly string[],
  occupants: ReadonlyMap<string, readonly LocationOccupant[]>,
): Map<string, LocationAreaPosition> {
  const areaOf = (id: string | undefined) =>
    id === undefined
      ? null
      : (occupants.get(id)?.find((occupant) => occupant.area)?.label ?? null);
  const result = new Map<string, LocationAreaPosition>();
  let start = 0;
  while (start < locationIds.length) {
    const label = areaOf(locationIds[start]);
    let end = start + 1;
    while (
      label !== null &&
      end < locationIds.length &&
      areaOf(locationIds[end]) === label
    )
      end += 1;
    const size = end - start;
    if (label !== null && size > 1) {
      for (let index = start; index < end; index += 1) {
        const id = locationIds[index];
        if (id === undefined) continue;
        result.set(id, {
          label,
          position:
            index === start ? "first" : index === end - 1 ? "last" : "middle",
          size,
        });
      }
    }
    start = end;
  }
  return result;
}

/** Sprung zu einem Lagerplatz; nonce erlaubt denselben Platz erneut. */
type LocationReveal = { id: string; nonce: number };

/** Ein Abschnitt der Lagerplatzliste: ein einzelner Platz oder ein Bereich. */
export type LocationListSegment<Location> =
  | { kind: "place"; location: Location }
  | { kind: "area"; key: string; label: string; members: Location[] };

/**
 * Fasst die Plätze eines Bereichs samt ihren Boxen zu einem Abschnitt
 * zusammen, damit die Liste den Bereich eingeklappt zeigen kann.
 */
export function locationListSegments<
  Location extends { id: string; parentLocationId: string | null },
>(
  places: readonly Location[],
  areas: ReadonlyMap<string, LocationAreaPosition>,
): LocationListSegment<Location>[] {
  const segments: LocationListSegment<Location>[] = [];
  const groupOf = new Map<
    string,
    Extract<LocationListSegment<Location>, { kind: "area" }>
  >();
  let current: Extract<LocationListSegment<Location>, { kind: "area" }> | null =
    null;
  for (const place of places) {
    if (place.parentLocationId) {
      const group = groupOf.get(place.parentLocationId);
      if (group && group === current) {
        group.members.push(place);
        groupOf.set(place.id, group);
        continue;
      }
      current = null;
      segments.push({ kind: "place", location: place });
      continue;
    }
    const area = areas.get(place.id);
    if (area && area.position !== "first" && current?.label === area.label) {
      current.members.push(place);
      groupOf.set(place.id, current);
      continue;
    }
    if (area) {
      current = {
        kind: "area",
        key: place.id,
        label: area.label,
        members: [place],
      };
      groupOf.set(place.id, current);
      segments.push(current);
      continue;
    }
    current = null;
    segments.push({ kind: "place", location: place });
  }
  return segments;
}

/**
 * Lagerplätze nach Code, die Boxen eines Platzes direkt darunter. Eine Box,
 * deren Lagerplatz nicht in der Liste steht, erscheint am Ende.
 */
export function withBoxesBelowPlaces<
  Location extends {
    id: string;
    name: string;
    parentLocationId: string | null;
  },
>(locations: readonly Location[]): Location[] {
  const byName = (left: Location, right: Location) =>
    left.name.localeCompare(right.name, "de-CH", { numeric: true });
  const ids = new Set(locations.map((location) => location.id));
  const boxes = new Map<string, Location[]>();
  for (const location of locations) {
    if (location.parentLocationId && ids.has(location.parentLocationId)) {
      boxes.set(location.parentLocationId, [
        ...(boxes.get(location.parentLocationId) ?? []),
        location,
      ]);
    }
  }
  const result: Location[] = [];
  for (const place of locations
    .filter(
      (location) =>
        !location.parentLocationId || !ids.has(location.parentLocationId),
    )
    .sort(byName)) {
    result.push(place, ...(boxes.get(place.id) ?? []).sort(byName));
  }
  return result;
}

/**
 * Codes für neue Boxen auf einem Lagerplatz: «‹Platz›.B1», «‹Platz›.B2» …,
 * fortlaufend nach den bereits vergebenen Codes.
 */
export function nextBoxCodes(
  placeName: string,
  takenNames: readonly string[],
  count: number,
): string[] {
  const prefix = `${placeName.trim()}.B`;
  const taken = new Set(takenNames.map((name) => name.toUpperCase()));
  const codes: string[] = [];
  for (let number = 1; codes.length < count && number < 1000; number += 1) {
    const code = `${prefix}${number}`;
    if (!taken.has(code.toUpperCase())) codes.push(code);
  }
  return codes;
}

function parseItemStock(value: unknown): InventoryItemStock[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const entries: InventoryItemStock[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      typeof entry.locationId !== "string" ||
      typeof entry.label !== "string" ||
      typeof entry.physicalQuantity !== "number" ||
      typeof entry.availableQuantity !== "number" ||
      !Array.isArray(entry.locationIds) ||
      !entry.locationIds.every((id) => typeof id === "string")
    )
      return null;
    entries.push({
      locationId: entry.locationId,
      label: entry.label,
      physicalQuantity: entry.physicalQuantity,
      availableQuantity: entry.availableQuantity,
      locationIds: entry.locationIds as string[],
    });
  }
  return entries;
}

/** Lagerort (Lagerplatz): heisst wie sein Code, z. B. «WSICT.01.02». */
type InventoryLocation = {
  active: boolean;
  code: string | null;
  id: string;
  /** Anzeigename des Lagerorts (der Code, wie eingegeben). */
  name: string;
  /** Optionale Bemerkung; erscheint nicht auf Etiketten. */
  note: string | null;
  /** Lager, zu dem der Lagerort gehört; null = ohne Lager. */
  warehouseId: string | null;
  /** Lagerplatz, auf dem diese Box steht; null = selbst ein Lagerplatz. */
  parentLocationId: string | null;
};

/** Lager mit Standort; seine Lagerplätze sind Lagerorte. */
type InventoryWarehouse = {
  active: boolean;
  id: string;
  name: string;
  site: string | null;
};

type InventoryEvent = {
  id: string;
  /** Article of the movement; absent on older servers. */
  itemId: string | null;
  itemName: string;
  locationName: string | null;
  occurredAt: string;
  physicalDelta: number;
  reservedDelta: number;
  type: string;
};

type OpenReservation = {
  id: string;
  itemName: string;
  locationName: string;
  quantity: number;
  createdAt: string;
};

type ActiveInventoryCount = {
  id: string;
  locationName: string;
  status: "draft" | "counting";
  startedAt: string;
};

type SourceReservationEquipmentKey =
  | "projector"
  | "connections"
  | "display"
  | "audio"
  | "videocall"
  | "microphones";
type SourceReservationRule =
  | {
      id: string;
      sourceKind: "event_space_equipment";
      equipmentKey: SourceReservationEquipmentKey;
      itemId: string;
      locationId: string;
      quantity: number;
      enabled: boolean;
    }
  | {
      id: string;
      sourceKind: "onboarding_template_task";
      templateId: string;
      templateTaskId: string;
      itemId: string;
      locationId: string;
      quantity: number;
      enabled: boolean;
    };
type OnboardingTemplateTaskOption = {
  templateId: string;
  templateTitle: string;
  templateTaskId: string;
  templateTaskTitle: string;
};
type SourceReservationRules = {
  canManageEventRules: boolean;
  canManageOnboardingRules: boolean;
  rules: readonly SourceReservationRule[];
  onboardingTemplateTasks: readonly OnboardingTemplateTaskOption[];
};
type SourceReservationRuleValues =
  | {
      sourceKind: "event_space_equipment";
      equipmentKey: SourceReservationEquipmentKey;
      itemId: string;
      locationId: string;
      quantity: number;
      enabled: boolean;
    }
  | {
      sourceKind: "onboarding_template_task";
      templateId: string;
      templateTaskId: string;
      itemId: string;
      locationId: string;
      quantity: number;
      enabled: boolean;
    };

type InventoryMutationReceipt = {
  accepted: true;
  id: string;
};

export type InventoryDepartment = { id: string; name: string };

export type InventoryWorkspace = {
  /** Departments the user may assign to new items. */
  departments: readonly InventoryDepartment[];
  items: readonly InventoryItemSummary[];
  locations: readonly InventoryLocation[];
  lowStockItems: readonly InventoryItemSummary[];
  permissions: InventoryPermissions;
  warehouses: readonly InventoryWarehouse[];
  recentEvents: readonly InventoryEvent[];
  recentEventsHasMore: boolean;
  summary: InventorySummary;
};

type RecordValue = Record<string, unknown>;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REQUEST_ID_STORAGE_PREFIX = "nextdesk:inventory:request:";
const INVENTORY_ITEM_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const INVENTORY_ITEM_IMAGE_CONTENT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const SOURCE_RESERVATION_EQUIPMENT_OPTIONS = [
  { value: "projector", label: "Projektor" },
  { value: "connections", label: "Anschlüsse" },
  { value: "display", label: "Display" },
  { value: "audio", label: "Audio" },
  { value: "videocall", label: "Videokonferenz" },
  { value: "microphones", label: "Mikrofone" },
] as const satisfies readonly {
  value: SourceReservationEquipmentKey;
  label: string;
}[];

type InventoryMovementType =
  | "receipt"
  | "issue"
  | "transfer"
  | "defect"
  | "loss"
  | "adjustment_in"
  | "adjustment_out";

/** Eingabe eines Lagerorts: der Code ist der Lagerort, die Bemerkung optional. */
type LocationInput = {
  code?: string;
  /** Bemerkung; leer oder null löscht sie. */
  note?: string | null;
  /** Lager; null nimmt den Lagerort aus seinem Lager. */
  warehouseId?: string | null;
  /** Lagerplatz, auf dem eine neue Box steht (nur beim Erfassen). */
  parentLocationId?: string;
};

type InventoryAction =
  | {
      type: "manageLocation";
      tenantId: string;
      operation: "create";
      values: LocationInput & { code: string };
      clientRequestId: string;
    }
  | {
      type: "manageLocation";
      tenantId: string;
      locationId: string;
      operation: "update";
      values: LocationInput & { active?: boolean };
      clientRequestId: string;
    }
  | {
      type: "manageWarehouse";
      tenantId: string;
      operation: "create";
      values: { name: string; site?: string | null };
      clientRequestId: string;
    }
  | {
      type: "manageWarehouse";
      tenantId: string;
      warehouseId: string;
      operation: "update";
      values: { name?: string; site?: string | null; active?: boolean };
      clientRequestId: string;
    }
  | {
      type: "manageWarehouse";
      tenantId: string;
      warehouseId: string;
      operation: "archive";
      clientRequestId: string;
    }
  | {
      type: "manageLocation";
      tenantId: string;
      locationId: string;
      operation: "archive";
      clientRequestId: string;
    }
  | {
      type: "manageItem";
      tenantId: string;
      operation: "create";
      values: {
        articleNumber: string;
        name: string;
        category: string;
        unit: string;
        trackingMode: "quantity";
        minimumStock: number;
        targetStock: number;
        loanItem?: boolean;
        discontinued?: boolean;
        successorItemId?: string | null;
        departmentId?: string;
      };
      clientRequestId: string;
    }
  | {
      type: "manageItem";
      tenantId: string;
      operation: "update";
      itemId: string;
      values: { departmentId: string };
      clientRequestId: string;
    }
  | {
      type: "manageItem";
      tenantId: string;
      operation: "update";
      itemId: string;
      values: {
        articleNumber?: string;
        name?: string;
        category?: string;
        unit?: string;
        minimumStock?: number;
        targetStock?: number;
        loanItem?: boolean;
        discontinued?: boolean;
        successorItemId?: string | null;
      };
      clientRequestId: string;
    }
  | {
      type: "postMovement";
      tenantId: string;
      itemId: string;
      movementType: InventoryMovementType;
      quantity: number;
      fromLocationId?: string;
      toLocationId?: string;
      /** Receipt on an area: last place of «G10.2.1» to «G10.2.4». */
      toLocationEndId?: string;
      clientRequestId: string;
    }
  | {
      type: "postMovement";
      tenantId: string;
      movementType: "issue";
      reservationId: string;
      clientRequestId: string;
    }
  | {
      type: "reserve";
      tenantId: string;
      itemId: string;
      locationId: string;
      quantity: number;
      clientRequestId: string;
    }
  | {
      type: "releaseReservation";
      tenantId: string;
      reservationId: string;
      clientRequestId: string;
    }
  | {
      type: "startCount";
      tenantId: string;
      locationId: string;
      clientRequestId: string;
    }
  | {
      type: "recordCountLine";
      tenantId: string;
      countId: string;
      itemId: string;
      countedQuantity: number;
      clientRequestId: string;
    }
  | {
      type: "closeCount";
      tenantId: string;
      countId: string;
      clientRequestId: string;
    }
  | { type: "cancelCount"; tenantId: string; countId: string }
  | {
      type: "manageSourceReservationRule";
      tenantId: string;
      operation: "create";
      values: SourceReservationRuleValues;
    }
  | {
      type: "manageSourceReservationRule";
      tenantId: string;
      operation: "update";
      ruleId: string;
      values: SourceReservationRuleValues;
    };

type InventoryChangedHandler = (
  action: InventoryAction,
  successMessage: string,
) => Promise<InventoryMutationReceipt | null>;

/** Tab groups, shown like the settings tabs («section-tabs»). */
const sectionGroups: readonly {
  label: string;
  sections: readonly InventorySection[];
}[] = [
  { label: "Bestand", sections: ["Übersicht", "Artikel", "Lagerorte"] },
  {
    label: "Buchungen",
    sections: ["Wareneingang", "Bewegungen", "Inventur"],
  },
  { label: "Planung", sections: ["Beschaffung", "Automatik"] },
];

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: RecordValue, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function nonnegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" ? value : value === null ? null : null;
}

function parseItem(value: unknown): InventoryItemSummary | null {
  if (!isRecord(value)) return null;
  if (
    !hasOnlyKeys(value, [
      "id",
      "name",
      "hasPrimaryImage",
      "articleNumber",
      "unit",
      "trackingMode",
      "physicalQuantity",
      "reservedQuantity",
      "availableQuantity",
      "minQuantity",
      "targetQuantity",
      "locationName",
      "stock",
      "active",
      "loanItem",
      "discontinued",
      "successorItemId",
      "departmentId",
    ])
  )
    return null;
  const stock = parseItemStock(value.stock);
  if (
    value.discontinued !== undefined &&
    typeof value.discontinued !== "boolean"
  )
    return null;
  if (
    value.successorItemId !== undefined &&
    value.successorItemId !== null &&
    !isUuid(value.successorItemId)
  )
    return null;
  if (stock === null) return null;
  if (value.loanItem !== undefined && typeof value.loanItem !== "boolean")
    return null;
  if (
    value.departmentId !== undefined &&
    value.departmentId !== null &&
    !isUuid(value.departmentId)
  )
    return null;
  const physicalQuantity = nonnegativeNumber(value.physicalQuantity);
  const reservedQuantity = nonnegativeNumber(value.reservedQuantity);
  const availableQuantity = nonnegativeNumber(value.availableQuantity);
  const minQuantity = nonnegativeNumber(value.minQuantity);
  const targetQuantity = nonnegativeNumber(value.targetQuantity);
  if (
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.hasPrimaryImage !== "boolean" ||
    typeof value.unit !== "string" ||
    typeof value.active !== "boolean" ||
    (value.trackingMode !== "quantity" && value.trackingMode !== "serial") ||
    physicalQuantity === null ||
    reservedQuantity === null ||
    availableQuantity === null ||
    minQuantity === null ||
    targetQuantity === null ||
    reservedQuantity > physicalQuantity ||
    availableQuantity > physicalQuantity
  ) {
    return null;
  }
  return {
    active: value.active,
    articleNumber: nullableText(value.articleNumber),
    availableQuantity,
    departmentId:
      typeof value.departmentId === "string" ? value.departmentId : null,
    hasPrimaryImage: value.hasPrimaryImage,
    id: value.id,
    loanItem: value.loanItem === true,
    discontinued: value.discontinued === true,
    successorItemId:
      typeof value.successorItemId === "string" ? value.successorItemId : null,
    locationName: nullableText(value.locationName),
    minQuantity,
    name: value.name,
    physicalQuantity,
    reservedQuantity,
    stock,
    targetQuantity,
    trackingMode: value.trackingMode,
    unit: value.unit,
  };
}

function parseDepartment(value: unknown): InventoryDepartment | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ["id", "name"])) return null;
  return isUuid(value.id) &&
    typeof value.name === "string" &&
    value.name.length > 0
    ? { id: value.id, name: value.name }
    : null;
}

function parseLocation(value: unknown): InventoryLocation | null {
  if (!isRecord(value)) return null;
  if (
    !hasOnlyKeys(value, [
      "id",
      "name",
      "code",
      "active",
      "note",
      "warehouseId",
      "parentLocationId",
    ])
  )
    return null;
  return typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.active === "boolean" &&
    (typeof value.code === "string" || value.code === null) &&
    (value.note === undefined ||
      value.note === null ||
      typeof value.note === "string") &&
    (value.warehouseId === undefined ||
      value.warehouseId === null ||
      typeof value.warehouseId === "string") &&
    (value.parentLocationId === undefined ||
      value.parentLocationId === null ||
      typeof value.parentLocationId === "string")
    ? {
        active: value.active,
        code: nullableText(value.code),
        id: value.id,
        name: value.name,
        note: typeof value.note === "string" ? nullableText(value.note) : null,
        warehouseId:
          typeof value.warehouseId === "string" ? value.warehouseId : null,
        parentLocationId:
          typeof value.parentLocationId === "string"
            ? value.parentLocationId
            : null,
      }
    : null;
}

function parseWarehouse(value: unknown): InventoryWarehouse | null {
  if (!isRecord(value)) return null;
  if (!hasOnlyKeys(value, ["id", "name", "site", "active"])) return null;
  return typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.active === "boolean" &&
    (typeof value.site === "string" || value.site === null)
    ? {
        active: value.active,
        id: value.id,
        name: value.name,
        site: nullableText(value.site),
      }
    : null;
}

function parseEvent(value: unknown): InventoryEvent | null {
  if (!isRecord(value)) return null;
  if (
    !hasOnlyKeys(value, [
      "id",
      "type",
      "itemId",
      "itemName",
      "occurredAt",
      "physicalDelta",
      "reservedDelta",
      "locationName",
    ])
  )
    return null;
  const physicalDelta = finiteNumber(value.physicalDelta);
  const reservedDelta = finiteNumber(value.reservedDelta);
  return typeof value.id === "string" &&
    typeof value.type === "string" &&
    typeof value.itemName === "string" &&
    typeof value.occurredAt === "string" &&
    physicalDelta !== null &&
    reservedDelta !== null &&
    (typeof value.locationName === "string" || value.locationName === null) &&
    (value.itemId === undefined || typeof value.itemId === "string")
    ? {
        id: value.id,
        itemId: typeof value.itemId === "string" ? value.itemId : null,
        itemName: value.itemName,
        locationName: nullableText(value.locationName),
        occurredAt: value.occurredAt,
        physicalDelta,
        reservedDelta,
        type: value.type,
      }
    : null;
}

function parseList<T>(
  value: unknown,
  parse: (item: unknown) => T | null,
): T[] | null {
  if (!Array.isArray(value)) return null;
  const parsed = value.map(parse);
  return parsed.every((item): item is T => item !== null) ? parsed : null;
}

function parseOpenReservation(value: unknown): OpenReservation | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "id",
      "itemName",
      "locationName",
      "quantity",
      "createdAt",
    ])
  )
    return null;
  const amount = nonnegativeNumber(value.quantity);
  return isUuid(value.id) &&
    typeof value.itemName === "string" &&
    value.itemName.length > 0 &&
    typeof value.locationName === "string" &&
    value.locationName.length > 0 &&
    amount !== null &&
    amount > 0 &&
    typeof value.createdAt === "string" &&
    Number.isFinite(Date.parse(value.createdAt))
    ? {
        id: value.id.toLowerCase(),
        itemName: value.itemName,
        locationName: value.locationName,
        quantity: amount,
        createdAt: value.createdAt,
      }
    : null;
}

function parseActiveInventoryCount(
  value: unknown,
): ActiveInventoryCount | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["id", "locationName", "status", "startedAt"])
  )
    return null;
  return isUuid(value.id) &&
    typeof value.locationName === "string" &&
    value.locationName.length > 0 &&
    (value.status === "draft" || value.status === "counting") &&
    typeof value.startedAt === "string" &&
    Number.isFinite(Date.parse(value.startedAt))
    ? {
        id: value.id.toLowerCase(),
        locationName: value.locationName,
        status: value.status,
        startedAt: value.startedAt,
      }
    : null;
}

function parseOpenReservations(value: unknown): OpenReservation[] | null {
  if (
    !isRecord(value) ||
    !isRecord(value.data) ||
    !hasOnlyKeys(value.data, ["reservations"])
  )
    return null;
  return parseList(value.data.reservations, parseOpenReservation);
}

function parseActiveCounts(value: unknown): ActiveInventoryCount[] | null {
  if (
    !isRecord(value) ||
    !isRecord(value.data) ||
    !hasOnlyKeys(value.data, ["activeCounts"])
  )
    return null;
  return parseList(value.data.activeCounts, parseActiveInventoryCount);
}

function positiveThreeDecimalQuantity(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= 1_000_000_000 &&
    Number.isSafeInteger(Math.round(value * 1_000)) &&
    Math.round(value * 1_000) === value * 1_000
    ? value
    : null;
}

function sourceReservationEquipmentKey(
  value: unknown,
): SourceReservationEquipmentKey | null {
  return typeof value === "string" &&
    SOURCE_RESERVATION_EQUIPMENT_OPTIONS.some(
      (option) => option.value === value,
    )
    ? (value as SourceReservationEquipmentKey)
    : null;
}

function parseSourceReservationRule(
  value: unknown,
): SourceReservationRule | null {
  if (!isRecord(value) || !isUuid(value.id)) return null;
  const itemId = isUuid(value.itemId) ? value.itemId.toLowerCase() : null;
  const locationId = isUuid(value.locationId)
    ? value.locationId.toLowerCase()
    : null;
  const quantity = positiveThreeDecimalQuantity(value.quantity);
  if (
    !itemId ||
    !locationId ||
    quantity === null ||
    typeof value.enabled !== "boolean"
  ) {
    return null;
  }
  if (value.sourceKind === "event_space_equipment") {
    const equipmentKey = sourceReservationEquipmentKey(value.equipmentKey);
    return hasOnlyKeys(value, [
      "id",
      "sourceKind",
      "equipmentKey",
      "itemId",
      "locationId",
      "quantity",
      "enabled",
    ]) && equipmentKey
      ? {
          id: value.id.toLowerCase(),
          sourceKind: value.sourceKind,
          equipmentKey,
          itemId,
          locationId,
          quantity,
          enabled: value.enabled,
        }
      : null;
  }
  if (value.sourceKind === "onboarding_template_task") {
    return hasOnlyKeys(value, [
      "id",
      "sourceKind",
      "templateId",
      "templateTaskId",
      "itemId",
      "locationId",
      "quantity",
      "enabled",
    ]) &&
      isUuid(value.templateId) &&
      isUuid(value.templateTaskId)
      ? {
          id: value.id.toLowerCase(),
          sourceKind: value.sourceKind,
          templateId: value.templateId.toLowerCase(),
          templateTaskId: value.templateTaskId.toLowerCase(),
          itemId,
          locationId,
          quantity,
          enabled: value.enabled,
        }
      : null;
  }
  return null;
}

function parseOnboardingTemplateTaskOption(
  value: unknown,
): OnboardingTemplateTaskOption | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "templateId",
      "templateTitle",
      "templateTaskId",
      "templateTaskTitle",
    ]) ||
    !isUuid(value.templateId) ||
    !isUuid(value.templateTaskId) ||
    typeof value.templateTitle !== "string" ||
    value.templateTitle.trim().length < 2 ||
    value.templateTitle.length > 120 ||
    typeof value.templateTaskTitle !== "string" ||
    value.templateTaskTitle.trim().length < 2 ||
    value.templateTaskTitle.length > 240
  ) {
    return null;
  }
  return {
    templateId: value.templateId.toLowerCase(),
    templateTitle: value.templateTitle,
    templateTaskId: value.templateTaskId.toLowerCase(),
    templateTaskTitle: value.templateTaskTitle,
  };
}

export function parseSourceReservationRules(
  value: unknown,
): SourceReservationRules | null {
  if (
    !isRecord(value) ||
    !isRecord(value.data) ||
    !hasOnlyKeys(value.data, [
      "canManageEventRules",
      "canManageOnboardingRules",
      "rules",
      "onboardingTemplateTasks",
    ]) ||
    typeof value.data.canManageEventRules !== "boolean" ||
    typeof value.data.canManageOnboardingRules !== "boolean"
  ) {
    return null;
  }
  const canManageEventRules = value.data.canManageEventRules;
  const canManageOnboardingRules = value.data.canManageOnboardingRules;
  const rules = parseList(value.data.rules, parseSourceReservationRule);
  const onboardingTemplateTasks = parseList(
    value.data.onboardingTemplateTasks,
    parseOnboardingTemplateTaskOption,
  );
  if (
    !rules ||
    !onboardingTemplateTasks ||
    rules.some(
      (rule) =>
        (rule.sourceKind === "event_space_equipment" && !canManageEventRules) ||
        (rule.sourceKind === "onboarding_template_task" &&
          !canManageOnboardingRules),
    ) ||
    (!canManageOnboardingRules && onboardingTemplateTasks.length > 0)
  ) {
    return null;
  }
  return {
    canManageEventRules,
    canManageOnboardingRules,
    rules,
    onboardingTemplateTasks,
  };
}

export function parseMutationReceipt(
  value: unknown,
): InventoryMutationReceipt | null {
  if (
    !isRecord(value) ||
    !isRecord(value.data) ||
    // «area»: Wareneingang auf einen Platzbereich (z. B. «GL01.01.01–04»).
    !hasOnlyKeys(value.data, ["accepted", "id", "area"]) ||
    (value.data.area !== undefined && typeof value.data.area !== "string")
  )
    return null;
  return value.data.accepted === true && isUuid(value.data.id)
    ? { accepted: true, id: value.data.id.toLowerCase() }
    : null;
}

type InventoryItemImageUpload = {
  itemId: string;
  storageObjectPath: string;
  signedUrl: string;
  contentType: "image/jpeg" | "image/png" | "image/webp";
  byteSize: number;
  expiresIn: number;
};

function isInventoryItemImagePath(
  value: unknown,
  tenantId: string,
  itemId: string,
): value is string {
  if (typeof value !== "string") return false;
  const prefix = `${tenantId}/${itemId}/`;
  if (!value.startsWith(prefix)) return false;
  const objectId = value.slice(prefix.length);
  return objectId === objectId.toLowerCase() && isUuid(objectId);
}

function signedStorageUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length < 1 || value.length > 8_192) {
    return null;
  }
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username &&
      !url.password
      ? value
      : null;
  } catch {
    return null;
  }
}

function validImageResponseExpiry(
  value: unknown,
  maximum: number,
): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= maximum
    ? value
    : null;
}

export function parseInventoryItemImageUpload(
  value: unknown,
  tenantId: string,
  itemId: string,
): InventoryItemImageUpload | null {
  if (
    !isRecord(value) ||
    !isRecord(value.data) ||
    !hasOnlyKeys(value.data, [
      "itemId",
      "storageObjectPath",
      "signedUrl",
      "contentType",
      "byteSize",
      "expiresIn",
    ]) ||
    value.data.itemId !== itemId ||
    !isInventoryItemImagePath(value.data.storageObjectPath, tenantId, itemId)
  ) {
    return null;
  }
  const signedUrl = signedStorageUrl(value.data.signedUrl);
  const contentType = value.data.contentType;
  const byteSize = value.data.byteSize;
  const expiresIn = validImageResponseExpiry(value.data.expiresIn, 15 * 60);
  return signedUrl &&
    (contentType === "image/jpeg" ||
      contentType === "image/png" ||
      contentType === "image/webp") &&
    typeof byteSize === "number" &&
    Number.isSafeInteger(byteSize) &&
    byteSize >= 1 &&
    byteSize <= INVENTORY_ITEM_IMAGE_MAX_BYTES &&
    expiresIn !== null
    ? {
        itemId,
        storageObjectPath: value.data.storageObjectPath,
        signedUrl,
        contentType,
        byteSize,
        expiresIn,
      }
    : null;
}

export function parseInventoryItemImageDownloadUrl(
  value: unknown,
  itemId: string,
): { itemId: string; signedUrl: string; expiresIn: number } | null {
  if (
    !isRecord(value) ||
    !isRecord(value.data) ||
    !hasOnlyKeys(value.data, ["itemId", "signedUrl", "expiresIn"]) ||
    value.data.itemId !== itemId
  ) {
    return null;
  }
  const signedUrl = signedStorageUrl(value.data.signedUrl);
  const expiresIn = validImageResponseExpiry(value.data.expiresIn, 10 * 60);
  return signedUrl && expiresIn !== null
    ? { itemId, signedUrl, expiresIn }
    : null;
}

function parseInventoryItemImageCompletion(
  value: unknown,
  itemId: string,
): boolean {
  return (
    isRecord(value) &&
    isRecord(value.data) &&
    hasOnlyKeys(value.data, ["itemId", "hasPrimaryImage"]) &&
    value.data.itemId === itemId &&
    value.data.hasPrimaryImage === true
  );
}

function parseInventoryItemImageDeletion(
  value: unknown,
  itemId: string,
): boolean {
  return (
    isRecord(value) &&
    isRecord(value.data) &&
    hasOnlyKeys(value.data, ["itemId", "deleted"]) &&
    value.data.itemId === itemId &&
    value.data.deleted === true
  );
}

export function inventoryItemImageFileError(
  file: Pick<File, "type" | "size">,
): string | null {
  const contentType = file.type.trim().toLowerCase();
  if (!INVENTORY_ITEM_IMAGE_CONTENT_TYPES.has(contentType)) {
    return "Wähle ein JPEG-, PNG- oder WebP-Bild aus.";
  }
  if (!Number.isSafeInteger(file.size) || file.size < 1) {
    return "Das Bild darf nicht leer sein.";
  }
  if (file.size > INVENTORY_ITEM_IMAGE_MAX_BYTES) {
    return "Das Bild darf höchstens 5 MiB gross sein.";
  }
  return null;
}

function clientRequestStorageKey(tenantId: string, operation: string): string {
  return `${REQUEST_ID_STORAGE_PREFIX}${encodeURIComponent(tenantId)}:${encodeURIComponent(
    operation,
  )}`;
}

function requestIdForOperation(tenantId: string, operation: string): string {
  const key = clientRequestStorageKey(tenantId, operation);
  try {
    const stored = window.sessionStorage.getItem(key);
    if (isUuid(stored)) return stored.toLowerCase();
    if (stored !== null) window.sessionStorage.removeItem(key);
    const id = crypto.randomUUID().toLowerCase();
    window.sessionStorage.setItem(key, id);
    return id;
  } catch {
    // Storage can be unavailable in privacy-restricted browser contexts. The
    // submission still receives one browser-generated UUID in this case.
    return crypto.randomUUID().toLowerCase();
  }
}

function discardRequestIdForOperation(
  tenantId: string,
  operation: string,
): void {
  try {
    window.sessionStorage.removeItem(
      clientRequestStorageKey(tenantId, operation),
    );
  } catch {
    // A blocked sessionStorage must not prevent a permitted mutation.
  }
}

function useClientRequestId(tenantId: string, operation: string) {
  const requestId = useCallback(
    () => requestIdForOperation(tenantId, operation),
    [operation, tenantId],
  );
  const discard = useCallback(
    () => discardRequestIdForOperation(tenantId, operation),
    [operation, tenantId],
  );
  return { discard, requestId };
}

export function parseInventoryWorkspace(
  value: unknown,
): InventoryWorkspace | null {
  if (!isRecord(value) || !isRecord(value.data)) return null;
  const data = value.data;
  if (
    !hasOnlyKeys(data, [
      "permissions",
      "summary",
      "items",
      "locations",
      "recentEvents",
      "recentEventsHasMore",
      "lowStockItems",
      "departments",
      "warehouses",
    ])
  )
    return null;
  if (!isRecord(data.permissions) || !isRecord(data.summary)) return null;
  const permissions = data.permissions;
  const summary = data.summary;
  if (
    !hasOnlyKeys(permissions, [
      "canRead",
      "canManage",
      "canMove",
      "canAdjust",
      "canCloseInventoryCount",
      "canIssue",
    ]) ||
    !hasOnlyKeys(summary, [
      "criticalItemCount",
      "openReservationCount",
      "activeCountSessionCount",
    ])
  )
    return null;
  if (
    permissions.canRead !== true ||
    typeof permissions.canManage !== "boolean" ||
    typeof permissions.canMove !== "boolean" ||
    typeof permissions.canAdjust !== "boolean" ||
    typeof permissions.canCloseInventoryCount !== "boolean" ||
    (permissions.canIssue !== undefined &&
      typeof permissions.canIssue !== "boolean") ||
    nonnegativeNumber(summary.criticalItemCount) === null ||
    nonnegativeNumber(summary.openReservationCount) === null ||
    nonnegativeNumber(summary.activeCountSessionCount) === null ||
    (data.recentEventsHasMore !== undefined &&
      typeof data.recentEventsHasMore !== "boolean")
  ) {
    return null;
  }
  const items = parseList(data.items, parseItem);
  const locations = parseList(data.locations, parseLocation);
  const recentEvents = parseList(data.recentEvents, parseEvent);
  const lowStockItems = parseList(data.lowStockItems, parseItem);
  const departments =
    data.departments === undefined
      ? []
      : parseList(data.departments, parseDepartment);
  // Older servers do not know warehouses; then every place is «ohne Lager».
  const warehouses =
    data.warehouses === undefined
      ? []
      : parseList(data.warehouses, parseWarehouse);
  if (
    !items ||
    !locations ||
    !recentEvents ||
    !lowStockItems ||
    !departments ||
    !warehouses
  )
    return null;
  return {
    departments,
    items,
    locations,
    warehouses,
    lowStockItems,
    permissions: {
      canAdjust: permissions.canAdjust,
      canCloseInventoryCount: permissions.canCloseInventoryCount,
      // Older servers do not send it; then nobody may book out by hand.
      canIssue: permissions.canIssue === true,
      canManage: permissions.canManage,
      canMove: permissions.canMove,
      canRead: true,
    },
    recentEvents,
    recentEventsHasMore: data.recentEventsHasMore ?? false,
    summary: {
      activeCountSessionCount: summary.activeCountSessionCount as number,
      criticalItemCount: summary.criticalItemCount as number,
      openReservationCount: summary.openReservationCount as number,
    },
  };
}

function quantity(value: number, unit: string): string {
  return (
    new Intl.NumberFormat("de-CH", {
      maximumFractionDigits: 2,
    }).format(value) + ` ${unit}`
  );
}

/** Wie quantity(); für Stellen, an denen «quantity» ein Zustand ist. */
const formatQuantity = quantity;

function dateTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Unbekannt"
    : new Intl.DateTimeFormat("de-CH", {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(date);
}

function eventLabel(type: string): string {
  const labels: Record<string, string> = {
    adjustment: "Korrektur",
    inventory_count_post: "Inventurkorrektur",
    issue: "Ausgabe",
    receipt: "Wareneingang",
    reservation_hold: "Reservation",
    reservation_release: "Reservation aufgehoben",
    return: "Rückgabe",
    transfer: "Umlagerung",
    writeoff: "Defekt oder Verlust",
  };
  return labels[type] ?? "Bestandsbewegung";
}

function deltaLabel(value: number, unit: string): string {
  if (value === 0) return "—";
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${quantity(value, unit)}`;
}

export function Inventory({
  createRequestId,
  focusItemId,
  focusLocationId,
  labelBranding,
  onCreateRequestConsumed,
  onFocusConsumed,
  tenantId,
}: {
  createRequestId?: number | undefined;
  /** Opens the article list showing only this article (QR label link). */
  focusItemId?: string | undefined;
  /** Opens the article list showing only the stock at this storage location (QR label link). */
  focusLocationId?: string | undefined;
  /** Tenant name and logo for printed labels. */
  labelBranding?: LabelBranding | undefined;
  onCreateRequestConsumed?: (requestId: number) => void;
  /** Called once the focus link was applied, so it does not apply again. */
  onFocusConsumed?: () => void;
  tenantId: string;
}) {
  // Lagerplatz, zu dem die Artikelliste springt.
  const [revealLocation, setRevealLocation] = useState<LocationReveal | null>(
    null,
  );
  const [activeSection, setActiveSection] =
    useState<InventorySection>("Übersicht");
  // "+" menu: show the articles with the create form open.
  const [itemCreateRequestId, setItemCreateRequestId] = useState<
    number | undefined
  >(undefined);
  useEffect(() => {
    if (createRequestId === undefined) return;
    setActiveSection("Artikel");
    setItemCreateRequestId(createRequestId);
    onCreateRequestConsumed?.(createRequestId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createRequestId]);
  const [workspace, setWorkspace] = useState<InventoryWorkspace | null>(null);
  const [openReservations, setOpenReservations] = useState<OpenReservation[]>(
    [],
  );
  const [activeCounts, setActiveCounts] = useState<ActiveInventoryCount[]>([]);
  const [sourceReservationRules, setSourceReservationRules] =
    useState<SourceReservationRules | null>(null);
  const [loading, setLoading] = useState(true);
  // Suchbegriff der Artikelliste: hier gehalten, damit er das Neuladen nach
  // dem Einbuchen oder Speichern übersteht.
  const [articleQuery, setArticleQuery] = useState("");
  const [message, setMessage] = useState("");
  const [messageKind, setMessageKind] = useState<"error" | "success">("error");

  const readOpenReservations = useCallback(async (): Promise<
    OpenReservation[]
  > => {
    if (!supabase) {
      throw new Error("Die Verbindung zu nextDesk ist nicht konfiguriert.");
    }
    const { data, error } = await supabase.functions.invoke<unknown>(
      "inventory",
      {
        body: { tenantId, type: "listOpenReservations" },
      },
    );
    if (error) throw error;
    const parsed = parseOpenReservations(data);
    if (!parsed) {
      throw new Error(
        "Die Reservationsantwort ist unvollständig oder nicht autorisiert.",
      );
    }
    return parsed;
  }, [tenantId]);

  const readActiveCounts = useCallback(async (): Promise<
    ActiveInventoryCount[]
  > => {
    if (!supabase) {
      throw new Error("Die Verbindung zu nextDesk ist nicht konfiguriert.");
    }
    const { data, error } = await supabase.functions.invoke<unknown>(
      "inventory",
      {
        body: { tenantId, type: "listActiveCounts" },
      },
    );
    if (error) throw error;
    const parsed = parseActiveCounts(data);
    if (!parsed) {
      throw new Error(
        "Die Inventurantwort ist unvollständig oder nicht autorisiert.",
      );
    }
    return parsed;
  }, [tenantId]);

  const readSourceReservationRules =
    useCallback(async (): Promise<SourceReservationRules> => {
      if (!supabase) {
        throw new Error("Die Verbindung zu nextDesk ist nicht konfiguriert.");
      }
      const { data, error } = await supabase.functions.invoke<unknown>(
        "inventory",
        {
          body: { tenantId, type: "listSourceReservationRules" },
        },
      );
      if (error) throw error;
      const parsed = parseSourceReservationRules(data);
      if (!parsed) {
        throw new Error(
          "Die Regeln für automatische Reservationen sind unvollständig oder nicht autorisiert.",
        );
      }
      return parsed;
    }, [tenantId]);

  const load = useCallback(async (): Promise<boolean> => {
    if (!supabase) {
      setWorkspace(null);
      setOpenReservations([]);
      setActiveCounts([]);
      setSourceReservationRules(null);
      setLoading(false);
      setMessageKind("error");
      setMessage("Die Verbindung zu nextDesk ist nicht konfiguriert.");
      return false;
    }
    setLoading(true);
    setMessage("");
    try {
      // The three follow-up reads do not depend on the workspace response, so
      // they start together with it instead of one full round trip later.
      // Denied reads are discarded below according to the workspace
      // permissions.
      const workspacePromise = supabase.functions.invoke<unknown>("inventory", {
        body: { tenantId, type: "workspace" },
      });
      const followUps = Promise.allSettled([
        readOpenReservations(),
        readActiveCounts(),
        readSourceReservationRules(),
      ]);
      const { data, error } = await workspacePromise;
      if (error) throw error;
      const parsed = parseInventoryWorkspace(data);
      if (!parsed) {
        throw new Error(
          "Die Lagerantwort ist unvollständig oder nicht autorisiert.",
        );
      }
      const [reservationsResult, countsResult, sourceRulesResult] =
        await followUps;
      const unwrap = <T,>(
        wanted: boolean,
        result: PromiseSettledResult<T>,
        empty: T,
      ): T => {
        if (!wanted) return empty;
        if (result.status === "rejected") throw result.reason;
        return result.value;
      };
      const reservations = unwrap(
        parsed.permissions.canMove,
        reservationsResult,
        [] as OpenReservation[],
      );
      const counts = unwrap(
        parsed.permissions.canManage ||
          parsed.permissions.canCloseInventoryCount,
        countsResult,
        [] as ActiveInventoryCount[],
      );
      const sourceRules = unwrap(
        parsed.permissions.canManage,
        sourceRulesResult,
        null as SourceReservationRules | null,
      );
      setWorkspace(parsed);
      setOpenReservations(reservations);
      setActiveCounts(counts);
      setSourceReservationRules(sourceRules);
      return true;
    } catch (error) {
      setOpenReservations([]);
      setActiveCounts([]);
      setSourceReservationRules(null);
      setMessageKind("error");
      setMessage(
        await functionErrorMessage(
          error,
          "Das Lager konnte nicht geladen werden.",
        ),
      );
      return false;
    } finally {
      setLoading(false);
    }
  }, [
    readActiveCounts,
    readOpenReservations,
    readSourceReservationRules,
    tenantId,
  ]);

  useEffect(() => {
    setWorkspace(null);
    setOpenReservations([]);
    setActiveCounts([]);
    setSourceReservationRules(null);
    void load();
  }, [load]);

  // QR label link: show only this article until «Alle Artikel» is chosen.
  const [focusId, setFocusId] = useState<string | undefined>(focusItemId);
  useEffect(() => {
    if (!focusItemId) return;
    setFocusId(focusItemId);
    setActiveSection("Artikel");
    onFocusConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusItemId]);
  // QR label of a storage location: only the stock at this location.
  const [focusLocation, setFocusLocation] = useState<string | undefined>(
    focusLocationId,
  );
  useEffect(() => {
    if (!focusLocationId) return;
    setFocusLocation(focusLocationId);
    setActiveSection("Artikel");
    onFocusConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusLocationId]);
  const focusedLocation = focusLocation
    ? workspace?.locations.find((location) => location.id === focusLocation)
    : undefined;
  // Overview and movement lists: open one article in the article list.
  const openItem = useCallback((itemId: string) => {
    setFocusLocation(undefined);
    setFocusId(itemId);
    setActiveSection("Artikel");
  }, []);
  const currentItems = useMemo(
    () =>
      workspace?.items.filter(
        (item) =>
          item.active &&
          (!focusId || item.id === focusId) &&
          (!focusedLocation ||
            item.locationName === focusedLocation.name ||
            item.stock.some((entry) =>
              entry.locationIds.includes(focusedLocation.id),
            )),
      ) ?? [],
    [focusId, focusedLocation, workspace],
  );

  const occupants = useMemo(
    () => locationOccupants(workspace?.items ?? []),
    [workspace],
  );

  const onChanged = useCallback<InventoryChangedHandler>(
    async (action, successMessage) => {
      if (!supabase) {
        setMessageKind("error");
        setMessage("Die Verbindung zu nextDesk ist nicht konfiguriert.");
        return null;
      }
      setMessage("");
      try {
        const { data, error } = await supabase.functions.invoke<unknown>(
          "inventory",
          {
            body: action,
          },
        );
        if (error) throw error;
        const receipt = parseMutationReceipt(data);
        if (!receipt) {
          // Der Server hat erfolgreich geantwortet: Liste trotzdem neu laden,
          // damit niemand die Buchung wiederholt und doppelt bucht.
          await load();
          setMessageKind("error");
          setMessage(
            "Die Aktion wurde ausgeführt, die Bestätigung war aber unvollständig. Bitte den Bestand prüfen und die Aktion nicht wiederholen.",
          );
          return null;
        }

        const refreshed = await load();
        if (refreshed) {
          setMessageKind("success");
          setMessage(successMessage);
        } else {
          setMessageKind("error");
          setMessage(
            "Die Aktion wurde gespeichert, aber die Lageransicht konnte nicht aktualisiert werden.",
          );
        }
        return receipt;
      } catch (error) {
        setMessageKind("error");
        setMessage(
          await functionErrorMessage(
            error,
            "Die Lageraktion konnte nicht abgeschlossen werden.",
          ),
        );
        return null;
      }
    },
    [load],
  );

  const purge = useCallback<InventoryPurge>(
    async (kind, id, name) => {
      if (!supabase) return;
      const confirmed = await confirmDialog(
        kind === "warehouse"
          ? `Lager «${name}» endgültig löschen?\n\nDas Lager und alle seine Lagerplätze werden dauerhaft gelöscht und erscheinen auch nicht mehr im Archiv. Das lässt sich nicht rückgängig machen.`
          : `Lagerplatz «${name}» endgültig löschen?\n\nDer Lagerplatz wird dauerhaft gelöscht und erscheint auch nicht mehr im Archiv. Das lässt sich nicht rückgängig machen.`,
        { confirmLabel: "Endgültig löschen", tone: "danger" },
      );
      if (!confirmed) return;
      const { error } = await supabase.rpc(
        kind === "warehouse"
          ? "purge_inventory_warehouse"
          : "purge_inventory_location",
        kind === "warehouse"
          ? { p_tenant_id: tenantId, p_warehouse_id: id }
          : { p_tenant_id: tenantId, p_location_id: id },
      );
      if (error) {
        // Als Fenster: die Meldung oben auf der Seite ist nach dem Scrollen
        // nicht sichtbar.
        await alertDialog(inventoryPurgeErrorMessage(error.message));
        return;
      }
      await load();
      setMessageKind("success");
      setMessage(
        kind === "warehouse"
          ? `Das Lager «${name}» wurde endgültig gelöscht.`
          : `Der Lagerplatz «${name}» wurde endgültig gelöscht.`,
      );
    },
    [load, tenantId],
  );

  // Lagerplatz löschen: bei Bestand erst umbuchen (Dialog), dann löschen
  // (archivieren). Endgültig löschen bleibt ein zweiter Schritt.
  const [relocation, setRelocation] = useState<{
    location: InventoryLocation;
    boxes: readonly InventoryLocation[];
    entries: RelocationEntry[];
  } | null>(null);
  const removeLocation = useCallback(
    async (
      location: InventoryLocation,
      moves: readonly RelocationMove[],
    ): Promise<boolean> => {
      if (!supabase) return false;
      setMessage("");
      try {
        for (const move of moves) {
          await inventoryInvoke({
            type: "postMovement",
            tenantId,
            itemId: move.itemId,
            movementType: "transfer",
            quantity: move.quantity,
            fromLocationId: move.fromLocationId,
            toLocationId: move.toLocationId,
            clientRequestId: crypto.randomUUID(),
          });
        }
        await inventoryInvoke({
          type: "manageLocation",
          tenantId,
          operation: "archive",
          locationId: location.id,
          clientRequestId: crypto.randomUUID(),
        });
      } catch (error) {
        await load();
        setMessageKind("error");
        setMessage(
          error instanceof Error && error.message
            ? `${error.message} Bereits ausgeführte Umbuchungen bleiben bestehen.`
            : "Der Lagerplatz konnte nicht gelöscht werden.",
        );
        return false;
      }
      await load();
      setMessageKind("success");
      setMessage(
        moves.length > 0
          ? `Der Bestand wurde umgebucht und der Lagerplatz «${location.name}» gelöscht.`
          : `Der Lagerplatz «${location.name}» wurde gelöscht.`,
      );
      return true;
    },
    [load, tenantId],
  );
  const requestDelete = useCallback<LocationDelete>(
    async (location, boxes) => {
      const entries = relocationEntries(workspace?.items ?? [], [
        location.id,
        ...boxes.map((box) => box.id),
      ]);
      if (entries.length > 0) {
        setRelocation({ location, boxes, entries });
        return;
      }
      const activeBoxes = boxes.filter((box) => box.active).length;
      if (
        !(await confirmDialog(
          `${location.parentLocationId ? "Box" : "Lagerplatz"} «${location.name}» löschen?${
            activeBoxes > 0
              ? ` Die ${activeBoxes === 1 ? "Box" : `${activeBoxes} Boxen`} darauf ${activeBoxes === 1 ? "wird" : "werden"} ebenfalls gelöscht.`
              : ""
          }`,
          { confirmLabel: "Löschen", tone: "danger" },
        ))
      )
        return;
      await removeLocation(location, []);
    },
    [removeLocation, workspace],
  );

  return (
    <InventoryPurgeContext.Provider value={purge}>
      <LocationDeleteContext.Provider value={requestDelete}>
        <LocationOccupantsContext.Provider value={occupants}>
          <section className="inventory" aria-labelledby="inventory-heading">
            <header className="inventory__header panel">
              <div>
                <span className="eyebrow">LAGER</span>
                <h1 id="inventory-heading">Bestände sicher bewirtschaften</h1>
                <p>
                  Bestände, Reservationen und Inventuren werden serverseitig
                  geprüft und nachvollziehbar als Bewegungen festgehalten.
                </p>
              </div>
            </header>

            <nav
              aria-label="Lagerbereiche"
              className="section-tabs inventory__section-tabs"
              role="tablist"
            >
              {sectionGroups
                .map((group) => ({
                  ...group,
                  // Beschaffung und Automatik nur für die Lagerverwaltung.
                  // Wareneingang für alle, die einbuchen dürfen.
                  sections: group.sections.filter((section) =>
                    section === "Wareneingang"
                      ? workspace?.permissions.canMove === true
                      : (section !== "Beschaffung" &&
                          section !== "Automatik") ||
                        workspace?.permissions.canManage === true,
                  ),
                }))
                .filter((group) => group.sections.length > 0)
                .map((group) => (
                  <div
                    className="section-tabs__group"
                    key={group.label}
                    role="presentation"
                  >
                    <span aria-hidden="true" className="section-tabs__label">
                      {group.label}
                    </span>
                    <div className="section-tabs__row" role="presentation">
                      {group.sections.map((section) => (
                        <button
                          aria-selected={activeSection === section}
                          className={
                            activeSection === section
                              ? "section-tabs__tab is-active"
                              : "section-tabs__tab"
                          }
                          key={section}
                          onClick={() => {
                            // A notice belongs to the area where it happened.
                            if (section !== activeSection) setMessage("");
                            setActiveSection(section);
                          }}
                          role="tab"
                          type="button"
                        >
                          {section}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
            </nav>

            {/* Nach einer Änderung bleibt die Ansicht stehen (offene Lager,
              Scrollposition); «wird geladen» nur beim ersten Laden. */}
            {loading && !workspace ? (
              <p className="inventory__state">Lager wird geladen …</p>
            ) : null}
            {message ? (
              <div
                className={`inventory__state${
                  messageKind === "error" ? " inventory__state--error" : ""
                }`}
                role={messageKind === "error" ? "alert" : "status"}
              >
                {messageKind === "error" ? (
                  <AlertTriangle aria-hidden="true" size={18} />
                ) : (
                  <ShieldCheck aria-hidden="true" size={18} />
                )}
                <span>{message}</span>
              </div>
            ) : null}

            {workspace ? (
              <div className="inventory__content" role="tabpanel">
                {activeSection === "Übersicht" ? (
                  <InventoryOverview
                    onOpen={setActiveSection}
                    onOpenItem={openItem}
                    tenantId={tenantId}
                    workspace={workspace}
                  />
                ) : null}
                {activeSection === "Artikel" ? (
                  <InventoryItems
                    articleQuery={articleQuery}
                    canIssue={workspace.permissions.canIssue}
                    canManage={workspace.permissions.canManage}
                    canMove={workspace.permissions.canMove}
                    createOpenRequestId={itemCreateRequestId}
                    departments={workspace.departments}
                    focused={Boolean(focusId)}
                    focusedLocationName={focusedLocation?.name}
                    items={currentItems}
                    labelBranding={labelBranding}
                    locations={workspace.locations}
                    onShowAll={() => {
                      setFocusId(undefined);
                      setFocusLocation(undefined);
                    }}
                    onArticleQueryChange={setArticleQuery}
                    onChanged={onChanged}
                    onImagesChanged={load}
                    onOpenItem={openItem}
                    onOpenLocation={(locationId) => {
                      setRevealLocation((current) => ({
                        id: locationId,
                        nonce: (current?.nonce ?? 0) + 1,
                      }));
                      setActiveSection("Lagerorte");
                    }}
                    tenantId={tenantId}
                  />
                ) : null}
                {activeSection === "Lagerorte" ? (
                  <InventoryLocations
                    canManage={workspace.permissions.canManage}
                    labelBranding={labelBranding}
                    locations={workspace.locations}
                    onChanged={onChanged}
                    reveal={revealLocation}
                    onShowStock={(locationId) => {
                      setFocusId(undefined);
                      setFocusLocation(locationId);
                      setActiveSection("Artikel");
                    }}
                    tenantId={tenantId}
                    warehouses={workspace.warehouses}
                  />
                ) : null}
                {activeSection === "Wareneingang" &&
                workspace.permissions.canMove ? (
                  <InventoryGoodsReceipt
                    items={workspace.items}
                    locations={workspace.locations}
                    onChanged={onChanged}
                    tenantId={tenantId}
                  />
                ) : null}
                {activeSection === "Bewegungen" ? (
                  <InventoryEvents
                    canAdjust={workspace.permissions.canAdjust}
                    canIssue={workspace.permissions.canIssue}
                    canMove={workspace.permissions.canMove}
                    events={workspace.recentEvents}
                    hasMore={workspace.recentEventsHasMore}
                    items={workspace.items}
                    locations={workspace.locations}
                    onChanged={onChanged}
                    onOpenItem={openItem}
                    tenantId={tenantId}
                  />
                ) : null}
                {activeSection === "Reservationen" ? (
                  <InventoryReservations
                    canMove={workspace.permissions.canMove}
                    items={workspace.items}
                    locations={workspace.locations}
                    onChanged={onChanged}
                    openReservations={openReservations}
                    openReservationCount={
                      workspace.summary.openReservationCount
                    }
                    sourceReservationRules={sourceReservationRules}
                    tenantId={tenantId}
                  />
                ) : null}
                {activeSection === "Beschaffung" &&
                workspace.permissions.canManage ? (
                  <InventoryProcurement tenantId={tenantId} />
                ) : null}
                {activeSection === "Automatik" &&
                workspace.permissions.canManage ? (
                  <InventoryAutomation tenantId={tenantId} />
                ) : null}
                {activeSection === "Inventur" ? (
                  <InventoryCounts
                    activeCountSessionCount={
                      workspace.summary.activeCountSessionCount
                    }
                    activeCounts={activeCounts}
                    canClose={workspace.permissions.canCloseInventoryCount}
                    canManage={workspace.permissions.canManage}
                    items={workspace.items}
                    locations={workspace.locations}
                    onChanged={onChanged}
                    tenantId={tenantId}
                  />
                ) : null}
              </div>
            ) : null}
          </section>
          {relocation && workspace ? (
            <LocationRelocationDialog
              entries={relocation.entries}
              location={relocation.location}
              onClose={() => setRelocation(null)}
              onConfirm={async (moves) => {
                const done = await removeLocation(relocation.location, moves);
                if (done) setRelocation(null);
                return done;
              }}
              targets={workspace.locations.filter(
                (entry) =>
                  entry.active &&
                  entry.id !== relocation.location.id &&
                  !relocation.boxes.some((box) => box.id === entry.id),
              )}
            />
          ) : null}
        </LocationOccupantsContext.Provider>
      </LocationDeleteContext.Provider>
    </InventoryPurgeContext.Provider>
  );
}

/** Vor dem Löschen: Bestand auf einen oder mehrere Lagerplätze umbuchen. */
function LocationRelocationDialog({
  entries,
  location,
  onClose,
  onConfirm,
  targets,
}: {
  entries: readonly RelocationEntry[];
  location: InventoryLocation;
  onClose: () => void;
  onConfirm: (moves: RelocationMove[]) => Promise<boolean>;
  targets: readonly InventoryLocation[];
}) {
  const [plan, setPlan] = useState(() =>
    entries.map((entry) => [
      { toLocationId: "", quantity: formatAmount(entry.quantity) },
    ]),
  );
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const sortedTargets = useMemo(
    () =>
      [...targets].sort((left, right) =>
        left.name.localeCompare(right.name, "de-CH", { numeric: true }),
      ),
    [targets],
  );
  const update = (
    entryIndex: number,
    rowIndex: number,
    change: Partial<{ toLocationId: string; quantity: string }>,
  ) =>
    setPlan((current) =>
      current.map((rows, index) =>
        index === entryIndex
          ? rows.map((row, position) =>
              position === rowIndex ? { ...row, ...change } : row,
            )
          : rows,
      ),
    );
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const result = relocationMoves(entries, plan);
    if ("error" in result) {
      setError(result.error);
      return;
    }
    setError("");
    setSaving(true);
    const done = await onConfirm(result.moves);
    setSaving(false);
    if (!done) onClose();
  };

  return (
    <div
      className="inventory-booking-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <form
        aria-labelledby="inventory-relocation-title"
        aria-modal="true"
        className="inventory-booking"
        onSubmit={(event) => void submit(event)}
        role="dialog"
      >
        <header className="inventory-booking__header">
          <div>
            <p className="eyebrow">LAGERPLATZ LÖSCHEN</p>
            <h2 id="inventory-relocation-title">{location.name}</h2>
            <p>
              {tn(
                "Hier ist noch Bestand eingebucht. Wähle, wohin er umgebucht wird; du kannst ihn auf mehrere Lagerplätze verteilen.",
                "Hier ist noch Bestand eingebucht. Wählen Sie, wohin er umgebucht wird; Sie können ihn auf mehrere Lagerplätze verteilen.",
              )}
            </p>
          </div>
          <button
            aria-label="Schliessen"
            className="more-button"
            disabled={saving}
            onClick={onClose}
            type="button"
          >
            <X aria-hidden="true" size={18} />
          </button>
        </header>
        <div className="inventory-relocation">
          {entries.map((entry, entryIndex) => (
            <fieldset
              className="inventory-relocation__item"
              key={`${entry.itemId}:${entry.fromLocationId}`}
            >
              <legend>
                <strong>{entry.itemName}</strong>
                <small>
                  {formatAmount(entry.quantity)} {entry.unit}
                  {entry.fromLocationName !== location.name
                    ? ` · ${entry.fromLocationName}`
                    : ""}
                </small>
              </legend>
              {(plan[entryIndex] ?? []).map((row, rowIndex) => (
                <div className="inventory-relocation__row" key={rowIndex}>
                  <LocationSearchInput
                    ariaLabel={`Ziel-Lagerplatz für ${entry.itemName}`}
                    disabled={saving}
                    locations={sortedTargets}
                    onChange={(id) =>
                      update(entryIndex, rowIndex, { toLocationId: id })
                    }
                    placeholder="Lagerplatz suchen …"
                    value={row.toLocationId}
                  />
                  <input
                    aria-label={`Menge für ${entry.itemName}`}
                    disabled={saving}
                    inputMode="decimal"
                    onChange={(event) =>
                      update(entryIndex, rowIndex, {
                        quantity: event.target.value,
                      })
                    }
                    required
                    value={row.quantity}
                  />
                  <span className="inventory-relocation__unit">
                    {entry.unit}
                  </span>
                  {(plan[entryIndex] ?? []).length > 1 ? (
                    <button
                      aria-label="Zeile entfernen"
                      className="icon-button"
                      disabled={saving}
                      onClick={() =>
                        setPlan((current) =>
                          current.map((rows, index) =>
                            index === entryIndex
                              ? rows.filter(
                                  (_, position) => position !== rowIndex,
                                )
                              : rows,
                          ),
                        )
                      }
                      type="button"
                    >
                      <X aria-hidden="true" size={15} />
                    </button>
                  ) : null}
                </div>
              ))}
              <button
                className="text-button"
                disabled={saving}
                onClick={() =>
                  setPlan((current) =>
                    current.map((rows, index) =>
                      index === entryIndex
                        ? [...rows, { toLocationId: "", quantity: "" }]
                        : rows,
                    ),
                  )
                }
                type="button"
              >
                <Plus aria-hidden="true" size={14} /> Weiterer Lagerplatz
              </button>
            </fieldset>
          ))}
          {sortedTargets.length === 0 ? (
            <p className="inventory__state inventory__state--error">
              Es gibt keinen anderen aktiven Lagerplatz, auf den umgebucht
              werden kann.
            </p>
          ) : null}
          {error ? (
            <p
              className="inventory__state inventory__state--error"
              role="alert"
            >
              {error}
            </p>
          ) : null}
        </div>
        <div className="inventory-booking__actions">
          <button
            className="secondary-button"
            disabled={saving}
            onClick={onClose}
            type="button"
          >
            Abbrechen
          </button>
          <button
            className="inventory-booking__issue"
            disabled={saving || sortedTargets.length === 0}
            type="submit"
          >
            {saving ? "Wird umgebucht …" : "Umbuchen und löschen"}
          </button>
        </div>
      </form>
    </div>
  );
}

function InventoryOverview({
  onOpen,
  onOpenItem,
  tenantId,
  workspace,
}: {
  tenantId: string;
  /** Opens a section of the stock module (the tiles are links). */
  onOpen: (section: InventorySection) => void;
  /** Opens one article in the article list. */
  onOpenItem: (itemId: string) => void;
  workspace: InventoryWorkspace;
}) {
  // Wie in der Artikelliste: Hat ein Artikel kein eigenes Bild, gilt das Bild
  // des verknüpften Shop-Artikels.
  const [shopImages, setShopImages] = useState<ReadonlyMap<
    string,
    ShopLink
  > | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchShopLinks(tenantId)
      .then((result) => {
        if (!cancelled) setShopImages(result.linked);
      })
      .catch(() => {
        // Ohne Shop-Modul gibt es nur die eigenen Lagerbilder.
      });
    return () => {
      cancelled = true;
    };
  }, [tenantId]);
  return (
    <>
      <div className="inventory__metrics">
        <button
          className={`inventory__metric inventory__metric--link ${
            workspace.summary.criticalItemCount > 0
              ? "inventory__metric--attention"
              : "inventory__metric--ok"
          }`}
          onClick={() => onOpen("Artikel")}
          type="button"
        >
          {workspace.summary.criticalItemCount > 0 ? (
            <AlertTriangle aria-hidden="true" size={19} />
          ) : (
            <CircleCheck aria-hidden="true" size={19} />
          )}
          <span>Unterbestand</span>
          <strong>{workspace.summary.criticalItemCount}</strong>
          <small>
            {workspace.summary.criticalItemCount > 0
              ? "Artikel benötigen Aufmerksamkeit"
              : "Alles im grünen Bereich"}
          </small>
        </button>
        <button
          className="inventory__metric inventory__metric--link"
          onClick={() => onOpen("Inventur")}
          type="button"
        >
          <ClipboardList aria-hidden="true" size={19} />
          <span>Laufende Inventuren</span>
          <strong>{workspace.summary.activeCountSessionCount}</strong>
          <small>werden erst bewusst abgeschlossen</small>
        </button>
      </div>
      <div className="inventory__grid">
        <section className="inventory__panel panel">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">HANDLUNGSBEDARF</span>
              <h2>Unter Mindestbestand</h2>
            </div>
            <AlertTriangle aria-hidden="true" size={20} />
          </div>
          {workspace.lowStockItems.length ? (
            <ul className="inventory__list inventory__list--thumbs">
              {workspace.lowStockItems.map((item) => (
                <li key={item.id}>
                  <InventoryItemImage
                    canManage={false}
                    fallbackImageUrl={
                      shopImages?.get(item.id)?.imageUrl ?? null
                    }
                    item={item}
                    onImagesChanged={async () => true}
                    tenantId={tenantId}
                  />
                  <button
                    className="inventory__item-link"
                    onClick={() => onOpenItem(item.id)}
                    title="Artikel öffnen"
                    type="button"
                  >
                    <strong>{item.name}</strong>
                    <small>
                      {item.locationName ?? "Ohne Lagerort"} · Mindestbestand{" "}
                      {quantity(item.minQuantity, item.unit)}
                    </small>
                  </button>
                  <b>{quantity(item.availableQuantity, item.unit)}</b>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyInventoryState text="Alle sichtbaren Artikel liegen über dem Mindestbestand." />
          )}
        </section>
        <section className="inventory__panel panel">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">VERLAUF</span>
              <h2>Letzte Bewegungen</h2>
            </div>
            <ArrowLeftRight aria-hidden="true" size={20} />
          </div>
          <InventoryEventList
            events={workspace.recentEvents.slice(0, 6)}
            items={workspace.items}
            onOpenItem={onOpenItem}
          />
        </section>
      </div>
    </>
  );
}

async function inventoryInvoke(body: Record<string, unknown>) {
  if (!supabase) {
    throw new Error("Die Verbindung zu nextDesk ist nicht konfiguriert.");
  }
  const { data, error } = await supabase.functions.invoke<unknown>(
    "inventory",
    { body },
  );
  if (error) {
    throw new Error(
      await functionErrorMessage(
        error,
        "Die Lageraktion konnte nicht abgeschlossen werden.",
      ),
    );
  }
  return data;
}

/** Lagerzugriffe des gemeinsamen Artikelformulars (siehe shop.tsx). */
function inventoryEditorApi(tenantId: string): StockEditor["api"] {
  return {
    saveItem: async (values, itemId) => {
      const data = await inventoryInvoke(
        itemId
          ? {
              type: "manageItem",
              tenantId,
              operation: "update",
              itemId,
              values,
              clientRequestId: crypto.randomUUID(),
            }
          : {
              type: "manageItem",
              tenantId,
              operation: "create",
              values: { ...values, trackingMode: "quantity" },
              clientRequestId: crypto.randomUUID(),
            },
      );
      const receipt = parseMutationReceipt(data);
      const id = receipt?.id ?? itemId;
      if (!id) {
        throw new Error(
          "Die Lagerantwort hat keinen bestätigten Vorgang enthalten.",
        );
      }
      return id;
    },
    postStock: async ({ itemId, locationId, delta }) => {
      await inventoryInvoke({
        type: "postMovement",
        tenantId,
        itemId,
        movementType: delta > 0 ? "receipt" : "adjustment_out",
        quantity: Math.abs(delta),
        ...(delta > 0
          ? { toLocationId: locationId }
          : { fromLocationId: locationId }),
        clientRequestId: crypto.randomUUID(),
      });
    },
    moveStock: async ({ itemId, fromLocationId, toLocationId, quantity }) => {
      await inventoryInvoke({
        type: "postMovement",
        tenantId,
        itemId,
        movementType: "transfer",
        quantity,
        fromLocationId,
        toLocationId,
        clientRequestId: crypto.randomUUID(),
      });
    },
    uploadImage: (itemId, file) =>
      uploadInventoryItemImageFile(tenantId, itemId, file),
    deleteImage: async (itemId) => {
      const data = await inventoryInvoke({ type: "delete", tenantId, itemId });
      if (!parseInventoryItemImageDeletion(data, itemId)) {
        throw new Error("Ungültige Löschantwort.");
      }
    },
    deleteItem: async (itemId) => {
      const data = await inventoryInvoke({
        type: "deleteItem",
        tenantId,
        itemId,
      });
      const deleted =
        isRecord(data) && isRecord(data.data) ? data.data.deleted : undefined;
      if (deleted === true) return "deleted";
      if (deleted === false) return "in_use";
      throw new Error("Ungültige Löschantwort.");
    },
    archiveItem: async (itemId) => {
      await inventoryInvoke({
        type: "manageItem",
        tenantId,
        operation: "archive",
        itemId,
        clientRequestId: crypto.randomUUID(),
      });
    },
    loadImageUrl: async (itemId) => {
      const data = await inventoryInvoke({
        type: "createDownloadUrl",
        tenantId,
        itemId,
      });
      return (
        parseInventoryItemImageDownloadUrl(data, itemId)?.signedUrl ?? null
      );
    },
  };
}

function InventoryItems({
  articleQuery,
  canIssue,
  canManage,
  canMove,
  createOpenRequestId,
  departments,
  focused,
  focusedLocationName,
  items,
  labelBranding,
  locations,
  onArticleQueryChange: setArticleQuery,
  onChanged,
  onImagesChanged,
  onOpenItem,
  onOpenLocation,
  onShowAll,
  tenantId,
}: {
  articleQuery: string;
  /** Springt zum Lagerplatz unter «Lagerorte». */
  onOpenLocation: (locationId: string) => void;
  /** Zeigt nur diesen Artikel (z. B. den Nachfolgeartikel). */
  onOpenItem: (itemId: string) => void;
  onArticleQueryChange: (query: string) => void;
  /** «Ausbuchen» by hand (role «Lagerverwaltung»). */
  canIssue: boolean;
  canManage: boolean;
  /** «Einbuchen» (goods receipt). */
  canMove: boolean;
  /** Opens the create form (key) when set by the "+" menu. */
  createOpenRequestId?: number | undefined;
  departments: readonly InventoryDepartment[];
  /** Only one article is shown (QR label link). */
  focused: boolean;
  /** Only the stock at this storage location is shown (QR label link). */
  focusedLocationName?: string | undefined;
  items: readonly InventoryItemSummary[];
  labelBranding?: LabelBranding | undefined;
  locations: readonly InventoryLocation[];
  onShowAll: () => void;
  onChanged: InventoryChangedHandler;
  onImagesChanged: () => Promise<boolean>;
  tenantId: string;
}) {
  // Die Abteilung wird nur gezeigt, wenn mehrere zur Auswahl stehen.
  const showDepartment = departments.length > 1;
  const departmentNames = new Map(
    departments.map((department) => [department.id, department.name]),
  );
  // Shop-Verknüpfung: welcher Lagerartikel im Shop angeboten wird.
  const [shop, setShop] = useState<{
    canManage: boolean;
    linked: Map<
      string,
      { name: string; active: boolean; kind: string; imageUrl: string | null }
    >;
  } | null>(null);
  const [shopNotice, setShopNotice] = useState("");
  const [booking, setBooking] = useState<{
    item: InventoryItemSummary;
    mode: "receipt" | "issue";
  } | null>(null);
  const [shopError, setShopError] = useState("");
  // Bestellungen beim Lieferanten für diesen Artikel.
  const [ordersItem, setOrdersItem] = useState<InventoryItemSummary | null>(
    null,
  );
  // Offene Bestellungen beim Lieferanten je Artikel (Spalte «Bestellt»).
  const [openOrders, setOpenOrders] = useState<
    ReadonlyMap<string, OpenSupplierOrder>
  >(() => new Map());
  const loadOpenOrders = useCallback(async () => {
    setOpenOrders(await fetchOpenSupplierOrders(tenantId));
  }, [tenantId]);
  useEffect(() => {
    void loadOpenOrders();
  }, [loadOpenOrders]);
  const [offering, setOffering] = useState<string | null>(null);
  // Artikelformular (gleiche Felder wie im Shop) für Erfassen und Bearbeiten.
  const [editorRequest, setEditorRequest] = useState<EditorRequest | null>(
    null,
  );
  const [editorStock, setEditorStock] = useState<StockEditor | null>(null);
  // Etiketten: ausgewählte Artikel und Druckdialog.
  const [labelSelection, setLabelSelection] = useState<Set<string>>(
    () => new Set(),
  );
  const [labelDialogOpen, setLabelDialogOpen] = useState(false);
  const labelItems = items.filter((item) => labelSelection.has(item.id));
  const visibleItems = useMemo(
    () => filterInventoryItems(items, articleQuery),
    [items, articleQuery],
  );
  const itemNameById = useMemo(
    () => new Map(items.map((entry) => [entry.id, entry.name])),
    [items],
  );
  const openEditor = useCallback(
    (item: InventoryItemSummary | null) => {
      const activeLocations = locations
        .filter((location) => location.active)
        .map((location) => ({ id: location.id, name: location.name }));
      setEditorStock({
        item: item
          ? {
              id: item.id,
              name: item.name,
              articleNumber: item.articleNumber,
              unit: item.unit,
              minQuantity: item.minQuantity,
              targetQuantity: item.targetQuantity,
              loanItem: item.loanItem === true,
              discontinued: item.discontinued === true,
              successorItemId: item.successorItemId ?? null,
              physicalQuantity: item.physicalQuantity,
              locationId: item.locationName
                ? (locations.find(
                    (location) => location.name === item.locationName,
                  )?.id ?? null)
                : null,
              hasPrimaryImage: item.hasPrimaryImage,
              departmentId: item.departmentId,
            }
          : null,
        locations: activeLocations,
        successorOptions: items
          .filter((entry) => entry.active && entry.id !== item?.id)
          .map((entry) => ({
            id: entry.id,
            label: entry.articleNumber
              ? `${entry.name} (${entry.articleNumber})`
              : entry.name,
          }))
          .sort((left, right) =>
            left.label.localeCompare(right.label, "de-CH"),
          ),
        api: inventoryEditorApi(tenantId),
      });
      setEditorRequest({ kind: "stock", nonce: Date.now() });
    },
    [items, locations, tenantId],
  );
  const openedCreateRequest = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (
      canManage &&
      createOpenRequestId !== undefined &&
      openedCreateRequest.current !== createOpenRequestId
    ) {
      openedCreateRequest.current = createOpenRequestId;
      openEditor(null);
    }
  }, [canManage, createOpenRequestId, openEditor]);
  const loadShop = useCallback(async () => {
    try {
      setShop(await fetchShopLinks(tenantId));
    } catch {
      // Ohne Shop-Modul bleibt die Spalte leer.
      setShop(null);
    }
  }, [tenantId]);
  useEffect(() => {
    void loadShop();
  }, [loadShop]);
  const offer = async (item: InventoryItemSummary) => {
    setOffering(item.id);
    setShopError("");
    setShopNotice("");
    try {
      const result = await shopApi.offerInventoryItem(tenantId, item.id);
      setShopNotice(
        result.created
          ? `«${item.name}» ist jetzt im Shop.`
          : `«${item.name}» war schon im Shop.`,
      );
      await loadShop();
    } catch (nextError) {
      setShopError(
        nextError instanceof Error
          ? nextError.message
          : "Der Artikel konnte nicht in den Shop übernommen werden.",
      );
    } finally {
      setOffering(null);
    }
  };
  return (
    <section className="inventory__panel panel">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">ARTIKEL</span>
          <h2>Bestand nach Artikel</h2>
          <p>
            Physischer und reservierter Bestand stammen aus dem serverseitigen
            Bewegungsbuch.
          </p>
        </div>
        {canManage ? (
          <span className="inventory__permission">
            Artikelverwaltung erlaubt
          </span>
        ) : null}
      </div>
      {canManage ? (
        <div className="inventory__create-row">
          <button
            className="primary-button"
            onClick={() => openEditor(null)}
            type="button"
          >
            <Plus aria-hidden="true" size={16} /> Artikel erfassen
          </button>
        </div>
      ) : null}
      {canManage && editorStock ? (
        <CatalogEditor
          departments={[...departments]}
          onDone={(message) => {
            setEditorRequest(null);
            if (message) {
              setShopNotice(message);
              void onImagesChanged();
              void loadShop();
            }
          }}
          request={editorRequest}
          stock={editorStock}
          tenantId={tenantId}
        />
      ) : null}
      {focused ? (
        <p className="inventory__focus-note" role="status">
          Es wird nur dieser Artikel angezeigt.{" "}
          <button className="text-button" onClick={onShowAll} type="button">
            Alle Artikel anzeigen
          </button>
        </p>
      ) : null}
      {focusedLocationName ? (
        <p className="inventory__focus-note" role="status">
          Es werden nur die Artikel am Lagerort «{focusedLocationName}»
          angezeigt.{" "}
          <button className="text-button" onClick={onShowAll} type="button">
            Alle Artikel anzeigen
          </button>
        </p>
      ) : null}
      {shopNotice ? (
        <p className="form-success" role="status">
          {shopNotice}
        </p>
      ) : null}
      {items.length > 0 ? (
        <label className="inventory__search">
          <span className="sr-only">Artikel suchen</span>
          <Search aria-hidden="true" size={16} />
          <input
            onChange={(event) => setArticleQuery(event.target.value)}
            placeholder="Artikel suchen: Name, Artikelnummer oder Lagerort"
            type="search"
            value={articleQuery}
          />
        </label>
      ) : null}
      {items.length > 0 ? (
        <LabelSelectionBar
          onClear={() => setLabelSelection(new Set())}
          onPrint={() => setLabelDialogOpen(true)}
          onSelectVisible={() =>
            setLabelSelection(new Set(visibleItems.map((item) => item.id)))
          }
          selectedCount={labelItems.length}
          visibleCount={visibleItems.length}
        />
      ) : null}
      {labelDialogOpen ? (
        <AssetLabelDialog
          branding={labelBranding}
          buildItems={(_mode, baseUrl) =>
            labelItems.map((item) =>
              inventoryLabelItem(
                {
                  id: item.id,
                  name: item.name,
                  articleNumber: item.articleNumber,
                  locationName: item.locationName,
                },
                baseUrl,
              ),
            )
          }
          count={labelItems.length}
          onClose={() => setLabelDialogOpen(false)}
          webOnly
        />
      ) : null}
      {shopError ? (
        <p className="form-error" role="alert">
          {shopError}
        </p>
      ) : null}
      {items.length > 0 && visibleItems.length === 0 ? (
        <p className="empty-state">
          Kein Artikel passt zu «{articleQuery.trim()}».
        </p>
      ) : items.length ? (
        <div className="inventory__table-wrap">
          <table className="inventory__table">
            <thead>
              <tr>
                <th className="inventory__col-check">
                  <span className="sr-only">Für Etikett auswählen</span>
                </th>
                <th>Artikel</th>
                {showDepartment ? <th>Abteilung</th> : null}
                <th>Lagerort</th>
                <th className="inventory__num">Physisch</th>
                <th className="inventory__num">Reserviert</th>
                <th className="inventory__num">Verfügbar</th>
                <th className="inventory__num">Bestellt</th>
                <th className="inventory__num">Mindest&shy;bestand</th>
                {shop ? <th>Shop</th> : null}
              </tr>
            </thead>
            <tbody>
              {visibleItems.map((item) => (
                <tr key={item.id}>
                  <td className="inventory__col-check">
                    <label className="inventory__check">
                      <input
                        checked={labelSelection.has(item.id)}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setLabelSelection((current) => {
                            const next = new Set(current);
                            if (checked) next.add(item.id);
                            else next.delete(item.id);
                            return next;
                          });
                        }}
                        type="checkbox"
                      />
                      <span className="sr-only">
                        Für Etikett auswählen: {item.name}
                      </span>
                    </label>
                  </td>
                  <td>
                    <div className="inventory__article">
                      {/* Bilder werden nur im Artikelformular geändert. */}
                      <InventoryItemImage
                        canManage={false}
                        fallbackImageUrl={
                          shop?.linked.get(item.id)?.imageUrl ?? null
                        }
                        item={item}
                        onImagesChanged={onImagesChanged}
                        tenantId={tenantId}
                      />
                      <div className="inventory__article-copy">
                        <strong>{item.name}</strong>
                        <small>
                          {item.articleNumber ?? "Ohne Artikelnummer"} ·{" "}
                          {item.trackingMode === "serial"
                            ? "Serienführung"
                            : item.loanItem
                              ? "Ausleihartikel"
                              : "Mengenartikel"}
                        </small>
                        {item.discontinued ? (
                          <span className="inventory__discontinued">
                            Nicht mehr bestellen
                            {item.successorItemId &&
                            itemNameById.get(item.successorItemId) ? (
                              <>
                                {" · Nachfolger: "}
                                <button
                                  className="inventory__successor-link"
                                  onClick={() =>
                                    onOpenItem(item.successorItemId!)
                                  }
                                  title="Nachfolgeartikel öffnen"
                                  type="button"
                                >
                                  {itemNameById.get(item.successorItemId)}
                                </button>
                              </>
                            ) : null}
                          </span>
                        ) : null}
                        <span className="inventory__item-actions">
                          {canManage ? (
                            <button
                              className="secondary-button inventory__item-edit"
                              onClick={() => openEditor(item)}
                              type="button"
                            >
                              Bearbeiten
                            </button>
                          ) : null}
                          <button
                            className="secondary-button"
                            onClick={() => setOrdersItem(item)}
                            title="Wer hat wann wie viel beim Lieferanten bestellt"
                            type="button"
                          >
                            <ShoppingCart aria-hidden="true" size={15} />
                            Bestellungen
                          </button>
                          {(canMove || canIssue) &&
                          item.active &&
                          item.trackingMode !== "serial" ? (
                            <span className="inventory__item-booking">
                              {canMove ? (
                                <button
                                  className="secondary-button"
                                  onClick={() =>
                                    setBooking({ item, mode: "receipt" })
                                  }
                                  type="button"
                                >
                                  <PackagePlus aria-hidden="true" size={15} />
                                  Einbuchen
                                </button>
                              ) : null}
                              {canIssue ? (
                                <button
                                  className="secondary-button"
                                  disabled={item.availableQuantity <= 0}
                                  onClick={() =>
                                    setBooking({ item, mode: "issue" })
                                  }
                                  title={
                                    item.availableQuantity <= 0
                                      ? "Kein verfügbarer Bestand zum Ausbuchen."
                                      : undefined
                                  }
                                  type="button"
                                >
                                  <PackageMinus aria-hidden="true" size={15} />
                                  Ausbuchen
                                </button>
                              ) : null}
                            </span>
                          ) : null}
                        </span>
                      </div>
                    </div>
                  </td>
                  {showDepartment ? (
                    <td>
                      {canManage ? (
                        <InventoryItemDepartmentSelect
                          departments={departments}
                          item={item}
                          onChanged={onChanged}
                          tenantId={tenantId}
                        />
                      ) : item.departmentId ? (
                        (departmentNames.get(item.departmentId) ??
                        "Andere Abteilung")
                      ) : (
                        "Alle Abteilungen"
                      )}
                    </td>
                  ) : null}
                  <td className="inventory__location-cell">
                    {item.stock.length > 1 ? (
                      <details className="inventory__stock-places">
                        <summary>{item.stock.length} Lagerplätze</summary>
                        <ul>
                          {item.stock.map((entry) => (
                            <li key={entry.locationId}>
                              <button
                                className="inventory__stock-place"
                                onClick={() => onOpenLocation(entry.locationId)}
                                title="Zum Lagerplatz unter «Lagerorte»"
                                type="button"
                              >
                                {entry.label}
                              </button>{" "}
                              <small>
                                {quantity(entry.physicalQuantity, item.unit)}
                              </small>
                            </li>
                          ))}
                        </ul>
                      </details>
                    ) : item.stock[0] ? (
                      <button
                        className="inventory__stock-place"
                        onClick={() =>
                          onOpenLocation(item.stock[0]!.locationId)
                        }
                        title="Zum Lagerplatz unter «Lagerorte»"
                        type="button"
                      >
                        {item.stock[0].label}
                      </button>
                    ) : (
                      (item.locationName ?? "Nicht zugeordnet")
                    )}
                  </td>
                  <td className="inventory__num">
                    {quantity(item.physicalQuantity, item.unit)}
                  </td>
                  <td className="inventory__num">
                    {quantity(item.reservedQuantity, item.unit)}
                  </td>
                  <td className="inventory__num">
                    <span
                      className={`inventory__available${
                        item.minQuantity > 0 &&
                        item.availableQuantity <= item.minQuantity
                          ? " inventory__available--low"
                          : ""
                      }`}
                    >
                      {quantity(item.availableQuantity, item.unit)}
                    </span>
                  </td>
                  <td className="inventory__num">
                    {openOrders.get(item.id) ? (
                      <button
                        className="inventory__ordered"
                        onClick={() => setOrdersItem(item)}
                        title="Offene Bestellungen beim Lieferanten anzeigen"
                        type="button"
                      >
                        <strong>
                          {quantity(
                            openOrders.get(item.id)!.quantity,
                            item.unit,
                          )}
                        </strong>
                        <small>
                          {openOrders.get(item.id)!.expectedOn
                            ? `Liefertermin ${formatDate(openOrders.get(item.id)!.expectedOn)}`
                            : `bestellt ${formatDate(openOrders.get(item.id)!.lastOrderedOn)}`}
                        </small>
                      </button>
                    ) : (
                      <span className="inventory__muted">–</span>
                    )}
                  </td>
                  <td className="inventory__num">
                    {item.loanItem ? (
                      <span className="inventory__muted">–</span>
                    ) : (
                      quantity(item.minQuantity, item.unit)
                    )}
                  </td>
                  {shop ? (
                    <td>
                      {shop.linked.has(item.id) ? (
                        <span
                          className={`inventory__shop-badge${shop.linked.get(item.id)?.active ? "" : " inventory__shop-badge--hidden"}`}
                        >
                          {shop.linked.get(item.id)?.active
                            ? "Im Shop"
                            : "Im Shop · ausgeblendet"}
                          {" · "}
                          {shop.linked.get(item.id)?.kind === "loan"
                            ? "Ausleihartikel"
                            : "Bestellartikel"}
                        </span>
                      ) : shop.canManage ? (
                        <button
                          className="secondary-button inventory__shop-offer"
                          disabled={offering !== null}
                          onClick={() => void offer(item)}
                          type="button"
                        >
                          {offering === item.id
                            ? "Wird übernommen …"
                            : "Im Shop anbieten"}
                        </button>
                      ) : (
                        <span className="inventory__muted">–</span>
                      )}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyInventoryState
          text={
            canManage
              ? "Noch keine Artikel. Erfasse zuerst einen Lagerartikel über die Lagerverwaltung."
              : tn(
                  "Für deine Rolle sind keine aktiven Lagerartikel sichtbar.",
                  "Für Ihre Rolle sind keine aktiven Lagerartikel sichtbar.",
                )
          }
        />
      )}
      {ordersItem ? (
        <InventorySupplierOrdersDialog
          canManage={canManage}
          item={ordersItem}
          onChanged={() => void loadOpenOrders()}
          onClose={() => setOrdersItem(null)}
          tenantId={tenantId}
        />
      ) : null}
      {booking ? (
        <InventoryBookingDialog
          item={booking.item}
          locations={locations}
          mode={booking.mode}
          onChanged={onChanged}
          onClose={() => setBooking(null)}
          tenantId={tenantId}
        />
      ) : null}
    </section>
  );
}

/**
 * Wareneingang: offene Bestellungen beim Lieferanten. «Einbuchen» schlägt
 * Menge und Lagerplatz vor und markiert die Bestellung danach als geliefert.
 */
function InventoryGoodsReceipt({
  items,
  locations,
  onChanged,
  tenantId,
}: {
  items: readonly InventoryItemSummary[];
  locations: readonly InventoryLocation[];
  onChanged: InventoryChangedHandler;
  tenantId: string;
}) {
  const [orders, setOrders] = useState<GoodsReceiptOrder[] | null>(null);
  const [error, setError] = useState("");
  const [booking, setBooking] = useState<GoodsReceiptOrder | null>(null);
  const load = useCallback(async () => {
    const result = await fetchGoodsReceipt(tenantId);
    if (result.ok) {
      setOrders(result.orders);
      setError("");
    } else {
      setError(result.error);
    }
  }, [tenantId]);
  useEffect(() => {
    void load();
  }, [load]);
  const itemById = useMemo(
    () => new Map(items.map((item) => [item.id, item])),
    [items],
  );
  const bookingItem = booking ? itemById.get(booking.itemId) : undefined;

  return (
    <section className="inventory__panel panel">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">WARENEINGANG</span>
          <h2>Bestellte Ware einbuchen</h2>
          <p>
            {
              "Hier stehen alle offenen Bestellungen beim Lieferanten. Mit «Einbuchen» sind Menge und Lagerplatz schon vorgeschlagen: wo der Artikel bereits liegt, sonst wo er zuletzt lag, solange dort kein anderer Artikel ist. Danach gilt die Bestellung als geliefert."
            }
          </p>
        </div>
        <PackagePlus aria-hidden="true" size={21} />
      </div>
      {error ? (
        <div className="inventory__state inventory__state--error" role="alert">
          <AlertTriangle aria-hidden="true" size={18} />
          <span>{error}</span>
        </div>
      ) : null}
      {orders === null && !error ? (
        <p className="inventory__state">Wareneingang wird geladen …</p>
      ) : null}
      {orders && orders.length === 0 ? (
        <p className="inventory__empty">
          Zurzeit ist keine Bestellung beim Lieferanten offen.
        </p>
      ) : null}
      {orders && orders.length > 0 ? (
        <ul className="inventory-receipt__list">
          {orders.map((order) => {
            const item = itemById.get(order.itemId);
            return (
              <li key={order.orderId}>
                <span className="inventory-supplier-orders__quantity">
                  {quantity(order.quantity, order.unit)}
                </span>
                <div>
                  <strong>{order.itemName}</strong>
                  <span>
                    {[
                      order.articleNumber,
                      order.supplier,
                      order.orderedOn
                        ? `bestellt ${formatDate(order.orderedOn)}${
                            order.orderedByName
                              ? ` von ${order.orderedByName}`
                              : ""
                          }`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  {order.expectedOn ? (
                    <span className="inventory-supplier-orders__expected">
                      Liefertermin {formatDate(order.expectedOn)}
                    </span>
                  ) : null}
                  <small>
                    {order.suggestedLocationName
                      ? `Vorschlag: ${order.suggestedLocationName} (${
                          order.suggestionReason === "stock"
                            ? "Artikel liegt bereits dort"
                            : "lag zuletzt dort"
                        })`
                      : "Kein Vorschlag – Lagerplatz beim Einbuchen wählen"}
                  </small>
                </div>
                <button
                  disabled={!item || order.serialTracked}
                  onClick={() => setBooking(order)}
                  title={
                    order.serialTracked
                      ? "Artikel mit Seriennummern bitte einzeln einbuchen."
                      : undefined
                  }
                  type="button"
                >
                  <PackagePlus aria-hidden="true" size={15} /> Einbuchen
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {booking && bookingItem ? (
        <InventoryBookingDialog
          hint={
            booking.suggestedLocationName
              ? `Vorgeschlagen: ${booking.suggestedLocationName} – ${
                  booking.suggestionReason === "stock"
                    ? "der Artikel liegt bereits dort."
                    : "der Artikel lag zuletzt dort."
                }`
              : undefined
          }
          initialLocationId={booking.suggestedLocationId}
          initialQuantity={booking.quantity}
          item={bookingItem}
          locations={locations}
          mode="receipt"
          onBooked={async () => {
            await markSupplierOrderReceived(tenantId, booking.orderId);
            await load();
          }}
          onChanged={onChanged}
          onClose={() => setBooking(null)}
          tenantId={tenantId}
        />
      ) : null}
    </section>
  );
}

/**
 * «Einbuchen» / «Ausbuchen» for one article, like the stock sheet in the app.
 * Ausbuchen needs inventory.issue (role «Lagerverwaltung»); the server checks
 * the permission and the available stock again.
 */
/** «G10.2.4» → Präfix «G10.2.», Zahl 4. Nur die letzte Zahl läuft im Bereich. */
function splitPlaceName(
  name: string,
): { prefix: string; number: number } | null {
  const match = /^(.*?)(\d+)$/.exec(name.trim());
  if (!match) return null;
  const number = Number(match[2]);
  return Number.isSafeInteger(number) ? { prefix: match[1]!, number } : null;
}

/**
 * Lagerplätze, die mit dem Startplatz einen Bereich bilden können: gleicher
 * Namensanfang, nur die letzte Zahl höher (z. B. G10.2.1 → G10.2.2 …). Die
 * Prüfung, dass alle Plätze dazwischen existieren, macht der Server.
 */
function areaEndOptions(
  locations: readonly InventoryLocation[],
  startId: string,
): InventoryLocation[] {
  const start = locations.find((location) => location.id === startId);
  const first = start ? splitPlaceName(start.name) : null;
  if (!start || !first) return [];
  return locations
    .filter((location) => {
      if (!location.active || location.id === start.id) return false;
      const parts = splitPlaceName(location.name);
      return (
        parts !== null &&
        parts.prefix.toLowerCase() === first.prefix.toLowerCase() &&
        parts.number > first.number
      );
    })
    .sort(
      (a, b) => splitPlaceName(a.name)!.number - splitPlaceName(b.name)!.number,
    );
}

/**
 * Lagerort per Eingabe mit Autovervollständigung wählen. Gewählt ist ein
 * Lagerort, sobald der Text genau seinem Code entspricht; beim Verlassen des
 * Felds genügt ein eindeutiger Teil des Codes.
 */
export function matchLocationByText<Location extends { name: string }>(
  locations: readonly Location[],
  text: string,
  partial: boolean,
): Location | null {
  const needle = text.trim().toLowerCase();
  if (!needle) return null;
  const exact = locations.find(
    (location) => location.name.toLowerCase() === needle,
  );
  if (exact || !partial) return exact ?? null;
  const hits = locations.filter((location) =>
    location.name.toLowerCase().includes(needle),
  );
  return hits.length === 1 ? (hits[0] ?? null) : null;
}

function LocationSearchInput({
  ariaLabel,
  autoFocus,
  disabled,
  locations,
  onChange,
  placeholder = "Lagerort suchen …",
  value,
}: {
  ariaLabel?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  locations: readonly { id: string; name: string }[];
  onChange: (id: string) => void;
  placeholder?: string;
  value: string;
}) {
  const listId = useId();
  const selectedName = locations.find(
    (location) => location.id === value,
  )?.name;
  const [text, setText] = useState(selectedName ?? "");
  const typing = useRef(false);
  useEffect(() => {
    // Von aussen gesetzt oder zurückgesetzt: Text nachführen.
    if (typing.current) {
      typing.current = false;
      return;
    }
    setText(selectedName ?? "");
  }, [selectedName, value]);
  const pick = (next: string, partial: boolean) => {
    const match = matchLocationByText(locations, next, partial);
    const id = match?.id ?? "";
    if (partial && match) setText(match.name);
    if (id !== value) {
      typing.current = !partial || !match;
      onChange(id);
    }
  };
  const invalid = text.trim() !== "" && !value;
  return (
    <>
      <input
        aria-invalid={invalid || undefined}
        aria-label={ariaLabel}
        autoComplete="off"
        autoFocus={autoFocus}
        disabled={disabled}
        list={listId}
        onBlur={() => pick(text, true)}
        onChange={(event) => {
          setText(event.target.value);
          pick(event.target.value, false);
        }}
        placeholder={placeholder}
        type="search"
        value={text}
      />
      <datalist id={listId}>
        {locations.map((location) => (
          <option key={location.id} value={location.name} />
        ))}
      </datalist>
    </>
  );
}

/** Optionales «bis»-Feld beim Einlagern: mehrere Plätze gelten als ein Lagerplatz. */
function AreaEndField({
  locations,
  onChange,
  startId,
  value,
}: {
  locations: readonly InventoryLocation[];
  onChange: (id: string) => void;
  startId: string;
  value: string;
}) {
  const options = areaEndOptions(locations, startId);
  const hint = !startId
    ? tn(
        "Wähle zuerst den ersten Lagerplatz. Danach kannst du hier weitere Plätze derselben Reihe zu einem Bereich zusammenfassen.",
        "Wählen Sie zuerst den ersten Lagerplatz. Danach können Sie hier weitere Plätze derselben Reihe zu einem Bereich zusammenfassen.",
      )
    : options.length === 0
      ? "Für diesen Lagerplatz gibt es keine weiteren Plätze in derselben Reihe."
      : "Mehrere Plätze gelten als ein Lagerplatz: Die Menge wird einmal gebucht, und alle Plätze sind belegt, bis der Bestand ausgebucht ist. Nur die letzte Zahl darf sich unterscheiden.";
  return (
    <FormField hint={hint} label="Bis Lagerplatz (Bereich, optional)">
      <LocationSearchInput
        disabled={options.length === 0}
        locations={options}
        onChange={onChange}
        placeholder="Nur dieser Lagerplatz"
        value={value}
      />
    </FormField>
  );
}

function InventoryBookingDialog({
  hint,
  initialLocationId,
  initialQuantity,
  item,
  locations,
  mode,
  onBooked,
  onChanged,
  onClose,
  tenantId,
}: {
  /** Hinweis unter dem Titel, z. B. zum vorgeschlagenen Lagerplatz. */
  hint?: string | undefined;
  initialLocationId?: string | null;
  initialQuantity?: number;
  item: InventoryItemSummary;
  locations: readonly InventoryLocation[];
  mode: "receipt" | "issue";
  /** Nach erfolgreicher Buchung (z. B. Bestellung als geliefert markieren). */
  onBooked?: () => Promise<void> | void;
  onChanged: InventoryChangedHandler;
  onClose: () => void;
  tenantId: string;
}) {
  const activeLocations = locations.filter((location) => location.active);
  const [quantity, setQuantity] = useState(() =>
    initialQuantity && initialQuantity > 0 ? String(initialQuantity) : "1",
  );
  // Ausbuchen: nur Lagerorte mit Bestand, ein Bereich als ein Eintrag.
  const issueStock = item.stock.filter((entry) => entry.availableQuantity > 0);
  const [locationId, setLocationId] = useState(
    () =>
      (initialLocationId &&
      activeLocations.some((location) => location.id === initialLocationId)
        ? initialLocationId
        : undefined) ??
      (mode === "issue" && issueStock.length > 0
        ? issueStock[0]!.locationId
        : undefined) ??
      item.stock[0]?.locationId ??
      activeLocations.find((location) => location.name === item.locationName)
        ?.id ??
      (activeLocations.length === 1 ? activeLocations[0]!.id : ""),
  );
  const [endLocationId, setEndLocationId] = useState("");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  const clientRequest = useClientRequestId(
    tenantId,
    `booking-${mode}-${item.id}`,
  );
  const issuing = mode === "issue";
  // Höchstens der verfügbare Bestand am gewählten Lagerort (bzw. Bereich).
  const issueMax =
    issueStock.find((entry) => entry.locationId === locationId)
      ?.availableQuantity ?? item.availableQuantity;
  // Ein Bereich gilt nur für ein Einlagern und nur, solange sein Ende noch passt.
  const areaEnd =
    !issuing &&
    areaEndOptions(activeLocations, locationId).some(
      (location) => location.id === endLocationId,
    )
      ? endLocationId
      : "";
  const amount = Number(quantity);
  const validAmount =
    Number.isFinite(amount) &&
    amount > 0 &&
    Number.isInteger(amount) &&
    (!issuing || amount <= issueMax);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, saving]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    if (!locationId) {
      setProblem("Bitte einen Lagerort wählen.");
      return;
    }
    if (!validAmount) {
      setProblem(
        issuing
          ? `Bitte eine ganze Menge zwischen 1 und ${issueMax} angeben.`
          : "Bitte eine ganze Menge ab 1 angeben.",
      );
      return;
    }
    if (
      issuing &&
      !(await confirmDialog(
        `${amount} ${item.unit} «${item.name}» wirklich ausbuchen? Der Bestand wird um diese Menge verringert.`,
      ))
    ) {
      return;
    }
    setProblem("");
    setSaving(true);
    const saved = await onChanged(
      {
        type: "postMovement",
        tenantId,
        itemId: item.id,
        movementType: mode,
        quantity: amount,
        ...(issuing
          ? { fromLocationId: locationId }
          : { toLocationId: locationId }),
        ...(areaEnd ? { toLocationEndId: areaEnd } : {}),
        clientRequestId: clientRequest.requestId(),
      },
      issuing
        ? `${amount} ${item.unit} «${item.name}» ausgebucht.`
        : areaEnd
          ? `${amount} ${item.unit} «${item.name}» auf ${
              activeLocations.find((place) => place.id === locationId)?.name
            }–${
              activeLocations.find((place) => place.id === areaEnd)?.name
            } eingebucht.`
          : `${amount} ${item.unit} «${item.name}» eingebucht.`,
    );
    if (saved) await onBooked?.();
    setSaving(false);
    if (saved) {
      clientRequest.discard();
      onClose();
    }
  };

  return (
    <div
      className="inventory-booking-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <form
        aria-labelledby="inventory-booking-title"
        aria-modal="true"
        className="inventory-booking"
        onChange={clientRequest.discard}
        onSubmit={(event) => void submit(event)}
        role="dialog"
      >
        <header className="inventory-booking__header">
          <div>
            <p className="eyebrow">{issuing ? "AUSBUCHEN" : "WARENEINGANG"}</p>
            <h2 id="inventory-booking-title">{item.name}</h2>
            <p>
              {[
                item.articleNumber,
                issuing
                  ? `${item.availableQuantity} ${item.unit} verfügbar`
                  : `${item.physicalQuantity} ${item.unit} an Lager`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {hint ? <p className="inventory-booking__hint">{hint}</p> : null}
          </div>
          <button
            aria-label="Schliessen"
            className="more-button"
            disabled={saving}
            onClick={onClose}
            type="button"
          >
            <X aria-hidden="true" size={18} />
          </button>
        </header>
        <FormGrid cols={2}>
          <FormField label={`Menge (${item.unit})`} required>
            <input
              autoFocus
              inputMode="numeric"
              max={issuing ? issueMax : undefined}
              min={1}
              onChange={(event) => setQuantity(event.target.value)}
              step={1}
              type="number"
              value={quantity}
            />
          </FormField>
          <FormField label="Lagerort" required>
            {issuing && issueStock.length > 0 ? (
              <select
                onChange={(event) => setLocationId(event.target.value)}
                value={locationId}
              >
                <option value="">Lagerort wählen</option>
                {issueStock.map((entry) => (
                  <option key={entry.locationId} value={entry.locationId}>
                    {entry.label} ·{" "}
                    {formatQuantity(entry.availableQuantity, item.unit)}{" "}
                    verfügbar
                  </option>
                ))}
              </select>
            ) : (
              <LocationSearchInput
                locations={activeLocations}
                onChange={setLocationId}
                value={locationId}
              />
            )}
          </FormField>
          {!issuing ? (
            <AreaEndField
              locations={activeLocations}
              onChange={setEndLocationId}
              startId={locationId}
              value={areaEnd}
            />
          ) : null}
        </FormGrid>
        {problem ? (
          <p className="ticket-detail-message error" role="alert">
            <AlertTriangle aria-hidden="true" size={16} />
            {problem}
          </p>
        ) : null}
        <div className="inventory-booking__actions">
          <button
            className="secondary-button"
            disabled={saving}
            onClick={onClose}
            type="button"
          >
            Abbrechen
          </button>
          <button
            className={
              issuing
                ? "primary-button inventory-booking__issue"
                : "primary-button"
            }
            disabled={saving}
            type="submit"
          >
            {saving ? "Wird gebucht …" : issuing ? "Ausbuchen" : "Einbuchen"}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Uploads the primary image of an item: signed upload URL, PUT, completion. */
async function uploadInventoryItemImageFile(
  tenantId: string,
  itemId: string,
  file: File,
): Promise<void> {
  if (!supabase) {
    throw new Error("Die Verbindung zu nextDesk ist nicht konfiguriert.");
  }
  const contentType = file.type.trim().toLowerCase() as
    "image/jpeg" | "image/png" | "image/webp";
  const { data: createData, error: createError } =
    await supabase.functions.invoke<unknown>("inventory", {
      body: {
        type: "createUpload",
        tenantId,
        itemId,
        contentType,
        byteSize: file.size,
      },
    });
  if (createError) throw createError;
  const upload = parseInventoryItemImageUpload(createData, tenantId, itemId);
  if (
    !upload ||
    upload.contentType !== contentType ||
    upload.byteSize !== file.size
  ) {
    throw new Error("Ungültige Upload-Antwort.");
  }
  const uploadResponse = await fetch(upload.signedUrl, {
    method: "PUT",
    headers: { "Content-Type": contentType },
    body: file,
  });
  if (!uploadResponse.ok) throw new Error("Bild-Upload fehlgeschlagen.");
  const { data: completeData, error: completeError } =
    await supabase.functions.invoke<unknown>("inventory", {
      body: {
        type: "completeUpload",
        tenantId,
        itemId,
        storageObjectPath: upload.storageObjectPath,
        contentType,
        byteSize: file.size,
      },
    });
  if (completeError) throw completeError;
  if (!parseInventoryItemImageCompletion(completeData, itemId)) {
    throw new Error("Ungültige Bildabschluss-Antwort.");
  }
}

type ShopLink = {
  name: string;
  active: boolean;
  kind: string;
  imageUrl: string | null;
};

/** Shop-Artikel, die mit einem Lagerartikel verknüpft sind (inkl. Shop-Bild). */
async function fetchShopLinks(
  tenantId: string,
): Promise<{ canManage: boolean; linked: Map<string, ShopLink> }> {
  const context = await shopApi.context(tenantId);
  const catalog = await shopApi.catalog(tenantId, context.canManage);
  const linked = new Map<string, ShopLink>();
  for (const entry of catalog) {
    if (entry.inventoryItemId) {
      linked.set(entry.inventoryItemId, {
        name: entry.name,
        active: entry.active,
        kind: entry.kind,
        imageUrl: entry.imageUrl ?? null,
      });
    }
  }
  return { canManage: context.canManage, linked };
}

function InventoryItemImage({
  canManage,
  fallbackImageUrl = null,
  item,
  onImagesChanged,
  tenantId,
}: {
  canManage: boolean;
  /** Bild des verknüpften Shop-Artikels, wenn der Lagerartikel kein eigenes hat. */
  fallbackImageUrl?: string | null;
  item: InventoryItemSummary;
  onImagesChanged: () => Promise<boolean>;
  tenantId: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [localPreviewUrl, setLocalPreviewUrl] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [loadingImage, setLoadingImage] = useState(false);
  const [pending, setPending] = useState<"upload" | "delete" | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [imageRevision, setImageRevision] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setImageUrl(null);
    if (!item.hasPrimaryImage)
      return () => {
        cancelled = true;
      };
    setLoadingImage(true);
    void (async () => {
      try {
        if (!supabase) {
          throw new Error("Die Verbindung zu nextDesk ist nicht konfiguriert.");
        }
        const { data, error: functionError } =
          await supabase.functions.invoke<unknown>("inventory", {
            body: { type: "createDownloadUrl", tenantId, itemId: item.id },
          });
        if (functionError) throw functionError;
        const parsed = parseInventoryItemImageDownloadUrl(data, item.id);
        if (!parsed) throw new Error("Ungültige Bildantwort.");
        if (!cancelled) setImageUrl(parsed.signedUrl);
      } catch {
        if (!cancelled) {
          setError("Das private Artikelbild konnte nicht geladen werden.");
        }
      } finally {
        if (!cancelled) setLoadingImage(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [imageRevision, item.hasPrimaryImage, item.id, tenantId]);

  useEffect(
    () => () => {
      if (localPreviewUrl) URL.revokeObjectURL(localPreviewUrl);
    },
    [localPreviewUrl],
  );

  function clearSelectedFile() {
    setSelectedFile(null);
    setLocalPreviewUrl(null);
    if (inputRef.current) inputRef.current.value = "";
  }

  function selectFile(file: File | null) {
    setError("");
    setNotice("");
    if (!file) {
      clearSelectedFile();
      return;
    }
    const validationError = inventoryItemImageFileError(file);
    if (validationError) {
      setError(validationError);
      clearSelectedFile();
      return;
    }
    const previewUrl = URL.createObjectURL(file);
    setSelectedFile(file);
    setLocalPreviewUrl((previous) => {
      if (previous) URL.revokeObjectURL(previous);
      return previewUrl;
    });
  }

  async function uploadImage() {
    if (!selectedFile || pending) return;
    const file = selectedFile;
    const validationError = inventoryItemImageFileError(file);
    if (validationError) {
      setError(validationError);
      return;
    }
    if (!supabase) {
      setError("Die Verbindung zu nextDesk ist nicht konfiguriert.");
      return;
    }
    setPending("upload");
    setError("");
    setNotice("");
    try {
      await uploadInventoryItemImageFile(tenantId, item.id, file);
      clearSelectedFile();
      setImageUrl(null);
      setImageRevision((revision) => revision + 1);
      const refreshed = await onImagesChanged();
      setNotice(
        refreshed
          ? "Das primäre Artikelbild wurde gespeichert."
          : "Das Artikelbild wurde gespeichert, aber die Ansicht konnte nicht aktualisiert werden.",
      );
    } catch (nextError) {
      setError(
        await functionErrorMessage(
          nextError,
          "Das Artikelbild konnte nicht gespeichert werden.",
        ),
      );
    } finally {
      setPending(null);
    }
  }

  async function deleteImage() {
    if (!item.hasPrimaryImage || pending) return;
    if (!supabase) {
      setError("Die Verbindung zu nextDesk ist nicht konfiguriert.");
      return;
    }
    setPending("delete");
    setError("");
    setNotice("");
    try {
      const { data, error: functionError } =
        await supabase.functions.invoke<unknown>("inventory", {
          body: { type: "delete", tenantId, itemId: item.id },
        });
      if (functionError) throw functionError;
      if (!parseInventoryItemImageDeletion(data, item.id)) {
        throw new Error("Ungültige Löschantwort.");
      }
      clearSelectedFile();
      setImageUrl(null);
      setImageRevision((revision) => revision + 1);
      const refreshed = await onImagesChanged();
      setNotice(
        refreshed
          ? "Das primäre Artikelbild wurde entfernt."
          : "Das Artikelbild wurde entfernt, aber die Ansicht konnte nicht aktualisiert werden.",
      );
    } catch (nextError) {
      setError(
        await functionErrorMessage(
          nextError,
          "Das Artikelbild konnte nicht entfernt werden.",
        ),
      );
    } finally {
      setPending(null);
    }
  }

  const visibleImageUrl =
    localPreviewUrl ??
    imageUrl ??
    (!item.hasPrimaryImage ? fallbackImageUrl : null);
  return (
    <div className="inventory__item-image">
      {visibleImageUrl ? (
        <img
          alt={localPreviewUrl ? `Lokale Vorschau: ${item.name}` : item.name}
          onError={() => {
            if (!localPreviewUrl) {
              setImageUrl(null);
              setError("Das private Artikelbild ist nicht mehr verfügbar.");
            }
          }}
          src={visibleImageUrl}
        />
      ) : loadingImage ? (
        <span className="inventory__item-image-placeholder">
          Bild wird geladen …
        </span>
      ) : (
        <span className="inventory__item-image-placeholder">Kein Bild</span>
      )}
      {canManage ? (
        <div className="inventory__item-image-actions">
          <label>
            <span className="sr-only">
              Primäres Bild für {item.name} wählen
            </span>
            <input
              accept="image/jpeg,image/png,image/webp"
              disabled={pending !== null}
              onChange={(event) => selectFile(event.target.files?.[0] ?? null)}
              ref={inputRef}
              type="file"
            />
          </label>
          {selectedFile ? (
            <button
              disabled={pending !== null}
              onClick={() => void uploadImage()}
              type="button"
            >
              {pending === "upload" ? "Speichert …" : "Bild speichern"}
            </button>
          ) : null}
          {item.hasPrimaryImage ? (
            <button
              className="inventory__item-image-delete"
              disabled={pending !== null}
              onClick={() => void deleteImage()}
              type="button"
            >
              {pending === "delete" ? "Entfernt …" : "Bild entfernen"}
            </button>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <small className="inventory__item-image-error">{error}</small>
      ) : null}
      {notice ? (
        <small className="inventory__item-image-notice">{notice}</small>
      ) : null}
    </div>
  );
}

function InventoryLocations({
  canManage,
  labelBranding,
  locations,
  onChanged,
  onShowStock,
  reveal,
  tenantId,
  warehouses,
}: {
  canManage: boolean;
  labelBranding?: LabelBranding | undefined;
  locations: readonly InventoryLocation[];
  onChanged: InventoryChangedHandler;
  onShowStock: (locationId: string) => void;
  reveal: LocationReveal | null;
  tenantId: string;
  warehouses: readonly InventoryWarehouse[];
}) {
  // Etiketten: ausgewählte Lagerorte und Druckdialog (wie bei den Assets).
  const [labelSelection, setLabelSelection] = useState<Set<string>>(
    () => new Set(),
  );
  const [labelDialogOpen, setLabelDialogOpen] = useState(false);
  const [creatingWarehouse, setCreatingWarehouse] = useState(false);
  const labelLocations = locations.filter(
    (location) => location.active && labelSelection.has(location.id),
  );
  const activeLocations = locations.filter((location) => location.active);
  const warehouseById = new Map(
    warehouses.map((warehouse) => [warehouse.id, warehouse]),
  );
  const toggleLabels = (ids: readonly string[], checked: boolean) =>
    setLabelSelection((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  // Lagerplätze je Lager; «Ohne Lager» zuletzt. Archivierte Lager ohne Plätze
  // entfallen; «Ohne Lager» erscheint, wenn es Plätze hat oder (für die
  // Verwaltung) noch kein Lager existiert.
  const orphans = withBoxesBelowPlaces(
    locations.filter(
      (location) =>
        location.warehouseId === null ||
        !warehouseById.has(location.warehouseId),
    ),
  );
  const groups = warehouses
    .map((warehouse) => ({
      warehouse,
      places: withBoxesBelowPlaces(
        locations.filter((location) => location.warehouseId === warehouse.id),
      ),
    }))
    .filter((group) => group.warehouse.active || group.places.length > 0);
  const showOrphans =
    orphans.length > 0 || (canManage && warehouses.length === 0);

  return (
    <section className="inventory__panel panel">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">LAGERORTE</span>
          <h2>Lager und Lagerplätze</h2>
          <p>
            Ein Lager hat einen Standort und besteht aus Lagerplätzen. Der
            Lagerplatz heisst wie sein Code, z. B. «WSICT.01.02», und steht so
            auf der Etikette.
          </p>
        </div>
        {canManage ? (
          <button
            aria-expanded={creatingWarehouse}
            className="secondary-button"
            onClick={() => setCreatingWarehouse((open) => !open)}
            type="button"
          >
            <Plus aria-hidden="true" size={15} /> Lager erfassen
          </button>
        ) : null}
      </div>
      {canManage && creatingWarehouse ? (
        <InventoryWarehouseCreateForm
          onCancel={() => setCreatingWarehouse(false)}
          onChanged={onChanged}
          onDone={() => setCreatingWarehouse(false)}
          tenantId={tenantId}
        />
      ) : null}
      {activeLocations.length > 0 ? (
        <LabelSelectionBar
          onClear={() => setLabelSelection(new Set())}
          onPrint={() => setLabelDialogOpen(true)}
          onSelectVisible={() =>
            setLabelSelection(
              new Set(activeLocations.map((location) => location.id)),
            )
          }
          selectedCount={labelLocations.length}
          visibleCount={activeLocations.length}
        />
      ) : null}
      {labelDialogOpen ? (
        <AssetLabelDialog
          branding={labelBranding}
          buildItems={(mode, baseUrl) =>
            labelLocations.map((location) =>
              inventoryLocationLabelItem(
                {
                  id: location.id,
                  name: location.name,
                  warehouseName:
                    (location.warehouseId
                      ? warehouseById.get(location.warehouseId)?.name
                      : null) ?? null,
                },
                mode,
                baseUrl,
              ),
            )
          }
          count={labelLocations.length}
          onClose={() => setLabelDialogOpen(false)}
        />
      ) : null}
      {groups.length === 0 && !showOrphans ? (
        <EmptyInventoryState text="Es sind keine aktiven Lagerorte sichtbar." />
      ) : (
        <div className="inventory__stores">
          {groups.map((group) => (
            <InventoryStore
              canManage={canManage}
              key={group.warehouse.id}
              labelSelection={labelSelection}
              onChanged={onChanged}
              onShowStock={onShowStock}
              onToggleLabels={toggleLabels}
              places={group.places}
              reveal={reveal}
              tenantId={tenantId}
              warehouse={group.warehouse}
              warehouses={warehouses}
            />
          ))}
          {showOrphans ? (
            <InventoryStore
              canManage={canManage}
              labelSelection={labelSelection}
              onChanged={onChanged}
              onShowStock={onShowStock}
              onToggleLabels={toggleLabels}
              places={orphans}
              reveal={reveal}
              tenantId={tenantId}
              warehouse={null}
              warehouses={warehouses}
            />
          ) : null}
        </div>
      )}
    </section>
  );
}

/** Ein Lager als Karte: Kopf mit Standort und Aktionen, darunter die Plätze. */
function InventoryStore({
  canManage,
  labelSelection,
  onChanged,
  onShowStock,
  onToggleLabels,
  places,
  reveal,
  tenantId,
  warehouse,
  warehouses,
}: {
  canManage: boolean;
  labelSelection: ReadonlySet<string>;
  onChanged: InventoryChangedHandler;
  onShowStock: (locationId: string) => void;
  onToggleLabels: (ids: readonly string[], checked: boolean) => void;
  places: readonly InventoryLocation[];
  reveal: LocationReveal | null;
  tenantId: string;
  warehouse: InventoryWarehouse | null;
  warehouses: readonly InventoryWarehouse[];
}) {
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(false);
  // Standardmässig zugeklappt: nur der Kopf des Lagers ist sichtbar.
  const [open, setOpen] = useState(false);
  // Bereiche sind eingeklappt, bis man sie aufklappt.
  const [openAreas, setOpenAreas] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const panelId = useId();
  const activePlaces = places.filter((place) => place.active);
  const allOccupants = useContext(LocationOccupantsContext);
  // Bereiche verbinden nur Lagerplätze; eine Box auf einem Platz mitten im
  // Bereich setzt die Klammer fort.
  const areaPositions = useMemo(() => {
    const positions = locationAreaPositions(
      places
        .filter((place) => !place.parentLocationId)
        .map((place) => place.id),
      allOccupants,
    );
    for (const place of places) {
      if (!place.parentLocationId) continue;
      const parent = positions.get(place.parentLocationId);
      if (parent && parent.position !== "last") {
        positions.set(place.id, { ...parent, position: "middle" });
      }
    }
    return positions;
  }, [allOccupants, places]);
  const placeById = useMemo(
    () => new Map(places.map((place) => [place.id, place])),
    [places],
  );
  const segments = useMemo(
    () => locationListSegments(places, areaPositions),
    [areaPositions, places],
  );
  // Sprung aus der Artikelliste: Lager und Bereich aufklappen, Zeile zeigen.
  const revealedNonce = useRef(0);
  const [scrollTarget, setScrollTarget] = useState<string | null>(null);
  useEffect(() => {
    if (!reveal || reveal.nonce === revealedNonce.current) return;
    if (!places.some((place) => place.id === reveal.id)) return;
    revealedNonce.current = reveal.nonce;
    setOpen(true);
    const area = segments.find(
      (segment) =>
        segment.kind === "area" &&
        segment.members.some((member) => member.id === reveal.id),
    );
    setScrollTarget(
      area?.kind === "area"
        ? `inventory-area-${area.key}`
        : `inventory-location-${reveal.id}`,
    );
  }, [places, reveal, segments]);
  useEffect(() => {
    if (!scrollTarget) return;
    const element = document.getElementById(scrollTarget);
    setScrollTarget(null);
    if (!element) return;
    element.scrollIntoView({ block: "center" });
    element.classList.add("is-revealed");
    const timer = window.setTimeout(
      () => element.classList.remove("is-revealed"),
      2500,
    );
    return () => window.clearTimeout(timer);
  }, [scrollTarget]);
  const renderRow = (location: InventoryLocation) => (
    <InventoryLocationRow
      area={areaPositions.get(location.id) ?? null}
      boxes={boxesOf(location.id)}
      canManage={canManage}
      parent={
        location.parentLocationId
          ? (placeById.get(location.parentLocationId) ?? null)
          : null
      }
      key={location.id}
      labelSelected={labelSelection.has(location.id)}
      location={location}
      onChanged={onChanged}
      onShowStock={() => onShowStock(location.id)}
      onToggleLabel={(checked) => onToggleLabels([location.id], checked)}
      tenantId={tenantId}
      warehouses={warehouses}
    />
  );
  const boxesOf = (placeId: string) =>
    places.filter((place) => place.parentLocationId === placeId);
  const allSelected =
    activePlaces.length > 0 &&
    activePlaces.every((place) => labelSelection.has(place.id));
  const selectedCount = activePlaces.filter((place) =>
    labelSelection.has(place.id),
  ).length;
  const title = warehouse ? warehouse.name : "Ohne Lager";
  const canAdd = canManage && (!warehouse || warehouse.active);

  return (
    <section
      aria-label={title}
      className={`inventory__store${warehouse && !warehouse.active ? " is-inactive" : ""}${open ? "" : " is-collapsed"}`}
    >
      {warehouse && editing ? (
        <InventoryWarehouseEditForm
          onChanged={onChanged}
          onDone={() => setEditing(false)}
          tenantId={tenantId}
          warehouse={warehouse}
        />
      ) : (
        <header className="inventory__store-head">
          <button
            aria-controls={panelId}
            aria-expanded={open}
            aria-label={`${title} ${open ? "zuklappen" : "aufklappen"}`}
            className="inventory__store-toggle"
            onClick={() => setOpen((current) => !current)}
            type="button"
          >
            {open ? (
              <ChevronDown aria-hidden="true" size={18} />
            ) : (
              <ChevronRight aria-hidden="true" size={18} />
            )}
            <span className="inventory__store-icon" aria-hidden="true">
              <Warehouse size={18} />
            </span>
            <span className="inventory__store-title">
              <span className="inventory__store-name">{title}</span>
              <small>
                {[
                  warehouse ? (warehouse.site ?? "Ohne Standort") : null,
                  `${activePlaces.length} ${activePlaces.length === 1 ? "Lagerplatz" : "Lagerplätze"}`,
                  warehouse && !warehouse.active ? "archiviert" : null,
                  selectedCount > 0 ? `${selectedCount} für Etikett` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </small>
            </span>
          </button>
          <div className="inventory__store-actions">
            {activePlaces.length > 0 ? (
              <button
                className="text-button"
                onClick={() =>
                  onToggleLabels(
                    activePlaces.map((place) => place.id),
                    !allSelected,
                  )
                }
                type="button"
              >
                {allSelected ? "Auswahl aufheben" : "Alle für Etiketten"}
              </button>
            ) : null}
            {canAdd ? (
              <button
                aria-expanded={adding}
                className="secondary-button"
                onClick={() => {
                  // Ein neuer Lagerplatz erscheint im aufgeklappten Lager.
                  setOpen(true);
                  setAdding((current) => !current);
                }}
                type="button"
              >
                <Plus aria-hidden="true" size={15} /> Lagerplatz
              </button>
            ) : null}
            {canManage && warehouse ? (
              <InventoryWarehouseButtons
                onChanged={onChanged}
                onEdit={() => setEditing(true)}
                tenantId={tenantId}
                warehouse={warehouse}
              />
            ) : null}
          </div>
        </header>
      )}
      <div hidden={!open} id={panelId}>
        {adding ? (
          <InventoryLocationCreateForm
            onCancel={() => setAdding(false)}
            onChanged={onChanged}
            tenantId={tenantId}
            warehouseId={warehouse?.id ?? null}
          />
        ) : null}
        {places.length > 0 ? (
          <ul className="inventory__places">
            {segments.map((segment) => {
              if (segment.kind === "place") return renderRow(segment.location);
              const expanded = openAreas.has(segment.key);
              return (
                <Fragment key={segment.key}>
                  <InventoryAreaSummaryRow
                    areaKey={segment.key}
                    expanded={expanded}
                    label={segment.label}
                    labelSelection={labelSelection}
                    members={segment.members}
                    occupants={(allOccupants.get(segment.key) ?? []).filter(
                      (occupant) =>
                        occupant.area && occupant.label === segment.label,
                    )}
                    onShowStock={() => onShowStock(segment.key)}
                    onToggle={() =>
                      setOpenAreas((current) => {
                        const next = new Set(current);
                        if (next.has(segment.key)) next.delete(segment.key);
                        else next.add(segment.key);
                        return next;
                      })
                    }
                    onToggleLabels={onToggleLabels}
                  />
                  {expanded ? segment.members.map(renderRow) : null}
                </Fragment>
              );
            })}
          </ul>
        ) : adding ? null : (
          <p className="inventory__store-empty">
            {canAdd
              ? tn(
                  "Noch keine Lagerplätze. Mit «Lagerplatz» erfasst du den ersten.",
                  "Noch keine Lagerplätze. Mit «Lagerplatz» erfassen Sie den ersten.",
                )
              : "Noch keine Lagerplätze."}
          </p>
        )}
      </div>
    </section>
  );
}

/** Titel eines eingeklappten Bereichs, z. B. «G01.01.01–04 – Monitor – 8 Stk». */
export function areaSummaryTitle(
  label: string,
  occupants: readonly { itemName: string; quantity: string }[],
): string {
  if (occupants.length === 0) return label;
  return [
    label,
    occupants
      .map((occupant) => `${occupant.itemName} – ${occupant.quantity}`)
      .join(" | "),
  ].join(" – ");
}

/** Kopfzeile eines Bereichs; klappt seine Lagerplätze auf und zu. */
function InventoryAreaSummaryRow({
  areaKey,
  expanded,
  label,
  labelSelection,
  members,
  occupants,
  onShowStock,
  onToggle,
  onToggleLabels,
}: {
  areaKey: string;
  expanded: boolean;
  label: string;
  labelSelection: ReadonlySet<string>;
  members: readonly InventoryLocation[];
  occupants: readonly LocationOccupant[];
  onShowStock: () => void;
  onToggle: () => void;
  onToggleLabels: (ids: readonly string[], checked: boolean) => void;
}) {
  const active = members.filter((member) => member.active);
  const placeCount = members.filter(
    (member) => !member.parentLocationId,
  ).length;
  const boxCount = members.length - placeCount;
  const allSelected =
    active.length > 0 &&
    active.every((member) => labelSelection.has(member.id));
  const title = areaSummaryTitle(label, occupants);
  return (
    <li
      className={`inventory__area-summary${expanded ? " is-expanded" : ""}`}
      id={`inventory-area-${areaKey}`}
    >
      {active.length > 0 ? (
        <label className="inventory__check">
          <input
            checked={allSelected}
            onChange={(event) =>
              onToggleLabels(
                active.map((member) => member.id),
                event.target.checked,
              )
            }
            type="checkbox"
          />
          <span className="sr-only">
            Alle Lagerplätze des Bereichs {label} für Etiketten auswählen
          </span>
        </label>
      ) : (
        <span aria-hidden="true" />
      )}
      <MapPin aria-hidden="true" className="inventory__place-icon" size={16} />
      <button
        aria-expanded={expanded}
        className="inventory__area-toggle"
        onClick={onToggle}
        title={expanded ? "Lagerplätze zuklappen" : "Lagerplätze aufklappen"}
        type="button"
      >
        {expanded ? (
          <ChevronDown aria-hidden="true" size={16} />
        ) : (
          <ChevronRight aria-hidden="true" size={16} />
        )}
        <strong>{title}</strong>
        <small>
          {[
            `${placeCount} Lagerplätze`,
            boxCount > 0
              ? boxCount === 1
                ? "1 Box"
                : `${boxCount} Boxen`
              : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </small>
      </button>
      <span aria-hidden="true" />
      <span className="inventory__location-buttons">
        <button
          className="text-button"
          onClick={onShowStock}
          title="Artikel in diesem Bereich anzeigen"
          type="button"
        >
          Bestand
        </button>
      </span>
    </li>
  );
}

/** Neues Lager mit Standort. */
function InventoryWarehouseCreateForm({
  onCancel,
  onChanged,
  onDone,
  tenantId,
}: {
  onCancel: () => void;
  onChanged: InventoryChangedHandler;
  onDone: () => void;
  tenantId: string;
}) {
  const [name, setName] = useState("");
  const [site, setSite] = useState("");
  const [saving, setSaving] = useState(false);
  const request = useClientRequestId(tenantId, "warehouse");

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true);
    const saved = await onChanged(
      {
        type: "manageWarehouse",
        tenantId,
        operation: "create",
        values: { name: name.trim(), site: site.trim() || null },
        clientRequestId: request.requestId(),
      },
      "Das Lager wurde erfasst.",
    );
    setSaving(false);
    if (saved) {
      request.discard();
      setName("");
      setSite("");
      onDone();
    }
  };

  return (
    <form
      className="inventory__store-form"
      onChange={request.discard}
      onSubmit={(event) => void create(event)}
    >
      <h3>Neues Lager</h3>
      <FormGrid cols={2}>
        <FormField label="Lager" required>
          <input
            autoComplete="off"
            autoFocus
            onChange={(event) => setName(event.target.value)}
            placeholder="z. B. Hauptlager Bern"
            required
            value={name}
          />
        </FormField>
        <FormField label="Standort" optional>
          <input
            autoComplete="off"
            onChange={(event) => setSite(event.target.value)}
            placeholder="z. B. Bern, Hauptstrasse 1"
            value={site}
          />
        </FormField>
      </FormGrid>
      <div className="inventory__location-actions">
        <button
          className="secondary-button"
          disabled={saving}
          onClick={onCancel}
          type="button"
        >
          Abbrechen
        </button>
        <button disabled={!name.trim() || saving} type="submit">
          {saving ? "Lager wird erfasst …" : "Lager erfassen"}
        </button>
      </div>
    </form>
  );
}

function useWarehouseMutation(
  tenantId: string,
  warehouse: InventoryWarehouse,
  onChanged: InventoryChangedHandler,
) {
  const [saving, setSaving] = useState(false);
  const request = useClientRequestId(tenantId, `warehouse-${warehouse.id}`);
  const run = async (
    body:
      | {
          operation: "update";
          values: { name?: string; site?: string | null; active?: boolean };
        }
      | { operation: "archive" },
    message: string,
  ): Promise<boolean> => {
    setSaving(true);
    const base = {
      type: "manageWarehouse" as const,
      tenantId,
      warehouseId: warehouse.id,
      clientRequestId: request.requestId(),
    };
    const saved = await onChanged(
      body.operation === "archive"
        ? { ...base, operation: "archive" }
        : { ...base, operation: "update", values: body.values },
      message,
    );
    request.discard();
    setSaving(false);
    return Boolean(saved);
  };
  return { run, saving };
}

function InventoryWarehouseEditForm({
  onChanged,
  onDone,
  tenantId,
  warehouse,
}: {
  onChanged: InventoryChangedHandler;
  onDone: () => void;
  tenantId: string;
  warehouse: InventoryWarehouse;
}) {
  const [name, setName] = useState(warehouse.name);
  const [site, setSite] = useState(warehouse.site ?? "");
  const { run, saving } = useWarehouseMutation(tenantId, warehouse, onChanged);
  return (
    <form
      className="inventory__store-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!name.trim() || saving) return;
        void run(
          {
            operation: "update",
            values: { name: name.trim(), site: site.trim() || null },
          },
          "Das Lager wurde gespeichert.",
        ).then((saved) => {
          if (saved) onDone();
        });
      }}
    >
      <FormGrid cols={2}>
        <FormField label="Lager" required>
          <input
            autoComplete="off"
            onChange={(event) => setName(event.target.value)}
            required
            value={name}
          />
        </FormField>
        <FormField label="Standort" optional>
          <input
            autoComplete="off"
            onChange={(event) => setSite(event.target.value)}
            value={site}
          />
        </FormField>
      </FormGrid>
      <div className="inventory__location-actions">
        <button
          className="secondary-button"
          disabled={saving}
          onClick={onDone}
          type="button"
        >
          Abbrechen
        </button>
        <button disabled={saving || !name.trim()} type="submit">
          {saving ? "Wird gespeichert …" : "Speichern"}
        </button>
      </div>
    </form>
  );
}

function InventoryWarehouseButtons({
  onChanged,
  onEdit,
  tenantId,
  warehouse,
}: {
  onChanged: InventoryChangedHandler;
  onEdit: () => void;
  tenantId: string;
  warehouse: InventoryWarehouse;
}) {
  const { run, saving } = useWarehouseMutation(tenantId, warehouse, onChanged);
  const purge = useContext(InventoryPurgeContext);
  if (!warehouse.active) {
    return (
      <span className="inventory__location-buttons">
        <button
          aria-label={`${warehouse.name} wieder aktivieren`}
          className="icon-button"
          disabled={saving}
          onClick={() =>
            void run(
              { operation: "update", values: { active: true } },
              "Das Lager ist wieder aktiv.",
            )
          }
          title="Wieder aktivieren"
          type="button"
        >
          <RotateCcw aria-hidden="true" size={15} />
        </button>
        {purge ? (
          <button
            aria-label={`${warehouse.name} endgültig löschen`}
            className="icon-button icon-button--danger"
            disabled={saving}
            onClick={() =>
              void purge("warehouse", warehouse.id, warehouse.name)
            }
            title="Endgültig löschen"
            type="button"
          >
            <Trash2 aria-hidden="true" size={15} />
          </button>
        ) : null}
      </span>
    );
  }
  return (
    <span className="inventory__location-buttons">
      <button
        aria-label={`${warehouse.name} bearbeiten`}
        className="icon-button"
        disabled={saving}
        onClick={onEdit}
        title="Lager bearbeiten"
        type="button"
      >
        <Pencil aria-hidden="true" size={15} />
      </button>
      <button
        aria-label={`${warehouse.name} archivieren`}
        className="icon-button"
        disabled={saving}
        onClick={() =>
          void (async () => {
            if (
              await confirmDialog(
                `Lager «${warehouse.name}» archivieren? Die Lagerplätze und ihr Bestand bleiben erhalten.`,
              )
            ) {
              await run(
                { operation: "archive" },
                "Das Lager wurde archiviert.",
              );
            }
          })()
        }
        title="Lager archivieren"
        type="button"
      >
        <Trash2 aria-hidden="true" size={15} />
      </button>
    </span>
  );
}

/** Auswahl des Lagers für einen Lagerort (nur aktive Lager). */
function WarehouseSelect({
  onChange,
  value,
  warehouses,
}: {
  onChange: (id: string) => void;
  value: string;
  warehouses: readonly InventoryWarehouse[];
}) {
  const options = warehouses.filter(
    (warehouse) => warehouse.active || warehouse.id === value,
  );
  if (options.length === 0) return null;
  return (
    <FormField label="Lager" optional>
      <select onChange={(event) => onChange(event.target.value)} value={value}>
        <option value="">Ohne Lager</option>
        {options.map((warehouse) => (
          <option key={warehouse.id} value={warehouse.id}>
            {warehouse.site
              ? `${warehouse.name} (${warehouse.site})`
              : warehouse.name}
          </option>
        ))}
      </select>
    </FormField>
  );
}

/** Ein Lagerort mit Bearbeiten, Löschen (archivieren) und Reaktivieren. */
function InventoryLocationRow({
  area,
  boxes,
  canManage,
  labelSelected,
  location,
  parent,
  onChanged,
  onShowStock,
  onToggleLabel,
  tenantId,
  warehouses,
}: {
  area: LocationAreaPosition | null;
  /** Boxen auf diesem Lagerplatz (aktive und archivierte). */
  boxes: readonly InventoryLocation[];
  /** Lagerplatz, auf dem diese Box steht; null bei einem Lagerplatz. */
  parent: InventoryLocation | null;
  canManage: boolean;
  labelSelected: boolean;
  location: InventoryLocation;
  onChanged: InventoryChangedHandler;
  onShowStock: () => void;
  onToggleLabel: (checked: boolean) => void;
  tenantId: string;
  warehouses: readonly InventoryWarehouse[];
}) {
  const occupants = useContext(LocationOccupantsContext).get(location.id) ?? [];
  const [editing, setEditing] = useState(false);
  const [place, setPlace] = useState(location.name);
  const [note, setNote] = useState(location.note ?? "");
  const [warehouseId, setWarehouseId] = useState(location.warehouseId ?? "");
  const [saving, setSaving] = useState(false);
  const request = useClientRequestId(tenantId, `location-${location.id}`);

  const run = async (
    body:
      | { operation: "update"; values: LocationInput & { active?: boolean } }
      | { operation: "archive" },
    message: string,
  ): Promise<boolean> => {
    setSaving(true);
    const base = {
      type: "manageLocation" as const,
      tenantId,
      locationId: location.id,
      clientRequestId: request.requestId(),
    };
    const saved = await onChanged(
      body.operation === "archive"
        ? { ...base, operation: "archive" }
        : { ...base, operation: "update", values: body.values },
      message,
    );
    request.discard();
    setSaving(false);
    return Boolean(saved);
  };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!place.trim() || saving) return;
    const saved = await run(
      {
        operation: "update",
        values: {
          code: place.trim(),
          note: note.trim() || null,
          // Eine Box gehört immer zum Lager ihres Lagerplatzes.
          ...(parent ? {} : { warehouseId: warehouseId || null }),
        },
      },
      "Der Lagerort wurde gespeichert.",
    );
    if (saved) setEditing(false);
  };

  const requestDelete = useContext(LocationDeleteContext);
  const archive = async () => {
    if (requestDelete) {
      setSaving(true);
      await requestDelete(location, boxes);
      setSaving(false);
      return;
    }
    if (
      !(await confirmDialog(
        `Lagerort «${location.name}» löschen? Er steht danach nicht mehr zur Auswahl.`,
      ))
    )
      return;
    await run({ operation: "archive" }, "Der Lagerort wurde gelöscht.");
  };

  const reactivate = () =>
    run(
      { operation: "update", values: { active: true } },
      "Der Lagerort ist wieder aktiv.",
    );
  const purge = useContext(InventoryPurgeContext);
  const [addingBoxes, setAddingBoxes] = useState(false);
  const activeBoxes = boxes.filter((box) => box.active).length;

  if (editing) {
    return (
      <li className="inventory__location-edit">
        <form onSubmit={(event) => void save(event)}>
          <FormGrid cols={2}>
            <FormField label={parent ? "Box" : "Lagerort"} required>
              <input
                autoComplete="off"
                onChange={(event) => setPlace(event.target.value)}
                required
                value={place}
              />
            </FormField>
            {parent ? null : (
              <WarehouseSelect
                onChange={setWarehouseId}
                value={warehouseId}
                warehouses={warehouses}
              />
            )}
            <FormField label="Bemerkung" optional>
              <input
                autoComplete="off"
                maxLength={500}
                onChange={(event) => setNote(event.target.value)}
                value={note}
              />
            </FormField>
          </FormGrid>
          <div className="inventory__location-actions">
            <button
              className="secondary-button"
              disabled={saving}
              onClick={() => {
                setPlace(location.name);
                setNote(location.note ?? "");
                setWarehouseId(location.warehouseId ?? "");
                setEditing(false);
              }}
              type="button"
            >
              Abbrechen
            </button>
            <button disabled={saving || !place.trim()} type="submit">
              {saving ? "Wird gespeichert …" : "Speichern"}
            </button>
          </div>
        </form>
      </li>
    );
  }

  const rowClass = [
    location.active ? "" : "is-inactive",
    area ? `is-area is-area-${area.position}` : "",
    parent ? "is-box" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <>
      <li
        className={rowClass || undefined}
        id={`inventory-location-${location.id}`}
        title={
          area
            ? `Teil des Bereichs ${area.label} (${area.size} Lagerplätze)`
            : undefined
        }
      >
        {location.active ? (
          <label className="inventory__check">
            <input
              checked={labelSelected}
              onChange={(event) => onToggleLabel(event.target.checked)}
              type="checkbox"
            />
            <span className="sr-only">
              Für Etikett auswählen: {location.name}
            </span>
          </label>
        ) : (
          <span aria-hidden="true" />
        )}
        {parent ? (
          <Box aria-hidden="true" className="inventory__place-icon" size={16} />
        ) : (
          <MapPin
            aria-hidden="true"
            className="inventory__place-icon"
            size={16}
          />
        )}
        <div className="inventory__place-name">
          <strong>{location.name}</strong>
          {parent ? (
            <span className="inventory__place-box">Box auf {parent.name}</span>
          ) : activeBoxes > 0 ? (
            <span className="inventory__place-box">
              {activeBoxes === 1 ? "1 Box" : `${activeBoxes} Boxen`}
            </span>
          ) : null}
          {location.note ? <small>{location.note}</small> : null}
          {occupants.length > 0 ? (
            <small className="inventory__place-occupants">
              {occupants
                .map(
                  (occupant) =>
                    `${occupant.itemName} · ${occupant.quantity}${
                      occupant.area ? ` · Bereich ${occupant.label}` : ""
                    }`,
                )
                .join(" | ")}
            </small>
          ) : null}
        </div>
        {!location.active ? (
          <span className="inventory__place-state">Gelöscht</span>
        ) : null}
        <span className="inventory__location-buttons">
          {location.active ? (
            <button
              className="text-button"
              onClick={onShowStock}
              title={
                parent
                  ? "Artikel in dieser Box anzeigen"
                  : "Artikel an diesem Lagerplatz anzeigen"
              }
              type="button"
            >
              Bestand
            </button>
          ) : null}
          {canManage && location.active && !parent ? (
            <button
              aria-expanded={addingBoxes}
              className="text-button"
              onClick={() => setAddingBoxes((current) => !current)}
              title="Boxen auf diesem Lagerplatz erfassen"
              type="button"
            >
              <Plus aria-hidden="true" size={14} /> Box
            </button>
          ) : null}
          {canManage ? (
            location.active ? (
              <>
                <button
                  aria-label={`${location.name} bearbeiten`}
                  className="icon-button"
                  disabled={saving}
                  onClick={() => setEditing(true)}
                  title="Bearbeiten"
                  type="button"
                >
                  <Pencil aria-hidden="true" size={15} />
                </button>
                <button
                  aria-label={`${location.name} löschen`}
                  className="icon-button"
                  disabled={saving}
                  onClick={() => void archive()}
                  title="Löschen"
                  type="button"
                >
                  <Trash2 aria-hidden="true" size={15} />
                </button>
              </>
            ) : (
              <>
                <button
                  aria-label={`${location.name} wieder aktivieren`}
                  className="icon-button"
                  disabled={saving}
                  onClick={() => void reactivate()}
                  title="Wieder aktivieren"
                  type="button"
                >
                  <RotateCcw aria-hidden="true" size={15} />
                </button>
                {purge ? (
                  <button
                    aria-label={`${location.name} endgültig löschen`}
                    className="icon-button icon-button--danger"
                    disabled={saving}
                    onClick={() =>
                      void purge("location", location.id, location.name)
                    }
                    title="Endgültig löschen"
                    type="button"
                  >
                    <Trash2 aria-hidden="true" size={15} />
                  </button>
                ) : null}
              </>
            )
          ) : null}
        </span>
      </li>
      {addingBoxes ? (
        <li className="inventory__location-edit">
          <InventoryBoxCreateForm
            boxes={boxes}
            onChanged={onChanged}
            onDone={() => setAddingBoxes(false)}
            place={location}
            tenantId={tenantId}
          />
        </li>
      ) : null}
    </>
  );
}

/** Eine oder mehrere Boxen auf einem Lagerplatz erfassen. */
function InventoryBoxCreateForm({
  boxes,
  onChanged,
  onDone,
  place,
  tenantId,
}: {
  boxes: readonly InventoryLocation[];
  onChanged: InventoryChangedHandler;
  onDone: () => void;
  place: InventoryLocation;
  tenantId: string;
}) {
  const [count, setCount] = useState(1);
  const [code, setCode] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState("");
  const clientRequest = useClientRequestId(tenantId, `box-create-${place.id}`);
  const suggested = nextBoxCodes(
    place.name,
    boxes.map((box) => box.name),
    Math.min(Math.max(count, 1), 20),
  );
  // Bei einer einzelnen Box lässt sich der Code frei wählen.
  const codes = count === 1 && code.trim() ? [code.trim()] : suggested;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || codes.length === 0) return;
    setSaving(true);
    let created = 0;
    for (const [index, boxCode] of codes.entries()) {
      if (codes.length > 1) setProgress(`${index + 1} von ${codes.length} …`);
      const last = index === codes.length - 1;
      const saved = await onChanged(
        {
          type: "manageLocation",
          tenantId,
          operation: "create",
          values: {
            code: boxCode,
            parentLocationId: place.id,
            ...(note.trim() ? { note: note.trim() } : {}),
          },
          clientRequestId: clientRequest.requestId(),
        },
        last
          ? created + 1 === 1
            ? `Die Box «${boxCode}» wurde erfasst.`
            : `${created + 1} Boxen wurden erfasst.`
          : `Box «${boxCode}» erfasst.`,
      );
      clientRequest.discard();
      if (!saved) break;
      created += 1;
    }
    setProgress("");
    setSaving(false);
    if (created === codes.length) onDone();
  };

  return (
    <form
      className="inventory__store-form"
      onSubmit={(event) => void submit(event)}
    >
      <FormGrid cols={3}>
        <FormField
          hint="Wie viele Boxen auf diesem Lagerplatz neu dazukommen (höchstens 20)."
          label="Anzahl Boxen"
          required
        >
          <input
            max={20}
            min={1}
            onChange={(event) =>
              setCount(
                Math.min(Math.max(Number(event.target.value) || 1, 1), 20),
              )
            }
            required
            type="number"
            value={count}
          />
        </FormField>
        {count === 1 ? (
          <FormField
            hint={`Leer lassen für «${suggested[0] ?? ""}». Er steht auf der Etikette.`}
            label="Code der Box"
            optional
          >
            <input
              autoComplete="off"
              onChange={(event) => setCode(event.target.value)}
              placeholder={suggested[0] ?? ""}
              value={code}
            />
          </FormField>
        ) : null}
        <FormField label="Bemerkung" optional>
          <input
            autoComplete="off"
            maxLength={500}
            onChange={(event) => setNote(event.target.value)}
            value={note}
          />
        </FormField>
      </FormGrid>
      {count > 1 ? (
        <p className="inventory__box-codes">Codes: {codes.join(", ")}</p>
      ) : null}
      <div className="inventory__location-actions">
        <button
          className="secondary-button"
          disabled={saving}
          onClick={onDone}
          type="button"
        >
          Abbrechen
        </button>
        <button disabled={saving || codes.length === 0} type="submit">
          {saving
            ? progress || "Wird gespeichert …"
            : count === 1
              ? "Box erfassen"
              : `${codes.length} Boxen erfassen`}
        </button>
      </div>
    </form>
  );
}

/** Ein Lagerort mit Bearbeiten, Löschen (archivieren) und Reaktivieren. */

function InventoryEvents({
  canAdjust,
  canIssue,
  canMove,
  events,
  hasMore,
  items,
  locations,
  onChanged,
  onOpenItem,
  tenantId,
}: {
  canAdjust: boolean;
  canIssue: boolean;
  canMove: boolean;
  events: readonly InventoryEvent[];
  hasMore: boolean;
  items: readonly InventoryItemSummary[];
  locations: readonly InventoryLocation[];
  onChanged: InventoryChangedHandler;
  onOpenItem: (itemId: string) => void;
  tenantId: string;
}) {
  return (
    <section className="inventory__panel panel">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">BEWEGUNGEN</span>
          <h2>Nachvollziehbares Bestandsbuch</h2>
          <p>
            Jede Korrektur wird als neue Gegenbuchung erstellt. Bestehende
            Bewegungen werden nie überschrieben.
          </p>
        </div>
        <Archive aria-hidden="true" size={21} />
      </div>
      {canMove || canAdjust || canIssue ? (
        <>
          <p className="inventory__notice">
            <ShieldCheck aria-hidden="true" size={16} /> Buchungen werden erst
            nach einer serverseitigen Bestands- und Berechtigungsprüfung
            gespeichert.
          </p>
          <InventoryMovementForm
            canAdjust={canAdjust}
            canIssue={canIssue}
            canMove={canMove}
            items={items}
            locations={locations}
            onChanged={onChanged}
            tenantId={tenantId}
          />
        </>
      ) : null}
      <p className="inventory__muted">
        Begrenzte Bewegungshistorie
        {hasMore ? "; weitere Bewegungen sind vorhanden." : "."}
      </p>
      <InventoryEventList
        events={events}
        items={items}
        onOpenItem={onOpenItem}
      />
    </section>
  );
}

function InventoryEventList({
  events,
  items,
  onOpenItem,
}: {
  events: readonly InventoryEvent[];
  items: readonly InventoryItemSummary[];
  /** Opens the article of a movement. */
  onOpenItem: (itemId: string) => void;
}) {
  const unitsByItemName = new Map(items.map((item) => [item.name, item.unit]));
  // Only articles the caller can see (and that are still listed) can be opened.
  const itemIds = new Set(
    items.filter((item) => item.active).map((item) => item.id),
  );
  return events.length ? (
    <ul className="inventory__list inventory__list--events">
      {events.map((event) => {
        const unit = unitsByItemName.get(event.itemName) ?? "Stück";
        return (
          <li
            className={`inventory__event ${
              event.physicalDelta > 0
                ? "inventory__event--in"
                : event.physicalDelta < 0
                  ? "inventory__event--out"
                  : ""
            }`}
            key={event.id}
          >
            <span aria-hidden="true" className="inventory__event-icon">
              {event.physicalDelta > 0 ? (
                <PackagePlus size={17} />
              ) : event.physicalDelta < 0 ? (
                <PackageMinus size={17} />
              ) : (
                <Archive size={17} />
              )}
            </span>
            <div className="inventory__event-copy">
              <strong>{eventLabel(event.type)}</strong>
              {event.itemId && itemIds.has(event.itemId) ? (
                <button
                  className="inventory__item-link"
                  onClick={() => onOpenItem(event.itemId!)}
                  title="Artikel öffnen"
                  type="button"
                >
                  {event.itemName}
                </button>
              ) : (
                <span>{event.itemName}</span>
              )}
              <small>
                {event.locationName ?? "Ohne Lagerort"} ·{" "}
                {dateTime(event.occurredAt)}
              </small>
            </div>
            <div className="inventory__deltas">
              <span>{deltaLabel(event.physicalDelta, unit)}</span>
              {event.reservedDelta !== 0 ? (
                <small>
                  Reserviert {deltaLabel(event.reservedDelta, unit)}
                </small>
              ) : null}
            </div>
          </li>
        );
      })}
    </ul>
  ) : (
    <EmptyInventoryState text="Noch keine Bewegungen. Der Bestand bleibt bis zur bewussten ersten Buchung unverändert." />
  );
}

function InventoryReservations({
  canMove,
  items,
  locations,
  onChanged,
  openReservations,
  openReservationCount,
  sourceReservationRules,
  tenantId,
}: {
  canMove: boolean;
  items: readonly InventoryItemSummary[];
  locations: readonly InventoryLocation[];
  onChanged: InventoryChangedHandler;
  openReservations: readonly OpenReservation[];
  openReservationCount: number;
  sourceReservationRules: SourceReservationRules | null;
  tenantId: string;
}) {
  return (
    <section className="inventory__panel panel">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">RESERVATIONEN</span>
          <h2>Material verbindlich vormerken</h2>
          <p>
            Reservationen reduzieren nur den verfügbaren Bestand. Eine Ausgabe
            wird erst durch eine separate Buchung ausgelöst.
          </p>
        </div>
        <PackageCheck aria-hidden="true" size={21} />
      </div>
      <p className="inventory__statement">
        <strong>{openReservationCount}</strong> offene Reservationen
      </p>
      <p className="inventory__muted">
        {canMove
          ? "Reservationen werden bei jeder Änderung atomar gegen den aktuellen verfügbaren Bestand geprüft."
          : tn(
              "Für Reservationen benötigt deine Rolle die Berechtigung zur Lagerbewegung.",
              "Für Reservationen benötigt Ihre Rolle die Berechtigung zur Lagerbewegung.",
            )}
      </p>
      {canMove ? (
        <>
          <InventoryOpenReservationList
            onChanged={onChanged}
            reservations={openReservations}
            tenantId={tenantId}
          />
          <InventoryReservationForm
            items={items}
            locations={locations}
            onChanged={onChanged}
            tenantId={tenantId}
          />
        </>
      ) : null}
      {sourceReservationRules &&
      (sourceReservationRules.canManageEventRules ||
        sourceReservationRules.canManageOnboardingRules) ? (
        <InventorySourceReservationRules
          items={items}
          locations={locations}
          onChanged={onChanged}
          sourceReservationRules={sourceReservationRules}
          tenantId={tenantId}
        />
      ) : null}
    </section>
  );
}

function equipmentLabel(key: SourceReservationEquipmentKey): string {
  return (
    SOURCE_RESERVATION_EQUIPMENT_OPTIONS.find((option) => option.value === key)
      ?.label ?? "Raum-Ausstattung"
  );
}

function InventorySourceReservationRules({
  items,
  locations,
  onChanged,
  sourceReservationRules,
  tenantId,
}: {
  items: readonly InventoryItemSummary[];
  locations: readonly InventoryLocation[];
  onChanged: InventoryChangedHandler;
  sourceReservationRules: SourceReservationRules;
  tenantId: string;
}) {
  const itemById = new Map(items.map((item) => [item.id, item]));
  const locationById = new Map(
    locations.map((location) => [location.id, location]),
  );
  const taskById = new Map(
    sourceReservationRules.onboardingTemplateTasks.map((task) => [
      task.templateTaskId,
      task,
    ]),
  );
  const sourceLabel = (rule: SourceReservationRule): string => {
    if (rule.sourceKind === "event_space_equipment") {
      return `Raum-Ausstattung: ${equipmentLabel(rule.equipmentKey)}`;
    }
    const task = taskById.get(rule.templateTaskId);
    return task && task.templateId === rule.templateId
      ? `Onboarding: ${task.templateTitle} · ${task.templateTaskTitle}`
      : "Onboarding-Vorlagenaufgabe";
  };
  const permittedSources =
    sourceReservationRules.canManageEventRules &&
    sourceReservationRules.canManageOnboardingRules
      ? "Raum-Ausstattung oder Onboarding-Vorlagenaufgaben"
      : sourceReservationRules.canManageEventRules
        ? "Raum-Ausstattung"
        : "Onboarding-Vorlagenaufgaben";

  return (
    <section
      aria-labelledby="inventory-source-reservation-rules-heading"
      className="inventory__panel panel"
    >
      <div className="panel-heading">
        <div>
          <span className="eyebrow">AUTOMATISCH RESERVIEREN</span>
          <h2 id="inventory-source-reservation-rules-heading">
            Regeln für künftige Quellen
          </h2>
          <p>
            {/* formality-ok: «Sie» bezieht sich auf die Regeln */}
            Regeln sind standardmässig deaktiviert. Sie greifen nur bei künftig
            erzeugter {permittedSources}.
          </p>
        </div>
        <ShieldCheck aria-hidden="true" size={21} />
      </div>
      <p className="inventory__muted">
        Bestehende Reservationen werden hier weder angezeigt noch als Ausgabe
        verbraucht.
      </p>
      <SourceReservationRuleForm
        items={items}
        locations={locations}
        onChanged={onChanged}
        sourceReservationRules={sourceReservationRules}
        tenantId={tenantId}
      />
      {sourceReservationRules.rules.length ? (
        <ul className="inventory__list">
          {sourceReservationRules.rules.map((rule) => {
            const item = itemById.get(rule.itemId);
            const location = locationById.get(rule.locationId);
            return (
              <li key={rule.id}>
                <div>
                  <strong>{sourceLabel(rule)}</strong>
                  <small>
                    {rule.enabled ? "Aktiv" : "Deaktiviert"} ·{" "}
                    {item?.name ?? "Artikel nicht verfügbar"} ·{" "}
                    {location?.name ?? "Lagerort nicht verfügbar"} ·{" "}
                    {quantity(rule.quantity, item?.unit ?? "Einheiten")}
                  </small>
                </div>
                <SourceReservationRuleForm
                  items={items}
                  locations={locations}
                  onChanged={onChanged}
                  rule={rule}
                  sourceReservationRules={sourceReservationRules}
                  tenantId={tenantId}
                />
              </li>
            );
          })}
        </ul>
      ) : (
        <EmptyInventoryState text="Noch keine Regel für automatische Reservationen eingerichtet." />
      )}
    </section>
  );
}

function SourceReservationRuleForm({
  items,
  locations,
  onChanged,
  rule,
  sourceReservationRules,
  tenantId,
}: {
  items: readonly InventoryItemSummary[];
  locations: readonly InventoryLocation[];
  onChanged: InventoryChangedHandler;
  rule?: SourceReservationRule;
  sourceReservationRules: SourceReservationRules;
  tenantId: string;
}) {
  const availableSourceKinds = [
    ...(sourceReservationRules.canManageEventRules
      ? (["event_space_equipment"] as const)
      : []),
    ...(sourceReservationRules.canManageOnboardingRules
      ? (["onboarding_template_task"] as const)
      : []),
  ];
  const initialSourceKind = rule?.sourceKind ?? availableSourceKinds[0];
  const [sourceKind, setSourceKind] = useState<
    "event_space_equipment" | "onboarding_template_task"
  >(initialSourceKind ?? "event_space_equipment");
  const [equipmentKey, setEquipmentKey] =
    useState<SourceReservationEquipmentKey>(
      rule?.sourceKind === "event_space_equipment"
        ? rule.equipmentKey
        : SOURCE_RESERVATION_EQUIPMENT_OPTIONS[0].value,
    );
  const [templateTaskId, setTemplateTaskId] = useState(
    rule?.sourceKind === "onboarding_template_task"
      ? rule.templateTaskId
      : (sourceReservationRules.onboardingTemplateTasks[0]?.templateTaskId ??
          ""),
  );
  const [itemId, setItemId] = useState(rule?.itemId ?? "");
  const [locationId, setLocationId] = useState(rule?.locationId ?? "");
  const [amount, setAmount] = useState(rule ? String(rule.quantity) : "");
  const [enabled, setEnabled] = useState(rule?.enabled ?? false);
  const [saving, setSaving] = useState(false);
  const selectedSourceKind = availableSourceKinds.includes(sourceKind)
    ? sourceKind
    : availableSourceKinds[0];
  const selectedTemplateTask =
    sourceReservationRules.onboardingTemplateTasks.find(
      (task) => task.templateTaskId === templateTaskId,
    );
  const eligibleItems = items.filter(
    (item) => item.active && item.trackingMode === "quantity",
  );
  const activeLocations = locations.filter((location) => location.active);
  const amountNumber = Number(amount);
  const complete =
    selectedSourceKind !== undefined &&
    itemId.length > 0 &&
    locationId.length > 0 &&
    amount !== "" &&
    positiveThreeDecimalQuantity(amountNumber) !== null &&
    (selectedSourceKind === "event_space_equipment" ||
      selectedTemplateTask !== undefined);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!complete || saving || !selectedSourceKind) return;
    const values: SourceReservationRuleValues =
      selectedSourceKind === "event_space_equipment"
        ? {
            sourceKind: selectedSourceKind,
            equipmentKey,
            itemId,
            locationId,
            quantity: amountNumber,
            enabled,
          }
        : {
            sourceKind: selectedSourceKind,
            templateId: selectedTemplateTask!.templateId,
            templateTaskId: selectedTemplateTask!.templateTaskId,
            itemId,
            locationId,
            quantity: amountNumber,
            enabled,
          };
    setSaving(true);
    const saved = await onChanged(
      rule
        ? {
            type: "manageSourceReservationRule",
            tenantId,
            operation: "update",
            ruleId: rule.id,
            values,
          }
        : {
            type: "manageSourceReservationRule",
            tenantId,
            operation: "create",
            values,
          },
      rule
        ? "Die Regel für automatische Reservationen wurde aktualisiert."
        : "Die Regel für automatische Reservationen wurde angelegt und bleibt standardmässig deaktiviert.",
    );
    setSaving(false);
    if (saved && !rule) {
      setItemId("");
      setLocationId("");
      setAmount("");
      setEnabled(false);
    }
  };

  if (availableSourceKinds.length === 0) return null;
  return (
    <details className="inventory__form" open={!rule}>
      <summary>
        {rule ? "Einstellungen bearbeiten" : "Neue Regel anlegen"}
      </summary>
      <form onSubmit={(event) => void submit(event)}>
        {availableSourceKinds.length > 1 ? (
          <label>
            Regeltyp
            <select
              onChange={(event) => {
                const nextSourceKind = event.target.value as
                  "event_space_equipment" | "onboarding_template_task";
                setSourceKind(nextSourceKind);
              }}
              value={selectedSourceKind}
            >
              {sourceReservationRules.canManageEventRules ? (
                <option value="event_space_equipment">Raum-Ausstattung</option>
              ) : null}
              {sourceReservationRules.canManageOnboardingRules ? (
                <option value="onboarding_template_task">
                  Onboarding-Vorlagenaufgabe
                </option>
              ) : null}
            </select>
          </label>
        ) : null}
        {selectedSourceKind === "event_space_equipment" ? (
          <label>
            Raum-Ausstattung
            <select
              onChange={(event) =>
                setEquipmentKey(
                  event.target.value as SourceReservationEquipmentKey,
                )
              }
              value={equipmentKey}
            >
              {SOURCE_RESERVATION_EQUIPMENT_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label>
            Onboarding-Vorlagenaufgabe
            <select
              onChange={(event) => setTemplateTaskId(event.target.value)}
              required
              value={templateTaskId}
            >
              <option value="">Vorlagenaufgabe wählen</option>
              {sourceReservationRules.onboardingTemplateTasks.map((task) => (
                <option key={task.templateTaskId} value={task.templateTaskId}>
                  {task.templateTitle} · {task.templateTaskTitle}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Artikel
          <select
            onChange={(event) => setItemId(event.target.value)}
            required
            value={itemId}
          >
            <option value="">Artikel wählen</option>
            {eligibleItems.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Lagerort
          <select
            onChange={(event) => setLocationId(event.target.value)}
            required
            value={locationId}
          >
            <option value="">Lagerort wählen</option>
            {activeLocations.map((location) => (
              <option key={location.id} value={location.id}>
                {location.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Menge
          <input
            min="0.001"
            onChange={(event) => setAmount(event.target.value)}
            required
            step="0.001"
            type="number"
            value={amount}
          />
        </label>
        <label>
          <input
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
            type="checkbox"
          />
          Regel aktivieren
        </label>
        <button disabled={!complete || saving} type="submit">
          {saving
            ? "Regel wird gespeichert …"
            : rule
              ? "Regel aktualisieren"
              : "Regel speichern"}
        </button>
      </form>
    </details>
  );
}

function InventoryOpenReservationList({
  onChanged,
  reservations,
  tenantId,
}: {
  onChanged: InventoryChangedHandler;
  reservations: readonly OpenReservation[];
  tenantId: string;
}) {
  return reservations.length ? (
    <ul className="inventory__list">
      {reservations.map((reservation) => (
        <li key={reservation.id}>
          <div>
            <strong>{reservation.itemName}</strong>
            <small>
              {reservation.locationName} ·{" "}
              {quantity(reservation.quantity, "Stück")} · erstellt{" "}
              {dateTime(reservation.createdAt)}
            </small>
          </div>
          <InventoryReservationActions
            onChanged={onChanged}
            reservation={reservation}
            tenantId={tenantId}
          />
        </li>
      ))}
    </ul>
  ) : (
    <EmptyInventoryState
      text={tn(
        "Keine offenen Reservationen für deinen Mandanten.",
        "Keine offenen Reservationen für Ihren Mandanten.",
      )}
    />
  );
}

function InventoryReservationActions({
  onChanged,
  reservation,
  tenantId,
}: {
  onChanged: InventoryChangedHandler;
  reservation: OpenReservation;
  tenantId: string;
}) {
  const releaseRequest = useClientRequestId(
    tenantId,
    `reservation-release:${reservation.id}`,
  );
  const consumeRequest = useClientRequestId(
    tenantId,
    `reservation-consume:${reservation.id}`,
  );
  const [consumeConfirmed, setConsumeConfirmed] = useState(false);
  const [saving, setSaving] = useState<"release" | "consume" | null>(null);

  const release = async () => {
    if (saving) return;
    setSaving("release");
    const receipt = await onChanged(
      {
        type: "releaseReservation",
        tenantId,
        reservationId: reservation.id,
        clientRequestId: releaseRequest.requestId(),
      },
      "Die Reservation wurde freigegeben und die Ansicht aktualisiert.",
    );
    setSaving(null);
    if (receipt) releaseRequest.discard();
  };

  const consume = async () => {
    if (!consumeConfirmed || saving) return;
    setSaving("consume");
    const receipt = await onChanged(
      {
        type: "postMovement",
        tenantId,
        movementType: "issue",
        reservationId: reservation.id,
        clientRequestId: consumeRequest.requestId(),
      },
      "Die Reservation wurde bewusst als Ausgabe verbraucht und die Ansicht aktualisiert.",
    );
    setSaving(null);
    if (receipt) {
      consumeRequest.discard();
      setConsumeConfirmed(false);
    }
  };

  return (
    <div>
      <button
        disabled={saving !== null}
        onClick={() => void release()}
        type="button"
      >
        {saving === "release" ? "Freigabe läuft …" : "Freigeben"}
      </button>
      <label>
        <input
          checked={consumeConfirmed}
          disabled={saving !== null}
          onChange={(event) => setConsumeConfirmed(event.target.checked)}
          type="checkbox"
        />
        Ausgabe bestätigen
      </label>
      <button
        disabled={!consumeConfirmed || saving !== null}
        onClick={() => void consume()}
        type="button"
      >
        {saving === "consume" ? "Ausgabe läuft …" : "Als Ausgabe verbrauchen"}
      </button>
    </div>
  );
}

function InventoryCounts({
  activeCountSessionCount,
  activeCounts,
  canClose,
  canManage,
  items,
  locations,
  onChanged,
  tenantId,
}: {
  activeCountSessionCount: number;
  activeCounts: readonly ActiveInventoryCount[];
  canClose: boolean;
  canManage: boolean;
  items: readonly InventoryItemSummary[];
  locations: readonly InventoryLocation[];
  onChanged: InventoryChangedHandler;
  tenantId: string;
}) {
  const [selectedCountId, setSelectedCountId] = useState("");
  const selectCount = (countId: string) => {
    setSelectedCountId(
      activeCounts.some((count) => count.id === countId) ? countId : "",
    );
  };

  return (
    <section className="inventory__panel panel">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">INVENTUR</span>
          <h2>Bestand bewusst abgleichen</h2>
          <p>
            Gezählte Mengen überschreiben nie direkt den Bestand. Erst ein
            bewusster Abschluss erzeugt dokumentierte Differenzbuchungen.
          </p>
        </div>
        <ClipboardList aria-hidden="true" size={21} />
      </div>
      <p className="inventory__statement">
        <strong>{activeCountSessionCount}</strong> laufende Inventuren
      </p>
      <p className="inventory__muted">
        {canClose
          ? tn(
              "Du darfst Inventuren abschliessen. Differenzen werden dabei unter Sperre geprüft und als eigene Bewegungen gebucht.",
              "Sie dürfen Inventuren abschliessen. Differenzen werden dabei unter Sperre geprüft und als eigene Bewegungen gebucht.",
            )
          : "Das Abschliessen einer Inventur benötigt eine gesonderte Berechtigung."}
      </p>
      {canManage || canClose ? (
        <InventoryActiveCountList
          canDelete={canManage}
          counts={activeCounts}
          onChanged={onChanged}
          onSelectCount={selectCount}
          selectedCountId={selectedCountId}
          tenantId={tenantId}
        />
      ) : null}
      {canManage || canClose ? (
        <div className="inventory__steps">
          {canManage ? (
            <>
              <InventoryCountStartForm
                locations={locations}
                onChanged={onChanged}
                onStarted={selectCount}
                tenantId={tenantId}
              />
              <InventoryCountLineForm
                activeCounts={activeCounts}
                items={items}
                onChanged={onChanged}
                onSelectCount={selectCount}
                selectedCountId={selectedCountId}
                tenantId={tenantId}
              />
            </>
          ) : null}
          {canClose ? (
            <InventoryCountCloseForm
              activeCounts={activeCounts}
              onChanged={onChanged}
              onSelectCount={selectCount}
              selectedCountId={selectedCountId}
              tenantId={tenantId}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function InventoryActiveCountList({
  canDelete,
  counts,
  onChanged,
  onSelectCount,
  selectedCountId,
  tenantId,
}: {
  /** «Inventur löschen» needs the same right as starting one. */
  canDelete: boolean;
  counts: readonly ActiveInventoryCount[];
  onChanged: InventoryChangedHandler;
  onSelectCount: (countId: string) => void;
  selectedCountId: string;
  tenantId: string;
}) {
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const deleteCount = async (count: ActiveInventoryCount) => {
    if (deletingId) return;
    if (
      !(await confirmDialog(
        `Inventur «${count.locationName}» wirklich löschen?\n\nDie bisher gezählten Mengen werden verworfen, der Bestand bleibt unverändert. Das lässt sich nicht rückgängig machen.`,
        { confirmLabel: "Inventur löschen", tone: "danger" },
      ))
    ) {
      return;
    }
    setDeletingId(count.id);
    const deleted = await onChanged(
      { type: "cancelCount", tenantId, countId: count.id },
      `Die Inventur «${count.locationName}» wurde gelöscht.`,
    );
    setDeletingId(null);
    if (deleted && selectedCountId === count.id) onSelectCount("");
  };

  return counts.length ? (
    <ul className="inventory__list">
      {counts.map((count) => (
        <li key={count.id}>
          <div>
            <strong>{count.locationName}</strong>
            <small>
              {count.status === "counting" ? "In Zählung" : "Entwurf"} ·
              gestartet {dateTime(count.startedAt)}
            </small>
          </div>
          <span className="inventory__count-actions">
            <button
              aria-pressed={selectedCountId === count.id}
              onClick={() => onSelectCount(count.id)}
              type="button"
            >
              {selectedCountId === count.id ? "Ausgewählt" : "Auswählen"}
            </button>
            {canDelete ? (
              <button
                aria-label={`Inventur ${count.locationName} löschen`}
                className="inventory__count-delete"
                disabled={deletingId !== null}
                onClick={() => void deleteCount(count)}
                title="Inventur löschen"
                type="button"
              >
                <Trash2 aria-hidden="true" size={15} />
                {deletingId === count.id ? "Wird gelöscht …" : "Löschen"}
              </button>
            ) : null}
          </span>
        </li>
      ))}
    </ul>
  ) : (
    <EmptyInventoryState text="Keine aktiven Inventuren." />
  );
}

/** Gültiger Lagerplatz-Code (wie in der Edge Function inventory). */
const LOCATION_CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/**
 * Codes aus einer Liste (ein Code pro Zeile, auch Komma/Semikolon): ohne
 * Leerzeilen und Doppelte (Gross/Klein egal), mit den ungültigen getrennt.
 */
export function parseLocationCodes(text: string): {
  codes: string[];
  invalid: string[];
} {
  const seen = new Set<string>();
  const codes: string[] = [];
  const invalid: string[] = [];
  for (const raw of text.split(/[\n,;]+/u)) {
    const code = raw.trim();
    if (!code) continue;
    const key = code.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (LOCATION_CODE.test(code)) codes.push(code);
    else invalid.push(code);
  }
  return { codes, invalid };
}

/**
 * Bereich «Präfix + Nummer», z. B. «WSICT.01.» von «01» bis «12» →
 * WSICT.01.01 … WSICT.01.12. Die Stellenzahl von «von» bleibt erhalten.
 * Höchstens 200 Plätze.
 */
export function locationCodeRange(
  prefix: string,
  from: string,
  to: string,
): string[] {
  if (!/^\d{1,6}$/u.test(from) || !/^\d{1,6}$/u.test(to)) return [];
  const start = Number(from);
  const end = Number(to);
  if (end < start || end - start >= 200) return [];
  const width = from.length;
  const codes: string[] = [];
  for (let number = start; number <= end; number += 1) {
    codes.push(`${prefix.trim()}${String(number).padStart(width, "0")}`);
  }
  return codes;
}

function InventoryLocationCreateForm({
  onCancel,
  onChanged,
  tenantId,
  warehouseId,
}: {
  onCancel: () => void;
  onChanged: InventoryChangedHandler;
  tenantId: string;
  warehouseId: string | null;
}) {
  const [mode, setMode] = useState<"single" | "multiple">("single");
  const [place, setPlace] = useState("");
  const [list, setList] = useState("");
  const [rangePrefix, setRangePrefix] = useState("");
  const [rangeFrom, setRangeFrom] = useState("01");
  const [rangeTo, setRangeTo] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState("");
  const [result, setResult] = useState<{
    created: string[];
    failed: string[];
  } | null>(null);
  const clientRequest = useClientRequestId(
    tenantId,
    `location-create-${warehouseId ?? "none"}`,
  );
  const parsed = useMemo(() => parseLocationCodes(list), [list]);
  const range = locationCodeRange(rangePrefix, rangeFrom, rangeTo);
  const codes =
    mode === "single" ? [place.trim()].filter(Boolean) : parsed.codes;
  const complete =
    codes.length > 0 && (mode === "single" || parsed.invalid.length === 0);
  const dirty = place.trim() !== "" || list.trim() !== "" || note.trim() !== "";

  const create = async (code: string, message: string) => {
    const saved = await onChanged(
      {
        type: "manageLocation",
        tenantId,
        operation: "create",
        values: {
          code,
          ...(note.trim() ? { note: note.trim() } : {}),
          ...(warehouseId ? { warehouseId } : {}),
        },
        clientRequestId: clientRequest.requestId(),
      },
      message,
    );
    // Jeder Platz ist eine eigene Anfrage mit eigener Kennung.
    if (saved) clientRequest.discard();
    return saved !== null;
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!complete || saving) return;
    setSaving(true);
    setResult(null);
    if (mode === "single") {
      const saved = await create(codes[0]!, "Der Lagerplatz wurde erfasst.");
      setSaving(false);
      if (saved) {
        // Offen lassen: mehrere Plätze nacheinander erfassen.
        setPlace("");
        setNote("");
      }
      return;
    }
    const created: string[] = [];
    const failed: string[] = [];
    for (const [index, code] of codes.entries()) {
      setProgress(`${index + 1} von ${codes.length} …`);
      const saved = await create(
        code,
        index === codes.length - 1
          ? `${created.length + 1} ${created.length === 0 ? "Lagerplatz wurde" : "Lagerplätze wurden"} erfasst.`
          : `Lagerplatz «${code}» erfasst.`,
      );
      (saved ? created : failed).push(code);
    }
    setProgress("");
    setSaving(false);
    setResult({ created, failed });
    // Nur die nicht erfassten Codes bleiben zum Korrigieren stehen.
    setList(failed.join("\n"));
    if (failed.length === 0) setNote("");
  };

  return (
    <form
      className="inventory__store-form"
      onChange={clientRequest.discard}
      onSubmit={(event) => void submit(event)}
    >
      <div
        aria-label="Erfassungsart"
        className="segmented inventory__location-mode"
        role="group"
      >
        <button
          aria-pressed={mode === "single"}
          className={mode === "single" ? "selected" : undefined}
          disabled={saving}
          onClick={() => setMode("single")}
          type="button"
        >
          Einzeln
        </button>
        <button
          aria-pressed={mode === "multiple"}
          className={mode === "multiple" ? "selected" : undefined}
          disabled={saving}
          onClick={() => setMode("multiple")}
          type="button"
        >
          Mehrere auf einmal
        </button>
      </div>
      {mode === "single" ? (
        <FormGrid cols={2}>
          <FormField
            hint="Buchstaben, Ziffern, Punkt, Binde- und Unterstrich, z. B. WSICT.01.02. Er steht auf der Etikette."
            label="Lagerplatz"
            required
          >
            <input
              autoComplete="off"
              autoFocus
              onChange={(event) => setPlace(event.target.value)}
              required
              value={place}
            />
          </FormField>
          <FormField label="Bemerkung" optional>
            <input
              autoComplete="off"
              maxLength={500}
              onChange={(event) => setNote(event.target.value)}
              value={note}
            />
          </FormField>
        </FormGrid>
      ) : (
        <>
          <div className="inventory__location-range">
            <FormField
              hint="Erzeugt z. B. WSICT.01.01 bis WSICT.01.12 und fügt sie der Liste an."
              label="Bereich erzeugen"
              optional
            >
              <span className="inventory__location-range-fields">
                <input
                  aria-label="Präfix"
                  autoComplete="off"
                  onChange={(event) => setRangePrefix(event.target.value)}
                  placeholder="Präfix, z. B. WSICT.01."
                  value={rangePrefix}
                />
                <input
                  aria-label="Von"
                  inputMode="numeric"
                  onChange={(event) => setRangeFrom(event.target.value)}
                  placeholder="von"
                  value={rangeFrom}
                />
                <input
                  aria-label="Bis"
                  inputMode="numeric"
                  onChange={(event) => setRangeTo(event.target.value)}
                  placeholder="bis"
                  value={rangeTo}
                />
                <button
                  className="secondary-button"
                  disabled={range.length === 0 || saving}
                  onClick={() => {
                    setList((current) =>
                      [current.trim(), ...range].filter(Boolean).join("\n"),
                    );
                    setRangeTo("");
                  }}
                  type="button"
                >
                  {range.length > 0
                    ? `${range.length} übernehmen`
                    : "Übernehmen"}
                </button>
              </span>
            </FormField>
          </div>
          <FormGrid cols={2}>
            <FormField
              hint={
                parsed.invalid.length > 0
                  ? `Ungültig: ${parsed.invalid.join(", ")} – erlaubt sind Buchstaben, Ziffern, Punkt, Binde- und Unterstrich.`
                  : `Ein Code pro Zeile. ${parsed.codes.length} ${parsed.codes.length === 1 ? "Lagerplatz" : "Lagerplätze"} erkannt; doppelte werden nur einmal erfasst.`
              }
              label="Lagerplätze"
              required
            >
              <textarea
                autoFocus
                onChange={(event) => setList(event.target.value)}
                placeholder={"WSICT.01.01\nWSICT.01.02\nWSICT.01.03"}
                rows={6}
                value={list}
              />
            </FormField>
            <FormField
              hint="Gilt für alle erfassten Plätze."
              label="Bemerkung"
              optional
            >
              <input
                autoComplete="off"
                maxLength={500}
                onChange={(event) => setNote(event.target.value)}
                value={note}
              />
            </FormField>
          </FormGrid>
        </>
      )}
      {result ? (
        <p className={result.failed.length ? "error" : "success"} role="status">
          {result.created.length}{" "}
          {result.created.length === 1 ? "Lagerplatz" : "Lagerplätze"} erfasst
          {result.failed.length
            ? `; nicht erfasst: ${result.failed.join(", ")} (z. B. Code schon vorhanden). Diese Codes stehen weiter in der Liste.`
            : "."}
        </p>
      ) : null}
      <div className="inventory__location-actions">
        <button
          className="secondary-button"
          disabled={saving}
          onClick={onCancel}
          title={
            dirty
              ? "Eingaben verwerfen und Formular schliessen"
              : "Formular schliessen; erfasste Lagerplätze bleiben erhalten"
          }
          type="button"
        >
          {dirty ? "Abbrechen" : "Schliessen"}
        </button>
        <button disabled={!complete || saving} type="submit">
          {saving
            ? mode === "multiple"
              ? `Wird erfasst … ${progress}`
              : "Wird erfasst …"
            : mode === "multiple"
              ? codes.length > 1
                ? `${codes.length} Lagerplätze erfassen`
                : "Lagerplatz erfassen"
              : "Lagerplatz erfassen"}
        </button>
      </div>
    </form>
  );
}

function InventoryItemDepartmentSelect({
  departments,
  item,
  onChanged,
  tenantId,
}: {
  departments: readonly InventoryDepartment[];
  item: InventoryItemSummary;
  onChanged: InventoryChangedHandler;
  tenantId: string;
}) {
  const [saving, setSaving] = useState(false);
  const clientRequest = useClientRequestId(
    tenantId,
    `item-department-${item.id}`,
  );
  const current = item.departmentId ?? "";
  const known = departments.some((department) => department.id === current);

  const change = async (departmentId: string) => {
    if (saving || departmentId === "" || departmentId === current) return;
    // Jede neue Wahl ist ein eigener Auftrag.
    clientRequest.discard();
    setSaving(true);
    const saved = await onChanged(
      {
        type: "manageItem",
        tenantId,
        operation: "update",
        itemId: item.id,
        values: { departmentId },
        clientRequestId: clientRequest.requestId(),
      },
      `Die Abteilung von «${item.name}» wurde geändert.`,
    );
    setSaving(false);
    if (saved) clientRequest.discard();
  };

  return (
    <select
      aria-label={`Abteilung von ${item.name}`}
      disabled={saving}
      onChange={(event) => void change(event.target.value)}
      value={current}
    >
      {!known ? (
        <option disabled value={current}>
          {current ? "Andere Abteilung" : "Alle Abteilungen"}
        </option>
      ) : null}
      {departments.map((department) => (
        <option key={department.id} value={department.id}>
          {department.name}
        </option>
      ))}
    </select>
  );
}

function InventoryMovementForm({
  canAdjust,
  canIssue,
  canMove,
  items,
  locations,
  onChanged,
  tenantId,
}: {
  canAdjust: boolean;
  canIssue: boolean;
  canMove: boolean;
  items: readonly InventoryItemSummary[];
  locations: readonly InventoryLocation[];
  onChanged: InventoryChangedHandler;
  tenantId: string;
}) {
  const options = [
    ...(canMove
      ? [
          { value: "receipt" as const, label: "Wareneingang" },
          { value: "transfer" as const, label: "Umlagerung" },
        ]
      : []),
    ...(canIssue
      ? [{ value: "issue" as const, label: "Ausbuchen (Ausgabe)" }]
      : []),
    ...(canAdjust
      ? [
          { value: "defect" as const, label: "Defekt" },
          { value: "loss" as const, label: "Verlust" },
          { value: "adjustment_in" as const, label: "Korrektur Zugang" },
          { value: "adjustment_out" as const, label: "Korrektur Abgang" },
        ]
      : []),
  ];
  const [movementType, setMovementType] = useState<InventoryMovementType>(
    options[0]?.value ?? "receipt",
  );
  const [itemId, setItemId] = useState("");
  const [fromLocationId, setFromLocationId] = useState("");
  const [toLocationId, setToLocationId] = useState("");
  const [toLocationEndId, setToLocationEndId] = useState("");
  const [amount, setAmount] = useState("");
  const [saving, setSaving] = useState(false);
  const clientRequest = useClientRequestId(tenantId, "movement");
  const selectedType = options.some((option) => option.value === movementType)
    ? movementType
    : options[0]!.value;
  const requiresFrom =
    selectedType === "issue" ||
    selectedType === "transfer" ||
    selectedType === "defect" ||
    selectedType === "loss" ||
    selectedType === "adjustment_out";
  const requiresTo =
    selectedType === "receipt" ||
    selectedType === "transfer" ||
    selectedType === "adjustment_in";
  const receiptAreaEnd =
    selectedType === "receipt" &&
    areaEndOptions(locations, toLocationId).some(
      (location) => location.id === toLocationEndId,
    )
      ? toLocationEndId
      : "";
  const amountNumber = Number(amount);
  const complete =
    itemId.length > 0 &&
    amount !== "" &&
    Number.isFinite(amountNumber) &&
    amountNumber > 0 &&
    (!requiresFrom || fromLocationId.length > 0) &&
    (!requiresTo || toLocationId.length > 0);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!complete || saving) return;
    setSaving(true);
    const saved = await onChanged(
      {
        type: "postMovement",
        tenantId,
        itemId,
        movementType: selectedType,
        quantity: amountNumber,
        ...(requiresFrom ? { fromLocationId } : {}),
        ...(requiresTo ? { toLocationId } : {}),
        ...(selectedType === "receipt" && receiptAreaEnd
          ? { toLocationEndId: receiptAreaEnd }
          : {}),
        clientRequestId: clientRequest.requestId(),
      },
      "Die Buchung wurde gespeichert und die Ansicht aktualisiert.",
    );
    setSaving(false);
    if (saved) {
      clientRequest.discard();
      setItemId("");
      setFromLocationId("");
      setToLocationId("");
      setToLocationEndId("");
      setAmount("");
    }
  };

  return (
    <details className="inventory__form" open>
      <summary>Bestandsbewegung buchen</summary>
      <form
        onChange={clientRequest.discard}
        onSubmit={(event) => void submit(event)}
      >
        <FormGrid cols={2}>
          <FormField label="Buchungsart">
            <select
              onChange={(event) =>
                setMovementType(event.target.value as InventoryMovementType)
              }
              value={selectedType}
            >
              {options.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </FormField>
          <FormField label="Artikel" required>
            <select
              onChange={(event) => setItemId(event.target.value)}
              required
              value={itemId}
            >
              <option value="">Artikel wählen</option>
              {items.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </FormField>
          {requiresFrom ? (
            <FormField label="Quelllagerort" required>
              <select
                onChange={(event) => setFromLocationId(event.target.value)}
                required
                value={fromLocationId}
              >
                <option value="">Lagerort wählen</option>
                {locations.map((location) => (
                  <option key={location.id} value={location.id}>
                    {location.name}
                  </option>
                ))}
              </select>
            </FormField>
          ) : null}
          {requiresTo ? (
            <FormField label="Ziellagerort" required>
              <select
                onChange={(event) => setToLocationId(event.target.value)}
                required
                value={toLocationId}
              >
                <option value="">Lagerort wählen</option>
                {locations.map((location) => (
                  <option key={location.id} value={location.id}>
                    {location.name}
                  </option>
                ))}
              </select>
            </FormField>
          ) : null}
          {selectedType === "receipt" ? (
            <AreaEndField
              locations={locations}
              onChange={setToLocationEndId}
              startId={toLocationId}
              value={receiptAreaEnd}
            />
          ) : null}
          <FormField label="Menge" required>
            <input
              min="0.001"
              onChange={(event) => setAmount(event.target.value)}
              required
              step="0.001"
              type="number"
              value={amount}
            />
          </FormField>
        </FormGrid>
        <button disabled={!complete || saving} type="submit">
          {saving ? "Buchung wird gespeichert …" : "Buchung speichern"}
        </button>
      </form>
    </details>
  );
}

function InventoryReservationForm({
  items,
  locations,
  onChanged,
  tenantId,
}: {
  items: readonly InventoryItemSummary[];
  locations: readonly InventoryLocation[];
  onChanged: InventoryChangedHandler;
  tenantId: string;
}) {
  const [itemId, setItemId] = useState("");
  const [locationId, setLocationId] = useState("");
  const [amount, setAmount] = useState("");
  const [saving, setSaving] = useState(false);
  const clientRequest = useClientRequestId(tenantId, "reservation-create");
  const amountNumber = Number(amount);
  const complete =
    itemId.length > 0 &&
    locationId.length > 0 &&
    amount !== "" &&
    Number.isFinite(amountNumber) &&
    amountNumber > 0;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!complete || saving) return;
    setSaving(true);
    const saved = await onChanged(
      {
        type: "reserve",
        tenantId,
        itemId,
        locationId,
        quantity: amountNumber,
        clientRequestId: clientRequest.requestId(),
      },
      "Die Reservation wurde gespeichert und die Ansicht aktualisiert.",
    );
    setSaving(false);
    if (saved) {
      clientRequest.discard();
      setItemId("");
      setLocationId("");
      setAmount("");
    }
  };

  return (
    <details className="inventory__form">
      <summary>Reservation anlegen</summary>
      <form
        onChange={clientRequest.discard}
        onSubmit={(event) => void submit(event)}
      >
        <FormGrid cols={2}>
          <FormField label="Artikel" required>
            <select
              onChange={(event) => setItemId(event.target.value)}
              required
              value={itemId}
            >
              <option value="">Artikel wählen</option>
              {items.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </FormField>
          <FormField label="Lagerort" required>
            <LocationSearchInput
              locations={locations}
              onChange={setLocationId}
              value={locationId}
            />
          </FormField>
          <FormField label="Menge" required>
            <input
              min="0.001"
              onChange={(event) => setAmount(event.target.value)}
              required
              step="0.001"
              type="number"
              value={amount}
            />
          </FormField>
        </FormGrid>
        <button disabled={!complete || saving} type="submit">
          {saving ? "Reservation wird gespeichert …" : "Reservation speichern"}
        </button>
      </form>
    </details>
  );
}

function InventoryCountStartForm({
  locations,
  onChanged,
  onStarted,
  tenantId,
}: {
  locations: readonly InventoryLocation[];
  onChanged: InventoryChangedHandler;
  onStarted: (countId: string) => void;
  tenantId: string;
}) {
  const [locationId, setLocationId] = useState("");
  const [saving, setSaving] = useState(false);
  const [startedCountId, setStartedCountId] = useState<string | null>(null);
  const clientRequest = useClientRequestId(tenantId, "count-start");

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!locationId || saving) return;
    setSaving(true);
    const saved = await onChanged(
      {
        type: "startCount",
        tenantId,
        locationId,
        clientRequestId: clientRequest.requestId(),
      },
      "Die Inventur wurde gestartet und die Ansicht aktualisiert.",
    );
    setSaving(false);
    if (saved) {
      clientRequest.discard();
      setStartedCountId(saved.id);
      onStarted(saved.id);
      setLocationId("");
    }
  };

  return (
    <details className="inventory__form" open>
      <summary>Inventur starten</summary>
      <form
        onChange={clientRequest.discard}
        onSubmit={(event) => void submit(event)}
      >
        <label>
          Lagerort
          <select
            onChange={(event) => setLocationId(event.target.value)}
            required
            value={locationId}
          >
            <option value="">Lagerort wählen</option>
            {locations.map((location) => (
              <option key={location.id} value={location.id}>
                {location.name}
              </option>
            ))}
          </select>
        </label>
        <button disabled={!locationId || saving} type="submit">
          {saving ? "Inventur wird gestartet …" : "Inventur starten"}
        </button>
      </form>
      {startedCountId ? (
        <p role="status">
          Inventur gestartet. Count-ID: <code>{startedCountId}</code>
        </p>
      ) : null}
    </details>
  );
}

function InventoryCountLineForm({
  activeCounts,
  items,
  onChanged,
  onSelectCount,
  selectedCountId,
  tenantId,
}: {
  activeCounts: readonly ActiveInventoryCount[];
  items: readonly InventoryItemSummary[];
  onChanged: InventoryChangedHandler;
  onSelectCount: (countId: string) => void;
  selectedCountId: string;
  tenantId: string;
}) {
  const [itemId, setItemId] = useState("");
  const [countedQuantity, setCountedQuantity] = useState("");
  const [saving, setSaving] = useState(false);
  const clientRequest = useClientRequestId(
    tenantId,
    `count-line:${selectedCountId || "unselected"}:${itemId || "unselected"}`,
  );
  const countedQuantityNumber = Number(countedQuantity);
  const complete =
    selectedCountId.length > 0 &&
    itemId.length > 0 &&
    countedQuantity !== "" &&
    Number.isFinite(countedQuantityNumber) &&
    countedQuantityNumber >= 0;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!complete || saving) return;
    setSaving(true);
    const saved = await onChanged(
      {
        type: "recordCountLine",
        tenantId,
        countId: selectedCountId,
        itemId,
        countedQuantity: countedQuantityNumber,
        clientRequestId: clientRequest.requestId(),
      },
      "Die Zähllinie wurde gespeichert und die Ansicht aktualisiert.",
    );
    setSaving(false);
    if (saved) {
      clientRequest.discard();
      setItemId("");
      setCountedQuantity("");
    }
  };

  return (
    <details className="inventory__form" open>
      <summary>Zähllinie erfassen</summary>
      <form
        onChange={clientRequest.discard}
        onSubmit={(event) => void submit(event)}
      >
        <label>
          Aktive Inventur
          <select
            onChange={(event) => onSelectCount(event.target.value)}
            required
            value={selectedCountId}
          >
            <option value="">Inventur wählen</option>
            {activeCounts.map((count) => (
              <option key={count.id} value={count.id}>
                {count.locationName} · {dateTime(count.startedAt)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Artikel
          <select
            onChange={(event) => setItemId(event.target.value)}
            required
            value={itemId}
          >
            <option value="">Artikel wählen</option>
            {items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Gezählte Menge
          <input
            min="0"
            onChange={(event) => setCountedQuantity(event.target.value)}
            required
            step="0.001"
            type="number"
            value={countedQuantity}
          />
        </label>
        <button disabled={!complete || saving} type="submit">
          {saving ? "Zähllinie wird gespeichert …" : "Zähllinie speichern"}
        </button>
      </form>
    </details>
  );
}

function InventoryCountCloseForm({
  activeCounts,
  onChanged,
  onSelectCount,
  selectedCountId,
  tenantId,
}: {
  activeCounts: readonly ActiveInventoryCount[];
  onChanged: InventoryChangedHandler;
  onSelectCount: (countId: string) => void;
  selectedCountId: string;
  tenantId: string;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const clientRequest = useClientRequestId(
    tenantId,
    `count-close:${selectedCountId || "unselected"}`,
  );
  const complete = selectedCountId.length > 0 && confirmed;

  const selectCount = (countId: string) => {
    clientRequest.discard();
    setConfirmed(false);
    onSelectCount(countId);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!complete || saving) return;
    setSaving(true);
    const saved = await onChanged(
      {
        type: "closeCount",
        tenantId,
        countId: selectedCountId,
        clientRequestId: clientRequest.requestId(),
      },
      "Die Inventur wurde abgeschlossen und die Ansicht aktualisiert.",
    );
    setSaving(false);
    if (saved) {
      clientRequest.discard();
      onSelectCount("");
      setConfirmed(false);
    }
  };

  return (
    <details className="inventory__form" open>
      <summary>Inventur abschliessen</summary>
      <form onSubmit={(event) => void submit(event)}>
        <label>
          Aktive Inventur
          <select
            onChange={(event) => selectCount(event.target.value)}
            required
            value={selectedCountId}
          >
            <option value="">Inventur wählen</option>
            {activeCounts.map((count) => (
              <option key={count.id} value={count.id}>
                {count.locationName} · {dateTime(count.startedAt)}
              </option>
            ))}
          </select>
        </label>
        <label>
          <input
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
            type="checkbox"
          />
          Ich bestätige den bewussten Abschluss dieser Inventur.
        </label>
        <button disabled={!complete || saving} type="submit">
          {saving ? "Inventur wird abgeschlossen …" : "Inventur abschliessen"}
        </button>
      </form>
    </details>
  );
}

function EmptyInventoryState({ text }: { text: string }) {
  return <p className="inventory__empty">{text}</p>;
}
