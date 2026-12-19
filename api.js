// Client for Alex's vocabulary API (https://vocab-api.alexknight0.workers.dev, repo
// ~/projects/vocab-api) and the local copy of the word list kept in localStorage.
export const API = "https://vocab-api.alexknight0.workers.dev";
export const SOURCE = "vocab-site";
export const STATUSES = ["known", "learning", "ignored", "unknown"];
export const MAX_BATCH = 500;

/** kind: network | unauthorized | forbidden | notfound | bad | server */
export class ApiError extends Error {
  constructor(kind, status, message) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

let tokenSource = async () => { throw new Error("no token source"); };
export function setTokenSource(fn) { tokenSource = fn; }

const KINDS = { 400: "bad", 401: "unauthorized", 403: "forbidden", 404: "notfound" };

/** Fetches the API with the signed-in user's token. Returns parsed JSON, or the Response if raw. */
export async function request(path, { method = "GET", body, raw = false } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      const token = await tokenSource(attempt > 0);
      res = await fetch(API + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ApiError("network", 0, "Can't reach the vocabulary API.");
    }
    if (res.status === 401 && attempt === 0) continue; // once more with a fresh token
    if (!res.ok) {
      let message = `The API answered ${res.status}.`;
      try { message = (await res.json()).error || message; } catch {}
      throw new ApiError(KINDS[res.status] || "server", res.status, message);
    }
    return raw ? res : await res.json();
  }
}

/** Words changed at or after `since` (0 = everything, unknown ones included). Follows `more`. */
export async function fetchWords(lang, since) {
  let now = null;
  const rows = [];
  let from = since;
  for (;;) {
    const r = await request(`/words?lang=${lang}&since=${from}&limit=20000`);
    now ??= r.now;
    rows.push(...r.words);
    if (!r.more || !r.words.length) break;
    const last = r.words[r.words.length - 1].updated_at;
    if (last <= from) break; // would loop forever; more than a page of identical times
    from = last;
  }
  return { rows, now };
}

// ---------------------------------------------------------------- optional review endpoints
// All of these are feature-detected by the caller: a 404 (kind "notfound") means the API has no reviews.
const q = encodeURIComponent;

/** GET /reviews/summary: {words:[{lemma,count,items,last_at,last_interval,longest_interval,lapses,by_type}]}. */
export const reviewsSummary = (lang) => request(`/reviews/summary?lang=${lang}`);
/** GET /reviews for one word: {reviews:[{source,id,type,item,at,correct,interval_before,interval_after}]}. */
export const wordReviews = (lang, lemma, limit = 100) => request(`/reviews?lang=${lang}&lemma=${q(lemma)}&limit=${limit}`);
/** GET /effective as rows; probably_known=1 adds via "reviews" rows with reviews:{count,longest,required}. */
export const effective = (lang, probablyKnown = false) =>
  request(`/effective?lang=${lang}&format=rows${probablyKnown ? "&probably_known=1" : ""}`);
/** GET /effective rows changed at or after `since` (pass `after` = the previous answer's `after` while it said `more`).
 *  A new API answers with cursor/rules/more; an old one ignores `since` and sends the full list without `cursor`. */
export const effectiveSince = (lang, pk, since, after) =>
  request(`/effective?lang=${lang}&format=rows${pk ? "&probably_known=1" : ""}&since=${since}${after ? `&after=${q(after)}` : ""}`);
/** One word's derived state plus (probably_known=1) reviews:{count,longest,required,items_needed}. */
export const wordEffective = (lang, lemma) => request(`/words/${q(lemma)}?lang=${lang}&effective=1&probably_known=1`);
/** POST /words/<lemma>/delay: {required_days, previous, delayed, ...}. */
export const delay = (lang, lemma) => request(`/words/${q(lemma)}/delay?lang=${lang}`, { method: "POST" });
/** DELETE /words/<lemma>/delay: {required_days, previous, removed, ...}. */
export const resetDelay = (lang, lemma) => request(`/words/${q(lemma)}/delay?lang=${lang}`, { method: "DELETE" });

// ---------------------------------------------------------------- local cache
// One entry per language: {uid, now, words: [[lemma, status, pos, source, inferred, at]]}.
// Everything this site stores starts with "vocab-site:" (localStorage is shared by every site
// on alexknight0.github.io). It is cleared on sign-out and when a different account signs in.
const PREFIX = "vocab-site:";
const cacheKey = (lang) => `${PREFIX}words:${lang}`;

export function loadCache(lang, uid) {
  try {
    const c = JSON.parse(localStorage.getItem(cacheKey(lang)) || "null");
    if (!c || c.uid !== uid || !Array.isArray(c.words)) return null;
    const words = new Map();
    for (const [lemma, status, pos, source, inferred, at] of c.words) {
      words.set(lemma, { lemma, status, pos: pos || null, source, inferred: !!inferred, updated_at: at });
    }
    return { now: Number(c.now) || 0, words };
  } catch {
    return null;
  }
}

export function saveCache(lang, uid, now, words) {
  try {
    const rows = [];
    for (const w of words.values()) rows.push([w.lemma, w.status, w.pos, w.source, w.inferred ? 1 : 0, w.updated_at]);
    localStorage.setItem(cacheKey(lang), JSON.stringify({ uid, now, words: rows }));
  } catch {} // quota: the site works without a cache
}

export function clearCache() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX)) localStorage.removeItem(k);
  } catch {}
}

/** Remembers which account the cache belongs to. Returns false (after clearing) if it changed. */
export function claimCache(uid) {
  try {
    const owner = localStorage.getItem(`${PREFIX}uid`);
    if (owner !== null && owner !== uid) { clearCache(); localStorage.setItem(`${PREFIX}uid`, uid); return false; }
    localStorage.setItem(`${PREFIX}uid`, uid);
  } catch {}
  return true;
}

export function getPref(name, fallback) {
  try { return localStorage.getItem(PREFIX + name) ?? fallback; } catch { return fallback; }
}
export function setPref(name, value) {
  try { localStorage.setItem(PREFIX + name, value); } catch {}
}
