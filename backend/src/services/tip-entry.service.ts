import prisma from '../database/client';
import { calculateTips, computeCashTips, TipCalculationError } from './tip-calculation.service';
import { TipPreviewInput, CreateTipEntryInput, EditTipEntryInput, TipEntryQuery, DeleteTipEntryInput } from '../validation/tip.schema';
import { StintInput, StintResult, SupportStaffConfig, parseRoleLabels } from '../types/tip-calculation.types';
import { auditService } from './audit.service';
import { sendTipEmail } from './email.service';
import { pickAsOf } from './effective-date';
import { roleBreakdown } from './role-breakdown';
import { supportConfigService } from './support-config.service';
import { samePool } from '../utils/pool-name';

async function buildCalcInput(tenantId: string, input: TipPreviewInput) {
  const cashTips = computeCashTips(input.cashInRegister, input.cashSales, input.cashTips);
  const totalTipPool = Number((cashTips + input.posTips).toFixed(2));

  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { supportSplitMode: true } });
  const supportSplitMode = ((tenant as any)?.supportSplitMode ?? 'POOLED') as 'POOLED' | 'PER_PERSON';

  const employeeIds = [...new Set(input.employees.map((e) => e.employeeId))];
  const dbEmployees = await prisma.employee.findMany({ where: { id: { in: employeeIds }, tenantId } });
  const empById = new Map(dbEmployees.map((e) => [e.id, e]));

  const roleRates = await prisma.employeeRoleRate.findMany({ where: { employeeId: { in: employeeIds } } });
  const rateByKey = new Map(roleRates.map((r) => [`${r.employeeId}:${r.role}`, r.hourlyRate]));
  const rateHistory = await prisma.employeeRateHistory.findMany({ where: { employeeId: { in: employeeIds } } });

  const stints: StintInput[] = input.employees.map((entry) => {
    const dbEmp = empById.get(entry.employeeId);
    if (!dbEmp) throw new TipCalculationError(`Employee ${entry.employeeId} not found`, 'EMPLOYEE_NOT_FOUND');

    // Rate in force on the entry date; fall back to the current per-role rate, then (primary role only) the legacy single rate.
    // Rates only apply to roles the employee currently has: after a reactivation the old roles are removed, and their
    // history must not resurrect a stale rate.
    const roleKey = `${entry.employeeId}:${entry.role}`;
    const roleHistory = rateHistory.filter((h) => h.employeeId === entry.employeeId && h.role === entry.role);
    let rate = rateByKey.has(roleKey)
      ? pickAsOf(roleHistory, input.entryDate, (h) => h.effectiveDate)?.hourlyRate ?? rateByKey.get(roleKey)
      : undefined;
    if (rate === undefined && entry.role === dbEmp.role) rate = dbEmp.hourlyRate;
    if (rate === undefined) {
      throw new TipCalculationError(`${dbEmp.name} has no base rate set for role ${entry.role}`, 'MISSING_ROLE_RATE');
    }

    return { employeeId: dbEmp.id, name: dbEmp.name, role: entry.role, hours: entry.hoursWorked, hourlyRate: rate };
  });

  const supportStaffConfig: SupportStaffConfig[] = (await supportConfigService.getAsOf(tenantId, input.entryDate))
    .map((c) => ({ role: c.role as SupportStaffConfig['role'], percentage: c.percentage }));

  return { totalTipPool, stints, supportStaffConfig, supportSplitMode, shiftHours: input.shiftHours, cashTips, posTips: input.posTips };
}

async function saveCalculations(tx: any, entryId: string, stints: StintResult[]) {
  for (const s of stints) {
    await tx.tipCalculation.create({
      data: {
        tipEntryId: entryId,
        employeeId: s.employeeId,
        roleOnDay: s.role,
        totalHours: s.hours,
        hourlyPay: s.wage,
        baseTips: s.baseTips,
        supportTipsGiven: s.supportTipsGiven,
        supportTipsReceived: s.supportTipsReceived,
        finalTips: s.finalTips,
        totalPay: s.totalPay,
        effectiveHourlyRate: s.hours > 0 ? Number((s.totalPay / s.hours).toFixed(2)) : 0,
        snapshotHourlyRate: s.hourlyRate,
        snapshotSupportPct: s.supportPct,
      },
    });
  }
}

