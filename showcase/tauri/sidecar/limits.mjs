// Unavailable models: when a platform says "you've hit your limit", or its sign-in or key stopped working, or it can't
// be reached, or the model is gone from the account, the app notes it, moves to the next model they set up (the one
// for the job, then the default, then up to two backups, in order, skipping any on an unavailable platform), and goes
// back when it's free again. Pure pieces here; the turn itself is handled in sidekick.mjs (the failed request is
// retried on the next model, with a handoff note).

const MIN = 60_000, HOUR = 60 * MIN;
// How long a platform is left alone when the error doesn't say when it resets.
export const COOLDOWN = { limit: 5 * MIN, credit: 60 * MIN, busy: 2 * MIN, auth: 10 * MIN, missing: 30 * MIN, down: 2 * MIN };

const CREDIT = /insufficient[_ ]quota|credit balance|billing|payment required|\b402\b|out of credits?/i;
const LIMIT = /usage.?limit|rate.?limit|\b429\b|too many requests|limit (?:has been |was )?(?:reached|exceeded|hit)|hit your (?:usage )?limit|you(?:'ve| have) (?:reached|hit)|exceeded (?:your|the) (?:current )?(?:quota|limit)|quota|resource.?exhausted|tokens? per (?:minute|day)|requests? per (?:minute|day)/i;
const BUSY = /overloaded|\b529\b|\b503\b|service unavailable|at capacity|capacity/i;
// Not a limit, but the platform can't be used right now.
const AUTH = /\b40[13]\b|unauthori[sz]ed|forbidden|invalid[_ ](?:x-)?api[_ -]?key|authentication|not signed in|signed out|token (?:has )?expired|expired token|permission denied/i;
const MISSING = /\b404\b|model[_ ]not[_ ]found|does not exist|no such model|unknown model|unsupported model|not (?:available|supported) (?:on|for|with) (?:your|this)|no longer (?:available|supported)/i;
// Google's standard 429 says "check your plan and billing details" even for a per-minute limit: not a credit problem.
const GOOGLE_QUOTA_BOILERPLATE = /(?:please )?check your plan and billing details/gi;
// A quota id like GenerateRequestsPerDayPerProjectPerModel-FreeTier: the day's allowance, back at midnight Pacific.
const GOOGLE_PER_DAY = /PerDay/;
const DOWN = /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|fetch failed|network error|socket hang up|\b50[024]\b|bad gateway|gateway time-?out|internal server error/i;

// Each error in the chain as text, with the fields that carry the news (status, code…).
function textOf(err) {
  if (err == null) return '';
  if (typeof err !== 'object') return String(err);
  const parts = [];
  for (let e = err, n = 0; e != null && n < 4; e = e.cause, n++) {
    if (typeof e !== 'object') { parts.push(String(e)); break; }
    parts.push(`${e.message ?? ''} ${['status', 'statusCode', 'code', 'reason', 'type'].map((k) => (e[k] != null && typeof e[k] !== 'object' ? `${k}=${e[k]}` : '')).join(' ')}`);
  }
  return parts.join(' <- ');
}

const UNIT = (u) => (/^h/i.test(u) ? HOUR : /^m(?!s|illi)/i.test(u) ? MIN : /^(ms|milli)/i.test(u) ? 1 : 1000);

/** When the platform says it resets (epoch ms), or null: a retry-after header, "try again in 20 minutes", "resets 3pm". */
export function resetAt(err, text, now = Date.now()) {
  // The model library's own reading of the platform's retry delay (epoch seconds).
  if (Number.isFinite(err?.resetsAt) && err.resetsAt * 1000 > now) return err.resetsAt * 1000;
  const h = err?.headers ?? err?.response?.headers;
  const ra = (typeof h?.get === 'function' ? h.get('retry-after') : h?.['retry-after']) ?? err?.retryAfter;
  if (ra != null && ra !== '') {
    const n = Number(ra);
    if (Number.isFinite(n)) return now + n * 1000;
    const d = Date.parse(String(ra));
    if (Number.isFinite(d)) return d;
  }
  const g = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(text) ?? /retry in (\d+(?:\.\d+)?)\s*s\b/i.exec(text);
  if (g) return now + Number(g[1]) * 1000;
  let m = /try again in (\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/i.exec(text);
  if (m) return now + Number(m[1]) * UNIT(m[2]);
  m = /retry[- ]after[:=\s]+(\d+)/i.exec(text);
  if (m) return now + Number(m[1]) * 1000;
  m = /resets?\s+in\s+(\d+(?:\.\d+)?)\s*(h|hrs?|hours?|m|mins?|minutes?)\b/i.exec(text);
  if (m) return now + Number(m[1]) * UNIT(m[2]);
  m = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(text);
  if (m) {
    let hr = Number(m[1]); const min = Number(m[2] ?? 0), ap = m[3]?.toLowerCase();
    if (hr <= 24 && min < 60 && (ap || m[2] || hr > 12)) {
      if (ap === 'pm' && hr < 12) hr += 12;
      if (ap === 'am' && hr === 12) hr = 0;
      const d = new Date(now); d.setHours(hr % 24, min, 0, 0);
      if (d.getTime() <= now) d.setDate(d.getDate() + 1);
      return d.getTime();
    }
  }
  return null;
}

function nextPacificMidnight(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(now).map((x) => [x.type, Number(x.value)]));
  return now + 24 * HOUR - (p.hour * HOUR + p.minute * MIN + p.second * 1000);
}

/** Gemini and servers the user added count limits per minute, model by model. */
export const PER_MINUTE_PLATFORMS = new Set(['gemini', 'local']);

/**
 * What an error takes out: the one model ('provider:model') or the whole platform. Gemini and added servers limit each
 * model on its own; a Claude or ChatGPT plan's limit covers the account. A bad key or no credit is always the platform,
 * except on added servers, which all share the 'local' name but not their keys.
 */
export function limitKey(kind, provider, model) {
  const one = provider === 'local' || kind === 'missing' || (PER_MINUTE_PLATFORMS.has(provider) && (kind === 'limit' || kind === 'busy'));
  return one ? `${provider}:${model}` : provider;
}

/**
 * Does this error mean the model can't be used for now? { kind, until } or null for any other error. kind: 'limit' and
 * 'credit' (their quota: `until` is when it resets), 'busy' (overloaded), 'auth' (sign-in or key not working),
 * 'missing' (that model isn't on the account), 'down' (can't be reached). until: epoch ms, kept between 30 s and a day.
 */
export function limitFrom(err, now = Date.now(), { fallbackMs } = {}) {
  const text = textOf(err).replace(GOOGLE_QUOTA_BOILERPLATE, '');
  if (!text) return null;
  const kind = CREDIT.test(text) ? 'credit' : LIMIT.test(text) ? 'limit' : BUSY.test(text) ? 'busy' : AUTH.test(text) ? 'auth' : MISSING.test(text) ? 'missing' : DOWN.test(text) ? 'down' : null;
  if (!kind) return null;
  // A spent daily allowance beats the short retry delay Google sends with it. `fallbackMs`: for platforms whose limits
  // are per minute, when the error doesn't say how long to wait.
  const at = kind === 'limit' && GOOGLE_PER_DAY.test(text) ? nextPacificMidnight(now)
    : resetAt(err, text, now) ?? now + ((kind === 'limit' && fallbackMs) || COOLDOWN[kind]);
  return { kind, until: Math.min(now + 24 * HOUR, Math.max(now + 30_000, at)) };
}

/** Why, in a few words, for telling the user (and the model taking over). */
export const becauseOf = (kind) => ({
  limit: 'it has reached its usage limit', credit: "its account is out of credit", busy: "it's overloaded",
  auth: "its sign-in or key isn't working", missing: "that model isn't available on the account", down: "it can't be reached",
}[kind] ?? 'it is unavailable');
/** Is it the user's quota (their limit, or out of credit) as opposed to a platform fault? */
export const isQuota = (kind) => kind === 'limit' || kind === 'credit';

/** The platforms (key: the provider) and single models (key: 'provider:model') that can't be used now, until when. */
export function createLimits({ now = () => Date.now() } = {}) {
  const until = new Map(), kinds = new Map();
  const live = () => { const t = now(); for (const [k, v] of until) if (v <= t) { until.delete(k); kinds.delete(k); } };
  return {
    mark(key, ms, kind = 'limit') { if (ms >= (until.get(key) ?? 0)) { until.set(key, ms); kinds.set(key, kind); } },
    isLimited(key) { live(); return until.has(key); },
    until(key) { live(); return until.get(key) ?? null; },
    kind(key) { live(); return kinds.get(key) ?? null; },
    clear(key) { until.delete(key); kinds.delete(key); },
    list() { live(); return [...until].map(([key, ms]) => ({ key, until: ms, kind: kinds.get(key) })); },
    /** { until, kind } for a pick ({ provider, spec }) that's unavailable (its model first, else its platform), or null. */
    infoFor(p) { live(); const key = until.has(p.spec) ? p.spec : until.has(p.provider) ? p.provider : null; return key ? { key, until: until.get(key), kind: kinds.get(key) } : null; },
  };
}

/** The first of `order` (picks with a provider) whose platform is free; `skipped` are the limited ones before it. */
export function firstFree(order, limits) {
  const seen = new Set(), skipped = [];
  for (const p of order) {
    if (!p || seen.has(p.spec)) continue;
    seen.add(p.spec);
    if (limits.isLimited(p.provider) || limits.isLimited(p.spec)) { skipped.push(p); continue; }
    return { pick: p, skipped };
  }
  return { pick: null, skipped };
}

/** When the first of `order` is free again (epoch ms), if that's within `maxWait` and it was a passing limit; else null. */
export function soonestFree(order, limits, now, maxWait) {
  let best = null;
  for (const p of order) {
    const keys = [p.spec, p.provider].filter((k) => limits.isLimited(k));
    if (!keys.length) return now;
    if (keys.some((k) => !['limit', 'busy'].includes(limits.kind(k)))) continue; // no credit or a bad key: waiting won't help
    const at = Math.max(...keys.map((k) => limits.until(k)));
    if (at - now <= maxWait && (best == null || at < best)) best = at;
  }
  return best;
}

export const MAX_BACKUPS = 12;
/**
 * The backup list after a change from the panel, each model keeping its effort level ('backupN' follows its place).
 * set: [n, spec] puts spec in place n (one past the end adds it; '' removes it). up: n swaps it with the one above.
 */
export function editBackups(fallbacks, efforts, { set, up }) {
  const rows = (fallbacks ?? []).map((spec, i) => ({ spec, effort: efforts?.[`backup${i + 1}`] ?? '' })).filter((r) => r.spec);
  if (set) {
    const [n, spec] = set, i = Math.min(n - 1, rows.length);
    if (!spec) rows.splice(i, 1);
    else if (rows[i]?.spec !== spec) rows[i] = { spec, effort: '' };
  }
  if (up > 1 && up <= rows.length) [rows[up - 2], rows[up - 1]] = [rows[up - 1], rows[up - 2]];
  rows.length = Math.min(rows.length, MAX_BACKUPS);
  const next = { ...efforts };
  for (let i = 0; i < MAX_BACKUPS; i++) next[`backup${i + 1}`] = rows[i]?.effort ?? '';
  return { fallbacks: rows.map((r) => r.spec), efforts: next };
}

/** "4:10 pm", or "tomorrow 9:00 am" past midnight: for telling the user when it resets. */
export function untilWords(ms, now = Date.now()) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms), n = new Date(now);
  const h = d.getHours() % 12 || 12, t = `${h}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'am' : 'pm'}`;
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return sameDay ? t : `tomorrow ${t}`;
}
