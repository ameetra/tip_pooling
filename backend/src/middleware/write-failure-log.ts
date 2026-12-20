import { Request, Response, NextFunction } from 'express';

const WRITES = ['POST', 'PUT', 'PATCH', 'DELETE'];

// One log line per failed write so the daily report can tell a rejected save (user error) from a server failure,
// and which venue and user it came from. Logged at response time so auth/middleware rejections are covered too.
// Never logs request bodies (passwords, amounts).
export function logFailedWrites(req: Request, res: Response, next: NextFunction) {
  if (!WRITES.includes(req.method)) return next();
  let code: string | null = null;
  const json = res.json.bind(res);
  res.json = (body: any) => {
    code = body?.error?.code ?? null;
    return json(body);
  };
  res.on('finish', () => {
    if (res.statusCode < 400) return;
    const venue = req.headers['x-venue'];
    console.log(JSON.stringify({
      type: 'WRITE_FAILED',
      tenantId: req.user?.tenantId ?? null,
      userEmail: req.user?.email ?? null,
      venue: typeof venue === 'string' ? venue : null,
      method: req.method,
      path: req.originalUrl.split('?')[0],
      status: res.statusCode,
      code,
    }));
  });
  next();
}
