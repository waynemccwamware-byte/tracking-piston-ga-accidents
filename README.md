# Tracking Piston GA Accidents

GeezerGeek Pilot app (draft v0.1, 25-Nov-2026). New US piston fixed-wing accidents from NTSB by
calendar year (this year and last, from 01-Jan-2026; v0.24), a ping on every fatal accident, other pings by severity / type / state, and watches on an
NTSB case or an N-number that ping when NTSB adds or changes something.

Live: https://tracking-piston-ga-accidents.netlify.app/ · Netlify deploys from `main`, publish dir `site/`.
Sister app: GA Accident Stats (https://piston-ga-stats.netlify.app/), linked both ways.

## Files

| Path | What |
|---|---|
| `site/index.html` | the page (App Conventions skeleton; footer blocks written by the Control Panel's `tools/ggp-footer`) |
| `netlify/functions/poll.mjs` | scheduled hourly at :23 UTC: runs the check (`netlify/lib/poll-core.mjs`) |
| `netlify/functions/api.mjs` | page calls: feed, alert profiles, watch lookups, test ping, on-demand check |
| `netlify/lib/common.mjs` | Blobs client, NTSB API calls, case shaping, piston test and type families, email sending (Resend) |

No npm packages and no build step (App Conventions §1).

## Settings on the Netlify site

- `NTSB_API_KEY` (secret, Functions scope): Wayne's developer.ntsb.gov key, same as on piston-ga-stats.
- `RESEND_API_KEY` (secret): Resend API key for email pings (free plan 3,000 a month, 100 a day).
- `PING_FROM` (optional): sender once a domain is verified in Resend; until then the sender is
  onboarding@resend.dev, which Resend delivers only to the Resend account's own address.
  (ntfy push was dropped 25-Nov-2026: its iPhone app showed pings only inside the app.)

## Storage (Netlify Blobs, store `tracking-piston-ga-accidents`)

`cases` (the list), `status` (last check), `users` (profile codes), `user/<code>` (one alert profile:
rules, email, watches with what was last seen, recent pings).

## How the check works

1. Ask NTSB (Common/v2/GetCasesByDateRange, mode=aviation) for the last 14 days of event dates and for cases revised in the last 2 days (Common/v1/GetCasesByModifiedDateRange); first runs backfill from the start gate, 30 days a run, without pinging.
   Start gate (v0.24): 01-Jan of last year, never before 01-Jan-2026 (`sinceFor` in common.mjs); each 01-Jan the oldest year drops off.
   `cases.coveredFrom` = the list is complete from that date. The v0.23 list (from 01-Oct-2026) is filled back to the
   gate 30 days per run, newest month first, quietly. Only a case dated on or after coveredFrom (as it stood at the start
   of the run) that wasn't in the list before pings as new, so a not-yet-filled month never pings.
   Watch pings go out only for a change a pilot would call an update (status, report, docket, probable cause published
   or revised, case closed, injuries); a fingerprint change with none of those is stored without a ping.
2. Keep US cases where NTSB lists an airplane with a reciprocating engine, or, without an engine type,
   a model in GA Accident Stats' piston families (port of `build/families.py`).
3. New cases ping profiles whose rules match (fatal always, unless turned off). The very first run fills
   the list without pinging.
4. Each watched N-number is asked for by tail (`GetAviationCasesFiltered?aircraftRegistrationNumber=`,
   checked 22-Nov-2026); each watched case by number (Aviation/v1/GetAviationCase?ntsbNumber=, checked 25-Nov-2026). A change in status, report type, factual report, docket, report date, probable cause, closure or injury counts pings.

## Email pings (v0.11)

- A new address gets a confirm-your-email link; nothing else is sent to it until the link is clicked
  (profiles saved before v0.11 count as confirmed).
- Every ping and test email ends with a one-click stop link (`?op=unsub`).
- Caps: 12 emails per profile per day and 90 in all per day (Resend free plan: 100 a day); pings over
  a cap are logged in the profile as "Not emailed (daily limit reached)".
- Sender: pings@alerts.wamware.com (domain verified in Resend 25-Nov-2026). `PING_FROM` overrides it.

## Fatal accidents vs. trend

Superseded: see "Key stats" below (v0.70 builds the trend from the NTSB API; site/data/trend.json and
tools/build-trend.py were removed).

## Open items

- FAA preliminary notices (next-day, 10 business days kept): no stable machine-readable URL found yet
  (ASIAS page answered 503 on 25-Nov-2026; faa.gov shows an embedded dashboard).
- Public version: alert profiles are keyed by a code only (like Day's Flight Schedule's sync code).
  A public tool should add a sign-in and a real email sender.
- Mexico and Canada: later.

## Prelim entries (v0.16, 25-Nov-2026)

- **FAA preliminary notices.** The hourly check also reads the CSV export of the FAA's Preliminary Accident and Incident
  Notices dashboard (`netlify/lib/faa-prelim.mjs`; https://explore.dot.gov/t/FAA/views/PrelimininaryAccidentandIncidentReportData/DetailedNotices.csv,
  no sign-in, checked 25-Nov-2026). It covers notices entered in the last 10 business days. The export copies the
  dashboard layout: one notice is ~7 lines joined by `UniqueID`. If the header changes, the check records
  "FAA notices: … layout changed" in its status and carries on.
- Kept: US (state given), event type ACCIDENT, event date from the start gate, and piston airplanes by the same test as
  NTSB cases (`isPiston`) plus an FAA make deny list (`FAA_NOT_PISTON`: helicopters, balloons, drones, HondaJet…).
- Stored in Blobs `cases.prelims` keyed `P-<N-number>-<event date>`. Dropped when NTSB lists a case with the same
  N-number and an event date within 3 days, or after 120 days.
- The page shows them with a PRELIM badge; they are left out of the key stats and trend. No automatic watch
  (Wayne, 25-Nov-2026); a prelim row offers "Watch <N-number>".
- Pings: a fatal prelim entry sends the fatal ping (and matches "other new accidents" rules as Fatal); its NTSB case then
  doesn't ping again as new. The first FAA read was quiet, so the notices already listed then didn't ping; their NTSB
  cases ping as usual.
- **Manual entries** (owner only): section 1, "Add a prelim entry". Owner = profile whose code's SHA-256 is in
  `OWNER_HASHES` in `api.mjs` (Wayne's profile). Ops `prelim-add`, `prelim-del`.
- Also fixed in v0.16: a new NTSB case returned by both the event-date and modified-date queries counted (and
  pinged) twice.
- Also fixed in v0.16: once the first backfill reached the recent window it's marked done (`backfillDone`); before,
  the first run after midnight UTC each day re-entered backfill mode for one day, and that run sent no pings.

## Key stats and chart (v0.33)

One calendar year at a time (year picker when the list holds two; before 15-Jan the page opens on last year).
All pistons / All singles / All twins (remembered). From v0.70 (Wayne, 08-Dec-2026) they count every US piston
airplane in the list, every make and homebuilts included, Part 91 (blank Part counts); twins by NTSB's engine count
(else GA Accident Stats' twin families). Before v0.70 they counted only GA Accident Stats' listed types, which was
about 60% of AOPA's non-commercial fixed-wing fatal count. Two numbers (fatal accidents, accidents) and a small chart
of fatal accidents a year: the 3-year average from 2011 to the last full year and the selected year's quarters as
dots at a seasonally adjusted yearly pace (count ÷ the quarter's average share of a year's fatal accidents, last ten
full years); solid once a quarter ended 14+ days ago, open while it's under way. Y axis from 0; the selected year
gets ~a fifth of the width. No "better/worse than trend" text for now (Wayne, 26-Nov-2026).
The trend is blob `trend` (`years.S` / `years.T` fatal accidents a year 2009 on (NTSB changed its data collection in 2009), `acc` all accidents, `qshare`),
built by poll-core.mjs `trendStep` from the NTSB API (GetCasesByDateRange, a month per step) with the app's own
rules. Built automatically by the scheduler each year from 01-Feb for the year just ended, and by the page (op=trend /
op=trend-step) if none exists. No January rebuild by hand any more.
The Part comes from NTSB's ownerOperators[].regulationFlightConductedUnder and the engine count from
aircraftNumberOfEngines (v0.70; before that the Part was read from a field NTSB never fills, so Part 135/137
accidents were counted). Cross-check 08-Dec-2026: fatal accidents 146 (2022), 143 (2023), 127 (2024), about 92% of
AOPA McSpadden non-commercial fixed-wing (157, 156, 139), same 11% drop 2023 to 2024.

## Forgot my code (v0.48, 03-Dec-2026) — superseded by v0.51 below

- "Forgot your code?" under "use an existing code" in Pings: the user enters their email; `POST ?op=recover` emails the
  code of every profile whose **confirmed** address matches, each with a `?code=` link that restores it on that device
  (the page loads the profile, then removes `code` from the address bar). The answer is the same whether or not a
  profile exists. Limits: one request per address every 2 minutes, 20 recovery emails a day in all (Blob `recover`).
- Fix: on page load the saved code was forgotten after *any* failed profile fetch (network blip, server error), which
  could lose a user's code. Now it's forgotten only when the server says the profile doesn't exist (404/400).

## One-step signup and funnel counts (v0.50, 03-Dec-2026) — superseded by v0.51 below

- Pings section with no profile: an email box and **Ping me** (`POST ?op=signup`). A new address gets a new profile
  (fatal pings on) and the confirm link; the confirm page's "Open" link carries `?code=`, so the profile opens in
  whatever browser the email app uses. If the address already has a confirmed profile, no new profile is made and the
  code-link email is sent instead (the page says so, which does reveal that the address is registered). "Get my pings
  by email" (= recover) and "enter a code" sit under it. Shared limits with recover: one request per address every
  2 minutes, 40 a day in all.
- `?op=subscribers` also returns `funnel: {profiles, withEmail, confirmed}` (numbers only) to see where setup stalls.
- `?op=profile-new` is kept on the server but no longer used by the page.

## Accounts by email address (v0.51, 03-Dec-2026)

Why: the old 12-character profile code lived only in the browser. On iPhone, Safari, Chrome, Gmail's browser and the
Control Panel's pop-up each keep their own storage (and iOS can clear it), so codes got lost, and setup took five steps.

- **The account is the email address.** Pings section, signed out: one email box and **Ping me**. `POST ?op=signin`
  emails a 6-digit code (also in the subject line) and a link, both good for 30 minutes. A new address gets an
  account; a known one is signed in. Same answer either way.
- **Sign in** by typing the code (works in any browser, including the Control Panel's pop-up) or tapping the link
  (`#s=<id>.<token>`, token after # so it never reaches a server log). `POST ?op=verify` returns a session
  (`<id>.<token>`, kept in localStorage `tpga-session`, sent as header `X-Session`) that lasts until Sign out.
  Verifying also confirms the address, so pings start then. 5 wrong codes and the code is dead.
- **Manage my pings** link in every ping email (`#m=<id>.<mtoken>`) signs in the same way.
- **Signed in:** settings save as you change them (no Save button), "Send pings" untick = pause, Send a test ping,
  Sign out, Delete my account and address (`POST ?op=delete`).
- **Storage:** `user/<id>` (the old code kept as an internal id, never shown), `sess/<id>` (session hashes, up to 20
  devices), `emails` {sha256(address): id}, `counts` (daily funnel), `signin-limits`.
- **Limits:** one sign-in email per address a minute, 40 a day in all (Resend free plan 100 a day; pings capped at 90).
- **Admin** (prelim entries): by address hash (`OWNER_EMAILS` in api.mjs), not code. Wayne's address is left out of the funnel
  (`accounts`, `last30`) but still counted in `subscribers`.
- **Funnel:** `?op=subscribers` → `funnel: {accounts, last30: {new, confirmed, back}, countedFrom}` (numbers only).
- **Migration (once, on first call after deploy; `schema` = 2):** saves every old profile to `backup-v1`; profiles
  with a confirmed address become accounts (same address merged, watches combined); profiles never confirmed are
  deleted; `codemap` maps old codes to accounts. A browser still holding an old code is signed in automatically
  (`POST ?op=migrate`) until 01-Feb-2027 — remove that op and `codemap` after then. Old stop links keep working.
- **poll-core** now writes each profile onto a fresh read (watch state, ping log, send count only), so a sign-in or
  settings change made during a check isn't undone.
- Removed: `profile-new`, `recover`, `signup`, `confirm-again`, code-based access.

## The emailed link signs in the page that asked (v0.54, 04-Dec-2026)

On iPhone, Gmail opens links in Chrome (or its own browser), so the link used to sign in the wrong browser. Now
`op=signin` returns a request id (`rid`, blob `req/<rid>`); the asking page keeps it in localStorage `tpga-pending`
(survives a reload) and calls `POST ?op=waiting {rid}` every 3 s while in view, and at once when the page comes back
into view. Verifying (link or code) marks the request approved; the waiting page then gets its own session. The
browser the link opened in is signed in too. Works across devices (ask on the Mac, tap the link on the phone).

## Code demoted (v0.55, 04-Dec-2026)

Sign-in email: subject "Sign in to Tracking Piston GA Accidents", the link first, the 6-digit code on one line at the
bottom. Waiting page: "Check your email … and tap the link", with a small "enter the code instead" that opens the code
box. The code stays as the fallback for when the asking page is gone by the time the link is tapped.

## One set of severity boxes (v0.56, 04-Dec-2026)

"Ping me for new accidents (piston fixed-wing, US) that are: Fatal · Serious · Minor · No injuries", the type picker,
then "Plus any change on my watch list". The "Every fatal accident" line and the "Other new accidents that match"
master box are gone. The page shows Fatal ticked when the stored rule has `fatal` on (older accounts) and saves
`{fatal:false, newOn: sev.length > 0, sev}`, which pings the same accidents (prelims included) through `matchesRules`.

## Test ping lists the settings (v0.57, 04-Dec-2026)

`op=test` adds a "Your ping settings now" block above the sample: sent to, pings on/paused, new-accident severities
(read the same way as the page's boxes), aircraft types, watch list (first 12).

## FAA export check (v0.58, 04-Dec-2026)

The FAA page (updated 01-Dec-2026) now links a new export, view `faa_ai_prelim`
(`https://explore.dot.gov/t/FAA/views/faa_ai_prelim/faa_ai_prelim.csv`). While the old view keeps failing, the
check tries both links every 6 hours with the app's own User-Agent (no disguised clients) and stores the
answers in blob `faa-probe` (status, content type, first 1,500 characters); read them at `GET ?op=faa-probe`.
Next step depends on the answer: new link works → write a reader for its layout; both refused → Wayne's email to
the FAA contact, and an admin import button.

## Balloons and non-N-number registrations (v0.59, 04-Dec-2026)

- Balloon makers (`BALLOON_MAKE` in common.mjs: Aerostar International, Kubicek, Cameron, Lindstrand, Ultramagic, Head,
  Firefly, Thunder & Colt…) are out when NTSB's first notice has no category yet. Seen: RX-7 Rio Rancho NM and BB85Z
  Petaluma CA, 28-Nov-2026. Stored cases are re-tested each run, so they drop out at the next check.
- `realTail`: only real N-numbers (incl. NC/NX/NL/NR) count as a registration; "DEREGISTERED" etc. become none (was
  shown as "NDEREGISTERED", ERA27LA055). Stored cases are cleaned each run.

## Import FAA notices by hand (v0.60, 04-Dec-2026)

While the FAA's edge refuses the app (403 "Access Denied" from errors.edgesuite.net on both the old and new export,
04-Dec-2026), the admin downloads the notices file in a browser and loads it under "Import FAA notices (admin only)".
`POST ?op=faa-import {csv, name}` (admin session) parses it with `noticesFromCsv` and stores blob `faa-import`; the page
then runs a check (`op=refresh`), which uses a newer import in place of the refused read (`state.faaImportUsed`).
Status line: "FAA notices imported dd-mmm-yyyy hh:mm". No scheduled download from Wayne's Mac: that would be the same
automated access the FAA refuses; we've asked the FAA instead (Anne Torgerson, 27-Nov and 04-Dec-2026).

FAA's 01-Dec-2026 layout (faa_ai_prelim.csv, one row per notice) is read by `noticesFromRows`; the old grouped layout
still works. The new one adds injury counts (crew, cabin, passengers, ground, unknown → `nFatal/nSerious/nMinor`),
damage, flight phase, FAR part and FAA's one-line description (`remark`, turned into sentence case, so proper nouns
come out lower case, e.g. "gulf of america"). Prelim rows and pings show the fatal count and the description. The
hourly read now tries the new export link. Tested on Wayne's 04-Dec-2026 download: 184 notices, 47 accidents, 35 kept
as piston airplanes; all 12 left out were right (helicopters, L-39, King Air, 737, RX-7 balloon, P210 crash in Italy).

## Ping rules: one row per severity (v0.62, 04-Dec-2026)

Rules are `{ rows: { Fatal|Serious|Minor|None: { on, fams } } }`: tick a severity to turn it on; its own type picker
(shown only when on) limits it to some types, or "All types" when none are picked. Wayne's example: Fatal on, all
types; Serious on, Cirrus (all) + Diamond (all); Minor and No injuries off. `rowsOf` (common.mjs, copied in the page)
reads older shapes: `fatal` → Fatal on, all types; `newOn` → each listed severity (all four if none) on with the old
shared type list. `matchesRules` uses only the rows; prelims match as Fatal. The picker summary shows whole makes as
"Diamond (all)". Test pings list "New accidents: Fatal: all types; Serious: SR20, SR22, …".

v0.64 (Wayne, 04-Dec-2026, "more rather than less"): severities ticked under the old master box count as on even if
the master box (`newOn`) was off; `newOn` with none ticked still means all four.
