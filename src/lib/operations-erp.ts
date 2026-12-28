/**
 * محرك عمليات ERP الإضافية (دوال نقية قابلة للاختبار بدون DOM أو React):
 * - مراكز التكلفة وتحليل الربحية والموازنة
 * - الأصول الثابتة والإهلاك بالقسط الثابت والاستبعاد
 * - الموظفون ومسيّرات الرواتب الشهرية
 */
import type { CostCenter, Employee, FixedAsset, JEntry, JLine, PayrollLine } from "./demo-data";
import { accMap, lineBase, posted, type Range } from "./accounting";
import { round2 } from "./format";

/* ------------------------- مراكز التكلفة ------------------------- */

export interface CostCenterReportRow {
  id: string;
  code: string;
  name: string;
  budget: number;
  revenue: number;
  expenses: number;
  netProfit: number;
  variance: number; // budget - expenses (موجب = ضمن الموازنة)
  usagePct: number; // expenses / budget * 100
  active: boolean;
}

export interface CostCenterReport {
  rows: CostCenterReportRow[];
  unallocatedRevenue: number;
  unallocatedExpenses: number;
  totalRevenue: number;
  totalExpenses: number;
  totalNetProfit: number;
  totalBudget: number;
}

export function buildCostCenterReport(
  entries: JEntry[],
  costCenters: CostCenter[],
  range?: Range,
): CostCenterReport {
  const byId = new Map<string, { rev: number; exp: number }>();
  for (const cc of costCenters) byId.set(cc.id, { rev: 0, exp: 0 });
  let unallocatedRevenue = 0;
  let unallocatedExpenses = 0;

  for (const e of posted(entries)) {
    if (range && (e.date < range.from || e.date > range.to)) continue;
    for (const l of e.lines) {
      const acc = accMap.get(l.acc);
      if (!acc || (acc.type !== "revenue" && acc.type !== "expense")) continue;
      const b = lineBase(e, l);
      const revDelta = acc.type === "revenue" ? b.cr - b.dr : 0;
      const expDelta = acc.type === "expense" ? b.dr - b.cr : 0;
      if (l.costCenter && byId.has(l.costCenter)) {
        const cur = byId.get(l.costCenter)!;
        cur.rev = round2(cur.rev + revDelta);
        cur.exp = round2(cur.exp + expDelta);
      } else {
        unallocatedRevenue = round2(unallocatedRevenue + revDelta);
        unallocatedExpenses = round2(unallocatedExpenses + expDelta);
      }
    }
  }

  const rows: CostCenterReportRow[] = costCenters.map((cc) => {
    const agg = byId.get(cc.id) ?? { rev: 0, exp: 0 };
    const budget = round2(cc.budget ?? 0);
    return {
      id: cc.id,
      code: cc.code,
      name: cc.name,
      budget,
      revenue: agg.rev,
      expenses: agg.exp,
      netProfit: round2(agg.rev - agg.exp),
      variance: round2(budget - agg.exp),
      usagePct: budget > 0 ? round2((agg.exp / budget) * 100) : 0,
      active: cc.active,
    };
  });

  const totalRevenue = round2(rows.reduce((s, r) => s + r.revenue, 0) + unallocatedRevenue);
  const totalExpenses = round2(rows.reduce((s, r) => s + r.expenses, 0) + unallocatedExpenses);
  const totalBudget = round2(rows.reduce((s, r) => s + r.budget, 0));

  return {
    rows,
    unallocatedRevenue,
    unallocatedExpenses,
    totalRevenue,
    totalExpenses,
    totalNetProfit: round2(totalRevenue - totalExpenses),
    totalBudget,
  };
}

/* ------------------------- الأصول الثابتة والإهلاك ------------------------- */

export function assetAccumulatedDepreciation(asset: FixedAsset, entries: JEntry[]): number {
  const activeIds = new Set(posted(entries).filter((e) => !e.reversedBy).map((e) => e.id));
  const historySum = (asset.depreciationHistory ?? []).reduce(
    (s, h) => (activeIds.has(h.entryId) ? s + h.amount : s),
    0,
  );
  return round2(Math.min(Math.max(0, asset.cost - asset.salvageValue), asset.accumulatedOpening + historySum));
}

