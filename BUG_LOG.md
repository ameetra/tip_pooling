# Bug Log — Gratify

## Resolved Bugs

### 🟠 Bug #1: API error messages shown as raw "Request failed with status code N"
**Date Found:** 2026-06-13
**Severity:** Medium (UX)
**Status:** ✅ RESOLVED
**Found By:** Playwright E2E (invalid-login scenario)

**Symptoms:**
- Submitting wrong login credentials showed `Request failed with status code 401` instead of
  the API's `Invalid email or password.` Same applied to any non-2xx API response.

**Root Cause:**
- The axios response interceptor in `frontend/src/api/client.ts` only had an `onFulfilled`
  handler, which unwraps the `{ success, data }` envelope for 2xx responses. HTTP errors
  (4xx/5xx) are *rejected* by axios and bypassed that handler, so the raw axios `Error`
  (`Request failed with status code N`) surfaced to the UI instead of `error.response.data.error.message`.

**Fix:**
- Added an `onRejected` handler to the interceptor that extracts `error.response.data.error`
  ({ message, code, details }) and throws a clean `Error`, with a shared `apiError()` helper used
  by both the envelope-error and HTTP-error paths.

**Files Modified:**
- `frontend/src/api/client.ts`

**Verified:**
- Playwright: invalid login now shows `Invalid email or password.` (re-tested after HMR).

**Prevention:**
- Centralized error normalization in the client; any consumer reading `err.message` now gets the
  API's human message for both error shapes.

### 🟡 Bug #2: Effective dates on support-staff % and wages were stored but ignored by the tip calculation
**Date Found:** 2026-09-20
**Severity:** High (incorrect calculations)
**Status:** ✅ RESOLVED
**Found By:** Product owner (config screen had no "as-of" date; asked whether wage dates were honored)

**Symptoms:**
- The support-staff config screen had no effective date, so a % change could only be made once the pay period ended.
- A future-dated change would have applied immediately, and any change applied to entries for past dates.

**Root Cause:**
- `buildCalcInput` took the latest `support_staff_config` row per role (sorted by effective date, no cap at the entry date)
  and the current `employee_role_rates` row for wages, never comparing effective dates to the entry's date.
  The `effectiveDate` columns and the wage dialog's date field existed but nothing read them.

**Fix:**
- New `pickAsOf` (services/effective-date.ts): newest record effective on/before the entry date; earliest record if the
  entry predates all of them (backfills); ties go to the most recently entered record.
- Support % now resolved via `supportConfigService.getAsOf(tenantId, entryDate)`; wages via `employee_rate_history`
  as of the entry date (falling back to the current per-role rate, then the legacy single rate).
- `POST /config/support-staff` accepts an `effectiveDate` per role; `GET` returns the % in force today (venue timezone).
- Config screen: per-role "Effective from" date, scheduled-change chip, change history.

**Files Modified:**
- `backend/src/services/{effective-date,support-config.service,tip-entry.service}.ts`, `backend/src/validation/tip.schema.ts`
- `frontend/src/pages/SupportConfigPage.tsx`, `frontend/src/api/support-config.ts`

**Test Added:**
- `tip-entry.test.ts` "Effective dates in the tip calculation" (busser % and server wage the day before / on / before the change)
- `support-config.test.ts` "effective dates", `services/__tests__/effective-date.test.ts`

**Prevention:**
- Any effective-dated setting must be resolved through `pickAsOf` with the entry date, never "latest row".
- Known nuance: the Employees page lists the most recently *entered* rate, even if it is future-dated; the calculation uses the dated history.

### 🟡 Bug #3: Employee "My Tips" history included unpublished (draft) entries
**Date Found:** 2026-09-20
**Severity:** High (staff could see tip amounts before the manager published them)
**Status:** ✅ RESOLVED
**Found By:** Code Review (while planning the payroll report)

**Symptoms:**
- `GET /api/v1/tips/my-history` returned an employee's tips for every non-deleted entry, including drafts that the
  manager had not yet published (drafts can still be corrected or deleted, and no email has been sent for them).

