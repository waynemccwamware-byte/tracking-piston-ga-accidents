// v0.72 (Wayne, 14-Dec-2026): public flight-track links for an accident record (page and ping emails share this file).
// Not formal sources, so the page shows them subdued (gray), apart from NTSB/FAA.
//
// ADS-B Exchange: globe.adsbexchange.com runs tar1090. Its README-query.md (checked 14-Dec-2026):
//   icao=<hex> selects the plane (preferred over reg=, which loads more slowly); showTrace=YYYY-MM-DD shows the
//   trace for one UTC date; startTime / endTime = HH:MM:SS (UTC) trim it. One link shows one UTC date, so a
//   window over two or three UTC dates gets one link per date.
// Window (Wayne): the accident time ±12 h when NTSB gives one (c.utc, from eventTimeUtc), else the event date in the
//   state's time zone ±12 h (FAA prelim entries; NTSB cases without a time).
// FlightAware: flightaware.com/live/flight/<N-number>/history lists the aircraft's legs (checked 14-Dec-2026;
//   signed-out visitors see 14 days, free Basic accounts 3 months). It can't open at a date.

// US N-number -> ICAO 24-bit address (hex). The FAA's fixed mapping of N1..N99999 onto A00001..ADF7C7.
// Checked against FR24's pages: N228FA = A1FF37, N939FR = AD07A5.
const LET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';   // no I or O
const SUFFIX = 1 + LET.length * (1 + LET.length);   // 601: none, A..Z, AA..ZZ
const B4 = 1 + LET.length + 10;                     // 35
const B3 = 10 * B4 + SUFFIX;                        // 951
const B2 = 10 * B3 + SUFFIX;                        // 10111
const B1 = 10 * B2 + SUFFIX;                        // 101711
const sufOff = s => !s ? 0 : (LET.length + 1) * LET.indexOf(s[0]) + 1 + (s.length > 1 ? LET.indexOf(s[1]) + 1 : 0);
export function n2hex(tail) {
  const t = String(tail || '').toUpperCase().replace(/^N[CXLR]?/, '');
  if (!/^[1-9][0-9A-Z]{0,4}$/.test(t) || /[IO]/.test(t)) return '';
  if (/[A-Z].*[0-9]/.test(t) || /[A-Z]{3}/.test(t)) return '';   // letters only at the end, at most two
  let out = 0xA00001 + (+t[0] - 1) * B1;
  const steps = [B2, B3, B4];
  for (let i = 1; i < t.length; i++) {
    const ch = t[i];
    if (LET.includes(ch)) return (out + (i === 4 ? 1 + LET.indexOf(ch) : sufOff(t.slice(i, i + 2)))).toString(16);
    if (i === 4) { out += 1 + LET.length + +ch; break; }
    out += SUFFIX + +ch * steps[i - 1];
  }
  return out.toString(16);
}

// State -> its main time zone (states that span two zones use the bigger one; the ±12 h covers the hour).
const TZ = { AK: 'America/Anchorage', HI: 'Pacific/Honolulu', AZ: 'America/Phoenix', PR: 'America/Puerto_Rico', VI: 'America/St_Thomas',
  GU: 'Pacific/Guam', CA: 'America/Los_Angeles', NV: 'America/Los_Angeles', OR: 'America/Los_Angeles', WA: 'America/Los_Angeles',
  ID: 'America/Boise', MT: 'America/Denver', WY: 'America/Denver', UT: 'America/Denver', CO: 'America/Denver', NM: 'America/Denver',
  ND: 'America/Chicago', SD: 'America/Chicago', NE: 'America/Chicago', KS: 'America/Chicago', OK: 'America/Chicago', TX: 'America/Chicago',
  MN: 'America/Chicago', IA: 'America/Chicago', MO: 'America/Chicago', AR: 'America/Chicago', LA: 'America/Chicago', WI: 'America/Chicago',
  IL: 'America/Chicago', MS: 'America/Chicago', AL: 'America/Chicago', TN: 'America/Chicago' };
const tzOf = st => TZ[String(st || '').toUpperCase()] || 'America/New_York';

// UTC milliseconds for a wall-clock time in a time zone
function zoned(y, mo, d, h, mi, tz) {
  const off = ms => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - ms;
  };
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let t = guess - off(guess);
  t = guess - off(t);
  return t;
}

const H = 3600e3, DAY = 24 * H;
const hms = ms => new Date(ms).toISOString().slice(11, 19);
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// c: {reg, date 'YYYY-MM-DD', st, utc 'YYYY-MM-DDTHH:MMZ' (when NTSB gives the time)}
// -> { hex, adsbx: [{day:'21-Nov', url}], fa: url, timed: bool } or null
export function trackLinks(c) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(c && c.date || '');
  if (!m || !c.reg) return null;
  const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/.test(c.utc || '') ? Date.parse(c.utc) : NaN;
  const timed = isFinite(at);
  let from, to;
  if (timed) { from = at - 12 * H; to = at + 12 * H; }
  else { const tz = tzOf(c.st), d0 = zoned(+m[1], +m[2], +m[3], 0, 0, tz), d1 = zoned(+m[1], +m[2], +m[3] + 1, 0, 0, tz); from = d0 - 12 * H; to = d1 + 12 * H; }
  const hex = n2hex(c.reg);
  const adsbx = [];
  if (hex) {
    for (let day = Math.floor(from / DAY) * DAY; day < to; day += DAY) {
      const iso = new Date(day).toISOString().slice(0, 10);
      const q = [`icao=${hex}`, `showTrace=${iso}`];
      if (from > day) q.push(`startTime=${hms(from)}`);
      if (to < day + DAY) q.push(`endTime=${hms(to - 1000)}`);
      q.push('trackLabels');
      adsbx.push({ day: `${iso.slice(8)}-${MON[+iso.slice(5, 7) - 1]}`, url: 'https://globe.adsbexchange.com/?' + q.join('&') });
    }
  }
  return { hex, adsbx, timed, fa: `https://www.flightaware.com/live/flight/${encodeURIComponent(String(c.reg).toUpperCase())}/history` };
}