export function assetNetBookValue(asset: FixedAsset, entries: JEntry[]): number {
  if (asset.status === "disposed") return 0;
  return round2(Math.max(0, asset.cost - assetAccumulatedDepreciation(asset, entries)));
}

export function hasActiveDepreciationForPeriod(asset: FixedAsset, entries: JEntry[], period: string): boolean {
  const activeIds = new Set(posted(entries).filter((e) => !e.reversedBy).map((e) => e.id));
  return (asset.depreciationHistory ?? []).some((h) => h.period === period && activeIds.has(h.entryId));
}

export function calculateMonthlyDepreciation(asset: FixedAsset, entries: JEntry[], period: string): number {
  if (!/^\d{4}-\d{2}$/.test(period) || asset.status !== "active") return 0;
  if (hasActiveDepreciationForPeriod(asset, entries, period)) return 0;
  if (asset.method === "straightLine") {
    const activeIds = new Set(posted(entries).filter((entry) => !entry.reversedBy).map((entry) => entry.id));
    const priorPosted = (asset.depreciationHistory ?? [])
      .filter((item) => item.period < period && activeIds.has(item.entryId))
      .reduce((sum, item) => sum + item.amount, 0);
    const remaining = round2(Math.max(0, asset.cost - asset.salvageValue - asset.accumulatedOpening - priorPosted));
    const monthly = round2(Math.max(0, asset.cost - asset.salvageValue) / asset.usefulLifeMonths);
    return round2(Math.min(monthly, remaining));
  }
  return buildAssetDepreciationSchedule(asset, entries, asset.usefulLifeMonths)
    .find((row) => row.period === period)?.amount ?? 0;
}

export interface DepreciationPlanItem {
  assetId: string;
  code: string;
  name: string;
  amount: number;
  costCenter?: string;
}

export interface DepreciationPlan {
  period: string;
  items: DepreciationPlanItem[];
  total: number;
  lines: JLine[];
}

export function buildDepreciationPlan(assets: FixedAsset[], entries: JEntry[], period: string): DepreciationPlan {
  const items: DepreciationPlanItem[] = [];
  const byCostCenter = new Map<string, number>();
  let total = 0;

  for (const asset of assets) {
    const amount = calculateMonthlyDepreciation(asset, entries, period);
    if (amount <= 0) continue;
    items.push({ assetId: asset.id, code: asset.code, name: asset.name, amount, costCenter: asset.costCenter });
    total = round2(total + amount);
    const key = asset.costCenter ?? "";
    byCostCenter.set(key, round2((byCostCenter.get(key) ?? 0) + amount));
  }

  const lines: JLine[] = [];
  if (total > 0) {
    for (const [cc, amt] of byCostCenter.entries()) {
      if (amt <= 0) continue;
      lines.push({
        acc: "5206",
        dr: amt,
        cr: 0,
        ...(cc ? { costCenter: cc } : {}),
        memo: `مصروف إهلاك فترة ${period}`,
      });
    }
    lines.push({
      acc: "1209",
      dr: 0,
      cr: total,
      memo: `مجمع إهلاك الأصول الثابتة فترة ${period}`,
    });
  }

  return { period, items, total, lines };
}

export interface DisposalPlan {
  cost: number;
  accumulated: number;
  nbv: number;
  proceeds: number;
  gainLoss: number; // موجب = ربح استبعاد، سالب = خسارة استبعاد
  lines: JLine[];
}

