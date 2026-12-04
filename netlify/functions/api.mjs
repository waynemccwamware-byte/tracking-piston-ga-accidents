// Tracking Piston GA Accidents: the page's server calls.
//
//   GET  ?op=feed                     accident list (this year and last, from 01-Jan-2026) + last check status
//   POST ?op=profile-new              new alert profile -> {code, ...}
//   GET  ?op=profile&code=XXXX-XXXX-XXXX
//   POST ?op=profile&code=…           save rules / email / watches (server keeps each watch's history)
//   POST ?op=test&code=…              send a test ping
//   GET  ?op=subscribers              count of email subscribers only, no addresses (Open Counts page, v0.37)
//   GET  ?op=tail&q=N12345           NTSB cases for one N-number (for adding a watch)
//   GET  ?op=case&n=WPR27FA039        one NTSB case (watch list status)
//   POST ?op=confirm-again&code=…   send the confirm-your-email link again
//   GET  ?op=confirm&code=…&t=…      the link in that email: confirms the address (HTML page)
//   GET  ?op=unsub&code=…&t=…        one-click stop from any ping email (HTML page)
//   POST ?op=refresh                  run the check now (at most once every 10 minutes)
//   POST ?op=prelim-add&code=…        add a manual prelim entry (owner's profile only, v0.16)
//   POST ?op=prelim-del&code=…        remove a prelim entry (owner's profile only)
//   POST ?op=signup   {email}         one-step setup (v0.50): new profile with the address + confirm link; if the
//                                     address already has a confirmed profile, emails its code link instead
//   POST ?op=recover  {email}         "Forgot my code?": emails the code(s) of every profile with that confirmed
//                                     address (v0.48). Same answer whether or not one exists.
//
// An alert profile is keyed by a 12-character code, like Day's Flight Schedule's sync code: anyone
// with the code can see and change that profile. Good enough for one user now; a public version
// would add a sign-in (see README).

import { blobs, json, page, apiUrl, unsubUrl, casesForTail, caseByNumber, slimCase, tailKey, sendEmail, emailReady, APP_URL, sinceNow, fmtDate } from '../lib/common.mjs';
import { runPoll } from '../lib/poll-core.mjs';
import { buildPing } from '../lib/ping-email.mjs';
import { prelimId, stateCode } from '../lib/faa-prelim.mjs';
import { family } from '../lib/common.mjs';

// Profiles allowed to add or remove prelim entries, by SHA-256 of the profile code (so the code itself isn't in
// the repo). Wayne's profile 286D-…, 25-Nov-2026.
const OWNER_HASHES = new Set(['175f01d0fdeb7d79cd20beba07e1d44e75e3d82500d2110a9691f99cb83d30a1']);
const isOwner = async code => OWNER_HASHES.has([...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code)))].map(b => b.toString(16).padStart(2, '0')).join(''));

const ALPH = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;
const rnd = (n, a = ALPH) => { const b = new Uint8Array(n); crypto.getRandomValues(b); return [...b].map(x => a[x % a.length]).join(''); };
const newCode = () => `${rnd(4)}-${rnd(4)}-${rnd(4)}`;

const pub = p => ({
  code: p.code, email: p.email || '', emailOn: !!p.emailOn, emailReady: emailReady(),
  emailVerified: p.emailVerified !== false, confirmSentAt: p.confirmSentAt || null,
  rules: p.rules, log: (p.log || []).slice(0, 30),
  watches: (p.watches || []).map(w => ({ kind: w.kind, id: w.id, tail: w.tail, label: w.label || '', added: w.added, checked: w.checked || null, latest: w.latest || null })),
});

