// Tracking Piston GA Accidents: the check (scheduled function; no URL).
// v0.30: one run at a time (lock), and short runs (under the scheduler's ~15 s wait).
// v0.29: wakes every 5 minutes but does a full check only when an hour has passed since the last one, or while
// earlier months are still being filled in (then each wake-up fills the next ~10 s worth). So a fill-in finishes in
// minutes, and otherwise it's the same hourly check as before. NTSB data changes at most a few times a day; hourly
// keeps a fatal ping within about an hour of NTSB posting the case. v0.68: between hourly checks it also runs the
// daily full check (every open case re-read, ~03:00 Pacific) and finishes one a page started. Run on demand in Netlify: Functions > poll > Run now.
import { runPoll, sweepStep, trendStep, trendLastFull, TREND_RULES } from '../lib/poll-core.mjs';
import { blobs, sinceNow } from '../lib/common.mjs';

export default async (req, context) => {
  const B = blobs(context);
  if (B.ok) {
    const [state, status] = await Promise.all([B.get('cases'), B.get('status')]);
    // a list from before v0.24 has no coveredFrom yet: it's complete only from 01-Oct-2026
    const cov = state ? (state.coveredFrom || ((state.backfillTo || state.backfillDone) ? '2026-10-01' : '')) : '';
    const filling = !!(cov && cov > sinceNow());
    const due = !status || !status.lastRun || Date.now() - Date.parse(status.lastRun) >= 55 * 60e3;
    if (!filling && !due) {
      // v0.68: the full check (sweepStep): daily from ~03:00 Pacific, and any run a page left part done, ~20 s a wake-up
      const sw = (await B.get('sweep')) || {};
      const hr = +new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' }).format(new Date());
      const dueDaily = hr >= 3 && hr < 6 && (!sw.doneAt || Date.now() - Date.parse(sw.doneAt) > 20 * 3600e3);
      // v0.70: the key stats' trend, built from NTSB when missing and each year from 01-Feb for the year just ended
      const tr = await B.get('trend');
      if (!tr || tr.last < trendLastFull() || tr.rules !== TREND_RULES) {
        const t0 = Date.now();
        while (Date.now() - t0 < 18e3) { const r = await trendStep(context); if (r.done || r.busy) break; }
        return;
      }
      if (!(sw.ids && sw.ids.length) && !dueDaily) return;
      const t0 = Date.now();
      while (Date.now() - t0 < 18e3) {
        const r = await sweepStep(context, { start: dueDaily, minGapMs: 20 * 3600e3 });
        if (r.done || r.busy) break;
      }
      return;
    }
    // v0.30 lock: Netlify's scheduler stops waiting after ~15 s and invokes again (seen 26-Nov-2026: three
    // overlapping runs 15 s apart). A second run while one is under way would repeat its work and could
    // repeat a ping, so it stands down. The lock expires by itself after 2 minutes.
    const lock = await B.get('lock');
    if (lock && lock.at && Date.now() - lock.at < 120e3) { console.log('check already running; skipped'); return; }
    await B.set('lock', { at: Date.now() });
  }
  try {
    const s = await runPoll(context, { gapBudgetMs: 4000 });
    console.log(JSON.stringify(s));
  } finally { if (B.ok) await B.set('lock', { at: 0 }); }
};

export const config = { schedule: '*/5 * * * *' };
