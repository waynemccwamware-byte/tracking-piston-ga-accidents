// Tracking Piston GA Accidents — shared server code (imported by the functions; not a function itself).
// Dependency-free on purpose (App Conventions §1: no npm install, no build step).
//
// Pieces:
//   Blobs     — dependency-free Netlify Blobs client (same approach as Day's Flight Schedule sync.mjs)
//   NTSB      — NTSB Public API (key: Netlify secret env var NTSB_API_KEY, header Ocp-Apim-Subscription-Key)
//   slimCase  — one NTSB case reduced to what the app shows and watches
//   piston    — piston fixed-wing test + type family names (ported from GA Accident Stats build/families.py)
//   sendEmail — email pings through Resend (see below)

export const STORE = 'tracking-piston-ga-accidents';
// Start gate (v0.24, Wayne 26-Nov-2026): the list keeps the current year and the previous one, never earlier than
// 01-Jan-2026 (it began 01-Oct-2026 and was filled back to 01-Jan-2026). Each 01-Jan the oldest year drops off; keeping
// last year means late-December accidents NTSB lists in January still come in (and ping), and last year's final
// trend stays one tap away.
export const FIRST_DAY = '2026-01-01';
export const sinceFor = iso => { const s = `${+iso.slice(0, 4) - 1}-01-01`; return s > FIRST_DAY ? s : FIRST_DAY; };
export const sinceNow = () => sinceFor(new Date().toISOString().slice(0, 10));
export const APP_URL = 'https://tracking-piston-ga-accidents.netlify.app/';
export const STATS_URL = 'https://piston-ga-stats.netlify.app/';

// ---------------------------------------------------------------- Blobs
function blobsContext() {
  const raw = globalThis.netlifyBlobsContext
    || (globalThis.Netlify && globalThis.Netlify.env && globalThis.Netlify.env.get('NETLIFY_BLOBS_CONTEXT'))
    || (typeof process !== 'undefined' && process.env ? process.env.NETLIFY_BLOBS_CONTEXT : '');
  if (typeof raw !== 'string' || !raw) return {};
  try { return JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch (e) { return {}; }
}

export function blobs(context) {
  const ctx = blobsContext();
  if (!ctx.siteID && context && context.site && context.site.id) ctx.siteID = context.site.id;
  const ok = !!(ctx.siteID && ctx.token && ctx.edgeURL);
  const url = (base, key) => new URL(`/${ctx.siteID}/${STORE}/${encodeURIComponent(key)}`, base).toString();
  return {
    ok,
    async get(key) {
      if (!ok) throw new Error('Blobs context unavailable');
      const r = await fetch(url(ctx.uncachedEdgeURL || ctx.edgeURL, key), { headers: { authorization: `Bearer ${ctx.token}` } });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`Blobs GET ${key}: HTTP ${r.status}`);
      const t = await r.text();
      try { return JSON.parse(t); } catch (e) { return null; }
    },
    async set(key, value) {
      if (!ok) throw new Error('Blobs context unavailable');
      const r = await fetch(url(ctx.edgeURL, key), {
        method: 'PUT',
        headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'text/plain' },
        body: JSON.stringify(value),
      });
      if (!r.ok) throw new Error(`Blobs PUT ${key}: HTTP ${r.status}`);
    },
    async del(key) {   // v0.51
      if (!ok) throw new Error('Blobs context unavailable');
      const r = await fetch(url(ctx.edgeURL, key), { method: 'DELETE', headers: { authorization: `Bearer ${ctx.token}` } });
      if (!r.ok && r.status !== 404) throw new Error(`Blobs DELETE ${key}: HTTP ${r.status}`);
    },
  };
}

// ---------------------------------------------------------------- NTSB
export const NTSB_API = 'https://api.ntsb.gov/public/api/Aviation/v1/';
const env = k => (globalThis.Netlify ? Netlify.env.get(k) : process.env[k]);

