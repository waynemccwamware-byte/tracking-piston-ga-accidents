// The check that finds new accidents and changes on watched ones, then sends the pings.
// Run hourly by netlify/functions/poll.mjs (scheduled) and on demand by api.mjs (?op=refresh, throttled).
//
// Blobs keys (store tracking-piston-ga-accidents):
//   cases       {asOf, cases:{<ntsb>: slim case + fp}, prelims:{<P-reg-date>: prelim entry}}
//               every piston fixed-wing US case from the start gate (sinceFor: this year and last, from 01-Jan-2026),
//               plus prelim entries NTSB hasn't listed yet (v0.16); coveredFrom = the list is complete from this date (v0.24)
//   status      {lastRun, ok, error, counts, note}
//   users       [codes]                                    index of alert profiles
//   user/<code> {code, email, emailOn, rules, watches, log}  one alert profile (see api.mjs)

import {
  blobs, sinceFor, APP_URL, casesByEventDate, casesModified, caseByNumber, casesForTail, slimCase, isPiston, realTail, fingerprint,
  sendEmail, unsubUrl, manageUrl, CAP_DAY_ALL, CAP_DAY_PROFILE, caseLine, injuryText, reportPdf, fmtDate, tailKey, family, rowsOf,
  isTwin, notPart91, ntsbGet } from './common.mjs';
import { fetchFaaNotices, FAA_NOT_PISTON, FAA_PAGE, prelimId, probeFaa } from './faa-prelim.mjs';
import { buildPing } from './ping-email.mjs';

// v0.16 prelim entries: FAA preliminary notices (and Wayne's manual ones) for accidents NTSB hasn't listed yet.
// Shown with a PRELIM badge, left out of the key stats and trend, and dropped once NTSB lists a case with the
// same N-number and an event date within 3 days (or after 120 days).
export const PRELIM_MATCH_DAYS = 3, PRELIM_KEEP_DAYS = 120;
export function prelimFromNotice(n) {
  const fam = family(n.make, n.model);
  return { prelim: true, id: prelimId(n.reg, n.date), src: 'FAA', srcUrl: FAA_PAGE, entered: n.entered || '', date: n.date,
    reg: n.reg, make: n.make, model: n.model, city: n.city, st: n.st, type: n.type || 'ACCIDENT', fatal: !!n.fatal,
    brand: fam[0] || '', fam: fam[1] || '',
    // v0.60: the 01-Dec-2026 FAA layout adds these (absent from older notices and hand entries)
    ...(n.remark != null ? { nFatal: n.nFatal || 0, nSerious: n.nSerious || 0, nMinor: n.nMinor || 0, damage: n.damage || '',
      phase: n.phase || '', farPart: n.farPart || '', remark: n.remark || '' } : {}) };
}
export function prelimIsPiston(n) {
  const mk = String(n.make || '').toUpperCase();
  if (FAA_NOT_PISTON.test(mk)) return false;
  const fam = family(n.make, n.model);
  return isPiston({ cat: '', engType: '', make: n.make || '', model: n.model || '', fam: fam[1] || '' });
}
// v0.69 (Wayne, 08-Dec-2026): an injury upgrade pings. When NTSB raises a case's injury level (e.g. "not yet stated" to
// fatal: a fatal accident first listed without injuries never reached fatal-ping subscribers), subscribers whose ping
// rows match the new level get "Now FATAL" / "Now serious". Accidents from the last UPGRADE_DAYS days only (older ones
// update quietly); not for a case already pinged as fatal through its FAA prelim entry (viaPrelim) or already in the
// subscriber's ping log as fatal. Found by the hourly check, the full check (queued in blob "upgrades" for the next
// hourly check to send) and watched-case reads.
export const UPGRADE_DAYS = 60;
export const sevRank = c => c.fatal > 0 || /fatal/i.test(c.highest || '') ? 3 : c.serious > 0 || /serious/i.test(c.highest || '') ? 2 : c.minor > 0 || /minor/i.test(c.highest || '') ? 1 : 0;
const noneStated = c => !c.fatal && !c.serious && !c.minor && !c.highest;
export const upgradeOf = (o, c) => (o && c && sevRank(c) > sevRank(o)) ? { ntsb: c.ntsb, from: noneStated(o) ? 'injuries not yet stated' : injuryText(o), rank: sevRank(o) } : null;
const keepMarks = (o, c) => { if (o && o.viaPrelim) c.viaPrelim = o.viaPrelim; return c; };
const dayDiff = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;
const prelimLine = p => `${fmtDate(p.date)} ${p.reg} ${p.make} ${p.model}, ${p.city}${p.st ? ', ' + p.st : ''}`;

