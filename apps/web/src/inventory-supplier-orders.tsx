import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Trash2, X } from "lucide-react";

import { confirmDialog } from "./app-dialog";
import { functionErrorMessage } from "./lib/function-error";
import { formatDate } from "./lib/shop";
import { supabase } from "./lib/supabase";

/** Eine Bestellung beim Lieferanten (Antwort von listSupplierOrders). */
export type SupplierOrder = {
  id: string;
  source: "manual" | "shop";
  quantity: number;
  orderedOn: string;
  supplier: string | null;
  reference: string | null;
  expectedOn: string | null;
  note: string | null;
  orderedByName: string | null;
  /** Zeitpunkt «geliefert»; null, solange die Bestellung offen ist. */
  receivedAt: string | null;
  deletable: boolean;
};

/** Offene Bestellungen eines Artikels (Spalte «Bestellt»). */
export type OpenSupplierOrder = {
  quantity: number;
  expectedOn: string | null;
  lastOrderedOn: string;
};

/** Antwort von summarizeSupplierOrders → Artikel-ID → offene Bestellungen. */
export function parseOpenSupplierOrders(
  value: unknown,
): Map<string, OpenSupplierOrder> {
  const result = new Map<string, OpenSupplierOrder>();
  const data =
    typeof value === "object" && value !== null && "data" in value
      ? (value as { data: unknown }).data
      : value;
  const items =
    typeof data === "object" && data !== null
      ? (data as { items?: unknown }).items
      : null;
  if (!Array.isArray(items)) return result;
  for (const entry of items) {
    if (typeof entry !== "object" || entry === null) continue;
    const row = entry as Record<string, unknown>;
    if (
      typeof row.itemId !== "string" ||
      typeof row.quantity !== "number" ||
      row.quantity <= 0 ||
      typeof row.lastOrderedOn !== "string"
    ) {
      continue;
    }
    result.set(row.itemId, {
      quantity: row.quantity,
      expectedOn: text(row.expectedOn),
      lastOrderedOn: row.lastOrderedOn,
    });
  }
  return result;
}

