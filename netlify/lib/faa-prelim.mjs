// FAA Preliminary Accident and Incident Notices (v0.16, 25-Nov-2026).
//
// Source: the dashboard on https://www.faa.gov/data_research/accident_incident/preliminary_data
// ("notices reported ... within the past 10 business days. All information is preliminary and subject to change").
// Its Detailed Notices view exports as CSV with no sign-in:
//   https://explore.dot.gov/t/FAA/views/PrelimininaryAccidentandIncidentReportData/DetailedNotices.csv
// (FAA's own spelling, "Prelimininary"). Checked 25-Nov-2026 in a browser with cookies off: about 600 lines,
// entries 12-Nov to 25-Nov-2026, N462DL (Cirrus SR22, Jackson MS, 21-Nov-2026, ACCIDENT, FATAL) among them.
//
// The export copies the dashboard's layout, so one notice is spread over ~7 lines that share a UniqueID
// (N-number + city + event date). Header seen 25-Nov-2026 (names repeat):
//   AIRCRAFT_MODEL, CITY, Date Entered, EVENT DATE, EVENT TYPE, Highlight, Label - Acft Make Name (crop),
//   Label - Fatal, Label - Loc State Name (crop), REGIST_NBR, UniqueID, aircraft, Label - Fatal, REGIST_NBR,
//   STATE + COUNTRY, STATE, Max. Document, Min. Date Entered, …
// Each field is taken from the first line of the group that has it. If FAA changes the dashboard, the header
// check fails and the poll records the error and carries on (manual prelim entries still work).
// Damage, injury counts, flight phase and the description are only on each notice's report page, not in the CSV.

export const FAA_CSV = 'https://explore.dot.gov/t/FAA/views/PrelimininaryAccidentandIncidentReportData/DetailedNotices.csv';
export const FAA_PAGE = 'https://www.faa.gov/data_research/accident_incident/preliminary_data';

const ST = { ALABAMA: 'AL', ALASKA: 'AK', ARIZONA: 'AZ', ARKANSAS: 'AR', CALIFORNIA: 'CA', COLORADO: 'CO', CONNECTICUT: 'CT',
  DELAWARE: 'DE', 'DISTRICT OF COLUMBIA': 'DC', FLORIDA: 'FL', GEORGIA: 'GA', HAWAII: 'HI', IDAHO: 'ID', ILLINOIS: 'IL',
  INDIANA: 'IN', IOWA: 'IA', KANSAS: 'KS', KENTUCKY: 'KY', LOUISIANA: 'LA', MAINE: 'ME', MARYLAND: 'MD',
  MASSACHUSETTS: 'MA', MICHIGAN: 'MI', MINNESOTA: 'MN', MISSISSIPPI: 'MS', MISSOURI: 'MO', MONTANA: 'MT',
  NEBRASKA: 'NE', NEVADA: 'NV', 'NEW HAMPSHIRE': 'NH', 'NEW JERSEY': 'NJ', 'NEW MEXICO': 'NM', 'NEW YORK': 'NY',
  'NORTH CAROLINA': 'NC', 'NORTH DAKOTA': 'ND', OHIO: 'OH', OKLAHOMA: 'OK', OREGON: 'OR', PENNSYLVANIA: 'PA',
  'RHODE ISLAND': 'RI', 'SOUTH CAROLINA': 'SC', 'SOUTH DAKOTA': 'SD', TENNESSEE: 'TN', TEXAS: 'TX', UTAH: 'UT',
  VERMONT: 'VT', VIRGINIA: 'VA', WASHINGTON: 'WA', 'WEST VIRGINIA': 'WV', WISCONSIN: 'WI', WYOMING: 'WY',
  'PUERTO RICO': 'PR', 'VIRGIN ISLANDS': 'VI', 'U.S. VIRGIN ISLANDS': 'VI', GUAM: 'GU' };
export const stateCode = s => { const u = String(s || '').toUpperCase().trim(); return ST[u] || (Object.values(ST).includes(u) ? u : ''); };

// RFC 4180 lines (quoted fields may hold commas and doubled quotes)
export function parseCsv(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(f); f = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += ch;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows.filter(r => r.some(x => x !== ''));
}

const mdyToIso = s => { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s || ''); return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : ''; };

