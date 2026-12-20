import '../setup';
import request from 'supertest';
import { createApp } from '../../app';

const app = createApp();

describe('Failed write requests are logged with venue and user', () => {
  let logSpy: jest.SpyInstance;
  const writeFailedLines = () =>
    logSpy.mock.calls.map(([line]) => line).filter((l) => typeof l === 'string' && l.includes('WRITE_FAILED'));

  beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => logSpy.mockRestore());

  it('logs a rejected tip entry save with tenant, user and error code', async () => {
    const res = await request(app).post('/api/v1/tips/entries?x=1').set('X-Venue', 'pieces').send({ entryDate: 'not-a-date' });
    expect(res.status).toBe(400);

    const lines = writeFailedLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({
      type: 'WRITE_FAILED', tenantId: 'test-tenant', userEmail: 'test@example.com', venue: 'pieces',
      method: 'POST', path: '/api/v1/tips/entries', status: 400, code: 'VALIDATION_ERROR',
    });
  });

  it('does not log failed reads', async () => {
    await request(app).get('/api/v1/tips/entries/does-not-exist');
    expect(writeFailedLines()).toHaveLength(0);
  });

  it('logs a failed login without the user or password', async () => {
    const res = await request(app).post('/api/v1/auth/login').send({ email: 'nobody@test.com', password: 'Secret-Pass-123' });
    expect(res.status).toBeGreaterThanOrEqual(400);

    const lines = writeFailedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('Secret-Pass-123');
    expect(JSON.parse(lines[0])).toMatchObject({ userEmail: null, tenantId: null, path: '/api/v1/auth/login' });
  });

  it('does not log successful writes', async () => {
    const res = await request(app).post('/api/v1/employees')
      .send({ name: 'Alice', email: 'alice@test.com', role: 'SERVER', hourlyRate: 15 });
    expect(res.status).toBe(201);
    expect(writeFailedLines()).toHaveLength(0);
  });
});