/** Lädt die offenen Bestellungen; bei einem Fehler bleibt die Spalte leer. */
export async function fetchOpenSupplierOrders(
  tenantId: string,
): Promise<Map<string, OpenSupplierOrder>> {
  if (!supabase) return new Map();
  try {
    const { data, error } = await supabase.functions.invoke<unknown>(
      "inventory",
      { body: { type: "summarizeSupplierOrders", tenantId } },
    );
    if (error) return new Map();
    return parseOpenSupplierOrders(data);
  } catch {
    return new Map();
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Tolerant: unvollständige Einträge werden übergangen. */
export function parseSupplierOrders(value: unknown): SupplierOrder[] | null {
  const data =
    typeof value === "object" && value !== null && "data" in value
      ? (value as { data: unknown }).data
      : value;
  if (typeof data !== "object" || data === null) return null;
  const orders = (data as { orders?: unknown }).orders;
  if (!Array.isArray(orders)) return null;
  return orders.flatMap((entry): SupplierOrder[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const row = entry as Record<string, unknown>;
    if (
      typeof row.id !== "string" ||
      typeof row.orderedOn !== "string" ||
      typeof row.quantity !== "number"
    ) {
      return [];
    }
    return [
      {
        id: row.id,
        source: row.source === "shop" ? "shop" : "manual",
        quantity: row.quantity,
        orderedOn: row.orderedOn,
        supplier: text(row.supplier),
        reference: text(row.reference),
        expectedOn: text(row.expectedOn),
        note: text(row.note),
        orderedByName: text(row.orderedByName),
        receivedAt: text(row.receivedAt),
        deletable: row.deletable === true,
      },
    ];
  });
}

/** Offene Bestellung im Wareneingang (Antwort von listGoodsReceipt). */
export type GoodsReceiptOrder = {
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
  note: string | null;
  orderedByName: string | null;
  suggestedLocationId: string | null;
  suggestedLocationName: string | null;
  suggestionReason: "stock" | "history" | null;
};

export function parseGoodsReceipt(value: unknown): GoodsReceiptOrder[] | null {
  const data =
    typeof value === "object" && value !== null && "data" in value
      ? (value as { data: unknown }).data
      : value;
  const orders =
    typeof data === "object" && data !== null
      ? (data as { orders?: unknown }).orders
      : null;
  if (!Array.isArray(orders)) return null;
  return orders.flatMap((entry): GoodsReceiptOrder[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const row = entry as Record<string, unknown>;
    if (
      typeof row.orderId !== "string" ||
      typeof row.itemId !== "string" ||
      typeof row.itemName !== "string" ||
      typeof row.quantity !== "number"
    ) {
      return [];
    }
    return [
      {
        orderId: row.orderId,
        itemId: row.itemId,
        itemName: row.itemName,
        articleNumber: text(row.articleNumber),
        unit: text(row.unit) ?? "each",
        serialTracked: row.serialTracked === true,
        quantity: row.quantity,
        orderedOn: text(row.orderedOn),
        expectedOn: text(row.expectedOn),
        supplier: text(row.supplier),
        note: text(row.note),
        orderedByName: text(row.orderedByName),
        suggestedLocationId: text(row.suggestedLocationId),
        suggestedLocationName: text(row.suggestedLocationName),
        suggestionReason:
          row.suggestionReason === "stock" || row.suggestionReason === "history"
            ? row.suggestionReason
            : null,
      },
    ];
  });
}

export async function fetchGoodsReceipt(
  tenantId: string,
): Promise<
  { ok: true; orders: GoodsReceiptOrder[] } | { ok: false; error: string }
> {
  if (!supabase) {
    return {
      ok: false,
      error: "Die Verbindung zu nextDesk ist nicht konfiguriert.",
    };
  }
  try {
    const { data, error } = await supabase.functions.invoke<unknown>(
      "inventory",
      { body: { type: "listGoodsReceipt", tenantId } },
    );
    if (error) throw error;
    const orders = parseGoodsReceipt(data);
    if (!orders) throw new Error("Der Wareneingang ist unvollständig.");
    return { ok: true, orders };
  } catch (error) {
    return {
      ok: false,
      error: await functionErrorMessage(
        error,
        "Der Wareneingang konnte nicht geladen werden.",
      ),
    };
  }
}

/** Nach dem Einbuchen: Bestellung als geliefert markieren (best effort). */
export async function markSupplierOrderReceived(
  tenantId: string,
  orderId: string,
): Promise<boolean> {
  if (!supabase) return false;
  try {
    const { error } = await supabase.functions.invoke<unknown>("inventory", {
      body: {
        type: "markSupplierOrderReceived",
        tenantId,
        orderId,
        received: true,
      },
    });
    return !error;
  } catch {
    return false;
  }
}

/** Link zum Lieferanten (nur http/https), sonst null. */
export function parseSupplierUrl(value: unknown): string | null {
  const data =
    typeof value === "object" && value !== null && "data" in value
      ? (value as { data: unknown }).data
      : value;
  if (typeof data !== "object" || data === null) return null;
  const url = (data as { supplierUrl?: unknown }).supplierUrl;
  return typeof url === "string" && /^https?:\/\//i.test(url) ? url : null;
}

/** Lokales Datum als «JJJJ-MM-TT» (für das Datumsfeld). */
function today(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function amount(value: number, unit: string): string {
  return `${new Intl.NumberFormat("de-CH", { maximumFractionDigits: 3 }).format(value)} ${unit}`;
}

/**
 * Bestellungen eines Artikels beim Lieferanten: wer wann wie viel bestellt
 * hat. Die Lagerverwaltung erfasst neue Bestellungen und löscht falsche.
 */
export function InventorySupplierOrdersDialog({
  canManage,
  item,
  onChanged,
  onClose,
  tenantId,
}: {
  canManage: boolean;
  /** Nach dem Speichern, Löschen oder «Geliefert». */
  onChanged?: () => void;
  item: {
    id: string;
    name: string;
    articleNumber: string | null;
    unit: string;
  };
  onClose: () => void;
  tenantId: string;
}) {
  const [orders, setOrders] = useState<SupplierOrder[] | null>(null);
  const [supplierUrl, setSupplierUrl] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [quantity, setQuantity] = useState("");
  const [orderedOn, setOrderedOn] = useState(today);
  const [supplier, setSupplier] = useState("");
  const [expectedOn, setExpectedOn] = useState("");
  const [note, setNote] = useState("");

  const load = useCallback(async () => {
    if (!supabase) return;
    try {
      const { data, error: invokeError } =
        await supabase.functions.invoke<unknown>("inventory", {
          body: { type: "listSupplierOrders", tenantId, itemId: item.id },
        });
      if (invokeError) throw invokeError;
      const parsed = parseSupplierOrders(data);
      if (!parsed) throw new Error("Die Bestellungen sind unvollständig.");
      setOrders(parsed);
      setSupplierUrl(parseSupplierUrl(data));
      // Vorschlag: Lieferant der letzten Bestellung.
      setSupplier(
        (current) =>
          current || parsed.find((order) => order.supplier)?.supplier || "",
      );
    } catch (loadError) {
      setError(
        await functionErrorMessage(
          loadError,
          "Die Bestellungen konnten nicht geladen werden.",
        ),
      );
    }
  }, [item.id, tenantId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, saving]);

  const parsedQuantity = Number(quantity.replace(",", "."));
  const valid =
    Number.isFinite(parsedQuantity) && parsedQuantity > 0 && orderedOn !== "";

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!supabase || !valid || saving) return;
    setSaving(true);
    setError("");
    try {
      const { error: invokeError } = await supabase.functions.invoke<unknown>(
        "inventory",
        {
          body: {
            type: "recordSupplierOrder",
            tenantId,
            itemId: item.id,
            quantity: Math.round(parsedQuantity * 1000) / 1000,
            orderedOn,
            supplier: supplier.trim() || null,
            reference: null,
            expectedOn: expectedOn || null,
            note: note.trim() || null,
          },
        },
      );
      if (invokeError) throw invokeError;
      setQuantity("");
      setExpectedOn("");
      setNote("");
      await load();
      onChanged?.();
    } catch (saveError) {
      setError(
        await functionErrorMessage(
          saveError,
          "Die Bestellung konnte nicht gespeichert werden.",
        ),
      );
    } finally {
      setSaving(false);
    }
  };

  const remove = async (order: SupplierOrder) => {
    if (!supabase || saving) return;
    if (
      !(await confirmDialog(
        `Bestellung vom ${formatDate(order.orderedOn)} über ${amount(order.quantity, item.unit)} löschen?`,
        { confirmLabel: "Löschen", tone: "danger" },
      ))
    ) {
      return;
    }
    setSaving(true);
    setError("");
    try {
      const { error: invokeError } = await supabase.functions.invoke<unknown>(
        "inventory",
        { body: { type: "deleteSupplierOrder", tenantId, orderId: order.id } },
      );
      if (invokeError) throw invokeError;
      await load();
      onChanged?.();
    } catch (deleteError) {
      setError(
        await functionErrorMessage(
          deleteError,
          "Die Bestellung konnte nicht gelöscht werden.",
        ),
      );
    } finally {
      setSaving(false);
    }
  };

  const toggleReceived = async (order: SupplierOrder) => {
    if (!supabase || saving) return;
    setSaving(true);
    setError("");
    try {
      const { error: invokeError } = await supabase.functions.invoke<unknown>(
        "inventory",
        {
          body: {
            type: "markSupplierOrderReceived",
            tenantId,
            orderId: order.id,
            received: !order.receivedAt,
          },
        },
      );
      if (invokeError) throw invokeError;
      await load();
      onChanged?.();
    } catch (toggleError) {
      setError(
        await functionErrorMessage(
          toggleError,
          "Die Bestellung konnte nicht aktualisiert werden.",
        ),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="inventory-booking-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <div
        aria-labelledby="inventory-supplier-orders-title"
        aria-modal="true"
        className="inventory-booking inventory-supplier-orders"
        role="dialog"
      >
        <header className="inventory-booking__header">
          <div>
            <p className="eyebrow">BESTELLUNGEN BEIM LIEFERANTEN</p>
            <h2 id="inventory-supplier-orders-title">{item.name}</h2>
            {item.articleNumber ? <p>{item.articleNumber}</p> : null}
            {supplierUrl ? (
              <p>
                <a href={supplierUrl} rel="noopener noreferrer" target="_blank">
                  Beim Lieferanten ansehen
                </a>
              </p>
            ) : null}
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

        {error ? (
          <p className="ticket-detail-message error" role="alert">
            {error}
          </p>
        ) : null}

        {orders === null && !error ? (
          <p className="inventory__muted">Bestellungen werden geladen …</p>
        ) : null}
        {orders && orders.length === 0 ? (
          <p className="inventory__muted">
            Für diesen Artikel ist noch keine Bestellung erfasst.
          </p>
        ) : null}
        {orders && orders.length > 0 ? (
          <h3 className="inventory-supplier-orders__heading">
            Bisherige Bestellungen ({orders.length})
          </h3>
        ) : null}
        {orders && orders.length > 0 ? (
          <ul className="inventory-supplier-orders__list">
            {orders.map((order) => (
              <li
                className={order.receivedAt ? "is-received" : undefined}
                key={`${order.source}-${order.id}`}
              >
                <span className="inventory-supplier-orders__quantity">
                  {amount(order.quantity, item.unit)}
                </span>
                <div>
                  <strong>{order.supplier ?? "Ohne Lieferant"}</strong>
                  <span>
                    Bestellt am {formatDate(order.orderedOn)} von{" "}
                    {order.orderedByName ?? "unbekannt"}
                  </span>
                  {order.receivedAt ? (
                    <span className="inventory-supplier-orders__received">
                      Geliefert am {formatDate(order.receivedAt.slice(0, 10))}
                    </span>
                  ) : order.expectedOn ? (
                    <span className="inventory-supplier-orders__expected">
                      Liefertermin {formatDate(order.expectedOn)}
                    </span>
                  ) : null}
                  {order.reference || order.note || order.source === "shop" ? (
                    <small>
                      {[
                        order.reference
                          ? `Bestellnr. ${order.reference}`
                          : null,
                        order.source === "shop" ? "aus Shop-Bedarf" : null,
                        order.note,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </small>
                  ) : null}
                </div>
                {canManage && order.source === "manual" ? (
                  <button
                    className="secondary-button"
                    disabled={saving}
                    onClick={() => void toggleReceived(order)}
                    title={
                      order.receivedAt
                        ? "Wieder als offen führen"
                        : "Ware ist eingetroffen"
                    }
                    type="button"
                  >
                    {order.receivedAt ? "Wieder offen" : "Geliefert"}
                  </button>
                ) : null}
                {canManage && order.deletable ? (
                  <button
                    aria-label="Bestellung löschen"
                    className="icon-button"
                    disabled={saving}
                    onClick={() => void remove(order)}
                    title="Löschen"
                    type="button"
                  >
                    <Trash2 aria-hidden="true" size={15} />
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}

        {canManage ? (
          <form
            className="inventory-supplier-orders__form"
            onSubmit={(event) => void submit(event)}
          >
            <h3>Bestellung erfassen</h3>
            <div className="inventory-supplier-orders__fields">
              <label>
                Menge ({item.unit}) *
                <input
                  inputMode="decimal"
                  onChange={(event) => setQuantity(event.target.value)}
                  required
                  value={quantity}
                />
              </label>
              <label>
                Bestellt am *
                <input
                  onChange={(event) => setOrderedOn(event.target.value)}
                  required
                  type="date"
                  value={orderedOn}
                />
              </label>
              <label>
                Lieferant
                <input
                  autoComplete="off"
                  maxLength={160}
                  onChange={(event) => setSupplier(event.target.value)}
                  value={supplier}
                />
              </label>
              <label>
                Liefertermin (optional)
                <input
                  min={orderedOn || undefined}
                  onChange={(event) => setExpectedOn(event.target.value)}
                  type="date"
                  value={expectedOn}
                />
              </label>
              <label className="inventory-supplier-orders__wide">
                Notiz
                <input
                  autoComplete="off"
                  maxLength={1000}
                  onChange={(event) => setNote(event.target.value)}
                  value={note}
                />
              </label>
            </div>
            <button disabled={!valid || saving} type="submit">
              {saving ? "Wird gespeichert …" : "Bestellung speichern"}
            </button>
          </form>
        ) : null}
      </div>
    </div>
  );
}