**Root Cause:**
- The query filtered on tenant, `isDeleted` and date only; it never checked `publishedAt`.

**Fix:**
- `tipController.myHistory` now requires `publishedAt: { not: null }`.

**Files Modified:**
- `backend/src/controllers/tip.controller.ts`

**Test Added:**
- `backend/src/__tests__/api/my-history.test.ts` (only published entries appear; nothing shown while all are drafts)

**Prevention:**
- Anything that shows numbers to staff or feeds payroll must be limited to published entries (as the payroll report is).

### 🔴 Bug #4: Employee logins could reach staff features; staff pages were reachable by URL
**Date Found:** 2026-09-20
**Severity:** Critical (authorization)
**Status:** ✅ RESOLVED
**Found By:** Code Review (checking whether shift leads/employees could open manager pages by typing the URL)

**Symptoms:**
- A shift lead or employee could type `/<venue>/employees`, `/config`, `/users`, `/tips`, `/tips/<id>` and get the page
  (only the menu was hidden). Employees with a token also got the manager menu on those pages.
- An *employee* whose job role is Shift Lead, signing in through the employee magic-link login, received a token with
  `role: SHIFT_LEAD`, indistinguishable from a staff shift lead, so the backend let them create tip entries and list
  employees (including wages).

**Root Cause:**
- `verifyMagicLink` signed the employee's job role (SERVER/SHIFT_LEAD/BUSSER/EXPEDITOR) into the login token, and
  SHIFT_LEAD is also a staff permission role. The frontend only checked "has a token" for the manager area, and only
  hid menu items.

**Fix:**
- Employee login tokens now always carry `role: EMPLOYEE`.
- Frontend routes are gated by role: manager area = admin/manager/shift lead; Employees, Config, Staff, Tips list/detail
  and Payroll = admin/manager only; My Tips = non-staff only. Each role that hits a page it may not see is sent to its own
  home page (`RequireRole` + `homePath` in `App.tsx`, helpers in `constants/roles.ts`).

**Files Modified:**
- `backend/src/services/auth.service.ts`, `frontend/src/App.tsx`, `frontend/src/constants/roles.ts`, `frontend/src/components/Layout.tsx`

**Test Added:**
- `backend/src/__tests__/api/employee-login-role.test.ts` (every job role signs in as EMPLOYEE)
- Verified in a browser locally for admin, staff shift lead and a shift-lead employee (all pages, plus API 403s for the employee).

**Prevention:**
- Never put a job role in an auth token; permission roles and job roles are different things.
- Gate pages by role positively, not by hiding menu items.
- Note: employee tokens issued before this deploy keep their old role until they expire (8 hours).

### 🟠 Bug #5: Tip entry form defaulted to the UTC date, which is "tomorrow" on a US evening
**Date Found:** 2026-09-20
**Severity:** Medium (wrong default date on the entry form)
**Status:** ✅ RESOLVED
**Found By:** Code Review (while adding a date filter to the tips list)

**Symptoms:**
- After about 5pm Pacific, "New Tip Entry" pre-filled tomorrow's date; an entry saved without changing it landed on
  the wrong day (and, with a "last 14 days" list filter, would have looked missing).

**Root Cause:**
- `TipEntryFormPage` built its default with `new Date().toISOString().slice(0, 10)`, which is UTC.

**Fix:**
- New `localDate()` in `frontend/src/utils/dates.ts` (browser-local calendar date), used by the entry form, the Tips
  list, the Payroll page and the Employees page (wage-change effective date default).

**Prevention:**
- Never derive a calendar date with `toISOString()`; use `localDate()`.

### 🟠 Bug #6: A deactivated employee could not be added again or reactivated
**Date Found:** 2026-09-20
**Severity:** Medium (blocked re-hiring; workaround created duplicate people)
**Status:** ✅ RESOLVED
**Found By:** Product owner question ("can I add them again after six months?")

**Symptoms:**
- Deleting an employee hid them, and adding them again with the same email failed with a generic
  "A record with this value already exists" (409). Nothing on screen could bring them back.