export async function ntsbGet(path, params, ms = 12000) {
  const key = env('NTSB_API_KEY');
  if (!key) throw new Error('NTSB_API_KEY is not set on this Netlify site');
  const u = new URL(path, NTSB_API);
  Object.entries(params || {}).forEach(([k, v]) => { if (v != null && v !== '') u.searchParams.set(k, v); });
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(u, {
      headers: { 'Ocp-Apim-Subscription-Key': key, 'Cache-Control': 'no-cache', Accept: 'application/json' },
      signal: ctl.signal,
    });
    if (r.status === 204) return [];
    if (!r.ok) throw new Error(`NTSB answered ${r.status} for ${u.pathname}`);
    const body = await r.json();
    if (Array.isArray(body?.data)) return body.data;
    if (Array.isArray(body)) return body;
    if (body && body.data && typeof body.data === 'object') return [body.data];
    return body && typeof body === 'object' && body.ntsbNumber ? [body] : [];
  } finally { clearTimeout(t); }
}

// Verified 22-Nov-2026 (GA Accident Stats ntsb-tail.mjs): cases for one N-number.
export const casesForTail = tail => ntsbGet('GetAviationCasesFiltered/', { aircraftRegistrationNumber: tail });

// Verified 25-Nov-2026 in the developer portal (signed in, "Try it" with Wayne's key):
//   Common/v2/GetCasesByDateRange?startDate=MM/DD/YYYY&endDate=MM/DD/YYYY&mode=aviation[&marker=]
//     -> {startDate, endDate, pageSize, hasMore, nextMarker, data:[cases]}; event-date range, inclusive,
//        up to 1000 per page, same case shape as the Aviation operations.
//   Common/v1/GetCasesByModifiedDateRange?startDate&endDate  (cases created or revised in the range)
//   Aviation/v1/GetAviationCase?ntsbNumber=  (one case)
const mdy = iso => { const [y, m, d] = iso.split('-'); return `${m}/${d}/${y}`; };
export async function casesByEventDate(fromISO, toISO) {
  const out = [];
  let marker = '';
  for (let page = 0; page < 5; page++) {
    const key = env('NTSB_API_KEY');
    if (!key) throw new Error('NTSB_API_KEY is not set on this Netlify site');
    const u = new URL('https://api.ntsb.gov/public/api/Common/v2/GetCasesByDateRange/');
    u.searchParams.set('startDate', mdy(fromISO)); u.searchParams.set('endDate', mdy(toISO)); u.searchParams.set('mode', 'aviation');
    if (marker) u.searchParams.set('marker', marker);
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 20000);
    try {
      const r = await fetch(u, { headers: { 'Ocp-Apim-Subscription-Key': key, 'Cache-Control': 'no-cache', Accept: 'application/json' }, signal: ctl.signal });
      if (r.status === 204) break;
      if (!r.ok) throw new Error(`NTSB answered ${r.status} for GetCasesByDateRange`);
      const b = await r.json();
      (Array.isArray(b.data) ? b.data : []).forEach(c => out.push(c));
      if (!b.hasMore || !b.nextMarker) break;
      marker = b.nextMarker;
    } finally { clearTimeout(t); }
  }
  return out;
}
export const casesModified = (fromISO, toISO) =>
  ntsbGet('https://api.ntsb.gov/public/api/Common/v1/GetCasesByModifiedDateRange/', { startDate: mdy(fromISO), endDate: mdy(toISO) }, 20000);
export const caseByNumber = (n, ms) => ntsbGet('GetAviationCase/', { ntsbNumber: n }, ms);

const num = v => (typeof v === 'number' && isFinite(v) ? v : 0);
const str = v => (v == null ? '' : String(v).trim());
// v0.59 (04-Dec-2026): NTSB sometimes gives "DEREGISTERED" (or similar) instead of an N-number (ERA27LA055,
// Quad City Challenger, 20-Nov-2026), which tailKey turned into "NDEREGISTERED". Only real N-numbers count
// (incl. NC/NX/NL/NR antiques like NC22122); anything else is no registration.
export const realTail = s => { const t = tailKey(s); return /^N[CXLR]?[1-9][0-9A-Z]{0,4}$/.test(t) ? t : ''; };
export const tailKey = s => { let t = String(s || '').toUpperCase().replace(/[\s-]/g, ''); if (t && !t.startsWith('N')) t = 'N' + t; return t; };

