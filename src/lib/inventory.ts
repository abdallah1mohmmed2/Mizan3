import type { Item, JEntry, Warehouse } from "@/lib/demo-data";
import type { EntryInput } from "@/lib/accounting";
import { round2, type CurCode } from "@/lib/format";

export function buildStockOpeningEntry(input: {
  code: string; name: string; unit: string; quantity: number; unitCost: number; warehouseId: string; date: string; currency?: CurCode;
}): EntryInput {
  const value = round2(input.quantity * input.unitCost);
  return {
    date: input.date,
    desc: `رصيد افتتاحي للمخزون – ${input.name.trim()}`,
    type: "opening", cur: input.currency ?? "YER", rate: 1, auto: true,
    openingKey: `stock-opening:${input.code.trim().toUpperCase()}`,
    lines: [
      { acc: "1131", dr: value, cr: 0 },
      { acc: "3101", dr: 0, cr: value },
    ],
    document: {
      kind: "stockIn", partyId: "", partyName: "رصيد مخزون افتتاحي",
      paidAmount: 0, dueAmount: 0, warehouseId: input.warehouseId,
      lines: [{ itemCode: input.code.trim().toUpperCase(), itemName: input.name.trim(), unit: input.unit.trim(), quantity: input.quantity, unitPrice: input.unitCost, lineTotal: value, costTotal: value }],
    },
  };
}

export function itemWarehouseBalance(
  entries: JEntry[], items: Item[], warehouses: Warehouse[], itemCode: string, warehouseId: string,
): number {
  const item = items.find((candidate) => candidate.code === itemCode);
  if (!item) return 0;
  const openingWarehouse = warehouses[0]?.id;
  let balance = warehouseId === openingWarehouse ? item.stock : 0;
  for (const entry of entries) {
    if (entry.status !== "posted" || entry.reversedBy || !entry.document) continue;
    const kind = entry.document.kind;
    const direction = kind === "purchase" || kind === "salesReturn" || kind === "stockIn" ? 1
      : kind === "sale" || kind === "purchaseReturn" || kind === "stockOut" ? -1 : 0;
    if (kind === "transfer") {
      for (const line of entry.document.lines) if (line.itemCode === itemCode) {
        if (entry.document.fromWarehouseId === warehouseId) balance -= line.quantity;
        if (entry.document.toWarehouseId === warehouseId) balance += line.quantity;
      }
      continue;
    }
    if (entry.document.warehouseId !== warehouseId || !direction) continue;
    for (const line of entry.document.lines) {
      if (line.itemCode === itemCode) balance += direction * line.quantity;
    }
  }
  return round2(balance);
}

export function itemTotalBalance(entries: JEntry[], items: Item[], warehouses: Warehouse[], itemCode: string): number {
  return round2(warehouses.reduce((sum, warehouse) => sum + itemWarehouseBalance(entries, items, warehouses, itemCode, warehouse.id), 0));
}

export function lowStockItems(entries: JEntry[], items: Item[], warehouses: Warehouse[]) {
  return items.filter((item) => item.active !== false && itemTotalBalance(entries, items, warehouses, item.code) <= item.reorder);
}


export interface StockOpeningRow {
  code: string;
  name: string;
  unit: string;
  quantity: number;
  unitCost: number;
}

export type BatchStockOpeningResult =
  | { ok: true; totalQty: number; totalValue: number; entry: EntryInput }
  | { ok: false; error: string };

export function buildBatchStockOpeningEntry(input: {
  date: string;
  warehouseId: string;
  currency?: CurCode;
  counterAccount?: string;
  rows: StockOpeningRow[];
  description?: string;
}): BatchStockOpeningResult {
  if (!input.rows.length) return { ok: false, error: "أدخل صنفاً واحداً على الأقل." };
  if (!input.date || !input.warehouseId) return { ok: false, error: "التاريخ والمستودع مطلوبان." };
  const seen = new Set<string>();
  let totalQty = 0;
  let totalValue = 0;
  const lines: NonNullable<EntryInput["document"]>["lines"] = [];
  for (const row of input.rows) {
    const code = row.code.trim().toUpperCase();
    if (!code || seen.has(code)) return { ok: false, error: "يوجد صنف فارغ أو مكرر في القائمة." };
    seen.add(code);
    if (!Number.isFinite(row.quantity) || row.quantity <= 0) return { ok: false, error: `كمية الصنف ${code} يجب أن تكون أكبر من صفر.` };
    if (!Number.isFinite(row.unitCost) || row.unitCost <= 0) return { ok: false, error: `تكلفة الصنف ${code} يجب أن تكون أكبر من صفر.` };
    const value = round2(row.quantity * row.unitCost);
    totalQty = round2(totalQty + row.quantity);
    totalValue = round2(totalValue + value);
    lines.push({
      itemCode: code, itemName: row.name.trim(), unit: row.unit.trim(),
      quantity: row.quantity, unitPrice: row.unitCost, lineTotal: value, costTotal: value,
    });
  }
  const counter = input.counterAccount ?? "3101";
  const entry: EntryInput = {
    date: input.date,
    desc: input.description?.trim() || "أرصدة افتتاحية للأصناف",
    type: "opening",
    cur: input.currency ?? "YER",
    rate: 1,
    auto: true,
    openingKey: `stock-opening-batch:${input.warehouseId}:${input.date}:${lines.map((x) => x.itemCode).sort().join(",")}`,
    lines: [{ acc: "1131", dr: totalValue, cr: 0 }, { acc: counter, dr: 0, cr: totalValue }],
    document: {
      kind: "stockIn", partyId: "", partyName: "أرصدة مخزون افتتاحية",
      paidAmount: 0, dueAmount: 0, warehouseId: input.warehouseId, lines,
    },
  };
  return { ok: true, totalQty, totalValue, entry };
}

export function getOpenedStockItemCodes(entries: JEntry[]): Set<string> {
  const codes = new Set<string>();
  for (const entry of entries) {
    if (entry.status !== "posted" || entry.reversedBy || entry.document?.kind !== "stockIn") continue;
    if (entry.type !== "opening" && !entry.openingKey?.startsWith("stock-opening")) continue;
    for (const line of entry.document.lines) codes.add(line.itemCode.trim().toUpperCase());
  }
  return codes;
}

export function buildWarehouseBalanceMap(
  entries: JEntry[], items: Item[], warehouses: Warehouse[], warehouseId: string,
): Map<string, number> {
  return new Map(items.map((item) => [
    item.code,
    itemWarehouseBalance(entries, items, warehouses, item.code, warehouseId),
  ]));
}

export function buildTotalBalanceMap(
  entries: JEntry[], items: Item[], warehouses: Warehouse[],
): Map<string, number> {
  return new Map(items.map((item) => [
    item.code,
    itemTotalBalance(entries, items, warehouses, item.code),
  ]));
}