**Root Cause:**
- "Delete" only sets `isActive = false`; the row keeps its email, and `(tenantId, email)` is unique. The list only
  showed active employees, so there was no way to find or reactivate the record. (`PATCH /employees/:id` accepted
  `isActive: true`, which would also have reactivated someone with their old role and rates untouched.)

**Fix:**
- Employees screen: Active / Inactive toggle; Inactive rows have a Reactivate button.
- `POST /employees/:id/reactivate` requires the role and rates again (nothing carries over); the old current rates
  are dropped, rate history is kept. `PATCH` can no longer set `isActive`.
- The calculation only uses a rate for a role the employee currently has, so old history can't resurrect a stale rate.
- Adding a duplicate email now says whether the person is active or was deactivated.

**Files Modified:**
- `backend/src/{validation/employee.schema,services/employee.service,services/tip-entry.service,controllers/employee.controller,routes/employee.routes,middleware/error-handler}.ts`
- `frontend/src/pages/EmployeesPage.tsx`, `frontend/src/components/ReactivateEmployeeDialog.tsx`, `frontend/src/api/employees.ts`

**Test Added:**
- `backend/src/__tests__/api/employee-reactivate.test.ts` (listing, reactivation rules, plain PATCH refused, stale-rate
  guard, other-venue 404, duplicate-email messages)

**Prevention:**
- Any "delete" that is really a deactivation needs a way back; unique keys must be considered when re-adding.

### 🟡 Bug #7: The Edit Employee form could not be saved
**Date Found:** 2026-09-20
**Severity:** High (managers could not rename or re-role an employee from the screen)
**Status:** ✅ RESOLVED
**Found By:** Code review while making the reactivation dialog match the Add form; reproduced in a browser

**Symptoms:**
- Editing an employee and clicking Save did nothing: the dialog stayed open, showed no error, and no request was sent.

**Root Cause:**
- One validation schema served Add and Edit. It required a base rate for the primary role, but Edit doesn't show the
  rate fields, so validation failed on a field that wasn't on screen and blocked the save silently.
  (Introduced when per-role rates were added.)

**Fix:**
- `EmployeeDialog` now has three modes (Add, Edit, Reactivate), each validating only the fields it shows. The
  primary-rate message appears under the chosen role's own rate field. Reactivation reuses the same dialog, so it has
  the same fields as Add (minus name and email) and starts blank.

**Files Modified:**
- `frontend/src/components/EmployeeDialog.tsx`, `frontend/src/pages/EmployeesPage.tsx`
  (`ReactivateEmployeeDialog.tsx` removed)

**Prevention:**
- A form whose validation can fail on a hidden field needs a schema per mode; check that Save actually sends a request.

### 🔴 Bug #8: A login from one venue showed its staff under another venue's page
**Date Found:** 2026-09-26
**Severity:** Critical (one venue's staff list appeared under another venue's name and branding)
**Status:** ✅ RESOLVED
**Found By:** Production, after the Protagonist/Antagonist rosters went live

**Symptoms:**
- After signing in to Protagonist, opening the /pieces site showed Protagonist's staff with Pieces branding.

**Root Cause:**
- The browser kept one token for the whole site (`jwt`). The API scoped data by the token's venue, but the page drew
  branding from the URL's venue, so the two could disagree. No data leaked across tenants; the page mislabeled it.

**Fix:**
- The browser now keeps one login per venue (`jwt:<slug>`) and sends `X-Venue` from the URL. `verifyJWT` returns 403
  `VENUE_MISMATCH` when the token's venue differs from `X-Venue` or the header is missing.

**Files Modified:**
- `backend/src/middleware/auth.ts`, `frontend/src/api/client.ts`, `frontend/src/context/AuthContext.tsx`

**Test Added:**
- `backend/src/__tests__/api/venue-check.test.ts` (matching venue, other venue, unknown venue, missing header)
- Verified live 2026-09-27: demo token + `X-Venue: pieces` is blocked; /pieces redirects to its own sign-in.

**Commit:** bd09d14 (2026-09-27)

**Prevention:**
- Anything that identifies the venue (URL, token, branding) must come from one source or be checked against the others.

