# Daily Health Report Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Email the owner at 7:00 AM US Central every day a report of the previous day's per-venue tip entries, publishes and tip emails, plus system health.

**Architecture:** A `dailyReport` job inside the existing API Lambda (`backend/src/lambda.ts`), triggered by an EventBridge Scheduler schedule in `America/Chicago`. `report.service.ts` gathers venue activity from Postgres via Prisma and system health from CloudWatch Logs Insights, renders HTML + text, and sends through SES. Failed write requests gain a structured log line so the report can attribute them to a venue and user.

**Tech Stack:** Node 20 + TypeScript, Prisma, Jest (in-memory SQLite via `src/__tests__/setup.ts`), `@aws-sdk/client-ses`, `@aws-sdk/client-cloudwatch-logs` (new), AWS CLI for infra.

**Spec:** `docs/superpowers/specs/2026-12-20-daily-health-report-design.md`

## Global Constraints

- Report date `D` = yesterday in `America/Chicago`; venue activity counted within venue-local day `D` (`tenants.timezone`); system health uses the Chicago day `D`.
- Schedule: `cron(0 7 * * ? *)`, zone `America/Chicago`, payload `{"dailyReport": true}`.
- Email is sent every day, including "All clear" days.
- Recipient comes only from `process.env.REPORT_EMAIL` (set via Secrets Manager secret `tip-pooling-dev/app`). Never commit a real address; repo is public.
- "Sent" = SES accepted (from the `PUBLISH` audit row). No bounce tracking.
- Infra changes via AWS CLI, mirrored in Terraform files + `terraform import`; NEVER `terraform apply` (drift; see warm-up ping).
- Tag new AWS resources `project=tip-pooling`, `env=prod`.
- Log groups: access `/aws/apigateway/tip-pooling-dev-api-access`, Lambda `/aws/lambda/tip-pooling-dev-api`. Git Bash needs `MSYS_NO_PATHCONV=1`.
- Deploy with `bash backend/scripts/deploy-lambda.sh` run bare from repo root.

## Review Focus

1. A publish whose audit row is missing (publish crashed after setting `publishedAt`) → flagged as "published, no email record", not silently counted as 0/0. Test in Task 2.
2. An employee with multiple role stints on one entry → counted once (emails are one per employee). Test in Task 2.
3. Venue in a different time zone than Chicago (e.g. `America/Los_Angeles`) → an entry published at 11pm venue time on `D` belongs to `D`, not `D+1`. Test in Task 2.
4. Logs Insights failing or timing out → report still sends, with "System health unavailable: <reason>" instead of throwing. Test in Task 3.
5. User-controlled strings (pool names, delete notes, employee names) in the HTML → escaped. Test in Task 3.

---

### Task 1: Structured log line for failed writes

**Files:**
- Modify: `backend/src/middleware/error-handler.ts`
- Test: `backend/src/__tests__/api/write-failed-log.test.ts`

**Interfaces:**
- Produces: on any error response (status ≥ 400) for method POST/PUT/PATCH/DELETE, one `console.log(JSON.stringify({ type: 'WRITE_FAILED', tenantId, userEmail, method, path, status, code }))`. `tenantId` = `req.tenantId ?? null`, `userEmail` = `req.user?.email ?? null`, `path` = `req.originalUrl` without query string. No request bodies (passwords, amounts).

- [ ] **Step 1: Write failing tests** — via supertest against `createApp()`: (a) `POST /api/v1/tips/entries` with an invalid body as an authenticated manager logs one line whose parsed JSON has `type: 'WRITE_FAILED'`, `status: 400`, `code: 'VALIDATION_ERROR'`, `method: 'POST'`, the test tenant id and user email; (b) a failed `GET` logs no `WRITE_FAILED` line; (c) a failed `POST /api/v1/auth/login` logs the line with `userEmail: null` and does NOT contain the submitted password. Spy on `console.log`.
- [ ] **Step 2: Run** `cd backend && npx jest write-failed-log` — expect FAIL.
- [ ] **Step 3: Implement** — refactor `errorHandler` so every branch goes through one `send(status, error)` helper that logs (when the method is a write) then responds. Keep existing status/code mapping unchanged.
- [ ] **Step 4: Run** `npx jest` (full suite) — new tests pass, no new failures vs. the known pre-existing ones.
- [ ] **Step 5: Commit** `feat: log failed write requests with venue and user`

