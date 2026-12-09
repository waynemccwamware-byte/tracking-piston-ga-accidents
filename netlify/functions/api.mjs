// Tracking Piston GA Accidents: the page's server calls.
//
// v0.51 (Wayne, 03-Dec-2026): the account is the email address. No codes on screen.
//   Sign-in: POST ?op=signin {email} emails a 6-digit code and a link; POST ?op=verify trades either one (or the
//   "Manage my pings" token in every ping email) for a session that stays until Sign out. Verifying also confirms the
//   address, so pings start then. A new address gets an account on its first sign-in request; the answer is the same
//   whether or not the address was known.
//   Each profile keeps its old 12-character code as an internal id (user/<id>); it is never shown.
//
//   GET  ?op=feed                     accident list + last check status
//   GET  ?op=subscribers              subscriber count and setup funnel (numbers only; Open Counts page)
//   GET  ?op=tail&q=N12345 · ?op=case&n=…   NTSB lookups for the watch list
//   POST ?op=refresh                  run the check now (at most once every 10 minutes)
//   POST ?op=signin  {email}          send the sign-in email
//   POST ?op=verify  {email, otp} | {id, lt} | {id, mt}  -> {session, profile}
//   POST ?op=waiting {rid}            the page that asked polls this; once the emailed link is tapped anywhere
//                                     (another browser or device), it gets its session too (v0.54)
//   POST ?op=migrate {code}           a browser still holding a pre-v0.51 code gets a session (until 01-Feb-2027)
//   GET  ?op=unsub&code=…&t=… · ?op=confirm&code=…&t=…   links in emails already sent (HTML page)
//   With header X-Session: <id>.<token>:
//   GET/POST ?op=profile   POST ?op=test   POST ?op=signout   POST ?op=delete   POST ?op=prelim-add / prelim-del (admin)
//
// Storage: user/<id> profile · sess/<id> session hashes · emails {sha256(email): id} · counts (daily funnel) ·
// schema (2 = v0.51 accounts) · backup-v1 (profiles as they were before the v0.51 migration) · codemap {old code: id}

import { rowsOf, SEVS } from '../lib/common.mjs';
import { ntsbGet, blobs, json, page, apiUrl, unsubUrl, manageUrl, casesForTail, caseByNumber, slimCase, tailKey, sendEmail, emailReady, APP_URL, sinceNow, fmtDate } from '../lib/common.mjs';
import { runPoll, sweepStep, trendStep, trendLastFull } from '../lib/poll-core.mjs';
import { buildPing } from '../lib/ping-email.mjs';
import { prelimId, stateCode, noticesFromCsv } from '../lib/faa-prelim.mjs';
import { family } from '../lib/common.mjs';

const sha = async t => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map(b => b.toString(16).padStart(2, '0')).join('');
const norm = e => String(e || '').trim().toLowerCase();
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/;
// admin (prelim entries) and left out of the funnel counts: Wayne's address, by hash
const OWNER_EMAILS = new Set(['8d985e3be5d7073a1b5cbd5c35329e30b3e529ea57038e6c4396f85e9b6a0db1']);
let ownerCache = new Map();
const ownerOf = async email => { const e = norm(email); if (!ownerCache.has(e)) ownerCache.set(e, OWNER_EMAILS.has(await sha(e))); return ownerCache.get(e); };
const isOwner = p => !!(p && p._owner);

const ALPH = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;
const rnd = (n, a = ALPH) => { const b = new Uint8Array(n); crypto.getRandomValues(b); return [...b].map(x => a[x % a.length]).join(''); };
const TOK = 'abcdefghijkmnpqrstuvwxyz23456789';
const newId = () => `${rnd(4)}-${rnd(4)}-${rnd(4)}`;
const otp6 = () => { const b = new Uint32Array(1); crypto.getRandomValues(b); return String(b[0] % 1e6).padStart(6, '0'); };
const SIGNIN_MIN = 30;           // the code and link last 30 minutes
const SIGNIN_TRIES = 5;          // wrong codes before it must be sent again
const SIGNIN_GAP_S = 60;         // one sign-in email per address a minute
const SIGNIN_DAY = 40;           // sign-in emails a day in all (Resend free plan: 100 a day, pings capped at 90)
const MIGRATE_UNTIL = '2027-02-01';

