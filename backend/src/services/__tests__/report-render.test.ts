const mockSend = jest.fn().mockResolvedValue({});
jest.mock('@aws-sdk/client-ses', () => ({
  SESClient: jest.fn(() => ({ send: mockSend })),
  SendEmailCommand: jest.fn((input) => ({ input })),
}));

import '../../__tests__/setup';
import { testPrisma } from '../../__tests__/setup';
import { gatherSystemHealth, renderReport, runDailyReport, LogQuery, SystemHealth, VenueActivity, EntrySummary } from '../report.service';

const D = '2026-12-19';
const ACCESS = '/aws/apigateway/tip-pooling-dev-api-access';

const access = (path: string, status: number, latencyMs: number) => ({ path, status: String(status), latencyMs: String(latencyMs) });
const writeFailed = (at: string, fields: Record<string, unknown>) => ({
  '@timestamp': at,
  '@message': `${at}\treq-1\tINFO\t${JSON.stringify({ type: 'WRITE_FAILED', method: 'POST', path: '/api/v1/tips/entries', code: 'VALIDATION_ERROR', ...fields })}`,
});

// Stands in for Logs Insights: returns raw rows per log group and lets the service do its own counting.
const fakeQuery = (accessRows: Record<string, string>[], lambdaRows: Record<string, string>[]): LogQuery =>
  async (group) => (group === ACCESS ? accessRows : lambdaRows);

const health: SystemHealth = { requests: 1204, scannerNoise: 214, serverErrors: 0, p50: 130, p95: 1100, lambdaErrors: 0, coldStarts: 9, failedWrites: [], otherFailedWrites: 0 };

const summary = (over: Partial<EntrySummary>): EntrySummary => ({
  entryDate: D, poolName: '', status: 'PUBLISHED', employees: 3, emailsSent: 3, emailsFailed: 0, failedRecipients: [],
  tipPool: 1240, publishedAt: new Date('2026-12-20T03:42:00Z'), deleteReason: null, deleteNote: null, ...over,
});
const venue = (name: string, entries: EntrySummary[], other: EntrySummary[] = []): VenueActivity =>
  ({ tenantId: name.toLowerCase(), name, timezone: 'America/Chicago', entriesForDate: entries, otherActivity: other, olderDrafts: [] });

describe('gatherSystemHealth', () => {
  it('counts real requests, separates scanner noise, and lists failed writes with venue names', async () => {
    await testPrisma.tenant.create({ data: { id: 'pieces-id', name: 'Pieces', slug: 'pieces' } });
    const rows = [
      access('/dev/api/v1/tips/entries', 200, 100),
      access('/dev/api/v1/tips/pools', 200, 200),
      access('/dev/api/v1/auth/login', 401, 300),
      access('/dev/api/v1/tenants/nope/branding', 404, 50), // our own 404: a real request
      access('/dev/api/v1/employees', 502, 2900),
      access('/dev/api/config', 404, 20), // bot
      access('/dev/api/user/ismustmobile', 404, 20), // bot
    ];
    const lambda: Record<string, string>[] = [
      { '@message': 'REPORT RequestId: x Duration: 5 ms', initDuration: '1300' },
      { '@message': 'REPORT RequestId: y Duration: 5 ms' },
      { '@message': '2026-12-19T20:00:00Z\treq\tERROR\tUnhandled error: boom' },
      writeFailed('2026-12-20 02:14:00.000', { tenantId: 'pieces-id', userEmail: 'mgr@test.com', venue: 'pieces', status: 400 }),
      writeFailed('2026-12-20 02:15:00.000', { tenantId: null, userEmail: null, venue: 'pieces', status: 403, code: 'PASSWORD_CHANGE_REQUIRED' }),
      writeFailed('2026-12-20 02:16:00.000', { tenantId: null, userEmail: null, venue: 'pieces', status: 401, path: '/api/v1/auth/login' }),
    ];

    const h = await gatherSystemHealth(D, fakeQuery(rows, lambda));

    expect(h).toMatchObject({ requests: 5, scannerNoise: 2, serverErrors: 1, lambdaErrors: 1, coldStarts: 1, p50: 200 });
    expect(h.p95).toBe(2900);
    expect(h.failedWrites).toHaveLength(2); // the 401 is a sign-in failure, not a lost save
    expect(h.failedWrites[0]).toMatchObject({ venue: 'Pieces', userEmail: 'mgr@test.com', status: 400, code: 'VALIDATION_ERROR', method: 'POST' });
    expect(h.failedWrites[1]).toMatchObject({ venue: 'Pieces', status: 403, code: 'PASSWORD_CHANGE_REQUIRED' });
  });
});

describe('gatherSystemHealth with untrusted log lines', () => {
  it('skips lines that mention WRITE_FAILED but are not our structured line', async () => {
    const lambda: Record<string, string>[] = [
      { '@timestamp': '2026-12-20 02:00:00.000', '@message': '2026-12-20T02:00:00Z\treq\tERROR\tUnhandled error: WRITE_FAILED {not json' },
      { '@timestamp': '2026-12-20 02:01:00.000', '@message': '2026-12-20T02:01:00Z\treq\tINFO\t{"type":"OTHER","note":"WRITE_FAILED"}' },
      writeFailed('2026-12-20 02:14:00.000', { tenantId: null, userEmail: null, venue: null, status: 400 }),
    ];

    const h = await gatherSystemHealth(D, fakeQuery([], lambda));

    expect(h.failedWrites).toHaveLength(1);
    expect(h.lambdaErrors).toBe(1);
  });
});