### Task 2: Venue activity gathering + flags

**Files:**
- Create: `backend/src/services/report.service.ts`
- Test: `backend/src/services/__tests__/report-venues.test.ts` (uses the SQLite setup; create tenants/entries/calculations/audit rows directly)

**Interfaces:**
- Produces:
  ```ts
  export const reportDate = (now = new Date()): string  // yesterday in America/Chicago, YYYY-MM-DD
  export interface EntrySummary { entryDate: string; poolName: string; status: 'DRAFT' | 'PUBLISHED' | 'DELETED';
    employees: number; emailsSent: number | null; emailsFailed: number | null; failedRecipients: { name: string; error: string | null }[];
    tipPool: number; publishedAt: Date | null; deleteReason: string | null; deleteNote: string | null }
  export interface VenueActivity { tenantId: string; name: string; timezone: string;
    entriesForDate: EntrySummary[];   // active + deleted entries with entryDate = D
    otherActivity: EntrySummary[] }   // entries for other dates published or deleted during venue-day D
  export async function gatherVenueActivity(date: string): Promise<VenueActivity[]>  // active tenants, sorted by name
  export function venueFlags(v: VenueActivity): string[]  // human-readable lines for "Attention needed"
  ```
- `employees` = distinct `employeeId` in `tip_calculations`. `tipPool` = `cashTips + posTips` (match how the app shows the pool; check `tip-calculation.service.ts` and use the same fields). `emailsSent/Failed` from the latest `audit_logs` row with `entityType='TIP_ENTRY'`, `action='PUBLISH'`, `entityId=entry.id`; `null` when no row. Edit-replaced drafts (`replacedById` set) are excluded. Venue-day filtering follows `tipEntryService.deletedReport`'s pattern (a day of slack on the DB query, exact cut with `toLocaleDateString('en-CA', { timeZone })`).
- `venueFlags` rules (exact wording up to implementer, one line each, prefixed with venue name): published with `emailsSent === null` → "published but no email record"; `emailsSent + emailsFailed !== employees` → "N employees, M emails sent"; `emailsFailed > 0` → list failed names; any entry for `D` still `DRAFT` → "saved but not published". No entry for `D` → no flag.

- [ ] **Step 1: Write failing tests:** `reportDate(new Date('2026-12-20T12:00:00Z'))` → `'2026-12-19'`; `reportDate(new Date('2026-12-20T05:30:00Z'))` → `'2026-12-18'` (still Dec 19 in Chicago). Fixture: venue A (`America/Chicago`) with published entry for D, 3 employees (one with two role stints → 3 not 4), audit `emailsSent: 2, emailsFailed: 1` with one failed recipient → flags contain the 3-vs-2 mismatch and the failed name; venue B (`America/Los_Angeles`) with a draft for D → flag "saved but not published", plus an entry for D-3 published at `D 23:30` LA time (= D+1 UTC) → appears in B's `otherActivity`; venue C with a published entry and no audit row → "no email record" flag; venue D with nothing → `entriesForDate: []`, `venueFlags` → `[]`; an edit-replaced draft is not listed; inactive tenant not listed.
- [ ] **Step 2: Run** `npx jest report-venues` — FAIL.
- [ ] **Step 3: Implement** the four exports above.
- [ ] **Step 4: Run** `npx jest report-venues` — PASS.
- [ ] **Step 5: Commit** `feat: gather daily venue activity and email mismatches`