const US = s => !s || /^(US|USA|UNITED STATES)$/i.test(s);
const today = () => new Date().toISOString().slice(0, 10);

export const OTHER_TYPES = 'Other types (homebuilts, Maule, Pitts…)';   // same text as the page's OTHER
export function matchesRules(c, r) {
  if (!r) return false;
  const sev = c.fatal ? 'Fatal' : c.serious ? 'Serious' : c.minor ? 'Minor' : 'None';
  const row = rowsOf(r)[sev];   // v0.62: each severity row is on/off with its own types (none = all types)
  // v0.18: the page's "Other types" choice (any case outside GA Accident Stats' piston types) matches cases with no family
  return !!row && row.on && (!row.fams.length || row.fams.includes(c.fam || OTHER_TYPES));
}

const describeChange = (o, c) => {
  const bits = [];
  if (!o) return ['new NTSB case ' + c.ntsb];
  if (o.status !== c.status) bits.push(`status ${o.status || '—'} → ${c.status || '—'}`);
  if (o.profile !== c.profile && c.profile) bits.push(`${c.profile.toLowerCase()} report posted`);
  if (o.factual !== c.factual && c.factual) bits.push('factual report posted');
  if (o.docket !== c.docket && c.docket) bits.push('public docket opened');
  if (o.reportDate !== c.reportDate && c.reportDate) bits.push(`report dated ${fmtDate(c.reportDate)}`);
  if (!o.pc && c.pc) bits.push('probable cause published');
  else if (typeof o.pc === 'string' && o.pc && c.pc && o.pc !== c.pc)   // before v0.24 only a 1 was kept bits.push('probable cause revised');
  if (!o.closed && c.closed) bits.push('case closed');
  if (o.fatal !== c.fatal || o.serious !== c.serious || (o.highest !== undefined && o.highest !== c.highest)) bits.push(`injuries now ${injuryText(c)}`);
  // v0.24: nothing a pilot would call an update (Wayne, 26-Nov-2026) → [] and no ping; the new fingerprint is still kept
  return bits;
};