const cashColumns = (input: { cashInRegister: number; cashSales: number; cashTips: number; posTips: number; shiftHours?: number }) => ({
  cashInRegister: input.cashInRegister,
  cashSales: input.cashSales,
  cashTips: input.cashTips,
  posTips: input.posTips,
  shiftHours: input.shiftHours ?? null,
});

async function assertPoolFree(tenantId: string, entryDate: string, poolName: string, exceptId?: string) {
  const active = await prisma.tipEntry.findMany({ where: { tenantId, entryDate, isDeleted: false }, select: { id: true, poolName: true } });
  if (!active.some((e) => e.id !== exceptId && samePool(e.poolName, poolName))) return;
  throw new TipCalculationError(
    poolName
      ? `"${poolName}" already exists for ${entryDate}. Use a different name.`
      : `An entry already exists for ${entryDate}. Enter an event name to add a separate tip pool.`,
    'DUPLICATE_ENTRY',
  );
}

export const tipEntryService = {
  async preview(tenantId: string, input: TipPreviewInput) {
    const { totalTipPool, stints, supportStaffConfig, supportSplitMode, shiftHours, cashTips, posTips } = await buildCalcInput(tenantId, input);
    const calc = calculateTips({ totalTipPool, stints, supportStaffConfig, supportSplitMode, shiftHours });
    return { entryDate: input.entryDate, cashTips, posTips, totalTipPool, results: calc.employees };
  },

  async create(tenantId: string, input: CreateTipEntryInput, performedBy?: { userId: string; email: string }) {
    await assertPoolFree(tenantId, input.entryDate, input.poolName);

    const { totalTipPool, stints, supportStaffConfig, supportSplitMode, shiftHours, cashTips } = await buildCalcInput(tenantId, input);
    const calc = calculateTips({ totalTipPool, stints, supportStaffConfig, supportSplitMode, shiftHours });

    const tipEntry = await prisma.$transaction(async (tx) => {
      const entry = await tx.tipEntry.create({
        data: { tenantId, entryDate: input.entryDate, poolName: input.poolName, ...cashColumns(input) },
      });
      await saveCalculations(tx, entry.id, calc.stints);
      return entry;
    });

    await auditService.log({ tenantId, entityType: 'TIP_ENTRY', entityId: tipEntry.id, action: 'CREATE', performedBy, newValues: { entryDate: input.entryDate, poolName: input.poolName, totalTipPool } });
    return { ...tipEntry, cashTips, totalTipPool, results: calc.employees };
  },

  async publish(tenantId: string, id: string, performedBy?: { userId: string; email: string }) {
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    const restaurantName = tenant?.name ?? 'Demo Restaurant';
    const slug = (tenant as any)?.slug ?? null;
    const logoUrl = (tenant as any)?.logoUrl ?? null;
    const roleLabels = parseRoleLabels((tenant as any)?.roleLabels);
    const entry = await prisma.tipEntry.findFirst({
      where: { id, tenantId, isDeleted: false },
      include: { tipCalculations: { include: { employee: { select: { name: true, email: true } } } } },
    });
    if (!entry) return null;
    if ((entry as any).publishedAt) throw new TipCalculationError('Entry is already published', 'ALREADY_PUBLISHED');

    await prisma.tipEntry.update({ where: { id }, data: { publishedAt: new Date() } as any });

    // Aggregate per employee (an employee may have multiple role stints) → one email each.
    const byEmployee = new Map<string, { name: string; email: string; roles: string[]; hours: number; finalTips: number; totalPay: number; stints: typeof entry.tipCalculations }>();
    for (const c of entry.tipCalculations) {
      const e = byEmployee.get(c.employeeId) ?? { name: c.employee.name, email: c.employee.email, roles: [], hours: 0, finalTips: 0, totalPay: 0, stints: [] };
      if (!e.roles.includes(c.roleOnDay)) e.roles.push(c.roleOnDay);
      e.hours += c.totalHours;
      e.finalTips += c.finalTips;
      e.totalPay += c.totalPay;
      e.stints.push(c);
      byEmployee.set(c.employeeId, e);
    }
    const recipients = [...byEmployee.values()];

    const emailResults = await Promise.allSettled(
      recipients.map((r) =>
        sendTipEmail({
          employeeName: r.name,
          employeeEmail: r.email,
          restaurantName,
          slug,
          logoUrl,
          entryDate: entry.entryDate,
          poolName: entry.poolName,
          roles: r.roles,
          roleBreakdown: roleBreakdown(r.stints, roleLabels),
          roleLabels,
          hours: Number(r.hours.toFixed(2)),
          finalTips: Number(r.finalTips.toFixed(2)),
          totalPay: Number(r.totalPay.toFixed(2)),
          effectiveHourlyRate: r.hours > 0 ? Number((r.totalPay / r.hours).toFixed(2)) : 0,
        }),
      ),
    );

    const failed = emailResults.filter((r) => r.status === 'rejected');
    const emailDetails = recipients.map((r, i) => ({
      employeeName: r.name,
      employeeEmail: r.email,
      status: emailResults[i].status === 'fulfilled' ? 'sent' : 'failed',
      error: emailResults[i].status === 'rejected' ? (emailResults[i] as PromiseRejectedResult).reason?.message : null,
    }));

    await auditService.log({
      tenantId, entityType: 'TIP_ENTRY', entityId: id, action: 'PUBLISH',
      performedBy,
      newValues: { entryDate: entry.entryDate, poolName: entry.poolName, emailsSent: emailResults.length - failed.length, emailsFailed: failed.length, emails: emailDetails },
    });
    return { emailsSent: emailResults.length - failed.length, emailsFailed: failed.length };
  },

  async edit(tenantId: string, id: string, input: EditTipEntryInput, performedBy?: { userId: string; email: string }) {
    const existing = await prisma.tipEntry.findFirst({ where: { id, tenantId, isDeleted: false } });
    if (!existing) return null;
    if ((existing as any).publishedAt) throw new TipCalculationError('Cannot edit a published entry', 'ALREADY_PUBLISHED');

    const merged: CreateTipEntryInput = {
      entryDate: existing.entryDate,
      poolName: input.poolName ?? existing.poolName,
      cashInRegister: input.cashInRegister ?? existing.cashInRegister,
      cashSales: input.cashSales ?? existing.cashSales,
      cashTips: input.cashTips ?? existing.cashTips,
      posTips: input.posTips ?? existing.posTips,
      shiftHours: input.shiftHours ?? (existing as any).shiftHours ?? undefined,
      employees: input.employees,
    };
    await assertPoolFree(tenantId, existing.entryDate, merged.poolName, existing.id);

    const { totalTipPool, stints, supportStaffConfig, supportSplitMode, shiftHours, cashTips } = await buildCalcInput(tenantId, merged);
    const calc = calculateTips({ totalTipPool, stints, supportStaffConfig, supportSplitMode, shiftHours });

    // Delete first: the unique index on active pools would reject the new row while the old one is active.
    const newEntry = await prisma.$transaction(async (tx) => {
      // The filter also stops an edit overwriting a change someone else made since this draft was read.
      const { count } = await tx.tipEntry.updateMany({
        where: { id: existing.id, isDeleted: false, publishedAt: null },
        data: { isDeleted: true, deletedAt: new Date() },
      });
      if (!count) throw new TipCalculationError('This entry was just changed by someone else. Reload it and try again.', 'ENTRY_CHANGED');
      const entry = await tx.tipEntry.create({
        data: { tenantId, entryDate: existing.entryDate, poolName: merged.poolName, ...cashColumns(merged) },
      });
      await saveCalculations(tx, entry.id, calc.stints);
      await tx.tipEntry.updateMany({ where: { id: existing.id }, data: { replacedById: entry.id } });
      return entry;
    });

    await auditService.log({
      tenantId, entityType: 'TIP_ENTRY', entityId: newEntry.id, action: 'UPDATE',
      performedBy,
      oldValues: { id: existing.id, entryDate: existing.entryDate, poolName: existing.poolName },
      newValues: { id: newEntry.id, replacedOldId: existing.id, poolName: merged.poolName },
    });
    return { ...newEntry, cashTips, totalTipPool, results: calc.employees };
  },

  async findAll(tenantId: string, query?: TipEntryQuery) {
    const page = query?.page ?? 1;
    const limit = query?.limit ?? 50;
    const skip = (page - 1) * limit;

    const where: any = { tenantId, isDeleted: false };
    if (query?.start_date || query?.end_date) {
      where.entryDate = {};
      if (query.start_date) where.entryDate.gte = query.start_date;
      if (query.end_date) where.entryDate.lte = query.end_date;
    }

    const [data, total] = await Promise.all([
      prisma.tipEntry.findMany({ where, orderBy: [{ entryDate: 'desc' }, { poolName: 'asc' }], skip, take: limit }),
      prisma.tipEntry.count({ where }),
    ]);

    return { data, pagination: { page, limit, total } };
  },

  // For the entry form's same-date warning, open to shift leads and baristas, so it must never carry pay data.
  async poolsForDate(tenantId: string, date: string) {
    const entries = await prisma.tipEntry.findMany({
      where: { tenantId, entryDate: date, isDeleted: false },
      orderBy: { poolName: 'asc' },
      include: { tipCalculations: { select: { employee: { select: { name: true } } } } },
    });
    return entries.map((e) => ({
      id: e.id,
      poolName: e.poolName,
      published: !!e.publishedAt,
      totalTipPool: Number((computeCashTips(e.cashInRegister, e.cashSales, e.cashTips) + e.posTips).toFixed(2)),
      employees: [...new Set(e.tipCalculations.map((c) => c.employee.name))].sort(),
    }));
  },

  findById(tenantId: string, id: string) {
    return prisma.tipEntry.findFirst({
      where: { id, tenantId, isDeleted: false },
      include: {
        tipCalculations: {
          include: { employee: { select: { id: true, name: true, email: true, role: true } } },
        },
      },
    });
  },

  // A published entry has been emailed to staff and counted in payroll, so deleting it needs a reason
  // that admins can review (PRD 3.11). Drafts delete freely.
  async softDelete(tenantId: string, id: string, performedBy?: { userId: string; email: string }, why: DeleteTipEntryInput = {}) {
    const entry = await prisma.tipEntry.findFirst({ where: { id, tenantId, isDeleted: false }, select: { publishedAt: true, poolName: true } });
    if (!entry) return false;
    if (entry.publishedAt && !(why.reason && why.note)) {
      throw new TipCalculationError('A reason and note are required to delete a published entry', 'REASON_REQUIRED');
    }
    const result = await prisma.tipEntry.updateMany({
      where: { id, tenantId, isDeleted: false },
      data: {
        isDeleted: true, deletedAt: new Date(),
        deletedByUserId: performedBy?.userId, deletedByEmail: performedBy?.email, deleteReason: why.reason, deleteNote: why.note,
      },
    });
    if (result.count > 0) {
      await auditService.log({ tenantId, entityType: 'TIP_ENTRY', entityId: id, action: 'DELETE', performedBy, newValues: { ...why, poolName: entry.poolName } });
    }
    return result.count > 0;
  },

  // Deleted published entries whose deletion falls in [start, end] on the venue's calendar, plus per-user counts
  // so an admin can spot who keeps needing corrections. Drafts and edit-replaced drafts are never published, so excluded.
  async deletedReport(tenantId: string, start: string, end: string) {
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { timezone: true } });
    const venueDay = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: tenant?.timezone ?? 'America/Los_Angeles' });
    const DAY = 86_400_000;
    // A day of slack on each side covers any UTC offset; the exact venue-day cut is made below.
    const rows = await prisma.tipEntry.findMany({
      where: {
        tenantId, isDeleted: true, publishedAt: { not: null },
        deletedAt: { gte: new Date(Date.parse(start) - DAY), lt: new Date(Date.parse(end) + 2 * DAY) },
      },
      orderBy: { deletedAt: 'desc' },
    });
    const entries = rows.filter((r) => { const d = venueDay(r.deletedAt!); return d >= start && d <= end; }).map((r) => ({
      id: r.id, entryDate: r.entryDate, poolName: r.poolName, publishedAt: r.publishedAt, deletedAt: r.deletedAt,
      deletedByEmail: r.deletedByEmail, deleteReason: r.deleteReason, deleteNote: r.deleteNote,
      totalTipPool: Number((computeCashTips(r.cashInRegister, r.cashSales, r.cashTips) + r.posTips).toFixed(2)),
    }));

    const byEmail = new Map<string, { email: string; count: number; reasons: Record<string, number> }>();
    for (const e of entries) {
      const email = e.deletedByEmail ?? 'unknown';
      const u = byEmail.get(email) ?? { email, count: 0, reasons: {} };
      u.count++;
      if (e.deleteReason) u.reasons[e.deleteReason] = (u.reasons[e.deleteReason] ?? 0) + 1;
      byEmail.set(email, u);
    }
    return { entries, byUser: [...byEmail.values()].sort((a, b) => b.count - a.count) };
  },
};
