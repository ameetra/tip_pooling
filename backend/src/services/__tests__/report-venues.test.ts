import '../../__tests__/setup';
import { testPrisma } from '../../__tests__/setup';
import { reportDate, gatherVenueActivity, venueFlags, VenueActivity } from '../report.service';

const D = '2026-12-19';
let seq = 0;

async function tenant(id: string, name: string, timezone: string) {
  await testPrisma.tenant.create({ data: { id, name, slug: id, timezone } });
}

async function employee(tenantId: string, name: string) {
  return testPrisma.employee.create({ data: { tenantId, name, email: `${name.toLowerCase()}-${++seq}@test.com`, role: 'SERVER', hourlyRate: 15 } as any });
}

// Creates an entry with one tip_calculations row per stint ([employeeId, finalTips]).
async function entry(tenantId: string, entryDate: string, stints: [string, number][], extra: Record<string, unknown> = {}) {
  const e = await testPrisma.tipEntry.create({ data: { tenantId, entryDate, ...extra } as any });
  for (const [employeeId, finalTips] of stints) {
    await testPrisma.tipCalculation.create({
      data: { tipEntryId: e.id, employeeId, roleOnDay: 'SERVER', totalHours: 5, hourlyPay: 75, baseTips: finalTips, finalTips, totalPay: 75 + finalTips, effectiveHourlyRate: 20 },
    });
  }
  return e;
}

async function publishAudit(tenantId: string, entryId: string, emails: { employeeName: string; status: string; error: string | null }[]) {
  const sent = emails.filter((e) => e.status === 'sent').length;
  await testPrisma.auditLog.create({
    data: { tenantId, entityType: 'TIP_ENTRY', entityId: entryId, action: 'PUBLISH',
      newValues: JSON.stringify({ emailsSent: sent, emailsFailed: emails.length - sent, emails }) },
  });
}

const venue = (all: VenueActivity[], id: string) => all.find((v) => v.tenantId === id)!;

describe('reportDate', () => {
  it('is yesterday in Chicago', () => {
    expect(reportDate(new Date('2026-12-20T12:00:00Z'))).toBe('2026-12-19');
  });

  it('uses the Chicago calendar, not UTC, just after UTC midnight', () => {
    expect(reportDate(new Date('2026-12-20T05:30:00Z'))).toBe('2026-12-18');
  });
});

