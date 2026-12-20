import prisma from '../database/client';

// Daily health report (spec: docs/superpowers/specs/2026-12-20-daily-health-report-design.md).
const REPORT_TZ = 'America/Chicago';
const DAY = 86_400_000;
const dayIn = (d: Date, timeZone: string) => d.toLocaleDateString('en-CA', { timeZone });

export const reportDate = (now = new Date()) =>
  new Date(Date.parse(dayIn(now, REPORT_TZ)) - DAY).toISOString().slice(0, 10);

export interface EntrySummary {
  entryDate: string;
  poolName: string;
  status: 'DRAFT' | 'PUBLISHED' | 'DELETED';
  employees: number;
  emailsSent: number | null; // null = no PUBLISH audit row
  emailsFailed: number | null;
  failedRecipients: { name: string; error: string | null }[];
  tipPool: number;
  publishedAt: Date | null;
  deleteReason: string | null;
  deleteNote: string | null;
}

export interface VenueActivity {
  tenantId: string;
  name: string;
  timezone: string;
  entriesForDate: EntrySummary[];
  otherActivity: EntrySummary[];
}

export async function gatherVenueActivity(date: string): Promise<VenueActivity[]> {
  const start = Date.parse(date);
  // A day of slack on each side covers any venue's UTC offset; the exact venue-day cut is made per venue below.
  const window = { gte: new Date(start - DAY), lt: new Date(start + 2 * DAY) };
  const [tenants, entries] = await Promise.all([
    prisma.tenant.findMany({ where: { slug: { not: null } }, orderBy: { name: 'asc' }, select: { id: true, name: true, timezone: true } }),
    prisma.tipEntry.findMany({
      where: { replacedById: null, OR: [{ entryDate: date }, { publishedAt: window }, { deletedAt: window }] },
      include: { tipCalculations: { select: { employeeId: true, finalTips: true } } },
      orderBy: [{ entryDate: 'asc' }, { createdAt: 'asc' }],
    }),
  ]);
  const audits = await prisma.auditLog.findMany({
    where: { entityType: 'TIP_ENTRY', action: 'PUBLISH', entityId: { in: entries.map((e) => e.id) } },
    orderBy: { createdAt: 'asc' },
  });
  const publishLog = new Map(audits.map((a) => [a.entityId, JSON.parse(a.newValues ?? '{}')]));

  const summarize = (e: (typeof entries)[number]): EntrySummary => {
    const log = publishLog.get(e.id);
    return {
      entryDate: e.entryDate,
      poolName: e.poolName,
      status: e.isDeleted ? 'DELETED' : e.publishedAt ? 'PUBLISHED' : 'DRAFT',
      employees: new Set(e.tipCalculations.map((c) => c.employeeId)).size,
      emailsSent: log?.emailsSent ?? null,
      emailsFailed: log?.emailsFailed ?? null,
      failedRecipients: (log?.emails ?? [])
        .filter((m: any) => m.status === 'failed')
        .map((m: any) => ({ name: m.employeeName, error: m.error ?? null })),
      tipPool: Number(e.tipCalculations.reduce((sum, c) => sum + c.finalTips, 0).toFixed(2)),
      publishedAt: e.publishedAt,
      deleteReason: e.deleteReason,
      deleteNote: e.deleteNote,
    };
  };

  return tenants.map((t) => {
    const mine = entries.filter((e) => e.tenantId === t.id);
    const onDay = (d: Date | null) => !!d && dayIn(d, t.timezone) === date;
    return {
      tenantId: t.id,
      name: t.name,
      timezone: t.timezone,
      entriesForDate: mine.filter((e) => e.entryDate === date).map(summarize),
      otherActivity: mine
        .filter((e) => e.entryDate !== date && (onDay(e.publishedAt) || (e.isDeleted && onDay(e.deletedAt))))
        .map(summarize),
    };
  });
}

export const entryLabel = (e: Pick<EntrySummary, 'entryDate' | 'poolName'>) =>
  e.poolName ? `${e.entryDate} – ${e.poolName}` : e.entryDate;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function venueFlags(v: VenueActivity): string[] {
  const flags = v.entriesForDate
    .filter((e) => e.status === 'DRAFT')
    .map((e) => `${v.name}: ${entryLabel(e)} entry saved but not published`);
  for (const e of [...v.entriesForDate, ...v.otherActivity].filter((x) => x.status === 'PUBLISHED')) {
    const label = `${v.name}: ${entryLabel(e)}`;
    if (e.emailsSent === null) {
      flags.push(`${label} published but no email record`);
      continue;
    }
    if (e.emailsSent + (e.emailsFailed ?? 0) !== e.employees || e.emailsFailed) {
      flags.push(`${label}: ${plural(e.employees, 'employee')}, ${plural(e.emailsSent, 'email')} sent, ${e.emailsFailed ?? 0} failed`);
    }
    for (const r of e.failedRecipients) flags.push(`${label}: email to ${r.name} failed${r.error ? ` (${r.error})` : ''}`);
  }
  return flags;
}