export function buildDisposalPlan(
  asset: FixedAsset,
  entries: JEntry[],
  proceeds: number,
  cashAccount?: string,
): DisposalPlan {
  const cost = round2(asset.cost);
  const accumulated = assetAccumulatedDepreciation(asset, entries);
  const nbv = round2(Math.max(0, cost - accumulated));
  const cleanProceeds = round2(Math.max(0, proceeds));
  const gainLoss = round2(cleanProceeds - nbv);

  const lines: JLine[] = [];
  if (cleanProceeds > 0 && cashAccount) {
    lines.push({ acc: cashAccount, dr: cleanProceeds, cr: 0, memo: `متحصلات بيع أصل ${asset.code}` });
  }
  if (accumulated > 0) {
    lines.push({ acc: "1209", dr: accumulated, cr: 0, memo: `إقفال مجمع إهلاك ${asset.code}` });
  }
  if (gainLoss < -0.005) {
    lines.push({
      acc: "5210",
      dr: round2(-gainLoss),
      cr: 0,
      ...(asset.costCenter ? { costCenter: asset.costCenter } : {}),
      memo: `خسارة استبعاد أصل ${asset.code}`,
    });
  }
  lines.push({ acc: asset.assetAccount, dr: 0, cr: cost, memo: `استبعاد تكلفة أصل ${asset.code}` });
  if (gainLoss > 0.005) {
    lines.push({
      acc: "4202",
      dr: 0,
      cr: round2(gainLoss),
      ...(asset.costCenter ? { costCenter: asset.costCenter } : {}),
      memo: `ربح استبعاد أصل ${asset.code}`,
    });
  }

  return { cost, accumulated, nbv, proceeds: cleanProceeds, gainLoss, lines };
}

/* ------------------------- الموظفون والرواتب ------------------------- */

export function computePayrollLine(employee: Employee): PayrollLine {
  const baseSalary = round2(employee.baseSalary);
  const allowances = round2(employee.allowances);
  const gross = round2(baseSalary + allowances);
  const deductions = round2(employee.deductions);
  const net = round2(gross - deductions);
  return {
    employeeId: employee.id,
    code: employee.code,
    name: employee.name,
    baseSalary,
    allowances,
    gross,
    deductions,
    net,
    ...(employee.costCenter ? { costCenter: employee.costCenter } : {}),
  };
}

export function validatePayrollLines(lines: PayrollLine[]): string[] {
  const errs: string[] = [];
  if (!lines.length) {
    errs.push("لا يوجد موظفون نشطون لإنشاء مسيّر الرواتب.");
    return errs;
  }
  const employeeIds = new Set<string>();
  for (const line of lines) {
    if (employeeIds.has(line.employeeId)) errs.push(`الموظف «${line.name}» مكرر في مسير الرواتب.`);
    employeeIds.add(line.employeeId);
    const expectedGross = round2(line.baseSalary + line.allowances + (line.overtime ?? 0) + (line.bonus ?? 0));
    const expectedNet = round2(expectedGross - line.deductions);
    if (![line.baseSalary, line.allowances, line.deductions, line.gross, line.net].every(Number.isFinite) ||
        line.baseSalary < 0 || line.allowances < 0 || line.deductions < 0 ||
        Math.abs(line.gross - expectedGross) >= 0.01 || Math.abs(line.net - expectedNet) >= 0.01 || line.net < 0) {
      errs.push(`صافي راتب الموظف «${line.name}» أو تفاصيله الحسابية غير متطابقة أو غير صالحة.`);
    }
  }
  const totalNet = round2(lines.reduce((s, l) => s + l.net, 0));
  if (totalNet <= 0) {
    errs.push("إجمالي صافي مسيّر الرواتب يجب أن يكون أكبر من صفر.");
  }
  return errs;
}

export function buildPayrollAccrualLines(lines: PayrollLine[], period: string): JLine[] {
  const byCc = new Map<string, number>();
  let totalNet = 0;
  for (const line of lines) {
    if (line.net <= 0) continue;
    totalNet = round2(totalNet + line.net);
    const key = line.costCenter ?? "";
    byCc.set(key, round2((byCc.get(key) ?? 0) + line.net));
  }
  const out: JLine[] = [];
  for (const [cc, amt] of byCc.entries()) {
    out.push({
      acc: "5201",
      dr: amt,
      cr: 0,
      ...(cc ? { costCenter: cc } : {}),
      memo: `استحقاق رواتب شهر ${period}`,
    });
  }
  out.push({
    acc: "2102",
    dr: 0,
    cr: totalNet,
    memo: `رواتب مستحقة الدفع – شهر ${period}`,
  });
  return out;
}