// Same field names as GA Accident Stats ntsb-tail.mjs (read from live answers 22-Nov-2026), plus the
// aircraft category and engine fields used by isPiston() when NTSB supplies them.
function localDate(c) {
  const d = str(c.eventDate).slice(0, 10), t = str(c.eventTimeUtc), off = c.eventTimeUtcOffsetHours;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !/^\d{2}:\d{2}/.test(t) || typeof off !== 'number' || !isFinite(off) || Math.abs(off) > 14) return d;
  return new Date(Date.parse(`${d}T${t.slice(0, 5)}Z`) + off * 3600e3).toISOString().slice(0, 10);
}
export function slimCase(c, tail) {
  const acs = Array.isArray(c.aircrafts) ? c.aircrafts : [];
  const ac = (tail && acs.find(a => tailKey(a.aircraftRegistrationNumber) === tail)) || acs[0] || {};
  const narr = (Array.isArray(c.narratives) ? c.narratives : []).find(n => n.aircraftNumber === ac.aircraftNumber) || (c.narratives || [])[0] || {};
  const d = (Array.isArray(ac.events) ? ac.events : []).find(e => e.isDefiningEvent);
  const dmg = (Array.isArray(ac.aircraftAccidents) ? ac.aircraftAccidents : [])[0] || {};
  const eng = (Array.isArray(ac.engines) ? ac.engines : [])[0] || {};
  const make = str(ac.aircraftMake || ac.aircraftManufacturer), model = str(ac.aircraftModel);
  const fam = family(make, model);
  return {
    ntsb: str(c.ntsbNumber),
    mkey: typeof c.mKey === 'number' ? c.mKey : null,
    type: str(c.eventType),
    // v0.73 (Wayne, 14-Dec-2026): the local event date. NTSB's eventDate is the UTC date (an evening accident shows a
    // day late, e.g. N7217P: 16-Nov 02:17Z = 15-Nov 19:17 MST), so shift by eventTimeUtcOffsetHours when NTSB gives it.
    date: localDate(c),
    // v0.72: the accident's UTC instant, for the ADS-B track window (site/tracks.mjs). NTSB gives eventTimeUtc
    // (HH:MM:SS) and eventTimeUtcOffsetHours; eventDate + eventTimeUtc is the UTC instant (read on CEN27FA048,
    // WPR27FA039 and CEN27LA005, 14-Dec-2026: only that reading agrees with the offsets for evening accidents).
    utc: /^\d{2}:\d{2}/.test(str(c.eventTimeUtc)) ? `${str(c.eventDate).slice(0, 10)}T${str(c.eventTimeUtc).slice(0, 5)}Z` : '',
    city: str(c.eventCity), st: str(c.eventStateOrRegion), country: str(c.eventCountry),
    status: str(c.completionStatus),
    profile: str(c.publishProfile),
    docket: str(c.docketOpenDate).slice(0, 10),
    factual: str(c.factualPublishedDate).slice(0, 10),
    mode: str(c.mode),
    closed: !!c.caseClosed,
    reportDate: str(c.reportDate || c.originalPublishedDate).slice(0, 10),
    highest: str(c.highestInjuryLevel),
    fatal: num(c.totalFatal), serious: num(c.totalSerious), minor: num(c.totalMinor),
    pc: str(narr.probableCause).slice(0, 1200),
    def: d ? str(d.eventTier2Name) : '',
    phase: d ? str(d.cicttPhaseSOEGroup) : '',
    reg: realTail(ac.aircraftRegistrationNumber),
    make, model, yb: str(ac.yearOfManufacture),
    damage: str(dmg.damageLevel),
    cat: str(ac.aircraftCategory),
    engType: str(eng.engineType || ac.engineType),
    // v0.70: number of engines (NTSB's count, else its engine records), for singles vs twins across every type
    nEng: +ac.aircraftNumberOfEngines > 0 ? +ac.aircraftNumberOfEngines : (Array.isArray(ac.engines) ? ac.engines.length : 0),
    amateur: !!ac.aircraftAmateurBuilt,
    // v0.70: the flight's Part is in ownerOperators[].regulationFlightConductedUnder ("91", "135", …; checked on
    // ANC24LA043, 08-Dec-2026); the aircraft-level names read before were never filled, so every case counted as Part 91
    far: str(((Array.isArray(ac.ownerOperators) ? ac.ownerOperators : []).find(o => o && o.regulationFlightConductedUnder) || {}).regulationFlightConductedUnder || ac.regulationFlightConductedUnder || ''),
    v: 2,   // v0.70 field rules (far, nEng); the full check re-reads cases stored before them once
    brand: fam[0] || '', fam: fam[1] || '',
  };
}