// -> [{reg, date, entered, make, model, city, stName, st, type, fatal}]
// v0.60 (04-Dec-2026): FAA's 01-Dec-2026 export (view faa_ai_prelim, file faa_ai_prelim.csv) is one row per notice
// with plain column names, and it now carries injury counts, damage, flight phase and FAA's one-line description.
// Header seen 04-Dec-2026 (Wayne's download, 184 notices, events 02-Nov to 03-Dec-2026):
//   ACFT_DMG_DESC, ACFT_MAKE_NAME, ACFT_MODEL_NAME, …_INJ_FATAL/_SERIOUS/_MINOR (crew, cabin crew, passengers, ground,
//   unknown), ENTRY_DATE, EVENT_LCL_DATE, EVENT_TYPE_DESC, FAR_PART, FATAL_FLAG, FLT_ACTIVITY, FLT_PHASE,
//   LOC_CITY_NAME, LOC_CNTRY_NAME, LOC_STATE_NAME, MAX_INJ_LVL, REGIST_NBR, RMK_TEXT, UniqueID, UPDATED
// FAA writes in capitals; descriptions are turned into sentence case (words with digits kept as they are).
const sentence = t => String(t || '').trim().toLowerCase()
  .replace(/(^|[.!?]\s+)([a-z])/g, (m, a, b) => a + b.toUpperCase())
  .replace(/\b([a-z]*\d[a-z0-9]*)\b/g, w => w.toUpperCase())
  .replace(/\b(faa|ntsb|atc|ifr|vfr|ils|gps|n\d\w*)\b/g, w => w.toUpperCase());
function noticesFromRows(rows) {
  const h = rows[0].map(x => x.trim()), ix = n => h.indexOf(n);
  const need = ['REGIST_NBR', 'EVENT_LCL_DATE', 'EVENT_TYPE_DESC', 'ACFT_MAKE_NAME', 'ACFT_MODEL_NAME', 'LOC_CITY_NAME'];
  const miss = need.filter(n => ix(n) < 0);
  if (miss.length) throw new Error('FAA notices CSV layout changed (missing ' + miss.join(', ') + ')');
  const sum = (r, kind) => ['FLT_CRW', 'CBN_CRW', 'PAX', 'GRND', 'UNK'].reduce((a, g) => a + (parseInt(r[ix(`${g}_INJ_${kind}`)], 10) || 0), 0);
  const v = (r, n) => (ix(n) < 0 ? '' : String(r[ix(n)] || '').trim());
  return rows.slice(1).map(r => {
    const reg = v(r, 'REGIST_NBR').toUpperCase().replace(/[\s-]/g, '');
    const stName = v(r, 'LOC_STATE_NAME'), nFatal = sum(r, 'FATAL');
    return { reg, date: v(r, 'EVENT_LCL_DATE').slice(0, 10), entered: v(r, 'ENTRY_DATE').slice(0, 10),
      make: v(r, 'ACFT_MAKE_NAME'), model: v(r, 'ACFT_MODEL_NAME'), city: v(r, 'LOC_CITY_NAME'), stName, st: stateCode(stName),
      type: v(r, 'EVENT_TYPE_DESC').toUpperCase(), fatal: v(r, 'FATAL_FLAG').toUpperCase() === 'YES' || nFatal > 0,
      nFatal, nSerious: sum(r, 'SERIOUS'), nMinor: sum(r, 'MINOR'), maxInj: v(r, 'MAX_INJ_LVL').toLowerCase(),
      damage: v(r, 'ACFT_DMG_DESC').toLowerCase(), phase: v(r, 'FLT_PHASE').toLowerCase(), farPart: v(r, 'FAR_PART'),
      activity: v(r, 'FLT_ACTIVITY').toLowerCase(), remark: sentence(v(r, 'RMK_TEXT')) };
  }).filter(n => n.reg && /^\d{4}-\d{2}-\d{2}$/.test(n.date));
}

export function noticesFromCsv(text) {
  const rows = parseCsv(String(text || '').replace(/^﻿/, ''));
  if (!rows.length) throw new Error('FAA notices CSV was empty');
  if (rows[0].some(x => x.trim() === 'EVENT_LCL_DATE')) return noticesFromRows(rows);   // v0.60: 01-Dec-2026 layout
  const h = rows[0].map(x => x.trim());
  const idx = name => h.reduce((a, x, i) => (x === name ? a.concat(i) : a), []);
  const need = ['UniqueID', 'REGIST_NBR', 'AIRCRAFT_MODEL', 'CITY', 'EVENT DATE', 'EVENT TYPE'];
  const miss = need.filter(n => !idx(n).length);
  if (miss.length) throw new Error('FAA notices CSV layout changed (missing ' + miss.join(', ') + ')');
  const I = { id: idx('UniqueID')[0], reg: idx('REGIST_NBR'), model: idx('AIRCRAFT_MODEL'), city: idx('CITY'),
    ev: idx('EVENT DATE'), type: idx('EVENT TYPE'), fatal: idx('Label - Fatal'), make: idx('aircraft').concat(idx('Label - Acft Make Name (crop)')),
    st: idx('STATE').concat(idx('STATE + COUNTRY'), idx('Label - Loc State Name (crop)')), entered: idx('Min. Date Entered').concat(idx('Date Entered')) };
  const groups = new Map();
  rows.slice(1).forEach(r => { const k = (r[I.id] || '').trim(); if (!k) return; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); });
  const first = (g, cols) => { for (const c of cols) for (const r of g) { const v = (r[c] || '').trim(); if (v) return v; } return ''; };
  const out = [];
  groups.forEach(g => {
    const reg = first(g, I.reg).toUpperCase().replace(/[\s-]/g, '');
    const evRaw = first(g, I.ev);
    const date = /^\d{4}-\d{2}-\d{2}/.test(evRaw) ? evRaw.slice(0, 10) : mdyToIso(evRaw);
    const stName = first(g, I.st);
    out.push({ reg, date, entered: mdyToIso(first(g, I.entered)), make: first(g, I.make), model: first(g, I.model),
      city: first(g, I.city), stName, st: stateCode(stName), type: first(g, I.type).toUpperCase(),
      fatal: /FATAL/i.test(first(g, I.fatal)) });
  });
  return out.filter(n => n.reg && n.date);
}