export function buildPayrollPaymentLines(totalNet: number, cashAccount: string, period: string): JLine[] {
  const amount = round2(totalNet);
  return [
    { acc: "2102", dr: amount, cr: 0, memo: `سداد رواتب شهر ${period}` },
    { acc: cashAccount, dr: 0, cr: amount, memo: `صرف رواتب شهر ${period}` },
  ];
}


export interface AssetDepreciationScheduleRow {
  period: string;
  amount: number;
  nbv: number;
}

/** Builds the monthly depreciation plan, switching declining-balance assets to remaining-life straight line when higher. */
export function buildAssetDepreciationSchedule(
  asset: FixedAsset,
  entries: JEntry[],
  months = asset.usefulLifeMonths,
): AssetDepreciationScheduleRow[] {
  if (asset.status !== "active" || asset.usefulLifeMonths <= 0 || months <= 0) return [];
  const activeIds = new Set(posted(entries).filter((entry) => !entry.reversedBy).map((entry) => entry.id));
  const history = new Map((asset.depreciationHistory ?? [])
    .filter((item) => activeIds.has(item.entryId))
    .map((item) => [item.period, item.amount]));
  const start = asset.purchaseDate.slice(0, 7);
  const [startYear, startMonth] = start.split("-").map(Number);
  const result: AssetDepreciationScheduleRow[] = [];
  let accumulated = round2(asset.accumulatedOpening);
  const depreciable = round2(Math.max(0, asset.cost - asset.salvageValue));
  const limit = Math.min(months, asset.usefulLifeMonths);

  for (let index = 0; index < limit; index++) {
    const date = new Date(Date.UTC(startYear, startMonth - 1 + index, 1));
    const period = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    const remainingLife = asset.usefulLifeMonths - index;
    const remainingValue = round2(Math.max(0, depreciable - accumulated));
    if (remainingValue <= 0.005) break;

    const postedAmount = history.get(period);
    if (postedAmount !== undefined) {
      accumulated = round2(accumulated + postedAmount);
      continue;
    }

    const straightLine = remainingLife > 0 ? remainingValue / remainingLife : remainingValue;
    const declining = asset.method === "decliningBalance" && remainingLife > 0
      ? Math.max(0, asset.cost - accumulated) * (2 / asset.usefulLifeMonths)
      : straightLine;
    const amount = round2(Math.min(remainingValue, Math.max(straightLine, declining)));
    accumulated = round2(accumulated + amount);
    result.push({ period, amount, nbv: round2(Math.max(asset.salvageValue, asset.cost - accumulated)) });
  }
  return result;
}

export interface CostCenterRollupRow extends CostCenterReportRow {
  rolledRevenue: number;
  rolledExpenses: number;
  rolledNetProfit: number;
  childrenCount: number;
}

export function buildCostCenterRollup(
  centers: CostCenter[],
  rows: CostCenterReportRow[],
): CostCenterRollupRow[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const children = new Map<string, CostCenter[]>();
  for (const center of centers) {
    if (!center.parent) continue;
    const list = children.get(center.parent) ?? [];
    list.push(center);
    children.set(center.parent, list);
  }
  const collect = (id: string, visited: Set<string>): { revenue: number; expenses: number; count: number } => {
    if (visited.has(id)) return { revenue: 0, expenses: 0, count: 0 };
    const nextVisited = new Set(visited).add(id);
    const own = byId.get(id);
    let revenue = own?.revenue ?? 0;
    let expenses = own?.expenses ?? 0;
    let count = 0;
    for (const child of children.get(id) ?? []) {
      const nested = collect(child.id, nextVisited);
      revenue = round2(revenue + nested.revenue);
      expenses = round2(expenses + nested.expenses);
      count += 1 + nested.count;
    }
    return { revenue, expenses, count };
  };
  return rows.map((row) => {
    const total = collect(row.id, new Set());
    return {
      ...row,
      rolledRevenue: total.revenue,
      rolledExpenses: total.expenses,
      rolledNetProfit: round2(total.revenue - total.expenses),
      childrenCount: total.count,
    };
  });
}