### 🟡 Bug #9: The Lambda build shipped the previous schema's Prisma client
**Date Found:** 2026-10-02
**Severity:** High (deleting a published tip entry with a reason returned 500 in production)
**Status:** ✅ RESOLVED
**Found By:** Live verification on the demo venue after deploying deleted-entry reasons (PRD 3.11)

**Symptoms:**
- The delete dialog showed "An unexpected error occurred". The Lambda log had `Unknown argument deletedByUserId`
  from `prisma.tipEntry.updateMany()`, even though the migration had added the column.

**Root Cause:**
- `build-lambda.sh` ran `tsc` (which compiles `src/generated/prisma-pg`) before `prisma generate` for the Postgres
  schema. The package got the client compiled from the last build, so a schema change only took effect on the
  second deploy. Unit tests use the SQLite client, so they couldn't catch it.

**Fix:**
- Generate the Postgres client before compiling.

**Files Modified:**
- `backend/scripts/build-lambda.sh`

**Test Added:**
- None automated (build script). Verified live 2026-10-02: a manager deleted the 2026-04-27 demo entry with a reason;
  it appears on the admin Deleted Entries page.

**Prevention:**
- After any schema change, test a write that uses the new columns on the deployed demo venue, not only reads.

### 🟡 Bug #10: New passwords failed with "Request validation failed"
**Date Found:** 2026-10-09
**Severity:** High (a venue admin couldn't finish the forced password change, so couldn't use the app)
**Status:** ✅ RESOLVED
**Found By:** Production (venue admin report)

**Symptoms:**
- After an admin reset, picking a new password on the Set a New Password page showed "Request validation failed".
  The password never saved, so the new password didn't work at sign-in either.