export async function runPoll(context, { silent = false, gapBudgetMs = 4000 } = {}) {
  const B = blobs(context);
  const started = new Date().toISOString();
  const status = { lastRun: started, ok: false, error: '', counts: {}, note: '' };
  if (!B.ok) { status.error = 'Blobs unavailable'; return status; }

  const state = (await B.get('cases')) || { asOf: null, cases: {}, backfillTo: null };
  const prior = state.cases || {};
  const now = { ...prior };
  const fresh = [], changed = [], upgrades = [];
  const day = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
  const T = today();
  const SINCE = sinceFor(T);
  // v0.24: the list is complete from coveredFrom on. A list made before v0.24 (start 01-Oct-2026) is filled back to the
  // start gate a month per run, newest month first, quietly. Only a case dated on or after coveredFrom that wasn't in
  // the list before pings as new, so a case from a month not filled in yet (e.g. one NTSB revised today) never does.
  if (!state.coveredFrom) state.coveredFrom = (state.backfillTo || state.backfillDone) ? '2026-10-01' : SINCE;
  if (state.coveredFrom < SINCE) state.coveredFrom = SINCE;
  const pingFrom = state.coveredFrom;   // fixed for this run, before this run's gap fill moves coveredFrom back

  // Every run stays inside the 30 s a scheduled function gets:
  //   a) backfill: until it reaches 14 days ago, the next 30 days of event dates from 01-Oct-2026 (silent)
  //   b) the last 14 days by event date (new cases; NTSB usually lists a case days after the event)
  //   c) cases NTSB created or revised in the last 2 days (catches changes to older cases in the list)
  // Pings only start once the backfill is done, so the first runs don't ping weeks of old accidents.
  const recentFrom = day(T, -14);
  // v0.16 fix: once the backfill has reached the recent window, it's done for good. Before this, the first run after
  // midnight UTC each day re-entered backfill mode for one day (the window moves on), which also made that run quiet.
  if (!state.backfillDone && state.backfillTo && state.backfillTo >= day(recentFrom, -3)) state.backfillDone = true;
  const backfilling = !state.backfillDone && (!state.backfillTo || state.backfillTo < recentFrom);
  const take = (raw, quiet) => raw.forEach(rc => {
    const c = slimCase(rc);
    if (!c.ntsb || c.date < SINCE || !US(c.country) || (c.mode && !/aviation/i.test(c.mode)) || !isPiston(c)) return;
    c.fp = fingerprint(c);
    const o = prior[c.ntsb];
    keepMarks(now[c.ntsb] || o, c);
    const up = upgradeOf(now[c.ntsb] || o, c);
    if (up && !backfilling) upgrades.push(up);
    now[c.ntsb] = c;
    if (quiet) return;
    // a new case usually comes back from both the event-date and the modified-date query: count it once (v0.16 fix)
    if (!o) { if (c.date >= pingFrom && !fresh.some(x => x.ntsb === c.ntsb)) fresh.push(c); }
    else if (o.fp !== c.fp && !changed.some(([, x]) => x.ntsb === c.ntsb)) changed.push([o, c]);
  });
  const errs = [];
  try {
    if (backfilling) {
      const from = state.backfillTo ? day(state.backfillTo, 1) : SINCE;
      const to = [day(from, 29), recentFrom].sort()[0];
      take(await casesByEventDate(from, to), true);
      state.backfillTo = to;
      if (to >= recentFrom) state.backfillDone = true;
      status.counts.backfill = `${from} to ${to}`;
    } else if (state.coveredFrom > SINCE) {
      // v0.24 gap fill, backwards, quiet: 30 days at a time before coveredFrom (not before the start gate).
      // v0.26: as many 30-day pieces as fit in ~4 s of the run (the scheduler stops waiting at ~15 s), not one an hour.
      const t0 = Date.now(), top = state.coveredFrom;
      while (state.coveredFrom > SINCE && Date.now() - t0 < gapBudgetMs) {
        const to = day(state.coveredFrom, -1), from = [day(state.coveredFrom, -30), SINCE].sort()[1];
        take(await casesByEventDate(from, to), true);
        state.coveredFrom = from;
      }
      status.counts.gapFill = `${state.coveredFrom} to ${day(top, -1)}`;
    }
  } catch (e) { errs.push('backfill: ' + e.message); }
  const quiet = backfilling;
  try { const raw = await casesByEventDate(recentFrom, T); take(raw, quiet); status.counts.recent = raw.length; }
  catch (e) { errs.push('recent: ' + e.message); }
  try { const raw = await casesModified(day(T, -2), T); take(raw, quiet); status.counts.modified = raw.length; }
  catch (e) { errs.push('modified: ' + e.message); }

  // v0.68: the rolling re-read of older cases (v0.66) moved to sweepStep below (daily, and on Check NTSB now)

  // 1b. FAA preliminary notices (the last 10 business days). The first read is quiet, so the notices already
  //     listed when this went live don't all ping at once.
  const prelims = { ...(state.prelims || {}) };
  try {
    // v0.60 (Wayne, 04-Dec-2026): while the FAA refuses the app, Wayne loads the notices file in his browser
    // (admin "Import FAA notices"); a check uses a newer import in place of the refused read.
    let ns, via = 'read';
    try { ns = await fetchFaaNotices(); }
    catch (fe) {
      const imp = await B.get('faa-import').catch(() => null);
      if (!imp || !imp.notices || (state.faaImportUsed && imp.at <= state.faaImportUsed)) throw fe;
      ns = imp.notices; via = 'import'; state.faaImportUsed = imp.at; state.faaImportAt = imp.at;
      status.counts.faaRead = 'refused: ' + fe.message;
    }
    let kept = 0;
    for (const n of ns) {
      if (!/ACCIDENT/.test(n.type) || !n.st || n.date < SINCE || !prelimIsPiston(n)) continue;
      const e = prelimFromNotice(n), old = prelims[e.id];
      prelims[e.id] = old ? { ...old, ...e, notified: old.notified, firstSeen: old.firstSeen } : { ...e, notified: !state.prelimSeeded, quietSeed: !state.prelimSeeded, firstSeen: started };
      kept++;
    }
    state.prelimSeeded = true;
    if (via === 'read') { state.faaFailSince = null; state.faaLastOk = started; }   // v0.39: shown on the page in gray
    status.counts.faa = `${ns.length} notices, ${kept} piston accidents` + (via === 'import' ? ' (imported by hand)' : '');
  } catch (e) {
    // v0.27: FAA refuses now and then; prelim entries already listed are kept. Flag it only after 3 hours of failures.
    state.faaFailSince = state.faaFailSince || started;
    status.counts.faa = 'not read this time: ' + e.message;
    // v0.58: every 6 hours (kept light while we ask the FAA), check the FAA's new export link and the old one (blob faa-probe; GET ?op=faa-probe)
    if (!state.faaProbeAt || Date.now() - Date.parse(state.faaProbeAt) > 6 * 3600e3) {
      state.faaProbeAt = started;
      try { await B.set('faa-probe', await probeFaa()); } catch (pe) { /* diagnostic only */ }
    }
    // v0.39 (Wayne, 27-Nov-2026): FAA refusals no longer count as a problem on the page; the page shows the last
    // successful FAA read in gray instead. The error stays in status.counts.faa and the function log for us.
  }
  status.error = errs.join('; ');
  // re-apply the piston test to stored cases, so a tightened rule also clears earlier entries
  // and drop cases from before the start gate (each 01-Jan the oldest year goes; watches check NTSB directly, so they keep working)
  Object.keys(now).forEach(k => { if (!isPiston(now[k]) || now[k].date < SINCE) delete now[k]; });
  // v0.59: clear stored registrations that aren't N-numbers ("NDEREGISTERED")
  Object.values(now).forEach(c => { if (c.reg && !realTail(c.reg)) c.reg = ''; });
  const seeding = backfilling;

  // prelim entries that NTSB now lists drop out; an NTSB case whose prelim already sent its fatal ping
  // doesn't ping again as new (prelims recorded quietly at the first FAA read let the NTSB case ping)
  const pingedViaPrelim = new Set();
  const nowList = Object.values(now);
  Object.keys(prelims).forEach(k => {
    const pr = prelims[k];
    // v0.61: NC/NX/NL/NR antiques match their plain N-number (FAA "N22122" = NTSB "NC22122", Aeronca, Flora IN)
    const bare = t => String(t || '').replace(/^N[CXLR](?=[1-9])/, 'N');
    const hit = nowList.find(c => bare(c.reg) === bare(pr.reg) && dayDiff(c.date, pr.date) <= PRELIM_MATCH_DAYS);
    if (hit) { if (pr.notified && pr.fatal && !pr.quietSeed) { pingedViaPrelim.add(hit.ntsb); now[hit.ntsb].viaPrelim = 1; } delete prelims[k]; return; }
    if (dayDiff(pr.date, T) > PRELIM_KEEP_DAYS) delete prelims[k];
  });
  const freshPrelims = seeding ? [] : Object.values(prelims).filter(pr => !pr.notified && pr.fatal);

  // 2. alert profiles
  const codes = (await B.get('users')) || [];
  const profiles = [];
  for (const code of codes.slice(0, 200)) { const p = await B.get('user/' + code); if (p) profiles.push(p); }

  // 3. watched N-numbers (and the tails of watched cases outside the list), five at a time
  const tails = new Set(), caseIds = new Set(), tailOf = new Map();
  profiles.forEach(p => (p.watches || []).forEach(w => { if (w.kind === 'tail') tails.add(w.tail); else { caseIds.add(w.id); if (w.tail) tailOf.set(w.id, w.tail); } }));
  const byCase = new Map();
  const cl = [...caseIds].slice(0, 60);
  for (let i = 0; i < cl.length; i += 5) {
    await Promise.all(cl.slice(i, i + 5).map(async n => {
      try { const r = await caseByNumber(n); let rc = r[0]; if (!rc) { const tw = tailOf.get(n); if (tw) rc = (await casesForTail(tw)).find(c => String(c.ntsbNumber).toUpperCase() === n); } if (rc) { const c = slimCase(rc); c.fp = fingerprint(c); byCase.set(n, c); } }
      catch (e) { byCase.set(n, null); }
    }));
  }
  status.counts.casesChecked = cl.length;
  // v0.66: a watched case just read fresh from NTSB also updates its row in the list (and so the key stats)
  byCase.forEach((c, n) => { if (c && now[n] && now[n].fp !== c.fp) { const up = upgradeOf(now[n], c); if (up) upgrades.push(up); now[n] = keepMarks(now[n], c); } });
  const byTail = new Map();
  const tl = [...tails].slice(0, 60);
  for (let i = 0; i < tl.length; i += 5) {
    await Promise.all(tl.slice(i, i + 5).map(async t => {
      try { byTail.set(t, (await casesForTail(t)).map(rc => { const c = slimCase(rc, t); c.fp = fingerprint(c); return c; })); }
      catch (e) { byTail.set(t, null); }
    }));
  }
  status.counts.tailsChecked = tl.length;

  // v0.69: injury upgrades to ping: this run's plus any the full check queued
  const queued = ((await B.get('upgrades')) || {}).list || [];
  const freshIds = new Set(fresh.map(c => c.ntsb)), upSeen = new Set(), upItems = [];
  for (const u of [...queued, ...upgrades]) {
    const c = now[u.ntsb];
    if (!c || upSeen.has(u.ntsb) || freshIds.has(u.ntsb) || sevRank(c) <= u.rank || c.date < day(T, -UPGRADE_DAYS)) continue;
    if (c.fatal > 0 && (c.viaPrelim || pingedViaPrelim.has(c.ntsb))) continue;
    upSeen.add(u.ntsb); upItems.push({ c, from: u.from });
  }
  status.counts.upgrades = upItems.length;

  // 4. pings
  let sent = 0;
  const dayKey = started.slice(0, 10);
  const sends = (await B.get('sends')) || {};
  if (sends.day !== dayKey) { sends.day = dayKey; sends.n = 0; }
  // v0.40: one email per check per profile, listing every item (ping-email.mjs builds it); each item is logged
  const logLine = it => it.kind === 'prelim' ? `FATAL (prelim): ${it.pr.make} ${it.pr.model} ${it.pr.reg} — ${prelimLine(it.pr)}`
    : it.kind === 'watch' ? `Watch ${it.w.kind === 'tail' ? it.w.tail : it.w.id}: ${it.what[0]} — ${caseLine(it.c)}`
    : it.kind === 'upgrade' ? `Now ${it.c.fatal > 0 ? 'FATAL' : injuryText(it.c)}: ${it.c.make} ${it.c.model} ${it.c.reg} — ${caseLine(it.c)}`
    : `${it.c.fatal > 0 ? 'FATAL' : 'New accident'}: ${it.c.make} ${it.c.model} ${it.c.reg} — ${caseLine(it.c)}`;
  const send = async (p, items) => {
    if (!items.length) return;
    const lines = items.map(logLine);
    const log = pre => { p.log = [...lines.map(t => ({ at: started, text: pre + t })), ...(p.log || [])].slice(0, 60); };
    // only confirmed addresses (profiles from before v0.11 have no emailVerified field and count as confirmed)
    if (silent || !(p.email && p.emailOn) || p.emailVerified === false) { log(''); return; }
    if (p.sentDay !== dayKey) { p.sentDay = dayKey; p.sentN = 0; }
    if (p.sentN >= CAP_DAY_PROFILE || sends.n >= CAP_DAY_ALL) { log('Not emailed (daily limit reached): '); return; }
    log('');
    try { const r = await sendEmail(p.email, buildPing(items, { unsub: unsubUrl(p), manage: manageUrl(p) })); if (r.ok) { sent++; p.sentN++; sends.n++; } } catch (e) { /* keep going */ }
  };

  for (const p of profiles) {
    let dirty = false;
    const items = [];
    if (!seeding) {
      for (const pr of freshPrelims) {
        if (matchesRules({ fatal: 1, fam: pr.fam, st: pr.st }, p.rules)) {
          items.push({ kind: 'prelim', pr });
          dirty = true;
        }
      }
      for (const c of fresh) {
        if (pingedViaPrelim.has(c.ntsb)) continue;
        const isFatal = c.fatal > 0;
        if (matchesRules(c, p.rules)) {
          items.push({ kind: 'new', c });
          dirty = true;
        }
      }
      // v0.69: injury upgrades (skip one this profile already got as fatal, e.g. from an FAA prelim before v0.69)
      for (const u of upItems) {
        if (!matchesRules(u.c, p.rules)) continue;
        if (u.c.fatal > 0 && u.c.reg && (p.log || []).some(l => /^(Not emailed[^:]*: )?(Now )?FATAL/.test(l.text) && l.text.includes(' ' + u.c.reg + ' —'))) continue;
        items.push({ kind: 'upgrade', c: u.c, from: u.from });
        dirty = true;
      }
    }
    for (const w of p.watches || []) {
      // candidates for this watch: the case itself, or every case on the tail
      let list = [];
      if (w.kind === 'case') {
        list = [byCase.get(w.id) || now[w.id]].filter(Boolean);
      } else {
        list = byTail.get(w.tail) || [];
      }
      w.fps = w.fps || {};
      const firstLook = !w.checked;
      for (const c of list) {
        const old = w.fps[c.ntsb];
        if (old && old.fp === c.fp) continue;
        const what = describeChange(old && old.c, c);
        if (!firstLook && !silent && what.length) {
          items.push({ kind: 'watch', c, w, what });
        }
        w.fps[c.ntsb] = { fp: c.fp, c: { status: c.status, profile: c.profile, factual: c.factual, docket: c.docket, reportDate: c.reportDate, pc: c.pc || '', closed: c.closed, fatal: c.fatal, serious: c.serious, highest: c.highest } };
        dirty = true;
      }
      if ((w.kind === 'tail' ? byTail.get(w.tail) : byCase.get(w.id)) != null) { w.checked = started; dirty = true; }
      const latest = list.slice().sort((a, b) => b.date.localeCompare(a.date))[0];
      if (latest) w.latest = { ntsb: latest.ntsb, date: latest.date, status: latest.status, reportDate: latest.reportDate, highest: injuryText(latest), mkey: latest.mkey, make: latest.make, model: latest.model };
    }
    // a case that's both new and on a watched N-number is listed once, as new
    const newIds = new Set(items.filter(i => i.kind === 'new' || i.kind === 'upgrade').map(i => i.c.ntsb));
    const one = items.filter(i => !(i.kind === 'watch' && newIds.has(i.c.ntsb)));
    if (one.length) { await send(p, one); dirty = true; }
    if (dirty) {
      // v0.51: write onto a fresh read, so a sign-in, settings change or delete made while this check ran isn't undone.
      // The check owns only the watch state, the ping log and the daily send count.
      const cur = await B.get('user/' + p.code).catch(() => null);
      if (cur) {
        const mine = new Map((p.watches || []).map(w => [w.kind + ':' + w.id, w]));
        cur.watches = (cur.watches || []).map(w => { const m = mine.get(w.kind + ':' + w.id); return m ? { ...w, fps: m.fps, checked: m.checked, latest: m.latest } : w; });
        cur.log = p.log; cur.sentDay = p.sentDay; cur.sentN = p.sentN;
        await B.set('user/' + p.code, cur);
      }
    }
  }

  if (sent) await B.set('sends', sends);
  if (queued.length && !silent) await B.set('upgrades', { list: [] });
  if (!silent) Object.values(prelims).forEach(pr => { pr.notified = true; });
  state.cases = now;
  state.prelims = prelims;
  state.asOf = started;
  await B.set('cases', state);
  status.ok = !status.error;
  status.counts = { ...status.counts, cases: Object.keys(now).length, prelims: Object.keys(prelims).length, fresh: fresh.length, changed: changed.length, profiles: profiles.length, pings: sent };
  status.note = seeding ? `Filling the list from ${fmtDate(SINCE)} (through ${fmtDate(state.backfillTo)}); pings start when it's done.`
    : state.coveredFrom > SINCE ? `Filling in earlier accidents: complete back to ${fmtDate(state.coveredFrom)}, going back to ${fmtDate(SINCE)} over the next few minutes.` : '';
  await B.set('status', status);
  return status;
}