describe('gatherSystemHealth: which failed writes need attention', () => {
  it('flags failed tip entry writes and any server error, and only counts other rejected writes', async () => {
    const lambda: Record<string, string>[] = [
      writeFailed('2026-12-20 02:00:00.000', { tenantId: null, userEmail: null, venue: null, status: 400, path: '/api/v1/tips/entries/abc/publish' }),
      writeFailed('2026-12-20 02:01:00.000', { tenantId: null, userEmail: null, venue: null, status: 500, path: '/api/v1/employees', code: 'INTERNAL_ERROR' }),
      writeFailed('2026-12-20 02:02:00.000', { tenantId: null, userEmail: null, venue: null, status: 400, path: '/api/v1/cash-counts' }),
      writeFailed('2026-12-20 02:03:00.000', { tenantId: null, userEmail: null, venue: null, status: 429, path: '/api/v1/auth/magic-link', code: 'RATE_LIMIT_EMAIL' }),
      writeFailed('2026-12-20 02:04:00.000', { tenantId: null, userEmail: null, venue: null, status: 400, path: '/api/v1/tips/preview' }),
    ];

    const h = await gatherSystemHealth(D, fakeQuery([], lambda));

    expect(h.failedWrites.map((f) => f.path)).toEqual(['/api/v1/tips/entries/abc/publish', '/api/v1/employees']);
    expect(h.otherFailedWrites).toBe(3);
    expect(renderReport(D, [], h).text).toContain('3 other rejected writes');
  });
});

describe('renderReport', () => {
  it('says All clear when nothing needs attention', () => {
    const r = renderReport(D, [venue('Pieces', [summary({})]), venue('Antagonist', [])], health);

    expect(r.subject).toBe('Gratify daily report — Sat Dec 19 — All clear');
    expect(r.html).toContain('Pieces');
    expect(r.html).toContain('No entry for Dec 19');
    expect(r.text).toContain('1,204 requests');
  });

  it('counts each venue flag, failed save and error type as an item needing attention', () => {
    const failed = { time: new Date('2026-12-20T02:14:00Z'), method: 'POST', path: '/api/v1/tips/entries', status: 400, code: 'VALIDATION_ERROR', venue: 'Pieces', userEmail: 'mgr@test.com' };
    const venues = [venue('Antagonist', [summary({ status: 'DRAFT', publishedAt: null, emailsSent: null, emailsFailed: null })])];

    const r = renderReport(D, venues, { ...health, serverErrors: 2, failedWrites: [failed, failed] });

    expect(r.subject).toBe('Gratify daily report — Sat Dec 19 — 4 items need attention');
    expect(r.text).toContain('saved but not published');
    expect(r.text).toContain('VALIDATION_ERROR');
    expect(r.text).toContain('2 server errors');
  });

  it('escapes names and notes in the HTML', () => {
    const r = renderReport(D, [venue('Pieces', [summary({ poolName: '<script>x</script>' })])], health);

    expect(r.html).not.toContain('<script>x</script>');
    expect(r.html).toContain('&lt;script&gt;');
  });

  it('still renders when system health could not be read', () => {
    const r = renderReport(D, [], { error: 'timeout' });

    expect(r.html).toContain('System health unavailable: timeout');
    expect(r.subject).toContain('1 item needs attention');
  });
});

describe('runDailyReport', () => {
  const failingQuery: LogQuery = async () => { throw new Error('Logs Insights down'); };
  beforeEach(() => { mockSend.mockClear(); delete process.env.REPORT_EMAIL; });

  it('dry run returns the HTML without sending, even when logs fail', async () => {
    const r = await runDailyReport({ date: D, dryRun: true, query: failingQuery });

    expect(r).toMatchObject({ date: D, sent: false });
    expect(r.html).toContain('System health unavailable: Logs Insights down');
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('gives up on slow system health in time and still reports', async () => {
    const hangingQuery: LogQuery = () => new Promise(() => {});

    const r = await runDailyReport({ date: D, dryRun: true, query: hangingQuery, healthTimeoutMs: 50 });

    expect(r.html).toContain('System health unavailable: timed out');
  });

  it('refuses to run without a recipient', async () => {
    await expect(runDailyReport({ date: D, query: failingQuery })).rejects.toThrow('REPORT_EMAIL');
  });

  it('emails the report to REPORT_EMAIL', async () => {
    process.env.REPORT_EMAIL = 'owner@example.test';

    const r = await runDailyReport({ date: D, query: fakeQuery([], []) });

    expect(r.sent).toBe(true);
    expect(r.html).toBeUndefined();
    const { Destination, Message } = mockSend.mock.calls[0][0].input;
    expect(Destination.ToAddresses).toEqual(['owner@example.test']);
    expect(Message.Subject.Data).toBe(r.subject);
  });
});
