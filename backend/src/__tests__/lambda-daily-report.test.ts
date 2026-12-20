const mockRun = jest.fn().mockResolvedValue({ sent: true });
jest.mock('../services/report.service', () => ({ runDailyReport: mockRun }));

import './setup';
import { handler } from '../lambda';

describe('Lambda dailyReport', () => {
  beforeEach(() => {
    mockRun.mockClear();
    process.env.LAMBDA_ADMIN_SECRET = 'admin-secret';
  });

  it('runs the report for yesterday when the schedule fires', async () => {
    await expect(handler({ dailyReport: true }, {})).resolves.toEqual({ sent: true });
    expect(mockRun).toHaveBeenCalledWith();
  });

  it('runs a past day as a dry run from the admin action', async () => {
    await handler({ action: 'dailyReport', secret: 'admin-secret', date: '2026-12-19', dryRun: true }, {});
    expect(mockRun).toHaveBeenCalledWith({ date: '2026-12-19', dryRun: true });
  });

  it('refuses the admin action with a wrong secret', async () => {
    await expect(handler({ action: 'dailyReport', secret: 'nope' }, {})).resolves.toEqual({ success: false, error: 'Unauthorized' });
    expect(mockRun).not.toHaveBeenCalled();
  });
});