function cleanRules(r) {
  r = r && typeof r === 'object' ? r : {};
  const arr = (a, n, len) => (Array.isArray(a) ? a.slice(0, n).map(x => String(x).slice(0, len)) : []);
  return {
    fatal: r.fatal !== false,
    newOn: !!r.newOn,
    sev: arr(r.sev, 4, 10).filter(s => ['Fatal', 'Serious', 'Minor', 'None'].includes(s)),
    fams: arr(r.fams, 60, 60),
    states: [],   // v0.17: state filter dropped
  };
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

async function sendConfirmEmail(p) {
  p.etoken = rnd(24, 'abcdefghijkmnpqrstuvwxyz23456789');
  p.confirmSentAt = new Date().toISOString();
  return sendEmail(p.email, {
    title: 'Confirm your email for Tracking Piston GA Accidents',
    body: `Someone (hopefully you) asked for accident pings from Tracking Piston GA Accidents to go to this address.\n\nConfirm with this link:\n${apiUrl({ op: 'confirm', code: p.code, t: p.etoken })}\n\nIf it wasn't you, ignore this email and nothing more will be sent.`,
  });
}

export default async (req, context) => {
  const url = new URL(req.url);
  const op = url.searchParams.get('op') || '';
  const B = blobs(context);
  if (!B.ok) return json(503, { error: 'Storage unavailable' });

  try {
    if (op === 'feed') {
      const [state, status] = await Promise.all([B.get('cases'), B.get('status')]);
      const cases = Object.values((state && state.cases) || {}).map(({ fp, ...c }) => c)
        .sort((a, b) => b.date.localeCompare(a.date) || b.ntsb.localeCompare(a.ntsb));
      const prelims = Object.values((state && state.prelims) || {}).map(({ notified, firstSeen, quietSeed, ...p }) => p)
        .sort((a, b) => b.date.localeCompare(a.date));
      return json(200, { since: sinceNow(), coveredFrom: state ? (state.coveredFrom || ((state.backfillTo || state.backfillDone) ? '2026-10-01' : null)) : null, asOf: state ? state.asOf : null, faaLastOk: (state && state.faaLastOk) || null, faaFailSince: (state && state.faaFailSince) || null, status: status || null, cases, prelims },
        { 'Cache-Control': 'public, max-age=60' });
    }

    // v0.37 (27-Nov-2026): public count of email subscribers for the Control Panel's Open Counts page.
    // Only a number leaves the server, never an address. A subscriber = a distinct, confirmed address with
    // email pings on and at least one thing that can ping (a rule or a watch). Wayne's own address counts.
    if (op === 'subscribers') {
      const codes = (await B.get('users')) || [];
      const profiles = await Promise.all(codes.map(c => B.get('user/' + c).catch(() => null)));
      const addrs = new Set();
      // v0.50 (Wayne, 03-Dec-2026): setup funnel, numbers only — profiles made, with an address entered, confirmed
      const funnel = { profiles: 0, withEmail: 0, confirmed: 0 };
      for (const p of profiles) { if (!p) continue; funnel.profiles++; if (p.email) { funnel.withEmail++; if (p.emailVerified !== false) funnel.confirmed++; } }
      for (const p of profiles) {
        if (!p || !p.email || !p.emailOn || p.emailVerified === false) continue;
        const r = p.rules || {};
        if (!(r.fatal || r.newOn || (p.watches || []).length)) continue;
        addrs.add(String(p.email).trim().toLowerCase());
      }
      return json(200, { subscribers: addrs.size, funnel, asOf: new Date().toISOString() },
        { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });   // v0.41: always current (Open Counts reads it on every visit)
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
      return json(200, { status: await runPoll(context, { gapBudgetMs: 3000 }) });   // page calls get ~10 s
    }

    if (op === 'profile-new' && req.method === 'POST') {
      const p = { code: newCode(), email: '', emailOn: false,
        rules: cleanRules({ fatal: true, newOn: false, sev: ['Fatal', 'Serious'] }), watches: [], log: [], created: new Date().toISOString() };
      await B.set('user/' + p.code, p);
      const users = (await B.get('users')) || [];
      users.push(p.code);
      await B.set('users', users);
      return json(200, pub(p));
    }

    // v0.48 (Wayne, 03-Dec-2026): "Forgot my code?". Emails the codes of every profile whose CONFIRMED address
    // matches (the confirm link proved the address is theirs), each with a one-tap link that restores it.
    // The answer is the same whether or not a profile exists, so this can't be used to test addresses.
    // Limits: one request per address every 2 minutes; 20 recovery emails a day in all (Resend free plan: 100 a day).
    if ((op === 'recover' || op === 'signup') && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      const raw = String(body.email || '').trim(), e = raw.toLowerCase();
      if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/.test(e)) return json(400, { error: 'That isn\'t an email address' });
      const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(e)))].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
      const day = new Date().toISOString().slice(0, 10);
      const rl = (await B.get('recover')) || {};
      if (rl.day !== day) { rl.day = day; rl.n = 0; rl.last = {}; }
      if (rl.last[h] && Date.now() - rl.last[h] < 120e3) return json(429, { error: 'Asked less than 2 minutes ago. Check your inbox (and spam).' });
      if (rl.n >= 40) return json(429, { error: 'Too many requests today. Try again tomorrow.' });
      rl.last[h] = Date.now();
      const codes = (await B.get('users')) || [];
      const mine = (await Promise.all(codes.map(c => B.get('user/' + c).catch(() => null))))
        .filter(q => q && q.email && q.emailVerified !== false && String(q.email).trim().toLowerCase() === e);
      let out = { ok: true };
      if (mine.length) {
        rl.n++;
        const list = mine.map(q => `${q.code}${(q.watches || []).length ? ` (${q.watches.length} watch${q.watches.length > 1 ? 'es' : ''})` : ''}\nOpen it on this device: ${APP_URL}?code=${q.code}`).join('\n\n');
        await sendEmail(mine[0].email, {
          title: `Your ping code${mine.length > 1 ? 's' : ''} for Tracking Piston GA Accidents`,
          body: `Someone (hopefully you) asked for the ping code${mine.length > 1 ? 's' : ''} for this address.\n\n${list}\n\nTap the link on each phone or computer you use, or type the code into "use an existing code" in Pings (section 1). Keep the code private: anyone with it can change your pings.\n\nIf you didn't ask, ignore this email; nothing has changed.`,
        });
        if (op === 'signup') out = { ok: true, existing: true };
      } else if (op === 'signup') {
        // new profile with the address; pings start when the confirm link is clicked
        rl.n++;
        const p = { code: newCode(), email: raw, emailOn: true, emailVerified: false,
          rules: cleanRules({ fatal: true, newOn: false, sev: ['Fatal', 'Serious'] }), watches: [], log: [], created: new Date().toISOString(), via: 'signup' };
        const confirm = await sendConfirmEmail(p);
        await B.set('user/' + p.code, p);
        const users = (await B.get('users')) || [];
        users.push(p.code);
        await B.set('users', users);
        out = { ...pub(p), confirm };
      }
      await B.set('recover', rl);
      return json(200, out);
    }

    // links from emails (GET, answered with a small page)
    if (op === 'confirm' || op === 'unsub') {
      const c = String(url.searchParams.get('code') || '').toUpperCase(), t = String(url.searchParams.get('t') || '');
      const q = CODE_RE.test(c) ? await B.get('user/' + c) : null;
      if (!q || !q.etoken || t !== q.etoken) return page('Link not valid', 'This link has expired or was replaced by a newer one. Open the app and use the Pings section.');
      if (op === 'confirm') { q.emailVerified = true; q.emailOn = true; await B.set('user/' + c, q);
        return page('Email confirmed', `Pings for this alert profile will go to ${q.email.replace(/</g, '')}. Tap below to open your pings on this device.`, `${APP_URL}?code=${c}`); }
      q.emailOn = false; await B.set('user/' + c, q);
      return page('Emails stopped', 'This alert profile will not send any more emails. You can turn them back on in the Pings section of the app.');
    }

    const code = String(url.searchParams.get('code') || '').toUpperCase();
    if (!CODE_RE.test(code)) return json(400, { error: 'Bad profile code' });
    const p = await B.get('user/' + code);
    if (!p) return json(404, { error: 'No profile with that code' });

    const owner = await isOwner(code);
    if (op === 'profile' && req.method === 'GET') return json(200, { ...pub(p), owner });

    if ((op === 'prelim-add' || op === 'prelim-del') && req.method === 'POST') {
      if (!owner) return json(403, { error: 'Only the admin can change prelim entries' });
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

    if (op === 'profile' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      if ('rules' in body) p.rules = cleanRules(body.rules);
      if ('emailOn' in body) p.emailOn = !!body.emailOn;
      let sendConfirm = false;
      if ('email' in body) {
        const e = /^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,}$/.test(String(body.email || '').trim()) ? String(body.email).trim() : '';
        // v0.11: a new address must be confirmed by clicking a link before any ping goes to it
        if (e.toLowerCase() !== String(p.email || '').toLowerCase()) { p.email = e; p.emailVerified = false; p.etoken = ''; sendConfirm = !!e; }
      }
      if ('watches' in body) p.watches = mergeWatches(p.watches, body.watches);
      let confirm = null;
      if (sendConfirm) confirm = await sendConfirmEmail(p);
      await B.set('user/' + code, p);
      return json(200, { ...pub(p), owner, confirm });
    }

    if (op === 'confirm-again' && req.method === 'POST') {
      if (!p.email) return json(400, { error: 'No email address saved' });
      if (p.confirmSentAt && Date.now() - Date.parse(p.confirmSentAt) < 60e3) return json(429, { error: 'Sent less than a minute ago' });
      const r = await sendConfirmEmail(p);
      await B.set('user/' + code, p);
      return json(r.ok ? 200 : 502, { ...pub(p), owner, confirm: r });
    }

    if (op === 'test' && req.method === 'POST') {
      if (p.emailVerified === false) return json(409, { ok: false, why: 'Confirm your address first: click the link in the email sent to ' + p.email + '.' });
      // v0.40: the test ping is a real-looking ping for the newest fatal accident in the list
      const st = await B.get('cases');
      const c = Object.values((st && st.cases) || {}).filter(x => x.fatal > 0 && (!x.type || /accident/i.test(x.type))).sort((a, b) => b.date.localeCompare(a.date))[0];
      const r = await sendEmail(p.email, c ? buildPing([{ kind: 'new', c }], { unsub: unsubUrl(p), test: true }) : {
        title: 'Test ping from Tracking Piston GA Accidents',
        body: 'If you can read this, pings for this alert profile reach you by email.',
        click: APP_URL, unsub: unsubUrl(p),
      });
      return json(r.ok ? 200 : 502, r);
    }

    return json(400, { error: 'Unknown request' });
  } catch (e) {
    return json(500, { error: e.message || 'Server error' });
  }
};
