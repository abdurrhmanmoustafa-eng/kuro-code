'use strict';
// Scheduled tasks: a prompt that Kuro Code runs in a project on a cron schedule, while the app is open.
// Cron has five fields (minute hour day-of-month month day-of-week) in local time, with *, lists,
// ranges and steps, plus @hourly, @daily, @weekly and @monthly.

const NAMED = { '@hourly': '0 * * * *', '@daily': '0 9 * * *', '@weekly': '0 9 * * 1', '@monthly': '0 9 1 * *' };
const LIMITS = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function parseField(text, [min, max], idx) {
  const out = new Set();
  for (const part of String(text).split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) throw new Error(`"${part}" is not a valid cron value`);
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      lo = Number(m[2]);
      hi = m[3] != null ? Number(m[3]) : m[4] ? max : lo;
    }
    const step = m[4] ? Number(m[4]) : 1;
    // Weekday 7 is Sunday, like 0.
    if (idx === 4 && lo === 7 && hi === 7) lo = hi = 0;
    else if (idx === 4 && hi === 7 && lo <= 6) {
      hi = 6;
      out.add(0);
    }
    if (lo < min || hi > max || lo > hi || step < 1) throw new Error(`"${part}" is out of range (${min}-${max})`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

function parseCron(expr) {
  const src = NAMED[String(expr || '').trim()] || String(expr || '').trim();
  const f = src.split(/\s+/);
  if (f.length !== 5) throw new Error('A schedule needs five fields: minute hour day month weekday');
  const sets = f.map((x, i) => parseField(x, LIMITS[i], i));
  return { minutes: sets[0], hours: sets[1], dom: sets[2], months: sets[3], dow: sets[4], domAny: f[2] === '*', dowAny: f[4] === '*', source: src };
}

function dayMatches(c, d) {
  const dom = c.dom.has(d.getDate());
  const dow = c.dow.has(d.getDay());
  // Standard cron: when both are restricted, either one matching is enough.
  if (!c.domAny && !c.dowAny) return dom || dow;
  return dom && dow;
}

// The first time strictly after `after` that the schedule fires (a Date), or null within ~2 years.
function nextRun(expr, after = new Date()) {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  const d = new Date(after.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = after.getTime() + 2 * 366 * 24 * 3600 * 1000;
  while (d.getTime() <= limit) {
    if (!c.months.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(c, d)) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!c.hours.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!c.minutes.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }
    return d;
  }
  return null;
}

const pad = (n) => String(n).padStart(2, '0');
function only(set) {
  return set.size === 1 ? [...set][0] : null;
}

// Plain-language description of a schedule, for the list in Settings.
function describe(expr) {
  let c;
  try {
    c = parseCron(expr);
  } catch (e) {
    return `Invalid: ${e.message}`;
  }
  const m = only(c.minutes);
  const h = only(c.hours);
  const allDays = c.domAny && c.dowAny && c.months.size === 12;
  const [mf, hf, domf, , dowf] = c.source.split(/\s+/);
  if (mf === '*' && hf === '*' && allDays) return 'Every minute';
  if (/^\*\/\d+$/.test(mf) && hf === '*' && allDays) return `Every ${mf.slice(2)} minutes`;
  if (m != null && hf === '*' && allDays) return m === 0 ? 'Every hour' : `Every hour at :${pad(m)}`;
  if (m != null && /^\*\/\d+$/.test(hf) && allDays) return `Every ${hf.slice(2)} hours at :${pad(m)}`;
  if (m != null && h != null) {
    const at = `${pad(h)}:${pad(m)}`;
    if (allDays) return `Every day at ${at}`;
    if (c.domAny && c.months.size === 12) {
      if (dowf === '1-5') return `Weekdays at ${at}`;
      if (dowf === '0,6' || dowf === '6,0') return `Weekends at ${at}`;
      return `Every ${[...c.dow].sort().map((d) => DAYS[d]).join(', ')} at ${at}`;
    }
    if (c.dowAny && c.months.size === 12 && only(c.dom) != null) return `Monthly on day ${domf} at ${at}`;
  }
  return `Cron: ${c.source}`;
}

// Schedules whose next time after their last check has come: [{ schedule, due }].
function dueSchedules(list, now = new Date()) {
  const out = [];
  for (const s of list || []) {
    if (!s.enabled || !s.cron || !s.prompt) continue;
    let next;
    try {
      next = nextRun(s.cron, new Date(s.lastChecked || s.createdAt || now.getTime() - 60000));
    } catch {
      continue;
    }
    if (next && next.getTime() <= now.getTime()) out.push({ schedule: s, due: next });
  }
  return out;
}

module.exports = { parseCron, nextRun, describe, dueSchedules, NAMED };