// v0.70 (Wayne, 08-Dec-2026): the key stats and trend count every US piston airplane flying Part 91 (as the list
// shows), not just GA Accident Stats' types. Twins by NTSB's engine count; with no count, GA Accident Stats' twin
// families; anything else counts as a single. A case NTSB hasn't given a Part yet counts as Part 91.
export const TWIN_FAMS = new Set(['Baron 55/58', 'Duchess 76', 'Travel Air 95', '310/320', '335/340', '336/337', '401-421 twins', 'DA42', 'DA62',
  'PA-23 Apache/Aztec', 'PA-30/39 Twin Comanche', 'PA-31 Navajo', 'PA-34 Seneca', 'PA-44 Seminole']);
export const isTwin = c => c.nEng ? c.nEng >= 2 : TWIN_FAMS.has(c.fam);
export const notPart91 = c => /\b(121|125|129|133|135|137)\b/.test(c.far || '');

// What a watcher cares about changing.
export const fingerprint = c => [c.status, c.profile, c.closed ? 1 : 0, c.reportDate, c.factual, c.docket, c.pc ? c.pc.length : 0, c.fatal, c.serious, c.highest].join('|');

// ---------------------------------------------------------------- piston test + families
// Port of GA Accident Stats build/families.py (brand + family regexes). Used to name the type and as a
// fallback piston test when NTSB gives no engine type.
const BR = [
  [/^(CESSNA|TEXTRON AVIATION|REIMS)/, 'Cessna'], [/^(NEW )?PIPER(?! ?\/| -|-[A-Z])/, 'Piper'],
  [/^(BEECH(?!ER)|BEECHCRAFT|RAYTHEON AIRCRAFT|HAWKER BEECHCRAFT|HAWKER$)/, 'Beech'],
  [/^MOONEY( AIRCRAFT| AIRPLANE| INTERNATIONAL|$)/, 'Mooney'], [/^CIRRUS/, 'Cirrus'], [/^DIAMOND( AIRCRAFT|$)/, 'Diamond'],
  [/^PILATUS(?!.*BRITTEN)/, 'Pilatus'], [/^(EADS[ -]SOCATA|SOCATA|AEROSPATIALE\/SOCATA|DAHER|COMPAGNIE DAHER)/, 'Daher'], [/^EPIC( AIRCRAFT|$)/, 'Epic'],
];
const FAM = [
  ['Cirrus','SR20',/^SR ?20/],['Cirrus','SR22T',/^SR ?22 ?T/],['Cirrus','SR22',/^SR ?22/],
  ['Diamond','DA20',/^DA ?20/],['Diamond','DA40 NG',/^DA ?40 ?(NG|D)\b|^DA ?40 ?NG|^DA40D/],['Diamond','DA40',/^DA ?40/],['Diamond','DA42',/^DA ?42/],['Diamond','DA62',/^DA ?62/],
  ['Cessna','120/140',/^(120|140)/],['Cessna','150/152',/^(F|A|FA)?15[02]/],['Cessna','170',/^170/],
  ['Cessna','172RG',/^172 ?RG/],['Cessna','172 Hawk XP',/^(F?R172|R172)/],['Cessna','172',/^(F|P)?172/],['Cessna','175',/^175/],
  ['Cessna','177/Cardinal',/^177/],['Cessna','180/185',/^(A)?18[05]/],['Cessna','182',/^(F|R|T|TR|FR)?182/],['Cessna','195',/^19[05]/],
  ['Cessna','205/206/207',/^(P|T|U|TU|TP)?20[567]|^210-5/],['Cessna','210',/^(P|T)?210/],
  ['Cessna','350/400 (Columbia)',/^(LC4[012]|T240|400|350)/],
  ['Cessna','310/320',/^T?-?3[12]0/],['Cessna','335/340',/^3(35|40)/],['Cessna','336/337',/^(M|T|P|F)?33[67]/],['Cessna','401-421 twins',/^4(01|02|11|14|21)/],
  ['Piper','J-3 Cub',/^J-?3/],['Piper','PA-18 Super Cub',/^PA-?18/],['Piper','PA-22 Tri-Pacer/Colt',/^PA-?22/],
  ['Piper','PA-28R Arrow',/^PA-?28R/],['Piper','PA-28 Cherokee/Warrior/Archer',/^PA-?28(-|$)/],
  ['Piper','PA-32 Cherokee Six/Saratoga',/^PA-?32/],['Piper','PA-24 Comanche',/^PA-?24/],
  ['Piper','PA-46 Meridian/M500/M600/M700',/^PA-?46R?-? ?(500|600|701) ?TP|^P46T/],['Piper','PA-46 Malibu/Mirage',/^PA-?46/],
  ['Piper','PA-23 Apache/Aztec',/^PA-?23/],['Piper','PA-30/39 Twin Comanche',/^PA-?(30|39)/],['Piper','PA-34 Seneca',/^PA-?34/],
  ['Piper','PA-38 Tomahawk',/^PA-?38/],['Piper','PA-44 Seminole',/^PA-?44/],['Piper','PA-31 Navajo',/^PA-?31/],['Piper','PA-12 Super Cruiser',/^PA-?12/],
  ['Beech','Bonanza 35 (V-tail)',/^[A-Z]?35(?!-)[A-Z]?$|^[A-Z]35[AB]?$|^35$/],['Beech','Bonanza 33',/^(35-)?[A-Z]?33[A-Z]?$|^35-[A-Z]?33/],
  ['Beech','Bonanza 36',/^[A-Z]?36/],['Beech','Musketeer/Sundowner/Sierra',/^[A-Z]?(19|23|24)([A-Z]?$|-|R$)/],
  ['Beech','Baron 55/58',/^(95-)?[A-Z]?-?55|^[A-Z]?58/],['Beech','Travel Air 95',/^[A-Z]?95/],['Beech','Duchess 76',/^76/],['Beech','Skipper 77',/^77$/],
  ['Pilatus','PC-12',/^PC[- ]?12/],['Epic','E1000',/^E ?1000/],['Daher','TBM',/^TBM/],
  ['Mooney','M20 (C/E/F/G/J)',/^M-?20[CDEFGJ]/],['Mooney','M20K/M/R/S/TN/V',/^M-?20(K|M|R|S|TN|V|U)/],['Mooney','M20 early (A/B)',/^M-?20[AB]?$/],
];
const TURBOPROP = new Set(['PA-46 Meridian/M500/M600/M700', 'PC-12', 'E1000', 'TBM']);
export function family(make, model) {
  const m = String(make || '').toUpperCase();
  const b = (BR.find(([r]) => r.test(m)) || [])[1];
  if (!b) return [null, null];
  let mo = String(model || '').toUpperCase().trim().replace(/^(CESSNA|PIPER|BEECH|MOONEY|CIRRUS|DIAMOND)\s+/, '').replace('PA ', 'PA-');
  const f = FAM.find(([bb, , r]) => bb === b && r.test(mo));
  return [b, f ? f[1] : null];
}