const pub = (p, extra = {}) => ({
  email: p.email || '', emailOn: !!p.emailOn, emailReady: emailReady(), owner: isOwner(p),
  rules: p.rules, log: (p.log || []).slice(0, 30), created: p.created || null,
  watches: (p.watches || []).map(w => ({ kind: w.kind, id: w.id, tail: w.tail, label: w.label || '', added: w.added, checked: w.checked || null, latest: w.latest || null })),
  ...extra,
});

function cleanRules(r) {
  return { rows: rowsOf(r && typeof r === 'object' ? r : {}) };   // v0.62: one row per severity (older shapes converted)
}

function mergeWatches(oldW, inW) {
  const old = new Map((oldW || []).map(w => [w.kind + ':' + w.id, w]));
  return (Array.isArray(inW) ? inW : []).slice(0, 50).map(w => {
    const kind = w.kind === 'case' ? 'case' : 'tail';
    const id = kind === 'tail' ? tailKey(w.id) : String(w.id || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 14);
    const tail = tailKey(w.tail || (kind === 'tail' ? id : ''));
    if (!id || !/^N[1-9][0-9A-Z]{0,4}$/.test(tail)) return null;
    const prev = old.get(kind + ':' + id);
    return prev ? { ...prev, label: String(w.label || prev.label || '').slice(0, 80) }
      : { kind, id, tail, label: String(w.label || '').slice(0, 80), added: new Date().toISOString() };
  }).filter(Boolean);
}

// ---- daily funnel counts (numbers only; Wayne's own address left out) ----
async function count(B, what, email) {
  if (await ownerOf(email)) return;
  const c = (await B.get('counts')) || { d: {} };
  const day = new Date().toISOString().slice(0, 10);
  c.d[day] = c.d[day] || { new: 0, confirmed: 0, back: 0 };
  c.d[day][what] = (c.d[day][what] || 0) + 1;
  const keep = Object.keys(c.d).sort().slice(-400);
  c.d = Object.fromEntries(keep.map(k => [k, c.d[k]]));
  await B.set('counts', c);
}

// ---- v0.51 migration: codes -> email accounts (runs once) ----
async function migrate(B) {
  if ((await B.get('schema')) === 2) return;
  const ids = (await B.get('users')) || [];
  const all = (await Promise.all(ids.map(id => B.get('user/' + id).catch(() => null)))).filter(Boolean);
  await B.set('backup-v1', { at: new Date().toISOString(), users: ids, profiles: all });
  const groups = new Map();
  for (const p of all) {
    if (!p.email || p.emailVerified === false) continue;   // never confirmed: could never ping
    const e = norm(p.email);
    if (!groups.has(e)) groups.set(e, []);
    groups.get(e).push(p);
  }
  const index = {}, codemap = {}, keep = [];
  for (const [e, ps] of groups) {
    ps.sort((a, b) => (b.watches || []).length - (a.watches || []).length || String(a.created || '').localeCompare(String(b.created || '')));
    const m = ps[0];
    const seen = new Set((m.watches || []).map(w => w.kind + ':' + w.id));
    for (const o of ps.slice(1)) {
      for (const w of o.watches || []) { const k = w.kind + ':' + w.id; if (!seen.has(k)) { seen.add(k); (m.watches = m.watches || []).push(w); } }
      m.log = [...(m.log || []), ...(o.log || [])].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 60);
    }
    m.emailVerified = true;
    m.etoken = m.etoken || rnd(24, TOK);
    m.mtoken = m.mtoken || rnd(24, TOK);
    await B.set('user/' + m.code, m);
    index[await sha(e)] = m.code;
    ps.forEach(o => { codemap[o.code] = m.code; });
    keep.push(m.code);
  }
  for (const p of all) if (!keep.includes(p.code)) await B.del('user/' + p.code);
  await B.set('emails', index);
  await B.set('codemap', codemap);
  await B.set('users', keep);
  await B.set('schema', 2);
}

