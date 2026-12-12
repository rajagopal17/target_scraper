// Daily USD cap for "Ask AI" calls made from the UI, plus one selection at a time.
// Spend is kept per local calendar day in a small JSON file so restarts do not reset it.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const err = (status, message) => Object.assign(new Error(message), { status });

/**
 * @param {{ file: string, dailyUsd: number, now?: () => string }} opts
 * `reserve(estimateUsd)` refuses (429) when today's spend plus the estimate would pass the cap and (409) while another
 * selection is running; it returns a ticket whose `commit(actualUsd)` books the real cost and `release()` frees the slot.
 */
export function createBudget({ file, dailyUsd, now = today }) {
  if (!(dailyUsd > 0)) throw new Error(`UI_LLM_DAILY_USD must be a positive number (got ${dailyUsd})`);
  let busy = false;

  function load() {
    try {
      const j = JSON.parse(readFileSync(file, 'utf8'));
      return j && j.day === now() && Number.isFinite(j.usd) ? j : { day: now(), usd: 0 };
    } catch { return { day: now(), usd: 0 }; }
  }
  function save(state) {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, file);
  }

  return {
    status() { const s = load(); return { dailyUsd, spentTodayUsd: +s.usd.toFixed(6), remainingUsd: +Math.max(0, dailyUsd - s.usd).toFixed(6) }; },
    reserve(estimateUsd) {
      if (busy) throw err(409, 'an AI selection is already running; wait for it to finish');
      const s = load();
      if (s.usd + estimateUsd > dailyUsd) {
        throw err(429, `daily AI budget reached: $${s.usd.toFixed(3)} of $${dailyUsd.toFixed(2)} spent today, this request needs about $${estimateUsd.toFixed(3)}. Narrow the filter, or raise UI_LLM_DAILY_USD in .env`);
      }
      busy = true;
      let open = true;
      return {
        commit(actualUsd) { if (!open) return; const cur = load(); cur.usd += Math.max(0, actualUsd || 0); save(cur); },
        release() { open = false; busy = false; },
      };
    },
  };
}