describe('gatherVenueActivity + venueFlags', () => {
  beforeEach(async () => {
    await testPrisma.tenant.delete({ where: { id: 'test-tenant' } });
  });

  it('counts an employee with two role stints once and flags email mismatches with failed names', async () => {
    await tenant('a', 'Alpha Cafe', 'America/Chicago');
    const [ann, bob, cat] = [await employee('a', 'Ann'), await employee('a', 'Bob'), await employee('a', 'Cat')];
    const e = await entry('a', D, [[ann.id, 50], [ann.id, 20], [bob.id, 40], [cat.id, 30]], { publishedAt: new Date('2026-12-20T03:00:00Z') });
    await publishAudit('a', e.id, [
      { employeeName: 'Ann', status: 'sent', error: null },
      { employeeName: 'Bob', status: 'failed', error: 'Address rejected' },
    ]);

    const a = venue(await gatherVenueActivity(D), 'a');

    expect(a.entriesForDate).toHaveLength(1);
    expect(a.entriesForDate[0]).toMatchObject({ status: 'PUBLISHED', employees: 3, emailsSent: 1, emailsFailed: 1, tipPool: 140 });
    expect(a.entriesForDate[0].failedRecipients).toEqual([{ name: 'Bob', error: 'Address rejected' }]);
    const flags = venueFlags(a);
    expect(flags.some((f) => f.includes('Alpha Cafe') && f.includes('3 employees') && f.includes('1 email'))).toBe(true);
    expect(flags.some((f) => f.includes('Bob') && f.includes('Address rejected'))).toBe(true);
  });

  it('flags a draft for the day, and places activity by the venue time zone', async () => {
    await tenant('b', 'Beta Bar', 'America/Los_Angeles');
    const ann = await employee('b', 'Ann');
    await entry('b', D, [[ann.id, 10]]);
    // 23:30 Dec 19 in Los Angeles = 07:30 Dec 20 UTC: still Dec 19 for the venue.
    const late = await entry('b', '2026-12-16', [[ann.id, 10]], { publishedAt: new Date('2026-12-20T07:30:00Z') });
    await publishAudit('b', late.id, [{ employeeName: 'Ann', status: 'sent', error: null }]);
    // Published at 00:30 Dec 20 LA time: belongs to the next day, not this report.
    await entry('b', '2026-12-15', [[ann.id, 10]], { publishedAt: new Date('2026-12-20T08:30:00Z') });

    const b = venue(await gatherVenueActivity(D), 'b');

    expect(b.entriesForDate.map((e) => e.status)).toEqual(['DRAFT']);
    expect(b.otherActivity.map((e) => e.entryDate)).toEqual(['2026-12-16']);
    expect(venueFlags(b)).toEqual([expect.stringMatching(/Beta Bar.*not published/)]);
  });

  it('flags a published entry with no email record', async () => {
    await tenant('c', 'Gamma Grill', 'America/Chicago');
    const ann = await employee('c', 'Ann');
    await entry('c', D, [[ann.id, 10]], { publishedAt: new Date('2026-12-19T22:00:00Z') });

    const c = venue(await gatherVenueActivity(D), 'c');

    expect(c.entriesForDate[0]).toMatchObject({ status: 'PUBLISHED', emailsSent: null, emailsFailed: null });
    expect(venueFlags(c)).toEqual([expect.stringMatching(/Gamma Grill.*no email record/)]);
  });

  it('lists a quiet venue with no entries and no flags, and skips edit-replaced drafts', async () => {
    await tenant('d', 'Delta Deli', 'America/Chicago');
    await tenant('e', 'Echo Eatery', 'America/Chicago');
    const ann = await employee('e', 'Ann');
    const replacement = await entry('e', D, [[ann.id, 10]], { publishedAt: new Date('2026-12-19T22:00:00Z') });
    await entry('e', D, [[ann.id, 9]], { isDeleted: true, deletedAt: new Date('2026-12-19T21:00:00Z'), replacedById: replacement.id });
    await publishAudit('e', replacement.id, [{ employeeName: 'Ann', status: 'sent', error: null }]);

    const all = await gatherVenueActivity(D);

    expect(all.map((v) => v.name)).toEqual(['Delta Deli', 'Echo Eatery']);
    expect(venue(all, 'd').entriesForDate).toEqual([]);
    expect(venueFlags(venue(all, 'd'))).toEqual([]);
    expect(venue(all, 'e').entriesForDate.map((e) => e.status)).toEqual(['PUBLISHED']);
    expect(venueFlags(venue(all, 'e'))).toEqual([]);
  });

  it('shows a deleted published entry with its reason, without flagging it', async () => {
    await tenant('f', 'Foxtrot', 'America/Chicago');
    const ann = await employee('f', 'Ann');
    const old = await entry('f', '2026-12-10', [[ann.id, 10]], {
      publishedAt: new Date('2026-12-11T03:00:00Z'), isDeleted: true, deletedAt: new Date('2026-12-19T20:00:00Z'),
      deleteReason: 'WRONG_HOURS', deleteNote: 'Ann left early',
    });
    await publishAudit('f', old.id, [{ employeeName: 'Ann', status: 'sent', error: null }]);

    const f = venue(await gatherVenueActivity(D), 'f');

    expect(f.otherActivity).toEqual([expect.objectContaining({ status: 'DELETED', deleteReason: 'WRONG_HOURS', deleteNote: 'Ann left early' })]);
    expect(venueFlags(f)).toEqual([]);
  });

  it('flags a draft for an earlier date that is still unpublished, within a week', async () => {
    await tenant('g', 'Golf Grill', 'America/Chicago');
    const ann = await employee('g', 'Ann');
    await entry('g', '2026-12-17', [[ann.id, 10]]); // entered late, never published
    await entry('g', '2026-12-05', [[ann.id, 10]]); // older than a week: ignored
    await entry('g', '2026-12-16', [[ann.id, 10]], { isDeleted: true, deletedAt: new Date('2026-12-17T20:00:00Z') });

    const g = venue(await gatherVenueActivity(D), 'g');

    expect(g.olderDrafts.map((e) => e.entryDate)).toEqual(['2026-12-17']);
    expect(venueFlags(g)).toEqual([expect.stringMatching(/Golf Grill: 2026-12-17 entry saved but not published/)]);
  });
});