async function newSession(B, id) {
  const tok = rnd(32, TOK);
  const s = (await B.get('sess/' + id)) || { h: [] };
  s.h = [{ h: await sha(tok), at: new Date().toISOString() }, ...(s.h || [])].slice(0, 20);   // up to 20 devices
  await B.set('sess/' + id, s);
  return `${id}.${tok}`;
}
async function fromSession(B, req) {
  const v = String(req.headers.get('x-session') || '');
  const m = /^([A-Z0-9-]{14})\.([a-z0-9]{32})$/.exec(v);
  if (!m || !CODE_RE.test(m[1])) return null;
  const s = await B.get('sess/' + m[1]);
  const h = await sha(m[2]);
  if (!s || !(s.h || []).some(x => x.h === h)) return null;
  const p = await B.get('user/' + m[1]);
  if (!p) return null;
  p._owner = await ownerOf(p.email);
  return { p, id: m[1], h };
}
const save = (B, p) => { const { _owner, ...q } = p; return B.set('user/' + q.code, q); };

export default async (req, context) => {
  const url = new URL(req.url);
  const op = url.searchParams.get('op') || '';
  const B = blobs(context);
  if (!B.ok) return json(503, { error: 'Storage unavailable' });

  try {
    await migrate(B);

    if (op === 'feed') {
      const [state, status] = await Promise.all([B.get('cases'), B.get('status')]);
      const cases = Object.values((state && state.cases) || {}).map(({ fp, ...c }) => c)
        .sort((a, b) => b.date.localeCompare(a.date) || b.ntsb.localeCompare(a.ntsb));
      const prelims = Object.values((state && state.prelims) || {}).map(({ notified, firstSeen, quietSeed, ...p }) => p)
        .sort((a, b) => b.date.localeCompare(a.date));
      return json(200, { since: sinceNow(), coveredFrom: state ? (state.coveredFrom || ((state.backfillTo || state.backfillDone) ? '2026-10-01' : null)) : null, asOf: state ? state.asOf : null, faaLastOk: (state && state.faaLastOk) || null, faaFailSince: (state && state.faaFailSince) || null, faaImportAt: (state && state.faaImportAt) || null, status: status || null, cases, prelims },
        { 'Cache-Control': 'public, max-age=60' });
    }

    // Open Counts page: subscribers (distinct confirmed addresses with pings on and something that can ping) and the
    // setup funnel — accounts, plus daily new sign-ups / confirmed / returning sign-ins. Numbers only.
    if (op === 'subscribers') {
      const ids = (await B.get('users')) || [];
      const profiles = await Promise.all(ids.map(c => B.get('user/' + c).catch(() => null)));
      const addrs = new Set();
      let accounts = 0;
      for (const p of profiles) {
        if (!p || !p.email || p.emailVerified === false) continue;
        if (!(await ownerOf(p.email))) accounts++;   // the funnel leaves Wayne out; the subscriber count includes him (his call, 27-Nov-2026)
        const r = p.rules || {};
        if (!p.emailOn || !(Object.values(rowsOf(r)).some(v => v.on) || (p.watches || []).length)) continue;
        addrs.add(norm(p.email));
      }
      const c = (await B.get('counts')) || { d: {} };
      const since = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
      const last30 = { new: 0, confirmed: 0, back: 0 };
      for (const [d, v] of Object.entries(c.d)) if (d >= since) for (const k in last30) last30[k] += v[k] || 0;
      return json(200, { subscribers: addrs.size, funnel: { accounts, last30, countedFrom: Object.keys(c.d).sort()[0] || null }, asOf: new Date().toISOString() },
        { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    }

    if (op === 'tail') {
      const t = tailKey(url.searchParams.get('q'));
      if (!/^N[1-9][0-9A-Z]{0,4}$/.test(t)) return json(400, { error: 'Not a US N-number' });
      const list = (await casesForTail(t)).map(c => slimCase(c, t)).sort((a, b) => b.date.localeCompare(a.date));
      return json(200, { tail: t, cases: list });
    }

    if (op === 'case') {
      const n = String(url.searchParams.get('n') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 14);
      if (!n) return json(400, { error: 'No case number' });
      // by number first; NTSB's GetAviationCase can come back empty for a brand-new case, so fall back to the tail
      let rc = (await caseByNumber(n).catch(() => []))[0];
      const t = tailKey(url.searchParams.get('tail'));
      if (!rc && /^N[1-9][0-9A-Z]{0,4}$/.test(t)) rc = (await casesForTail(t)).find(c => String(c.ntsbNumber).toUpperCase() === n);
      return json(rc ? 200 : 404, rc ? { case: slimCase(rc) } : { error: 'NTSB has no case ' + n }, { 'Cache-Control': 'public, max-age=300' });
    }

    if (op === 'refresh' && req.method === 'POST') {
      const st = await B.get('status');
      if (st && Date.now() - Date.parse(st.lastRun) < 10 * 60e3) return json(429, { error: 'Checked less than 10 minutes ago', status: st });
      // v0.67: same lock as the hourly check (Check NTSB now calls this first)
      const lock = await B.get('lock');
      if (lock && lock.at && Date.now() - lock.at < 120e3) return json(409, { error: 'A check is running now', busy: true });
      await B.set('lock', { at: Date.now() });
      try { return json(200, { status: await runPoll(context, { gapBudgetMs: 3000 }) }); }   // page calls get ~10 s
      finally { await B.set('lock', { at: 0 }); }
    }

    // v0.70: the key stats' trend (built from NTSB by trendStep); the page builds it piece by piece when there's none
    if (op === 'trend') {
      const t = await B.get('trend');
      if (t && t.last >= trendLastFull()) return json(200, { trend: t }, { 'Cache-Control': 'no-store' });
      const b = await B.get('trend-build');
      return json(200, { trend: null, old: t || null, next: b ? b.next : null, last: trendLastFull() }, { 'Cache-Control': 'no-store' });
    }
    // v0.70 diagnostic: how NTSB's date-range list answers for one month (counts only)
    if (op === 'trend-probe') {
      const y = +url.searchParams.get('y'), m = +url.searchParams.get('m'), days = +(url.searchParams.get('d') || 0);
      const mm = String(m).padStart(2, '0'), last = days || new Date(Date.UTC(y, m, 0)).getUTCDate();
      const t0 = Date.now();
      try {
        const r = await ntsbGet('https://api.ntsb.gov/public/api/Common/v2/GetCasesByDateRange/', { startDate: `${mm}/01/${y}`, endDate: `${mm}/${String(last).padStart(2, '0')}/${y}`, mode: 'aviation' }, 8000);
        return json(200, { y, m, days: last, n: r.length, ms: Date.now() - t0, types: [...new Set(r.map(c => c.eventType))].slice(0, 5) }, { 'Cache-Control': 'no-store' });
      } catch (e) { return json(200, { y, m, days: last, error: e.message, ms: Date.now() - t0 }, { 'Cache-Control': 'no-store' }); }
    }
    // v0.70 diagnostic: NTSB's field names for one case (keys, and values of operation/Part-like fields only)
    if (op === 'case-keys') {
      const rc = (await caseByNumber(url.searchParams.get('n') || '').catch(() => []))[0];
      if (!rc) return json(200, { error: 'no case' });
      const pick = o => Object.fromEntries(Object.entries(o || {}).filter(([k, v]) => /far|part|regul|oper|flight|purpose|engine|numberof/i.test(k) && typeof v !== 'object'));
      const ac = (rc.aircrafts || [])[0] || {};
      return json(200, { caseKeys: Object.keys(rc), aircraftKeys: Object.keys(ac), casePick: pick(rc), aircraftPick: pick(ac),
        engineKeys: Object.keys(((ac.engines || [])[0]) || {}), operatingCertificates: ac.operatingCertificates, operatorScopes: ac.operatorScopes,
        ownerOperators: ac.ownerOperators, caseScalars: Object.fromEntries(Object.entries(rc).filter(([k, v]) => v == null || typeof v !== 'object').map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 40) : v])) }, { 'Cache-Control': 'no-store' });
    }
    if (op === 'trend-step') {
      try { return json(200, await trendStep(context), { 'Cache-Control': 'no-store' }); }
      catch (e) { return json(200, { error: e.message }, { 'Cache-Control': 'no-store' }); }   // 200 so the page and tools see why
    }

    // v0.68: Check NTSB now's full check, one ~5 s piece per call; the page calls again until done (see sweepStep)
    if (op === 'sweep' && req.method === 'POST') {
      try { return json(200, await sweepStep(context, { start: true })); }
      catch (e) { return json(502, { error: e.message }); }
    }

    // v0.58: what the FAA's export links answered on the last check (diagnostic; no personal data)
    if (op === 'faa-probe') return json(200, (await B.get('faa-probe')) || { none: 'no check yet' }, { 'Cache-Control': 'no-store' });

    // ---- sign-in ----
    if (op === 'signin' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      const raw = String(body.email || '').trim(), e = norm(raw);
      if (!EMAIL_RE.test(e)) return json(400, { error: 'That isn\'t an email address' });
      const eh = await sha(e);
      const day = new Date().toISOString().slice(0, 10);
      const rl = (await B.get('signin-limits')) || {};
      if (rl.day !== day) { rl.day = day; rl.n = 0; rl.last = {}; }
      if (rl.last[eh] && Date.now() - rl.last[eh] < SIGNIN_GAP_S * 1e3) return json(429, { error: 'We just sent one. Check your inbox (and spam), or wait a minute to send another.' });
      if (rl.n >= SIGNIN_DAY) return json(429, { error: 'Too many sign-in emails today. Try again tomorrow.' });
      rl.last[eh] = Date.now(); rl.n++;
      await B.set('signin-limits', rl);
      const index = (await B.get('emails')) || {};
      let p = index[eh] ? await B.get('user/' + index[eh]) : null;
      if (!p) {
        p = { code: newId(), email: raw, emailOn: true, emailVerified: false,
          rules: cleanRules({ rows: { Fatal: { on: true } } }), watches: [], log: [], created: new Date().toISOString() };
        index[eh] = p.code;
        const ids = (await B.get('users')) || [];
        ids.push(p.code);
        await B.set('users', ids);
        await B.set('emails', index);
        await count(B, 'new', e);
      }
      const code = otp6(), lt = rnd(24, TOK);
      // v0.54 (Wayne, 04-Dec-2026): the asking page gets a request id and waits; tapping the emailed link anywhere
      // approves it, so the browser that asked signs in even when Gmail opens the link in Chrome.
      if (p.signin && p.signin.rid) await B.del('req/' + p.signin.rid).catch(() => {});
      const rid = rnd(32, TOK);
      p.signin = { oh: await sha(code), lh: await sha(lt), exp: Date.now() + SIGNIN_MIN * 60e3, tries: 0, rid };
      await B.set('req/' + rid, { id: p.code, exp: p.signin.exp, ok: false });
      await save(B, p);
      const link = `${APP_URL}#s=${p.code}.${lt}`;
      const r = await sendEmail(p.email, {
        title: 'Sign in to Tracking Piston GA Accidents',   // v0.55: link first, code demoted (Wayne, 04-Dec-2026)
        body: `Tap to sign in:\n${link}\n\nThe page where you asked signs itself in, whichever browser this link opens in. Signing in also starts your pings to this address. The link works for ${SIGNIN_MIN} minutes.\n\nIf you didn't ask for this, ignore this email; nothing changes.\n\nOr type this code in the app: ${code}`,
      });
      if (!r.ok) return json(502, { error: 'The email didn\'t go out: ' + (r.why || 'HTTP ' + r.status) });
      return json(200, { ok: true, minutes: SIGNIN_MIN, rid });
    }

    if (op === 'verify' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      let p = null, ok = false;
      if (body.email != null) {
        const index = (await B.get('emails')) || {};
        const id = index[await sha(norm(body.email))];
        p = id ? await B.get('user/' + id) : null;
        const s = p && p.signin;
        if (!s || Date.now() > s.exp || s.tries >= SIGNIN_TRIES) return json(400, { error: 'That code has expired. Send a new one.' });
        if (s.oh === await sha(String(body.otp || '').replace(/\D/g, ''))) ok = true;
        else { s.tries++; await save(B, p); return json(400, { error: s.tries >= SIGNIN_TRIES ? 'Too many wrong codes. Send a new one.' : 'That code isn\'t right. Check the newest email.' }); }
      } else {
        const id = String(body.id || '').toUpperCase();
        p = CODE_RE.test(id) ? await B.get('user/' + id) : null;
        if (p && body.lt && p.signin && Date.now() <= p.signin.exp && p.signin.lh === await sha(String(body.lt))) ok = true;
        else if (p && body.mt && p.mtoken && body.mt === p.mtoken && p.emailVerified !== false) ok = true;
        if (!ok) return json(400, { error: 'That link has expired or was replaced by a newer one. Enter your email to get a new one.' });
      }
      const first = p.emailVerified === false;
      if (first) { p.emailVerified = true; p.emailOn = true; }
      if (p.signin && p.signin.rid) {   // v0.54: the waiting page may sign in now (link or code)
        const rq = await B.get('req/' + p.signin.rid);
        if (rq) await B.set('req/' + p.signin.rid, { ...rq, ok: true });
      }
      delete p.signin;
      p.etoken = p.etoken || rnd(24, TOK);
      p.mtoken = p.mtoken || rnd(24, TOK);
      await save(B, p);
      await count(B, first ? 'confirmed' : 'back', p.email);
      p._owner = await ownerOf(p.email);
      return json(200, pub(p, { session: await newSession(B, p.code), first }));
    }

    if (op === 'waiting' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      const rid = String(body.rid || '');
      if (!/^[a-z0-9]{32}$/.test(rid)) return json(400, { error: 'Bad request' });
      const rq = await B.get('req/' + rid);
      if (!rq || Date.now() > rq.exp) return json(410, { error: 'That sign-in request has expired. Send a new code.' });
      if (!rq.ok) return json(200, { waiting: true });
      await B.del('req/' + rid);
      const p = await B.get('user/' + rq.id);
      if (!p) return json(410, { error: 'Account not found' });
      p._owner = await ownerOf(p.email);
      return json(200, pub(p, { session: await newSession(B, p.code) }));
    }

    if (op === 'migrate' && req.method === 'POST') {
      if (new Date().toISOString().slice(0, 10) >= MIGRATE_UNTIL) return json(410, { error: 'Codes are no longer used. Enter your email.' });
      const body = await req.json().catch(() => ({}));
      const old = String(body.code || '').toUpperCase();
      const map = (await B.get('codemap')) || {};
      const id = CODE_RE.test(old) ? map[old] : null;
      const p = id ? await B.get('user/' + id) : null;
      if (!p) return json(404, { error: 'No account for that code' });
      p._owner = await ownerOf(p.email);
      return json(200, pub(p, { session: await newSession(B, p.code) }));
    }

    // links in emails sent before v0.51 (GET, answered with a small page)
    if (op === 'confirm' || op === 'unsub') {
      const c = String(url.searchParams.get('code') || '').toUpperCase(), t = String(url.searchParams.get('t') || '');
      const map = (await B.get('codemap')) || {};
      const id = CODE_RE.test(c) ? (map[c] || c) : null;
      const q = id ? await B.get('user/' + id) : null;
      if (!q || !q.etoken || t !== q.etoken) return page('Link not valid', 'This link has expired or was replaced by a newer one. Open the app and use the Pings section.');
      if (op === 'confirm') return page('Already confirmed', 'Sign in with your email in the Pings section of the app to manage your pings.');
      q.emailOn = false; await B.set('user/' + id, q);
      return page('Emails stopped', 'This address will not get any more pings. You can turn them back on in the Pings section of the app.', manageUrl(q));
    }

    // ---- signed in ----
    const S = await fromSession(B, req);
    if (!S) return json(401, { error: 'Signed out' });
    const p = S.p;

    if (op === 'profile' && req.method === 'GET') return json(200, pub(p));

    if (op === 'profile' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      if ('rules' in body) p.rules = cleanRules(body.rules);
      if ('emailOn' in body) p.emailOn = !!body.emailOn;
      if ('watches' in body) p.watches = mergeWatches(p.watches, body.watches);
      await save(B, p);
      return json(200, pub(p));
    }

    if (op === 'signout' && req.method === 'POST') {
      const s = (await B.get('sess/' + S.id)) || { h: [] };
      s.h = (s.h || []).filter(x => x.h !== S.h);
      await B.set('sess/' + S.id, s);
      return json(200, { ok: true });
    }

    if (op === 'delete' && req.method === 'POST') {
      const index = (await B.get('emails')) || {};
      delete index[await sha(norm(p.email))];
      await B.set('emails', index);
      await B.set('users', ((await B.get('users')) || []).filter(x => x !== p.code));
      await B.del('user/' + p.code);
      await B.del('sess/' + p.code);
      return json(200, { ok: true });
    }

    // v0.60 (Wayne, 04-Dec-2026): admin import of the FAA notices file, downloaded by hand in a browser while the
    // FAA refuses the app's own reads. Stored as blob faa-import; the next check (run right after by the page)
    // uses it in place of the refused read, so prelims and fatal pings work as before.
    if (op === 'faa-import' && req.method === 'POST') {
      if (!isOwner(p)) return json(403, { error: 'Admin only' });
      const body = await req.json().catch(() => ({}));
      const csv = String(body.csv || '');
      if (csv.length < 50 || csv.length > 8e6) return json(400, { error: 'That file is empty or too large' });
      let ns;
      try { ns = noticesFromCsv(csv); }
      catch (e) { return json(400, { error: 'Not the FAA notices layout I know: ' + e.message, head: csv.slice(0, 400) }); }
      if (!ns.length) return json(400, { error: 'No notices found in that file', head: csv.slice(0, 400) });
      const dates = ns.map(n => n.date).filter(Boolean).sort();
      const acc = ns.filter(n => /ACCIDENT/.test(n.type)).length;
      await B.set('faa-import', { at: new Date().toISOString(), name: String(body.name || '').slice(0, 120), notices: ns });
      return json(200, { ok: true, notices: ns.length, accidents: acc, from: dates[0] || null, to: dates[dates.length - 1] || null });
    }

    // v0.65 (Wayne, 08-Dec-2026): right after an import, run the check now for the admin, without the public
    // 10-minute limit (the hourly check often ran just before, so the import waited an hour). Uses the poll lock;
    // if a check is running, answers 409 busy and the page tries again a few seconds later.
    if (op === 'check-now' && req.method === 'POST') {
      if (!isOwner(p)) return json(403, { error: 'Admin only' });
      const lock = await B.get('lock');
      if (lock && lock.at && Date.now() - lock.at < 120e3) return json(409, { error: 'A check is running now', busy: true });
      await B.set('lock', { at: Date.now() });
      try { return json(200, { status: await runPoll(context, { gapBudgetMs: 3000 }) }); }
      finally { await B.set('lock', { at: 0 }); }
    }

    if ((op === 'prelim-add' || op === 'prelim-del') && req.method === 'POST') {
      if (!isOwner(p)) return json(403, { error: 'Only the admin can change prelim entries' });
      const body = await req.json().catch(() => ({}));
      const state = (await B.get('cases')) || { cases: {} };
      state.prelims = state.prelims || {};
      if (op === 'prelim-del') {
        const id = String(body.id || '');
        if (!state.prelims[id]) return json(404, { error: 'No prelim entry ' + id });
        delete state.prelims[id];
      } else {
        const reg = tailKey(body.reg), date = String(body.date || '').slice(0, 10);
        if (!/^N[1-9][0-9A-Z]{0,4}$/.test(reg)) return json(400, { error: 'Not a US N-number' });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < sinceNow() || date > new Date().toISOString().slice(0, 10)) return json(400, { error: `Event date must be from ${fmtDate(sinceNow())} to today` });
        const st = stateCode(body.st);
        if (!st) return json(400, { error: 'Pick a US state' });
        const srcUrl = /^https:\/\/[^\s<>"]{3,300}$/.test(String(body.url || '').trim()) ? String(body.url).trim() : '';
        const make = String(body.make || '').trim().toUpperCase().slice(0, 40), model = String(body.model || '').trim().toUpperCase().slice(0, 40);
        const fam = family(make, model), id = prelimId(reg, date);
        state.prelims[id] = { prelim: true, id, src: 'Manual', srcUrl, entered: new Date().toISOString().slice(0, 10), date, reg, make, model,
          city: String(body.city || '').trim().toUpperCase().slice(0, 40), st, type: 'ACCIDENT', fatal: !!body.fatal,
          brand: fam[0] || '', fam: fam[1] || '', notified: false, firstSeen: new Date().toISOString() };
      }
      await B.set('cases', state);
      return json(200, { ok: true });
    }

    if (op === 'test' && req.method === 'POST') {
      // v0.40: the test ping is a real-looking ping for the newest fatal accident in the list
      const st = await B.get('cases');
      const c = Object.values((st && st.cases) || {}).filter(x => x.fatal > 0 && (!x.type || /accident/i.test(x.type))).sort((a, b) => b.date.localeCompare(a.date))[0];
      // v0.57 (Wayne, 04-Dec-2026): the test lists the ping settings as they stand (same reading as the page's boxes)
      const rw = rowsOf(p.rules), lbl = { Fatal: 'Fatal', Serious: 'Serious', Minor: 'Minor', None: 'No injuries' };
      const sevTxt = SEVS.filter(k => rw[k].on).map(k => `${lbl[k]}: ${rw[k].fams.length ? rw[k].fams.join(', ') : 'all types'}`).join('; ');
      const ws = (p.watches || []).map(w => w.label ? `${w.id} (${w.label})` : w.id);
      const settings = [
        ['Sent to', p.email],
        ['Pings', p.emailOn ? 'on' : 'paused (only test pings are sent)'],
        ['New accidents', sevTxt || 'none'],
        ['Watch list', ws.length ? ws.slice(0, 12).join(', ') + (ws.length > 12 ? ` and ${ws.length - 12} more` : '') : 'empty'],
      ];
      const r = await sendEmail(p.email, c ? buildPing([{ kind: 'new', c }], { unsub: unsubUrl(p), manage: manageUrl(p), test: true, settings }) : {
        title: 'Test ping from Tracking Piston GA Accidents',
        body: 'If you can read this, pings reach you by email.\n\nYour ping settings now:\n' + settings.map(([k, v]) => `- ${k}: ${v}`).join('\n'),
        click: manageUrl(p), unsub: unsubUrl(p), manage: manageUrl(p),
      });
      return json(r.ok ? 200 : 502, r);
    }

    return json(400, { error: 'Unknown request' });
  } catch (e) {
    return json(500, { error: e.message || 'Server error' });
  }
};