**Root Cause:**
- The page (and the Staff page's Add/Reset dialogs) only checked for 8+ characters, but the server requires 12+
  with an upper case letter, a lower case letter and a number. The server's generic validation message was shown as is.

**Fix:**
- The password rule lives in one frontend helper that mirrors the server's, is shown under the field, and is checked
  before submitting. A server validation error is turned into the rule in plain words. New `PasswordField`
  with a show/hide button on sign-in, Change Password and both Staff dialogs.

**Files Modified:**
- `frontend/src/utils/password.ts`, `frontend/src/components/PasswordField.tsx`
- `frontend/src/pages/ChangePasswordPage.tsx`, `ManagerLoginPage.tsx`, `UsersPage.tsx`

**Test Added:**
- None automated (the frontend has no unit test runner). Verified live 2026-10-09 on the demo venue: a short password
  is refused with "Use at least 12 characters", Staff dialog blocks Create until the rule is met, a valid password saves.

**Prevention:**
- When the server tightens a validation rule, change the matching frontend check in the same commit.

### 🟠 Bug #11: A removed manager or shift lead couldn't be added back
**Date Found:** 2026-10-09
**Severity:** Medium (rehiring someone meant using a different email address)
**Status:** ✅ RESOLVED
**Found By:** Live testing on the demo venue

**Symptoms:**
- Adding a staff login with the email of a removed one failed with "A record with this value already exists".

**Root Cause:**
- Removing staff only deactivates the login, and emails are unique per venue, so creating a new row with the same
  email hit the unique constraint.

**Fix:**
- Adding staff reactivates a removed login with the new role and password (forced change at first sign-in).
  An email with an active login gets "This email already has a login at this venue."
- Follow-up the same day (security review): only a login the caller may manage is reactivated, so a manager can't
  take over a removed manager's or admin's account record; those get the same "already has a login" message.

**Files Modified:**
- `backend/src/controllers/user.controller.ts`

**Test Added:**
- `backend/src/__tests__/api/staff-readd.test.ts` (reactivation + clear duplicate message). Verified live 2026-10-09.

**Prevention:**
- Any "create" on a soft-deleted table needs a reactivate path (same lesson as Bug #6 for employees).

### 🟡 Bug #12: Shift-lead tip entry: silent preview failure, roles with no rate, no way to publish
**Date Found:** 2026-10-17
**Severity:** High (a shift lead couldn't finish a day's tips on their own)
**Status:** ✅ RESOLVED
**Found By:** Product owner testing the shift lead login

**Symptoms:**
- Preview Tips appeared to do nothing; Save then failed with "Martney Boyer has no base rate set for role SHIFT_LEAD".
- After a later successful save, the old error banner stayed up next to "Entry saved".
- Shift leads had no way to publish, so every entry waited for a manager.

**Root Cause:**
- The form never displayed preview errors, and never cleared an old error before a new attempt.
- The Role dropdown listed every role for every employee, but rates exist only for an employee's own roles.
- Publish was mounted under the Admin/Manager-only routes, and the shift lead form has no detail page with a Publish button.

**Fix:**
- Preview errors show in the error banner; preview and save clear the previous error first.
- Role dropdown lists only the employee's roles (their per-role rates plus primary role).
- `POST /tips/entries/:id/publish` is open to shift leads (owner decision 2026-10-17); after saving, the form offers Publish & Send Emails.

**Files Modified:**
- `frontend/src/pages/TipEntryFormPage.tsx`, `backend/src/app.ts`, `backend/src/routes/tip.routes.ts`

**Test Added:**
- `backend/src/__tests__/api/tip-entry.test.ts` ("a shift lead can publish the draft they saved"). Frontend has no unit test runner; verify live.

**Prevention:**
- Every form action needs a visible error path; dropdowns should offer only values the server will accept.

---

### 🟠 Bug #13: Used or expired sign-in links showed "An unexpected error occurred"
**Date Found:** 2026-10-30
**Severity:** Medium (UX; an employee couldn't tell what to do next)
**Status:** ✅ RESOLVED
**Found By:** Production logs, during the first week of real use (one occurrence on 2026-10-27)

**Symptoms:**
- Opening a sign-in link that was already used, expired or unknown showed a generic error, with no way forward.

**Root Cause:**
- `verifyMagicLink` throws clear errors with their own codes, but the error handler didn't list those codes, so they became a 500.

**Fix:**
- The error handler returns these as 400 with the real message. It's not a 401, because the API client treats that as signed out.
- The messages tell the person to request a new link, and the page has a Get a new link button.

**Files Modified:**
- `backend/src/middleware/error-handler.ts`, `backend/src/services/auth.service.ts`, `frontend/src/pages/VerifyPage.tsx`

**Test Added:**
- `backend/src/__tests__/api/magic-link-verify.test.ts`. Frontend has no unit test runner; verify live.

**Prevention:**
- A new error code needs a matching case in the error handler, or it reaches the user as a generic 500.

---

### 🟡 Bug #14: Cash page Expected left out Cash Tips, so drops showed Over
**Date Found:** 2026-10-31
**Severity:** High (incorrect reconciliation figures; tips and payouts were not affected)
**Status:** ✅ RESOLVED (10 saved counts corrected 2026-10-31, audit-logged; the one-time action has been removed)
**Found By:** Owner, reconciling Protagonist deposits (10/26: Expected $129.19, envelope also held $16.19 in Cash Tips)

**Root Cause:**
- Expected was only the entry's Cash in Register, but the envelope also holds the tip jar.

**Fix:**
- Expected is now Cash in Register + Cash Tips. A pool or older drop whose only cash is Cash Tips is now listed too.
- Added a Bills Only column (counted total without coins) for the bank deposit.
- Saved counts kept their old Expected, so a one-time, previewed Lambda action corrected only `expectedAmount` at Protagonist and Antagonist (total +$236.78; all other totals unchanged). It stayed out of `migrate` because it must not rerun.

**Files Modified:**
- `backend/src/services/cash-count.service.ts`, `backend/src/lambda.ts`, `frontend/src/pages/CashReconciliationPage.tsx`, `frontend/src/components/CashCountDialog.tsx`

**Test Added:**
- `backend/src/__tests__/api/cash-count.test.ts` (expected amount and deposit total)

**Prevention:**
- A figure saved as a snapshot doesn't follow a change in its formula: plan the correction of saved rows with the formula change.

---

### 🟠 Bug #15: Unknown email or rate-limited magic-link request returned a 500
**Date Found:** 2026-11-14
**Severity:** Medium (UX; an employee saw "An unexpected error occurred" instead of the reason)
**Status:** ✅ RESOLVED (deployed 2026-11-14; live check returns 400 with the message)
**Found By:** One-month performance review (Lambda log, 2026-11-07)

**Root Cause:**
- `requestMagicLink` throws `EMPLOYEE_NOT_FOUND`, `RATE_LIMIT_EMAIL` and `RATE_LIMIT_IP`, but the error handler had no case for them, so they fell through to the 500. Same pattern as Bug #13.

**Fix:**
- `EMPLOYEE_NOT_FOUND` → 400 (not 404: CloudFront rewrites 404 to index.html and would hide the message); rate limits → 429.

**Files Modified:**
- `backend/src/middleware/error-handler.ts`

**Test Added:**
- `backend/src/__tests__/api/magic-link-request.test.ts`

**Prevention:**
- Repeat of Bug #13: when a service throws a new error code, add its case to the error handler in the same change.

---

### 🟡 Bug #16: Edit Tip Entry Save stayed disabled after visiting New Tip Entry for the same date
**Date Found:** 2026-11-21
**Severity:** High (a manager couldn't correct a draft's role assignment)
**Status:** ✅ RESOLVED
**Found By:** Production (Pieces manager; reproduced by owner)

**Symptoms:**
- Edit screen showed the yellow "An entry already exists for this date" banner and Save Changes / Preview stayed grayed out.
- Repro: open New Tip Entry, pick the date of an existing draft (banner appears), leave via the nav, then Edit that draft.

**Root Cause:**
- The edit form disables the existing-pools query (`useTipPools(date, !isEdit)`), but a disabled React Query still returns cached data. The New Tip Entry visit cached that date's pools, which include the entry being edited, so the form treated the edit as a second pool and required an Event name.

**Fix:**
- Edit mode ignores the pools data outright.

**Files Modified:**
- `frontend/src/pages/TipEntryFormPage.tsx`

**Test Added:**
- None (no frontend test setup); verified live on the demo venue with the repro above.

**Prevention:**
- `enabled: false` doesn't hide cached data: gate the result, not just the fetch, when a query must not apply.

---

### 🟡 Bug #17: A shift lead who left a saved draft had no way back to publish it
**Date Found:** 2026-12-28
**Severity:** High (a venue's tip emails were held up for over a day)
**Status:** ✅ RESOLVED (deployed 2026-12-28; verified live on the demo venue)
**Found By:** Production (Antagonist crew reported a technical error with the 2026-12-26 entry)

**Symptoms:**
- The entry was saved but never published. An admin later published it normally (5 of 5 emails accepted).
- Logs: the save returned 201, no publish request followed, and there were no errors. The same connection signed in again 12 seconds later, and once more the next morning, without publishing.

**Root Cause:**
- For a shift lead, Publish & Send Emails existed only on the summary shown right after saving. Leaving it lost the only route to the draft: New Tip Entry just warned "An entry already exists for this date".
- Likely trigger (inferred, since clicks aren't logged): the browser's Back button, which shows the sign-in page although the person is still signed in. Reproduced locally; that page's behavior is unchanged.

**Impact:**
- One known entry (Antagonist, 2026-12-26). No data was lost and no amounts were wrong.

**Fix:**
- The same-date warning shows whether each entry is published, with Publish & Send Emails on drafts. `GET /tips/pools` now also returns each entry's `id` and `published`.
- Publishing refreshes all tip entry data, even when it fails, so an entry someone else just published stops offering the button.

**Files Modified:**
- `backend/src/services/tip-entry.service.ts`, `frontend/src/api/tips.ts`, `frontend/src/pages/TipEntryFormPage.tsx`, `frontend/src/types/index.ts`

**Test Added:**
- `backend/src/__tests__/api/tip-pools.test.ts` ("lets a shift lead find a draft again and publish it, once"). Frontend has no unit test runner; verified in a local browser: save, Back, sign in again, publish from the warning.

**Commit:** 29a9672 (2026-12-28)

**Prevention:**
- An action offered right after saving also needs a route that survives leaving the page.
