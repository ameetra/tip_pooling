import prisma from '../database/client';
import { esc, sendHtmlEmail } from './email.service';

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
  olderDrafts: EntrySummary[]; // unpublished drafts for the week before D (e.g. entered late, never published)
}

const DRAFT_LOOKBACK_DAYS = 7;

export async function gatherVenueActivity(date: string): Promise<VenueActivity[]> {
  const start = Date.parse(date);
  // A day of slack on each side covers any venue's UTC offset; the exact venue-day cut is made per venue below.
  const window = { gte: new Date(start - DAY), lt: new Date(start + 2 * DAY) };
  const weekAgo = new Date(start - DRAFT_LOOKBACK_DAYS * DAY).toISOString().slice(0, 10);
  const [tenants, entries] = await Promise.all([
    prisma.tenant.findMany({ where: { slug: { not: null } }, orderBy: { name: 'asc' }, select: { id: true, name: true, timezone: true } }),
    prisma.tipEntry.findMany({
      where: { replacedById: null, OR: [
        { entryDate: date },
        { publishedAt: window },
        { deletedAt: window },
        { entryDate: { gte: weekAgo, lt: date }, publishedAt: null, isDeleted: false },
      ] },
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
      olderDrafts: mine
        .filter((e) => e.entryDate >= weekAgo && e.entryDate < date && !e.publishedAt && !e.isDeleted)
        .map(summarize),
    };
  });
}

export const entryLabel = (e: Pick<EntrySummary, 'entryDate' | 'poolName'>) =>
  e.poolName ? `${e.entryDate} – ${e.poolName}` : e.entryDate;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function venueFlags(v: VenueActivity): string[] {
  const flags = [...v.olderDrafts, ...v.entriesForDate]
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

// ---- System health (from CloudWatch Logs) ----

export type LogQuery = (logGroup: string, query: string, start: Date, end: Date) => Promise<Record<string, string>[]>;

export interface FailedWrite {
  time: Date;
  method: string;
  path: string;
  status: number;
  code: string;
  venue: string | null;
  userEmail: string | null;
}

export interface SystemHealth {
  requests: number;
  scannerNoise: number;
  serverErrors: number;
  p50: number;
  p95: number;
  lambdaErrors: number;
  coldStarts: number;
  failedWrites: FailedWrite[]; // tip entry saves/publishes/edits/deletes, and any server error
  otherFailedWrites: number; // rejected writes elsewhere (forms, rate limits): counted, not flagged
}

const ACCESS_LOG = '/aws/apigateway/tip-pooling-dev-api-access';
const LAMBDA_LOG = '/aws/lambda/tip-pooling-dev-api';
// Logs Insights discovers the JSON access-log fields itself.
const ACCESS_QUERY = 'fields path, status, latencyMs | limit 10000';
const LAMBDA_QUERY = String.raw`filter @type = "REPORT" or @message like /\tERROR\t|Task timed out|WRITE_FAILED/
| fields @timestamp, @message, @initDuration as initDuration | limit 10000`;

const insightsQuery: LogQuery = async (logGroupName, queryString, start, end) => {
  const { CloudWatchLogsClient, StartQueryCommand, GetQueryResultsCommand, StopQueryCommand } = await import('@aws-sdk/client-cloudwatch-logs');
  const logs = new CloudWatchLogsClient({});
  const { queryId } = await logs.send(new StartQueryCommand({
    logGroupName, queryString, startTime: Math.floor(start.getTime() / 1000), endTime: Math.floor(end.getTime() / 1000),
  }));
  // Lambda times out at 30s; runDailyReport also caps the whole health step.
  for (let i = 0; i < 18; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const res = await logs.send(new GetQueryResultsCommand({ queryId }));
    if (res.status === 'Complete') {
      return (res.results ?? []).map((row) => Object.fromEntries(row.map((c) => [c.field!, c.value ?? ''])));
    }
    if (res.status !== 'Running' && res.status !== 'Scheduled') throw new Error(`Logs query ${res.status}`);
  }
  await logs.send(new StopQueryCommand({ queryId })).catch(() => {});
  throw new Error(`Logs query timed out (${logGroupName})`);
};

// UTC instant of local midnight starting `date` in `timeZone`.
function midnightIn(date: string, timeZone: string) {
  const guess = Date.parse(date);
  const local = Date.parse(`${new Date(guess).toLocaleString('en-US', { timeZone, hourCycle: 'h23' })} UTC`);
  return new Date(guess - (local - guess));
}

const percentile = (sorted: number[], p: number) => (sorted.length ? sorted[Math.ceil(p * sorted.length) - 1] : 0);

export async function gatherSystemHealth(date: string, query: LogQuery = insightsQuery): Promise<SystemHealth> {
  const start = midnightIn(date, REPORT_TZ);
  const end = midnightIn(new Date(Date.parse(date) + DAY).toISOString().slice(0, 10), REPORT_TZ);
  const [accessRows, lambdaRows, tenants] = await Promise.all([
    query(ACCESS_LOG, ACCESS_QUERY, start, end),
    query(LAMBDA_LOG, LAMBDA_QUERY, start, end),
    prisma.tenant.findMany({ select: { id: true, slug: true, name: true } }),
  ]);

  // Bots probe made-up paths (e.g. /dev/api/config); our own routes all live under /dev/api/v1/.
  const isScanner = (r: Record<string, string>) => r.status === '404' && !r.path.startsWith('/dev/api/v1/');
  const real = accessRows.filter((r) => !isScanner(r));
  const latencies = real.map((r) => Number(r.latencyMs)).sort((a, b) => a - b);

  const venueName = (tenantId: string | null, slug: string | null) =>
    tenants.find((t) => (tenantId ? t.id === tenantId : t.slug === slug))?.name ?? slug ?? null;
  // Log lines can echo user input, so only well-formed lines written by logFailedWrites count.
  const writeFailedLog = (message: string) => {
    try {
      const log = JSON.parse(message.slice(message.indexOf('{')));
      return log?.type === 'WRITE_FAILED' && typeof log.status === 'number' ? log : null;
    } catch {
      return null;
    }
  };
  const allFailedWrites = lambdaRows
    .map((r) => ({ at: r['@timestamp'], log: writeFailedLog(r['@message']) }))
    .filter(({ log }) => log && log.status !== 401) // 401s are expired sessions and mistyped passwords, not lost saves
    .map(({ at, log }) => ({
      time: new Date(`${at.replace(' ', 'T')}Z`),
      method: log.method, path: log.path, status: log.status, code: log.code ?? '',
      venue: venueName(log.tenantId, log.venue), userEmail: log.userEmail,
    }));
  const needsAttention = (f: FailedWrite) => f.status >= 500 || f.path.startsWith('/api/v1/tips/entries');
  const failedWrites = allFailedWrites.filter(needsAttention);

  return {
    requests: real.length,
    scannerNoise: accessRows.length - real.length,
    serverErrors: real.filter((r) => Number(r.status) >= 500).length,
    p50: percentile(latencies, 0.5),
    p95: percentile(latencies, 0.95),
    lambdaErrors: lambdaRows.filter((r) => /\tERROR\t|Task timed out/.test(r['@message'])).length,
    coldStarts: lambdaRows.filter((r) => r.initDuration).length,
    failedWrites,
    otherFailedWrites: allFailedWrites.length - failedWrites.length,
  };
}

// ---- Rendering + sending ----

const shortDate = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const longDate = (date: string) =>
  `${new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })} ${shortDate(date)}`;
const clock = (d: Date, timeZone: string) => d.toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit' });
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function entryLine(e: EntrySummary, timezone: string) {
  const pool = e.poolName || 'Regular pool';
  if (e.status === 'DELETED') {
    return `${shortDate(e.entryDate)} · ${pool} · Deleted${e.deleteReason ? ` (${e.deleteReason}${e.deleteNote ? `: "${e.deleteNote}"` : ''})` : ''}`;
  }
  const state = e.status === 'DRAFT' ? 'Draft, not published'
    : `Published ${e.publishedAt ? clock(e.publishedAt, timezone) : ''} · ${e.emailsSent ?? 0} emails sent${e.emailsFailed ? `, ${e.emailsFailed} failed` : ''}`;
  return `${shortDate(e.entryDate)} · ${pool} · ${state} · ${plural(e.employees, 'employee')} · ${money(e.tipPool)}`;
}

function failedWriteLine(f: FailedWrite) {
  return `${clock(f.time, REPORT_TZ)} ${f.method} ${f.path} → ${f.status} ${f.code} (${f.venue ?? 'unknown venue'}${f.userEmail ? `, ${f.userEmail}` : ''})`;
}

export function renderReport(date: string, venues: VenueActivity[], health: SystemHealth | { error: string }) {
  const attention = venues.flatMap(venueFlags);
  if ('error' in health) {
    attention.push(`System health unavailable: ${health.error}`);
  } else {
    attention.push(...health.failedWrites.map((f) => `Failed save: ${failedWriteLine(f)}`));
    if (health.serverErrors) attention.push(`${plural(health.serverErrors, 'server error')} (5xx)`);
    if (health.lambdaErrors) attention.push(`${plural(health.lambdaErrors, 'Lambda error')} in logs`);
  }
  const n = attention.length;
  const subject = `Gratify daily report — ${longDate(date)} — ${n ? `${n} ${n === 1 ? 'item needs' : 'items need'} attention` : 'All clear'}`;

  const sections: { title: string; lines: string[] }[] = [
    { title: 'Attention needed', lines: n ? attention : ['All clear'] },
    ...venues.map((v) => ({
      title: v.name,
      lines: [
        ...(v.entriesForDate.length ? v.entriesForDate.map((e) => entryLine(e, v.timezone)) : [`No entry for ${shortDate(date)}`]),
        ...v.otherActivity.map((e) => `Also: ${entryLine(e, v.timezone)}`),
        ...v.olderDrafts.map((e) => `Still a draft: ${entryLine(e, v.timezone)}`),
      ],
    })),
    {
      title: 'System',
      lines: 'error' in health ? [`System health unavailable: ${health.error}`] : [
        `${health.requests.toLocaleString('en-US')} requests · ${plural(health.serverErrors, 'server error')} · p50 ${health.p50}ms / p95 ${health.p95}ms · ${plural(health.coldStarts, 'cold start')} · ${plural(health.lambdaErrors, 'Lambda error')}`,
        ...health.failedWrites.map((f) => `Failed save: ${failedWriteLine(f)}`),
        `${plural(health.otherFailedWrites, 'other rejected write')} (forms, rate limits; not tip entries)`,
        `Scanner noise: ${health.scannerNoise} bot 404s (ignored)`,
      ],
    },
  ];

  const text = [subject, '', ...sections.flatMap((s) => [s.title.toUpperCase(), ...s.lines.map((l) => ` • ${l}`), ''])].join('\n');
  const html = `<!DOCTYPE html><html><body style="font-family: Arial, sans-serif; max-width: 680px; margin: 0 auto; padding: 16px; color: #333;">
<h2 style="margin: 0 0 12px;">${esc(subject)}</h2>
${sections.map((s, i) => `<h3 style="margin: 18px 0 6px; ${i === 0 && n ? 'color: #b00020;' : ''}">${esc(s.title)}</h3>
<ul style="margin: 0; padding-left: 20px; font-size: 14px; line-height: 1.5;">${s.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`).join('\n')}
</body></html>`;
  return { subject, html, text, flags: n };
}

export async function runDailyReport(opts: { date?: string; dryRun?: boolean; query?: LogQuery; healthTimeoutMs?: number } = {}) {
  const to = process.env.REPORT_EMAIL;
  if (!opts.dryRun && !to) throw new Error('REPORT_EMAIL is not set');
  const date = opts.date ?? reportDate();
  // Slow logs must not use up the 30s Lambda timeout, or no report goes out at all.
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out')), opts.healthTimeoutMs ?? 20_000).unref());
  const [venues, health] = await Promise.all([
    gatherVenueActivity(date),
    Promise.race([gatherSystemHealth(date, opts.query), timeout]).catch((e: Error) => ({ error: e.message })),
  ]);
  const { subject, html, text, flags } = renderReport(date, venues, health);
  if (opts.dryRun) return { date, flags, sent: false, subject, html };
  await sendHtmlEmail(to!, subject, html, text);
  return { date, flags, sent: true, subject };
}