// Piston fixed-wing. Early NTSB records often have no aircraft category and no engines yet (seen 25-Nov-2026:
// a new Cessna 210D case with category null, engines []), so:
//   category given and not Airplane -> out;  engine type given -> reciprocating only;
//   otherwise a known piston family is in, a known turbine/jet/rotorcraft make or model is out, and
//   anything else (homebuilts, Maules, Citabrias…) is in, marked "engine not yet stated".
// v0.59 (04-Dec-2026): balloon makers. NTSB's first notice can lack the category, and two hot-air balloons got in
// (Aerostar International RX-7, Rio Rancho NM; Balony Kubicek BB85Z, Petaluma CA, both 28-Nov-2026). "AEROSTAR
// INTERNATIONAL" is the balloon maker (Raven); Piper/Ted Smith Aerostar airplanes are listed under other make names.
const BALLOON_MAKE = /BALLOON|BALONY|KUBICEK|^AEROSTAR INTERNATIONAL|^CAMERON|^LINDSTRAND|^ULTRAMAGIC|^HEAD BALLOON|^FIREFLY|^THUNDER (&|AND) COLT|^AVIAN BALLOON|^RAVEN INDUSTRIES|^ADAMS BALLOON|^GALAXY BALLOON|^APEX BALLOON|AIRSHIP|BLIMP/;
const NOT_PISTON_MAKE = /^(BOEING|AIRBUS|EMBRAER|BOMBARDIER|CANADAIR|GULFSTREAM|LEARJET|DASSAULT|HONDA AIRCRAFT|HONDAJET|ATR|DE HAVILLAND CANADA|VIKING AIR|SAAB|FOKKER|MCDONNELL|LOCKHEED|ROBINSON|BELL|SIKORSKY|EUROCOPTER|AIRBUS HELICOPTERS|AGUSTA|LEONARDO|MD HELICOPTERS|HUGHES|ENSTROM|SCHWEIZER|HILLER|KAMAN|AIR TRACTOR|THRUSH|AYRES|QUEST|KODIAK|DAHER|SOCATA|EPIC|PILATUS|ECLIPSE|CIRRUS DESIGN CORP VISION|BEECH(CRAFT)? (KING|PREMIER)|TEXTRON (BELL|EAVIATION))/;
const NOT_PISTON_MODEL = /^(208|CITATION|5\d\d|6\d\d|7\d\d|C-?208|PA-?31T|PA-?42|PA-?46-?(500|600|701)TP|B?200|B?300|350|C?90|E?90|F90|1900|99|SF50|TBM|PC-?(6|12|24)|AT-?(5|6|8)\d\d|DHC-?[2-8]|R(22|44|66)|EC|AS ?3|BO-?105|BK|UH|OH|MD ?(5|9)|369)/;
// v0.28 (Wayne, 26-Nov-2026): jet warbird trainers, which NTSB first lists with no engine type (L-39C N339NA, 08-Nov-2026).
// Narrow on purpose: piston warbird trainers (T-6/SNJ/Harvard, T-28, T-34A/B, Yak-52, CJ-6) stay in.
const JET_WARBIRD_TRAINER = /^(L-?29|L-?39|L-?59|L-?159|TS-?11|ISKRA|T-?33|T-?37|A-?37|T-?38|CM-?170|MAGISTER|FOUGA|JET PROVOST|BAC.*167|STRIKEMASTER|CT-?114|CL-?41|TUTOR|MIG-?\d|S-?211|G-?4 |SUPER GALEB|HJT|HAWK MK)/;
export function isPiston(c) {
  const cat = c.cat.toUpperCase(), eng = c.engType.toUpperCase();
  if (cat && !/^AIRPLANE/.test(cat)) return false;
  if (eng) return /RECIP/.test(eng);
  const mk = c.make.toUpperCase(), mo = c.model.toUpperCase().replace(/^(CESSNA|PIPER|BEECH)\s+/, '');
  // turbine versions that the piston family regexes would otherwise catch (PA-31T Cheyenne, Lancair IV-P-T Propjet)
  if (/^PA-?31T|^PA-?42|IV-?P-?T\b|PROPJET|JETPROP/.test(mo)) return false;
  if (/^AERO VODOCHODY/.test(mk) || JET_WARBIRD_TRAINER.test(mo)) return false;
  if (c.fam) return !TURBOPROP.has(c.fam);
  if (NOT_PISTON_MAKE.test(mk) || BALLOON_MAKE.test(mk)) return false;
  if (/^(CESSNA|TEXTRON|BEECH|PIPER|HAWKER|RAYTHEON)/.test(mk) && NOT_PISTON_MODEL.test(mo)) return false;
  return true;
}