// v0.27: FAA's server answered 403 on the 13:23 check of 26-Nov-2026 after working all morning. Send an
// identifying User-Agent (some front ends refuse Node's default). v0.30: no in-run retry; the next check retries.
const FAA_HEADERS = { Accept: 'text/csv, text/plain;q=0.9, */*;q=0.5',
  'User-Agent': 'Mozilla/5.0 (compatible; GeezerGeekPilot-TrackingPistonGA/1.0; +https://tracking-piston-ga-accidents.netlify.app/)' };
export async function fetchFaaNotices(ms = 5000) {
  let last;
  for (let i = 0; i < 1; i++) {   // v0.30: one try (runs must stay short); the next check tries again
    if (i) await new Promise(r => setTimeout(r, 2500));
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(FAA_CSV_NEW, { headers: FAA_HEADERS, signal: ctl.signal });   // v0.60: the 01-Dec-2026 export
      if (r.ok) return noticesFromCsv(await r.text());
      last = new Error('FAA notices answered ' + r.status);
      if (r.status < 403 || r.status === 404) break;   // retry only refusals/rate limits/server errors
    } catch (e) { last = e.name === 'AbortError' ? new Error('FAA notices timed out') : e; }
    finally { clearTimeout(t); }
  }
  throw last;
}

// v0.58 (Wayne, 04-Dec-2026): the FAA page (updated 01-Dec-2026) now links a different export, view
// "faa_ai_prelim". About once an hour while reads fail, check that link and the old one with the app's own
// identifying User-Agent, and keep what comes back (status, type, first lines), so we can tell whether the old view
// was retired and what the new CSV looks like. No disguised clients: if the FAA refuses us, we ask them, not dodge it.
export const FAA_CSV_NEW = 'https://explore.dot.gov/t/FAA/views/faa_ai_prelim/faa_ai_prelim.csv';
export async function probeFaa(ms = 2500) {   // short: checks must stay under 15 s
  const out = { at: new Date().toISOString(), tries: [] };
  for (const [view, url] of [['new', FAA_CSV_NEW], ['old', FAA_CSV]]) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(url, { headers: FAA_HEADERS, signal: ctl.signal, redirect: 'manual' });
      const body = await r.text().catch(() => '');
      out.tries.push({ view, url, status: r.status, type: r.headers.get('content-type') || '', location: r.headers.get('location') || '',
        bytes: body.length, lines: body.split('\n').length, head: body.slice(0, 1500) });
    } catch (e) { out.tries.push({ view, url, error: e.name === 'AbortError' ? 'timed out' : e.message }); }
    finally { clearTimeout(t); }
  }
  return out;
}

// FAA lists everything (airliners, helicopters, balloons, drones…). Makes that are never piston airplanes, on top of
// the NTSB list's own test (isPiston). FAA uses short make names ("HONDA", "HAWKER", "AMAZON").
export const FAA_NOT_PISTON = /HELICOPTER|ROTORCRAFT|GYRO|BALLOON|AIRSHIP|BLIMP|GOODYEAR|AMAZON|ZIPLINE|WING AVIATION|DRONE|\bUAS\b|ULTRALIGHT|^HONDA|^HAWKER$|^SIKORSKY|^AGUSTA|^MCDONNELL|^SCHWEIZER|^SILLER|^AEROSPATIALE|^DASSAULT|^CANADAIR|^DE ?HAVILLAND/;

// one prelim entry, as the page and the pings see it
export const prelimId = (reg, date) => `P-${reg}-${date}`;
