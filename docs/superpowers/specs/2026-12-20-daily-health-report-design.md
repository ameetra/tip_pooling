# Daily Health Report — Design

## Why
A venue admin reported that she entered and published tips one day but nothing was saved. Today there is no way to tell
whether that was user error or a system failure, or whether staff actually got their tip emails. The owner wants a
daily email that answers, for the previous day: did each venue's tip entry get saved and published, did every employee
on it get an email, and did the system have any errors.

## Goals
- One email to the owner every morning at ~7:00 AM US Central, covering the previous day.
- Per venue: entries saved, published, and emails sent vs. employees on the entry; mismatches called out at the top.
- System health: errors, failed save/publish attempts, latency, cold starts.
- Enough detail on failed writes to tell "request never reached us / was rejected for bad input" (user error) from
  "server failed" (bug).

## Non-goals
- Bounce / delivery tracking (SES accepting the email counts as "sent"). Future enhancement.
- Sending the report to venue admins. Owner only for now.
- A dashboard or UI page.

## Anti-goals
- Silence on failure: the report is sent every day even when everything is fine, so a missing email means the report
  itself broke.
- Committing the recipient address (repo is public).

## Approaches considered
1. **Job inside the existing API Lambda, run by a schedule (chosen).** Reuses DB access, SES, deploy script; ~$0 extra.
2. Separate reporting Lambda — own VPC/DB/deploy plumbing for no benefit at this size.
3. Local script or scheduled cloud agent — depends on a machine being on; defeats a daily safety net.

## Design

### Trigger
- EventBridge **Scheduler** (supports time zones, unlike EventBridge rules): `cron(0 7 * * ? *)`, zone
  `America/Chicago`, target the API Lambda with payload `{"dailyReport": true}`. Created with the AWS CLI and imported
  into Terraform state (Terraform has drifted; never `apply` — see the warm-up ping precedent).
- `lambda.ts` handles `event.dailyReport` like `event.warmup` (no admin secret: only IAM-authorized callers can invoke
  the function, and the job only emails a fixed recipient).
- Also an admin action `dailyReport` with optional `date` (YYYY-MM-DD) and `dryRun` (return HTML/JSON instead of
  emailing), runnable via `admin-invoke.sh`, for testing and re-running a past day.

### Report date
- `D` = yesterday in `America/Chicago`. For each venue, activity is counted within venue-local calendar day `D`
  (using `tenants.timezone`). System health uses the Chicago day `D`.

### Section 1 — Attention needed (top of email)
Short list of flags, or "All clear":
- Published entry where emails sent ≠ employees on the entry, or any email failed.
- Entry for `D` saved but never published (still a draft).
- Failed tip save/publish/edit/delete attempts (any 4xx except 401 or any 5xx on `/tips/entries*`).
- Any 5xx or Lambda error.

### Section 2 — Per venue (one block each, active tenants only)
- Entries for date `D` (each pool): status (draft / published / deleted), employees on entry, emails sent / failed,
  tip pool total.
- Other activity during `D`: entries published or deleted that day for other dates (with delete reason).
- "No entry for D" shown neutrally (venue may be closed).
- Data sources: `tip_entries`, `tip_calculations` (distinct employees), `audit_logs` `PUBLISH` rows (`emailsSent`,
  `emailsFailed`, per-recipient status).

### Section 3 — System health (Chicago day D)
- From the API access log group (Logs Insights): real requests (excluding bot-scanner 404s, shown as one "scanner
  noise" count), 5xx count, p50/p95 latency, failed tip writes listed with time, path, status, error code, venue.
- From the Lambda log group: invocation count, errors, cold starts.

### Making failed writes attributable
The access log has no tenant or user. Add one structured JSON log line in the error handler for failed requests on
write methods (POST/PUT/PATCH/DELETE): `{type:"WRITE_FAILED", tenantId, userEmail, method, path, status, code}`.
The report queries these from the Lambda log group. A save that appears in neither log never reached the server
(client/network side).

### Plumbing
- Recipient: `REPORT_EMAIL` in the existing Secrets Manager secret `tip-pooling-dev/app` (never in code).
- Lambda role gains `logs:StartQuery`, `logs:GetQueryResults` on the two log groups (added via CLI + mirrored in
  Terraform files, not applied).
- Email via existing SES client; plain inline-styled HTML + text part, like tip emails.
- New `report.service.ts` (data gathering + rendering, pure functions where possible) so it is unit-testable.

### Testing
- Unit tests for the mismatch/flag logic and rendering with realistic multi-venue data (draft, published with a failed
  email, deleted entry, no entry).
- Live check: `dryRun` against prod for a recent day, then one real send, before enabling the schedule.

## Left to the builder
- Exact HTML layout, Logs Insights query wording, how to cap long lists.