// ---------------------------------------------------------------- email (Resend)
// POST https://api.resend.com/emails, Authorization: Bearer <RESEND_API_KEY>, JSON {from, to, subject, text}
// (resend.com/docs/api-reference/emails/send-email, read 25-Nov-2026). Free plan: 3,000 a month, 100 a day.
// Until a domain is verified in Resend, the sender must be onboarding@resend.dev and Resend delivers only to
// the Resend account's own address (resend.com/docs/knowledge-base/403-error-resend-dev-domain). PING_FROM sets
// a different sender. alerts.wamware.com was verified in Resend 25-Nov-2026 (DNS at Sierra Web / Domains Done Right),
// so the default sender is pings@alerts.wamware.com.
// ntfy was dropped 25-Nov-2026: its iPhone app showed pings only inside the app.
export const emailReady = () => !!env('RESEND_API_KEY');
// Sending caps (v0.11): Resend's free plan allows 100 emails a day, so stay under it with room for confirm emails.
export const CAP_DAY_ALL = 90, CAP_DAY_PROFILE = 12;
export const apiUrl = q => APP_URL + '.netlify/functions/api?' + new URLSearchParams(q).toString();
// v0.51: "Manage my pings" link in every ping email. The token sits after # so it never reaches a server log;
// the page trades it for a sign-in on that device (api.mjs op=verify).
export const manageUrl = p => p.mtoken ? `${APP_URL}#m=${p.code}.${p.mtoken}` : APP_URL + '#secPings';
export const unsubUrl = p => p.etoken ? apiUrl({ op: 'unsub', code: p.code, t: p.etoken }) : '';
export const page = (title, msg, link = APP_URL) => new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{margin:0;padding:40px 16px;background:#10141a;color:#e7e4dc;font:15px/1.5 -apple-system,system-ui,sans-serif}main{max-width:520px;margin:0 auto}h1{font-size:19px}a{color:#f5a623}</style></head>
<body><main><h1>${title}</h1><p>${msg}</p><p><a href="${link}">Open Tracking Piston GA Accidents</a></p></main></body></html>`, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
// v0.40: a ping passes its own full `text` and `html` (ping-email.mjs); other emails pass `body` and get the footer added
export async function sendEmail(to, { title, body, click = '', unsub = '', manage = '', text: fullText = '', html = '' }) {
  const key = env('RESEND_API_KEY');
  if (!key) return { ok: false, status: 0, why: 'Email sending is not set up on the server yet (RESEND_API_KEY).' };
  if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,}$/.test(to || '')) return { ok: false, status: 0, why: 'No valid email address in the profile.' };
  const text = fullText || String(body || '') + (click ? `\n\nOpen in the app: ${click}` : '') +
    `\n\n--\nTracking Piston GA Accidents (GeezerGeek Pilot). ${manage ? 'Manage my pings: ' + manage : APP_URL}` +
    (unsub ? `\nStop all emails with one click: ${unsub}` : '');
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env('PING_FROM') || 'Tracking Piston GA Accidents <pings@alerts.wamware.com>', to: [to], subject: String(title || '').slice(0, 200), text, ...(html ? { html } : {}) }),
  });
  let why = '';
  if (!r.ok) { try { why = (await r.json()).message || ''; } catch (e) { /* ignore */ } }
  return { ok: r.ok, status: r.status, why };
}

export const fmtDate = iso => {
  const M = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  return m ? `${m[3]}-${M[+m[2] - 1]}-${m[1]}` : '';
};
export const caseLine = c => `${fmtDate(c.date)} ${c.reg} ${c.make} ${c.model}, ${c.city}${c.st ? ', ' + c.st : ''}`;
export const injuryText = c => c.fatal ? `${c.fatal} fatal` : c.serious ? `${c.serious} serious` : c.minor ? `${c.minor} minor` : c.highest ? 'no injuries' : 'injuries not yet stated';
export const reportPdf = c => c.mkey ? `https://data.ntsb.gov/carol-repgen/api/Aviation/ReportMain/GenerateNewestReport/${c.mkey}/pdf` : '';

export const json = (status, body, extra = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
});