### Task 3: System health, rendering and sending

**Files:**
- Modify: `backend/src/services/report.service.ts`
- Modify: `backend/package.json` (add `@aws-sdk/client-cloudwatch-logs`, same major as `@aws-sdk/client-ses`)
- Test: `backend/src/services/__tests__/report-render.test.ts`

**Interfaces:**
- Consumes: Task 2 types; Task 1 `WRITE_FAILED` lines.
- Produces:
  ```ts
  export type LogQuery = (logGroup: string, query: string, start: Date, end: Date) => Promise<Record<string, string>[]>
  export interface SystemHealth { requests: number; scannerNoise: number; serverErrors: number; p50: number; p95: number;
    lambdaErrors: number; coldStarts: number;
    failedWrites: { time: Date; method: string; path: string; status: number; code: string; venue: string | null; userEmail: string | null }[] }
  export async function gatherSystemHealth(date: string, query?: LogQuery): Promise<SystemHealth>  // default query = real Logs Insights
  export function renderReport(date: string, venues: VenueActivity[], health: SystemHealth | { error: string }): { subject: string; html: string; text: string }
  export async function runDailyReport(opts?: { date?: string; dryRun?: boolean }): Promise<{ date: string; flags: number; sent: boolean; subject: string; html?: string }>
  ```
- Chicago day window: `[D 00:00, D+1 00:00)` America/Chicago converted to UTC.
- Scanner noise = access-log rows with status 404 whose path does not start with `/dev/api/v1/` (bots probe made-up paths like `/dev/api/config`). `requests` excludes them. `serverErrors` = status ≥ 500. p50/p95 over non-404 rows' `latencyMs`.
- Lambda log group: `coldStarts` = REPORT lines with `@initDuration`; `lambdaErrors` = lines matching `/ERROR|Task timed out/`; `failedWrites` = `WRITE_FAILED` JSON lines except status 401 (expired sessions and mistyped passwords), venue resolved from `tenantId` to tenant name.
- Default `LogQuery`: `StartQueryCommand` + poll `GetQueryResultsCommand` every 1s, give up after 60s (throw).
- `runDailyReport`: gather venues; gather health inside try/catch → `{ error: message }` on failure; render; if `!dryRun` send via SES to `process.env.REPORT_EMAIL` (throw if unset) from the same `FROM_NAME <FROM_EMAIL>` as tip emails (export a small `sendHtmlEmail(to, subject, html, text)` from `email.service.ts` and have `sendTipEmail` use it). Return `html` only on dry runs.
- Subject: `Gratify daily report — <D> — All clear` or `— N items need attention`. Layout per the spec sketch: Attention needed (all venue flags + failed writes + "N server errors" + "M Lambda errors"), one block per venue, System. Escape every interpolated string (reuse `esc` from `email.service.ts`, export it).

- [ ] **Step 1: Write failing tests:** `gatherSystemHealth` with a fake `LogQuery` returning canned rows → correct counts, p50/p95, scanner noise excluded from `requests`, 401 writes excluded, venue name resolved; `renderReport` with zero flags → subject ends `All clear`; with Task 2-style flags + 2 failed writes → subject `3 items need attention` (adjust to fixture), HTML contains each venue name and "No entry for"; a pool name `<script>x</script>` renders escaped; `health = { error: 'timeout' }` → HTML contains `System health unavailable: timeout`; `runDailyReport({ dryRun: true })` with a throwing log query still resolves with `sent: false` and an `html` string; `runDailyReport()` with `REPORT_EMAIL` unset rejects. Mock SES as `email.service.test.ts` does.
- [ ] **Step 2: Run** `npx jest report-render` — FAIL.
- [ ] **Step 3: Implement**, `npm i @aws-sdk/client-cloudwatch-logs`.
- [ ] **Step 4: Run** `npx jest` — all new tests pass, `npx tsc --noEmit` clean.
- [ ] **Step 5: Commit** `feat: render and send daily health report`