// v0.68 (Wayne, 08-Dec-2026): the full check. Re-reads EVERY open case in the list with NTSB, one by one, because the
// hourly check only sees cases from the last 14 days and NTSB's modified-date list, and that missed WPR27FA039
// (N7217P: still "injuries not yet stated" and 15-Nov after NTSB's preliminary gave 3 fatal and 16-Nov).
// A run is spread over many short calls (a page call gets ~10 s): blob "sweep" = {startedAt, ids (left), total,
// updated, failed, doneAt}. Started by Check NTSB now (at most once every 30 minutes for everyone) and daily at
// ~03:00 Pacific by poll.mjs; poll.mjs also finishes a run a page left part done. Shares the hourly check's lock, so
// the two never write the list at once. Quiet: updates list rows (and so the key stats), sends no pings.
export async function sweepStep(context, { budgetMs = 4500, start = false, minGapMs = 30 * 60e3 } = {}) {
  const B = blobs(context);
  if (!B.ok) throw new Error('Blobs unavailable');
  const prog = sw => ({ total: sw.total || 0, left: (sw.ids || []).length, updated: sw.updated || 0, failed: sw.failed || 0, startedAt: sw.startedAt || null, doneAt: sw.doneAt || null });
  const lock = await B.get('lock');
  if (lock && lock.at && Date.now() - lock.at < 120e3) return { busy: true, ...prog((await B.get('sweep')) || {}) };
  await B.set('lock', { at: Date.now() });
  try {
    let sw = (await B.get('sweep')) || {};
    const running = sw.ids && sw.ids.length && Date.now() - Date.parse(sw.startedAt) < 3 * 3600e3;
    const state = (await B.get('cases')) || { cases: {} };
    const cases = state.cases || {};
    if (!running) {
      if (!start || (sw.doneAt && Date.now() - Date.parse(sw.doneAt) < minGapMs)) return { done: true, recent: true, ...prog(sw) };
      const ids = Object.values(cases).filter(c => !c.closed || c.v !== 2).sort((a, b) => b.date.localeCompare(a.date)).map(c => c.ntsb);
      sw = { startedAt: new Date().toISOString(), ids, total: ids.length, updated: 0, failed: 0, doneAt: null };
    }
    const SINCE = sinceFor(today()), t0 = Date.now();
    let changed = false;
    const ups = [];
    while (sw.ids.length && Date.now() - t0 < budgetMs) {
      const batch = sw.ids.splice(0, 6);
      await Promise.all(batch.map(async n => {
        try {
          const rc = (await caseByNumber(n, 4000))[0];
          if (!rc || !cases[n]) return;
          const c = slimCase(rc);
          if (!c.ntsb || c.date < SINCE || !US(c.country) || (c.mode && !/aviation/i.test(c.mode)) || !isPiston(c)) return;
          c.fp = fingerprint(c);
          const o = cases[n];
          keepMarks(o, c);
          const up = upgradeOf(o, c);
          if (up) ups.push(up);
          if (o.fp !== c.fp || o.date !== c.date || o.def !== c.def || o.damage !== c.damage) sw.updated++;
          // v0.70: save any difference (e.g. the Part and engine count, which don't count as an update)
          if (JSON.stringify(o) !== JSON.stringify(c)) changed = true;
          cases[n] = c;
        } catch (e) { sw.failed++; }
      }));
    }
    if (changed) { state.cases = cases; await B.set('cases', state); }
    if (ups.length) { const q = (await B.get('upgrades')) || { list: [] }; q.list = [...(q.list || []), ...ups].slice(-500); await B.set('upgrades', q); }
    if (!sw.ids.length) sw.doneAt = new Date().toISOString();
    await B.set('sweep', sw);
    return { done: !sw.ids.length, recent: false, ...prog(sw) };
  } finally { await B.set('lock', { at: 0 }); }
}