// v0.62 (Wayne, 04-Dec-2026): ping rules are one row per severity: on/off, and that row's own types (none = all
// types). Wayne's example: Fatal on, all types; Serious on, Cirrus (all) + Diamond (all); Minor and No injuries off.
// Older settings ({fatal, newOn, sev, fams}) are read as: fatal flag → Fatal on, all types; newOn → each listed
// severity (all four if none listed) on, with the old shared type list; ticked severities count even if newOn was off.
export const SEVS = ['Fatal', 'Serious', 'Minor', 'None'];
export function rowsOf(r) {
  r = r || {};
  const fl = a => (Array.isArray(a) ? a.slice(0, 60).map(x => String(x).slice(0, 60)) : []);
  if (r.rows && typeof r.rows === 'object') return Object.fromEntries(SEVS.map(k => { const x = r.rows[k] || {}; return [k, { on: !!x.on, fams: fl(x.fams) }]; }));
  const o = Object.fromEntries(SEVS.map(k => [k, { on: false, fams: [] }]));
  // v0.64 (Wayne, 04-Dec-2026): "more rather than less" — severities ticked under an unticked master box count as on
  const sv = (r.sev || []).length ? r.sev : (r.newOn ? SEVS : []);
  for (const k of sv) if (o[k]) o[k] = { on: true, fams: fl(r.fams) };
  if (r.fatal !== false) o.Fatal = { on: true, fams: [] };
  return o;
}