### Task 4: Lambda wiring

**Files:**
- Modify: `backend/src/lambda.ts`
- Modify: `backend/scripts/build-lambda.sh` only if the prune step removes `@aws-sdk/client-cloudwatch-logs` or its deps (check the packaged `node_modules`)
- Test: `backend/src/__tests__/lambda-daily-report.test.ts`

**Interfaces:**
- Consumes: `runDailyReport` from Task 3.
- Produces: `event.dailyReport === true` → `runDailyReport()` (no secret; placed right after the `warmup` check). Admin action `{action:'dailyReport', secret, date?, dryRun?}` → `runDailyReport({ date, dryRun })`; usable as `bash backend/scripts/admin-invoke.sh dailyReport date=2026-12-19 dryRun=true`.

- [ ] **Step 1: Write failing tests** (mock `../services/report.service`, follow `lambda-migrations.test.ts` style): `{dailyReport:true}` calls `runDailyReport` with no args; `{action:'dailyReport', secret, date:'2026-12-19', dryRun:true}` passes them through; wrong secret → `Unauthorized` and not called.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** full `npx jest` — PASS.
- [ ] **Step 5:** `bash backend/scripts/build-lambda.sh`, then confirm `lambda-package/node_modules/@aws-sdk/client-cloudwatch-logs` exists.
- [ ] **Step 6: Commit** `feat: dailyReport Lambda trigger and admin action`

### Task 5: Infra, deploy, live verification (needs owner go-ahead before prod changes)

**Files:**
- Modify: `terraform/modules/iam/main.tf` (new `aws_iam_role_policy` `lambda_report_logs`: `logs:StartQuery`, `logs:GetQueryResults`, `logs:StopQuery` on both log groups' ARNs)
- Create: `terraform/modules/lambda/report-schedule.tf` (`aws_scheduler_schedule` + scheduler IAM role `tip-pooling-dev-report-scheduler` allowed `lambda:InvokeFunction` on the API function)

- [ ] **Step 1:** Add `REPORT_EMAIL` to secret `tip-pooling-dev/app` (owner's address, from `CREDENTIALS.local.md`/owner; update the JSON in place with `put-secret-value`, keeping all other keys).
- [ ] **Step 2:** Create the logs policy on `tip-pooling-dev-lambda-execution-role` via `aws iam put-role-policy` matching the .tf.
- [ ] **Step 3:** Deploy backend (`bash backend/scripts/deploy-lambda.sh`). Smoke: `curl https://usegratify.com/api/v1/tenants/demo/branding` → 200.
- [ ] **Step 4:** `bash backend/scripts/admin-invoke.sh dailyReport date=<yesterday> dryRun=true` → JSON with `sent:false`, html present, system health numbers plausible vs. CloudWatch console (no "unavailable").
- [ ] **Step 5:** Real send: `admin-invoke.sh dailyReport date=<yesterday>` → `sent:true`; owner confirms receipt and reads it.
- [ ] **Step 6:** Create scheduler role + schedule via CLI (`aws scheduler create-schedule --schedule-expression "cron(0 7 * * ? *)" --schedule-expression-timezone America/Chicago --flexible-time-window Mode=OFF --target Arn=<fn>,RoleArn=<role>,Input='{"dailyReport":true}'`), tagged. `terraform import` the role, policy and schedule (state only; never apply).
- [ ] **Step 7:** Next morning: confirm the scheduled email arrived and the Lambda log shows the invocation without errors.
- [ ] **Step 8: Commit** `chore: daily report schedule and log-query permissions`

### Task 6: Docs

**Files:** `tip-pooling-system-prd.md` (add a "Daily health report" section under launched features), `backend/README` or root `README.md` (admin action usage), local `IMPLEMENTATION_PLAN.md` (mark done).

- [ ] **Step 1:** Update docs (no real email addresses). **Step 2: Commit** `docs: daily health report`, push.
