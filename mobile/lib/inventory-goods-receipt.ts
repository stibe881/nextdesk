// Wareneingang in der App: Serveraufrufe (inventory: listGoodsReceipt).
import {
  parseGoodsReceipt,
  type MobileGoodsReceiptOrder,
} from "@/lib/inventory-goods-receipt-model";
import { invokeNextDesk } from "@/lib/nextdesk-client";

export {
  formatOrderDate,
  parseGoodsReceipt,
  type MobileGoodsReceiptOrder,
} from "@/lib/inventory-goods-receipt-model";

export async function loadGoodsReceipt(
  tenantId: string,
): Promise<MobileGoodsReceiptOrder[]> {
  const response = await invokeNextDesk<unknown>("inventory", {
    type: "listGoodsReceipt",
    tenantId,
  });
  const orders = parseGoodsReceipt(response);
  if (!orders) throw new Error("Der Wareneingang ist unvollständig.");
  return orders;
}

/** Nach dem Einbuchen: Bestellung als geliefert markieren. */
export async function markGoodsReceiptDelivered(
  tenantId: string,
  orderId: string,
): Promise<void> {
  await invokeNextDesk<unknown>("inventory", {
    type: "markSupplierOrderReceived",
    tenantId,
    orderId,
    received: true,
  });
}