// v0.70 (Wayne, 08-Dec-2026): the key stats' 10-year trend, built from the NTSB API with this app's own rules
// (same piston test, Part 91, US accidents, singles/twins by engine count), so trend and counts always match.
// Replaces site/data/trend.json (GA Accident Stats' listed types only). Built a month of event dates at a time:
// blob "trend-build" {next: 'YYYY-MM', to: 'YYYY-12', y: {year: {S, T, A, q:[4 fatal by quarter]}}}; when done,
// blob "trend" = {source, builtAt, from, last, years: {S: {year: fatal}, T: {...}}, acc: {year: all accidents}, qshare}.
// Driven by the page (op=trend-step) when no current trend exists, and yearly by poll.mjs (from 01-Feb, for the
// year just ended). One step at a time (lock "trend-lock").
export const TREND_RULES = 2;   // bump when the counting rules change: the trend is rebuilt
export const TREND_FROM = 2009;   // NTSB changed its data collection in 2009 (Wayne); Jan-2008 answers 500 anyway
export const trendLastFull = () => { const n = new Date(), y = n.getUTCFullYear(); return n.getUTCMonth() >= 1 ? y - 1 : y - 2; };
// One month (or one week of it, wk 0-3) of event dates. US and foreign aviation cases run ~100-250 a month, under
// NTSB's 1,000-case page. ~3 s a call (probed 08-Dec-2026).
async function monthCases(y, m, ms, wk = null) {
  const mm = String(m).padStart(2, '0'), end = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const d0 = wk == null ? 1 : wk * 7 + 1, d1 = wk == null || wk === 3 ? end : wk * 7 + 7;
  const r = await ntsbGet('https://api.ntsb.gov/public/api/Common/v2/GetCasesByDateRange/',
    { startDate: `${mm}/${String(d0).padStart(2, '0')}/${y}`, endDate: `${mm}/${String(d1).padStart(2, '0')}/${y}`, mode: 'aviation' }, ms);
  if (r.length >= 1000) throw new Error(`NTSB returned a full page for ${y}-${mm}; the trend needs paging`);
  return r;
}
export async function trendStep(context, { budgetMs = 4000, force = false } = {}) {
  const B = blobs(context);
  if (!B.ok) throw new Error('Blobs unavailable');
  const last = trendLastFull();
  const cur = await B.get('trend');
  if (cur && cur.last >= last && cur.rules === TREND_RULES && !force) return { done: true, last: cur.last, builtAt: cur.builtAt };
  const lock = await B.get('trend-lock');
  if (lock && lock.at && Date.now() - lock.at < 60e3) { const b = (await B.get('trend-build')) || {}; return { busy: true, next: b.next || null, last }; }
  await B.set('trend-lock', { at: Date.now() });
  try {
    let b = (await B.get('trend-build')) || null;
    if (!b || b.to !== `${last}-12` || b.from !== TREND_FROM || b.rules !== TREND_RULES || force && !b.forced) b = { rules: TREND_RULES, from: TREND_FROM, next: `${TREND_FROM}-01`, to: `${last}-12`, y: {}, forced: !!force };
    const t0 = Date.now();
    // A month NTSB fails twice (Jan-2008 answered 500, 08-Dec-2026) is read a week at a time; a week that fails
    // twice is skipped and listed in gaps (shown in the chart's note).
    b.fails = b.fails || {}; b.gaps = b.gaps || [];
    while (b.next <= b.to && Date.now() - t0 < budgetMs) {
      const [y, m] = b.next.split('-').map(Number);
      const key = b.wk == null ? b.next : `${b.next} wk${b.wk + 1}`;
      let raw;
      try { raw = await monthCases(y, m, 6000, b.wk); }
      catch (e) {
        b.fails[key] = (b.fails[key] || 0) + 1;
        if (b.fails[key] < 2) break;                                  // try again next step
        if (b.wk == null) { b.wk = 0; break; }                        // read this month a week at a time
        b.gaps.push(key); raw = [];                                   // give up on this week
      }
      const Y = b.y[y] = b.y[y] || { S: 0, T: 0, A: 0, q: [0, 0, 0, 0] };
      b.seen = b.seen || {};
      for (const rc of raw) {
        const c = slimCase(rc);
        if (!c.ntsb || b.seen[c.ntsb] || !US(c.country) || (c.mode && !/aviation/i.test(c.mode)) || !isPiston(c)) continue;
        if (c.type && !/accident/i.test(c.type)) continue;
        if (notPart91(c) || !c.date.startsWith(b.next)) continue;
        b.seen[c.ntsb] = 1;
        Y.A++;
        if (c.fatal > 0) { if (isTwin(c)) Y.T++; else Y.S++; Y.q[Math.floor((m - 1) / 3)]++; }
      }
      if (b.wk != null && b.wk < 3) { b.wk++; continue; }
      b.wk = null; b.seen = {};
      b.next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
    }
    if (b.next > b.to) {
      const years = { S: {}, T: {} }, acc = {};
      for (let y = TREND_FROM; y <= last; y++) { const Y = b.y[y] || { S: 0, T: 0, A: 0 }; years.S[y] = Y.S; years.T[y] = Y.T; acc[y] = Y.A; }
      const shares = [];
      for (let y = last - 9; y <= last; y++) { const Y = b.y[y]; const n = Y ? Y.q.reduce((a, v) => a + v, 0) : 0; if (n) shares.push(Y.q.map(v => v / n)); }
      const qshare = [0, 1, 2, 3].map(q => Math.round(shares.reduce((a, s) => a + s[q], 0) / shares.length * 1e4) / 1e4);
      const t = { source: 'NTSB Public API (GetCasesByDateRange), this app\'s piston test, US, Part 91, accidents', builtAt: new Date().toISOString(), rules: TREND_RULES, from: TREND_FROM, last, years, acc, qshare, gaps: b.gaps };
      await B.set('trend', t);
      await B.del('trend-build');
      return { done: true, last, builtAt: t.builtAt };
    }
    await B.set('trend-build', b);
    return { done: false, next: b.next, wk: b.wk, from: `${TREND_FROM}-01`, to: b.to, fails: Object.keys(b.fails).length, gaps: b.gaps };
  } finally { await B.set('trend-lock', { at: 0 }); }
}

export { tailKey };
