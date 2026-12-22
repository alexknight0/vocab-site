// Vocabulary: browse and edit the data of Alex's vocabulary API (see README.md).
// api.js = API client + local cache, auth.js = Google sign-in (loaded lazily so a Firebase
// outage shows a message instead of a blank page).
import { VERSION } from "./version.js";
import * as api from "./api.js";

const $ = (id) => document.getElementById(id);
const ROWH = 60; // keep in sync with --rowh in style.css
const OVERSCAN = 6;
const STATUS_LABEL = { known: "Known", learning: "Learning", ignored: "Ignored", unknown: "Unknown" };
const STATUS_ORDER = { known: 0, learning: 1, ignored: 2, unknown: 3 };
const OPTION_LABELS = {
  "ko.families_known": "Count word families as known (e.g. X하다 when X is known)",
  "ko.loanwords_known": "Count loanwords as known",
  "en.families_known": "English: count word families as known",
  "en.loanwords_known": "English: count loanwords as known",
  "ko.probably_known_items": "Probably known: how many reviewed items it takes",
  "ko.probably_known_days": "Probably known: days an item's review interval must reach",
  "en.probably_known_items": "English: probably known, items it takes",
  "en.probably_known_days": "English: probably known, interval days",
};
const NUM_LIMITS = { probably_known_items: { min: 1, max: 50, step: 1 }, probably_known_days: { min: 0.1, max: 3650, step: "any" } };

const S = {
  user: null,
  lang: "ko",
  words: new Map(), // lemma -> {lemma, status, pos, source, inferred, updated_at}
  now: 0, // sync point: the API's clock at the last sync, minus a few seconds
  loaded: false,
  stats: null, // /stats counts, shown until the list itself is loaded
  features: { effective: false, settings: false, reviews: false, pk: false },
  effOn: false,
  effPk: false, // the loaded effective rows include probably-known words
  pkOn: api.getPref("pk", "1") !== "0", // "Probably known" toggle of the Effective view
  summary: null, // Map lemma -> /reviews/summary entry of the current language
  revEvents: new Map(), // lemma -> review events (loaded the first time a word's details open)
  wstate: new Map(), // lemma -> /words/<lemma>?effective=1&probably_known=1 answer
  delayed: new Set(), // lemmas delayed in this visit (the Reset button stays available)
  eff: null, // Map lemma -> {lemma, status, via} while the Effective view is on
  effState: {}, // lang -> "pk"|"plain" -> {cursor, rules, at, rows}: the synced effective rows (see loadEffective)
  settings: null,
  f: { status: "", source: "", kind: "", q: "", sort: "word" },
  selected: new Set(),
  base: [], // every item of the current view, before filters
  items: [], // after filters and sorting
  events: null, // Map "lang\0lemma" -> events, loaded the first time a history is opened
  eventsPromise: null,
};
let auth = null; // auth.js module
let session = 0; // bumped on every sign-in change, so slow requests of an old session are dropped
let toastTimer = 0;
let saveTimer = 0;

// ------------------------------------------------------------------ small helpers
const enc = encodeURIComponent;
const norm = (s) => String(s).normalize("NFC").trim();
const normLemma = (s, lang) => (lang === "en" ? norm(s).toLowerCase() : norm(s));
const plural = (n, one, many = one + "s") => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function ago(ms) {
  if (!ms) return "";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} d ago`;
  return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function toast(msg, error = false, ms = 4500) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.toggle("error", error);
  t.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "text") e.textContent = v;
    else if (k === "class") e.className = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids) if (kid !== undefined && kid !== null) e.append(kid);
  return e;
}

function confirmDlg(message, okLabel = "OK") {
  return new Promise((resolve) => {
    const d = $("confirm");
    $("confirm-msg").textContent = message;
    $("confirm-ok").textContent = okLabel;
    d.returnValue = "cancel";
    d.addEventListener("close", () => resolve(d.returnValue === "ok"), { once: true });
    d.showModal();
  });
}

for (const b of document.querySelectorAll("dialog [data-close]")) b.addEventListener("click", () => b.closest("dialog").close());

// ------------------------------------------------------------------ gate (signed out, not allowed, ...)
function showGate(kind, detail = "") {
  $("app").hidden = true;
  $("menu").hidden = true;
  $("langs").hidden = true;
  $("gate").hidden = false;
  const email = S.user?.email || "this account";
  const set = (title, msg, { signin = false, retry = false, signout = false } = {}) => {
    $("gate-title").textContent = title;
    $("gate-msg").textContent = msg;
    $("signin").hidden = !signin;
    $("gate-retry").hidden = !retry;
    $("gate-signout").hidden = !signout;
  };
  if (kind === "signedout") set("Sign in", detail || "Sign in with the Google account that owns the vocabulary data.", { signin: true });
  else if (kind === "forbidden") set("Not allowed", `${email} isn't allowed to use the vocabulary API. Sign out and use the account that is.`, { signout: true });
  else if (kind === "network") set("Can't reach the API", detail || "The vocabulary API didn't answer. Check your connection and try again.", { retry: true, signout: true });
  else set("Something went wrong", detail, { retry: true, signout: true });
}

// ------------------------------------------------------------------ session
async function onUser(user) {
  const mine = ++session;
  $("boot").hidden = true;
  if (!user) {
    api.clearCache();
    resetData();
    S.user = null;
    showGate("signedout");
    return;
  }
  S.user = user;
  api.claimCache(user.uid);
  S.lang = api.getPref("lang", "ko") === "en" ? "en" : "ko";
  resetData();
  $("gate").hidden = true;
  $("app").hidden = false;
  $("menu").hidden = false;
  $("langs").hidden = false;
  $("menu-user").textContent = user.email || "";
  syncLangButtons();
  const cached = api.loadCache(S.lang, user.uid);
  if (cached) { S.words = cached.words; S.now = cached.now; S.loaded = true; }
  rebuild({ top: true });
  await Promise.all([refresh(mine), loadStats(mine), probeFeatures(mine)]);
}

function resetData() {
  S.words = new Map();
  S.now = 0;
  S.loaded = false;
  S.stats = null;
  S.eff = null;
  S.effState = {};
  S.side = null;
  S.effOn = false;
  S.effPk = false;
  S.summary = null;
  S.revEvents = new Map(); S.wstate = new Map(); S.delayed = new Set();
  S.features.reviews = false; S.features.pk = false;
  S.settings = null;
  S.selected = new Set();
  S.events = null;
  S.eventsPromise = null;
  S.f = { status: "", source: "", kind: "", q: "", sort: "word" };
  $("q").value = "";
  $("sort").value = "word";
  $("kind").value = "";
  $("eff").checked = false;
  hideBanner();
  applyFeatures();
}

function showBanner(msg) { $("banner").textContent = msg; $("banner").hidden = false; }
function hideBanner() { $("banner").hidden = true; }

/** Shows an API error where it belongs. Returns true if it was handled as a page-level state. */
function handleError(err, mine, what = "") {
  if (mine !== session) return true;
  if (err.kind === "forbidden") {
    api.clearCache();
    resetData();
    showGate("forbidden");
    return true;
  }
  if (err.kind === "network") showBanner(`Can't reach the vocabulary API${S.loaded ? ". Showing the copy saved on this device; changes won't be saved until it is back" : ""}.`);
  else showBanner(`${what}${err.message}`);
  return false;
}

let refreshing = null;
function refresh(mine = session) {
  refreshing ??= doRefresh(mine).finally(() => { refreshing = null; });
  return refreshing;
}

async function doRefresh(mine) {
  const lang = S.lang;
  try {
    const { rows, now } = await api.fetchWords(lang, S.now);
    if (mine !== session || lang !== S.lang) return;
    for (const r of rows) {
      S.words.set(r.lemma, { lemma: r.lemma, status: r.status, pos: r.pos || null, source: r.source, inferred: !!r.inferred, updated_at: r.updated_at });
    }
    S.now = Math.max(0, now - 5000);
    S.loaded = true;
    S.loadFailed = false;
    hideBanner();
    api.saveCache(lang, S.user.uid, S.now, S.words);
    rebuild();
  } catch (err) {
    if (!handleError(err, mine) && !S.loaded) { S.loadFailed = true; renderRows(); }
  }
}

async function loadStats(mine) {
  try {
    const r = await api.request("/stats");
    if (mine !== session) return;
    S.stats = r.counts || {};
    renderChips();
  } catch (err) {
    handleError(err, mine);
  }
}

/** Looks for the optional API features (Effective view, settings); a 404 means "not there yet". */
async function probeFeatures(mine) {
  try {
    // An invalid language is rejected before any work is done: 404 = no such call, 400 = there.
    await api.request("/effective?lang=xx&format=rows");
    S.features.effective = true;
  } catch (err) {
    if (err.kind === "notfound") S.features.effective = false;
    else if (err.kind === "bad") S.features.effective = true;
    else if (err.kind === "forbidden") return handleError(err, mine);
  }
  try {
    S.settings = await api.request("/settings");
    S.features.settings = true;
    detectPk();
  } catch (err) {
    if (err.kind === "notfound") S.features.settings = false;
    else if (err.kind === "forbidden") return handleError(err, mine);
  }
  if (mine !== session) return;
  applyFeatures();
  await loadSummary(mine);
}

/** Probably-known support: the settings carry <lang>.probably_known_items (an old API has no such key). */
function detectPk() {
  const m = settingsMap(S.settings);
  S.features.pk = m[`${S.lang}.probably_known_items`] !== undefined || m["ko.probably_known_items"] !== undefined;
}
const pkSupported = () => S.features.reviews && S.features.pk;

/** One /reviews/summary read per language per visit; it is also the detection of the reviews feature (404 = absent). */
async function loadSummary(mine) {
  const lang = S.lang;
  try {
    const r = await api.reviewsSummary(lang);
    if (mine !== session || lang !== S.lang) return;
    S.summary = new Map((r.words || []).map((w) => [w.lemma, w]));
    S.features.reviews = true;
  } catch (err) {
    if (mine !== session) return;
    if (err.kind === "notfound") { S.features.reviews = false; S.summary = null; }
    else if (err.kind === "forbidden") return handleError(err, mine);
  }
  applyFeatures();
  rebuild();
}

/** Hides every review control once the API stops answering for them. */
function reviewsGone() {
  S.features.reviews = false;
  S.summary = null;
  applyFeatures();
  rebuild();
  if ($("detail").open) fillDetail($("d-lemma").textContent);
}

function applyFeatures() {
  $("eff-wrap").hidden = !S.features.effective;
  $("pk-wrap").hidden = !(S.features.effective && pkSupported());
  $("menu-options").hidden = !S.features.settings;
  $("d-reviews").hidden = !S.features.reviews;
  if (!S.features.effective && S.effOn) { S.effOn = false; $("eff").checked = false; rebuild({ top: true }); }
  else if (S.effPk && !pkSupported()) {
    S.effPk = false;
    if (S.effOn) loadEffective().then(() => rebuild()).catch(() => {});
  }
}

// ------------------------------------------------------------------ building the list
function buildBase() {
  if (S.effOn && S.eff) {
    const out = [];
    for (const e of S.eff.values()) {
      const w = S.words.get(e.lemma);
      out.push({
        lemma: e.lemma, status: e.status, via: e.via || "", pos: w?.pos || null,
        source: w ? w.source : "", inferred: w ? w.inferred || (e.via && e.via !== "explicit") : true,
        updated_at: w ? w.updated_at : 0, reviews: e.reviews || null,
      });
    }
    return out;
  }
  return [...S.words.values()];
}

function rebuild({ top = false } = {}) {
  S.base = buildBase();
  renderChips();
  renderSourceSelect();
  applyFilters();
  if (top) $("list").scrollTop = 0;
  renderRows();
  wantSide();
}

function applyFilters() {
  const { status, source, kind, sort } = S.f;
  const q = norm(S.f.q).toLowerCase();
  const out = [];
  const rank = new Map();
  for (const it of S.base) {
    if (status && it.status !== status) continue;
    if (source && it.source !== source && it.via !== source) continue;
    if (kind === "explicit" && it.inferred) continue;
    if (kind === "guess" && !it.inferred) continue;
    if (q) {
      const i = it.lemma.toLowerCase().indexOf(q);
      if (i < 0) continue;
      rank.set(it, i === 0 ? 0 : 1);
    }
    out.push(it);
  }
  const byWord = (a, b) => (a.lemma < b.lemma ? -1 : a.lemma > b.lemma ? 1 : 0);
  const cmp = sort === "updated" ? (a, b) => b.updated_at - a.updated_at || byWord(a, b)
    : sort === "status" ? (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || byWord(a, b)
      : byWord;
  out.sort(q ? (a, b) => rank.get(a) - rank.get(b) || cmp(a, b) : cmp);
  S.items = out;
  const shown = out.length, total = S.base.length;
  $("count").textContent = S.loaded || total
    ? (shown === total ? plural(total, "word") : `${shown.toLocaleString()} of ${plural(total, "word")}`) + (S.effOn ? " (effective)" : "")
    : "";
  updateSelBar();
}

function renderChips() {
  const counts = {};
  let total = 0;
  if (S.loaded) {
    for (const it of S.base) { counts[it.status] = (counts[it.status] || 0) + 1; total++; }
  } else if (S.stats) {
    for (const [s, n] of Object.entries(S.stats[S.lang] || {})) { counts[s] = n; total += n; }
  }
  const box = $("chips");
  box.replaceChildren();
  const mk = (value, label) => {
    const n = value ? counts[value] || 0 : total;
    const b = el("button", { type: "button", class: "chip", "data-s": value, "aria-pressed": String(S.f.status === value) },
      `${label} `, el("b", { text: n.toLocaleString() }));
    b.addEventListener("click", () => {
      S.f.status = S.f.status === value ? "" : value;
      S.selected.clear();
      rebuild({ top: true });
    });
    box.append(b);
  };
  mk("", "All");
  for (const s of api.STATUSES) mk(s, STATUS_LABEL[s]);

  const bySource = new Map();
  if (S.loaded) for (const w of S.words.values()) bySource.set(w.source, (bySource.get(w.source) || 0) + 1);
  const parts = [...bySource].sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} ${n.toLocaleString()}`);
  $("sources").textContent = parts.length ? `By source: ${parts.join(" · ")}` : "";
}

function renderSourceSelect() {
  const sel = $("source");
  const names = new Set();
  for (const it of S.base) { if (it.source) names.add(it.source); if (it.via) names.add(it.via); }
  if (S.f.source && !names.has(S.f.source)) S.f.source = "";
  sel.replaceChildren(el("option", { value: "", text: "All sources" }),
    ...[...names].sort().map((n) => el("option", { value: n, text: n })));
  sel.value = S.f.source;
}

// ------------------------------------------------------------------ virtual list
const live = new Map(); // row index -> element

function metaOf(it) {
  const meta = el("span", { class: "meta" });
  const bits = [];
  const pk = it.via === "reviews";
  if (pk) bits.push("probably known");
  else if (it.via) bits.push(it.via === "explicit" ? "explicit" : `via ${it.via}`);
  if (it.source) bits.push(it.source);
  if (it.pos) bits.push(it.pos);
  meta.append(bits.join(" · "));
  if (it.inferred) {
    meta.append(bits.length ? " · " : "", el("span", { class: "guess", text: it.via && it.via !== "explicit" && !it.source ? "derived" : "guess" }));
  }
  const e = sideOf(it.lemma);
  if (e && e.status !== it.status) {
    const why = e.via === "family" && e.from ? `family of ${e.from}` : e.via === "reviews" ? "reviews" : e.via;
    meta.append(" · ", el("span", { class: "effnote", text: `counts as ${(STATUS_LABEL[e.status] ?? e.status).toLowerCase()} (${why})` }));
  }
  const when = ago(it.updated_at);
  if (when) meta.append(" · ", el("span", { text: when, title: new Date(it.updated_at).toLocaleString() }));
  const rv = S.features.reviews && S.summary?.get(it.lemma);
  if (rv) meta.append(" · ", el("span", { class: "rv", text: `${plural(rv.count, "review")}, up to ${fmtDays(rv.longest_interval)}` }));
  if (pk && it.reviews) meta.title = pkTooltip(it.reviews);
  return meta;
}

const fmtDays = (d) => `${Math.round((Number(d) || 0) * 10) / 10} d`;
function pkTooltip(r) {
  return `Probably known: ${plural(r.count, "item")} reviewed at an interval of ${fmtDays(r.required)} or more` +
    (r.longest != null ? `, longest ${fmtDays(r.longest)}` : "") + ".";
}

function statusButtons(current) {
  const box = el("div", { class: "statusbtns" });
  for (const s of api.STATUSES) {
    box.append(el("button", {
      type: "button", "data-s": s, "aria-pressed": String(current === s), "aria-label": STATUS_LABEL[s], title: STATUS_LABEL[s],
    }, el("b", { text: STATUS_LABEL[s][0] }), el("span", { text: STATUS_LABEL[s].slice(1) })));
  }
  return box;
}

const VIA_TEXT = { explicit: "its own tag", guess: "a guess", family: "its family", loanword: "a loanword", reviews: "reviews (probably known)", none: "nothing" };

/** The effective status at the right of a row: dim when it is the same as the tag, coloured when it differs. */
function effChip(it) {
  const e = sideOf(it.lemma);
  if (!e) return null;
  const why = e.via === "family" && e.from ? `its family (${e.from})` : VIA_TEXT[e.via] ?? e.via;
  const differs = e.status !== it.status;
  return el("span", {
    class: `effchip s-${e.status}${differs ? " differs" : ""}`, "data-eff": e.status,
    title: `Effective: ${STATUS_LABEL[e.status] ?? e.status}, from ${why}`, "aria-label": `Effective ${STATUS_LABEL[e.status] ?? e.status}`,
  }, el("small", { text: "eff" }), el("b", { text: (STATUS_LABEL[e.status] ?? e.status)[0] }));
}

function rowSig(it) {
  const e = sideOf(it.lemma);
  return [it.lemma, it.status, it.source, it.inferred, it.updated_at, it.via, it.pos, S.selected.has(it.lemma), e ? `${e.status}:${e.via}:${e.from ?? ""}` : "",
    S.features.reviews ? S.summary?.get(it.lemma)?.count ?? "" : "", S.summary?.get(it.lemma)?.longest_interval ?? "", it.reviews ? it.reviews.count + ":" + it.reviews.required : ""].join("|");
}

function buildRow(it, i) {
  const row = el("div", { class: "row", "data-lemma": it.lemma, "data-i": i, style: `top:${i * ROWH}px` });
  const cb = el("input", { type: "checkbox", "aria-label": `Select ${it.lemma}` });
  cb.checked = S.selected.has(it.lemma);
  row.append(cb,
    el("button", { type: "button", class: "main", title: "Details and history" },
      el("span", { class: "lemma", text: it.lemma }), metaOf(it)),
    statusButtons(it.status), effChip(it));
  row.dataset.sig = rowSig(it);
  return row;
}

function renderRows() {
  const list = $("list"), rows = $("rows");
  const n = S.items.length;
  rows.style.height = `${n * ROWH}px`;
  const msg = $("list-msg");
  if (n === 0) {
    const text = !S.loaded ? (S.loadFailed ? "Couldn't load the words." : "Loading words…")
      : S.base.length === 0 ? (S.effOn ? "No words in the effective view." : `No ${S.lang === "ko" ? "Korean" : "English"} words yet. Add one with “+ Add word”.`)
        : "No words match.";
    if (!msg) rows.before(el("div", { id: "list-msg", class: "empty", text }));
    else msg.textContent = text;
  } else msg?.remove();
  const h = list.clientHeight || 600;
  const start = Math.max(0, Math.floor(list.scrollTop / ROWH) - OVERSCAN);
  const end = Math.min(n, Math.ceil((list.scrollTop + h) / ROWH) + OVERSCAN);
  for (const [i, e] of live) if (i < start || i >= end) { e.remove(); live.delete(i); }
  for (let i = start; i < end; i++) {
    const it = S.items[i];
    const old = live.get(i);
    if (old && old.dataset.sig === rowSig(it)) continue;
    const row = buildRow(it, i);
    if (old) old.replaceWith(row); else rows.append(row);
    live.set(i, row);
  }
}

$("list").addEventListener("scroll", () => requestAnimationFrame(renderRows), { passive: true });
window.addEventListener("resize", renderRows);

$("rows").addEventListener("click", (e) => {
  const row = e.target.closest(".row");
  if (!row) return;
  const lemma = row.dataset.lemma;
  const sb = e.target.closest(".statusbtns button");
  if (sb) setStatus(lemma, sb.dataset.s);
  else if (e.target.closest(".main")) openDetail(lemma);
});
$("rows").addEventListener("change", (e) => {
  const row = e.target.closest(".row");
  if (!row || e.target.type !== "checkbox") return;
  if (e.target.checked) S.selected.add(row.dataset.lemma); else S.selected.delete(row.dataset.lemma);
  updateSelBar();
  renderRows();
});

// ------------------------------------------------------------------ filters
let searchTimer = 0;
$("q").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    S.f.q = $("q").value;
    S.selected.clear();
    applyFilters();
    $("list").scrollTop = 0;
    renderRows();
  }, 100);
});
for (const [id, key] of [["source", "source"], ["kind", "kind"], ["sort", "sort"]]) {
  $(id).addEventListener("change", () => {
    S.f[key] = $(id).value;
    if (key !== "sort") S.selected.clear();
    applyFilters();
    $("list").scrollTop = 0;
    renderRows();
  });
}

$("eff").addEventListener("change", async () => {
  const mine = session;
  if (!$("eff").checked) { S.effOn = false; S.selected.clear(); rebuild({ top: true }); return; }
  try {
    await loadEffective();
    if (mine !== session) return;
    S.effOn = true;
    S.selected.clear();
    rebuild({ top: true });
  } catch (err) {
    $("eff").checked = false;
    if (err.kind === "notfound") { S.features.effective = false; applyFeatures(); toast("This API doesn't have the effective view.", true); }
    else if (!handleError(err, mine)) toast(`Couldn't load the effective view: ${err.message}`, true);
  }
});

$("pk").checked = S.pkOn;
$("pk").addEventListener("change", async () => {
  S.pkOn = $("pk").checked;
  api.setPref("pk", S.pkOn ? "1" : "0");
  if (!S.effOn) { S.eff = null; wantSide(); return; }
  const mine = session;
  try {
    await loadEffective();
    if (mine !== session) return;
    S.selected.clear();
    rebuild({ top: true });
  } catch (err) {
    if (!handleError(err, mine)) toast(`Couldn't load the effective view: ${err.message}`, true);
  }
});

const EFF_MAX_AGE = 30 * 24 * 3600 * 1000;
const effRow = (x) => ({ lemma: x.lemma, status: x.status, via: x.via || "", from: x.from || null, reviews: x.reviews || null });

/** Loads the Effective rows into S.eff. The first use per language/view is a full load; later calls fetch only the
 *  rows changed since the saved cursor and merge them (via "none" or status "unknown" removes). A full load again when
 *  the API's `rules` changed, the answer has no `cursor` (old API) or the state is older than 30 days. */
async function loadEffective() {
  const lang = S.lang, pk = pkSupported() && S.pkOn;
  const { rows, full } = await fetchEffective(lang, pk);
  if (lang !== S.lang) return;
  S.eff = rows;
  S.effPk = pk;
  // An API that doesn't know probably_known ignores it: its options then lack probably_known_items.
  if (full && pk && !Array.isArray(full) && full.options && full.options.probably_known_items === undefined) S.features.pk = false;
  if (S.features.pk !== pkSupported() || !pk) applyFeatures();
}

/** The Effective rows of [lang] (Map lemma -> row) from the synced state, updated with what changed since (see
 *  loadEffective). Also used for the effective status shown beside each word in the normal list. */
async function fetchEffective(lang, pk) {
  const states = (S.effState[lang] ||= {}), key = pk ? "pk" : "plain";
  let st = states[key], rows = null, cursor = null, full = null;
  if (st && Date.now() - st.at < EFF_MAX_AGE) {
    rows = new Map(st.rows);
    cursor = st.cursor;
    let after;
    for (;;) {
      const r = await api.effectiveSince(lang, pk, cursor, after);
      if (typeof r.cursor !== "number" || r.rules !== st.rules) { rows = null; break; }
      const list = Array.isArray(r) ? r : r.rows || r.words || [];
      for (const x of list) {
        if (x.via === "none" || x.status === "unknown") rows.delete(x.lemma); else rows.set(x.lemma, effRow(x));
      }
      cursor = r.cursor;
      if (!r.more || !list.length) break;
      after = r.after;
    }
  }
  if (!rows) {
    full = await api.effective(lang, pk);
    const list = Array.isArray(full) ? full : full.rows || full.words || [];
    rows = new Map(list.map((x) => [x.lemma, effRow(x)]));
    if (!Array.isArray(full) && typeof full.cursor === "number") states[key] = { cursor: full.cursor, rules: full.rules, at: Date.now(), rows };
    else delete states[key]; // old API: no cursor, so every refresh is a full load
  } else {
    states[key] = { cursor, rules: st.rules, at: st.at, rows };
  }
  return { rows, full };
}

/** The effective status beside each word in the normal list (Alex, 2026-12-22): what the word counts as for the
 *  apps (family, loanword, probably known), next to its own tag. Loaded in the background after the words, and again
 *  (only what changed) after an edit or a setting; S.side = {lang, pk, rows}. */
let sideLoading = null;
function wantSide() {
  if (!S.features.effective || S.effOn || !S.loaded) return;
  const pk = pkSupported() && S.pkOn;
  if (!S.sideStale && S.side?.lang === S.lang && S.side.pk === pk) return;
  if (sideLoading) return;
  const lang = S.lang, mine = session;
  S.sideStale = false;
  sideLoading = fetchEffective(lang, pk).then(({ rows }) => {
    if (mine !== session || lang !== S.lang) return;
    S.side = { lang, pk, rows };
    renderRows();
  }, () => {}).finally(() => { sideLoading = null; });
}

/** Effective status of [lemma] for the list beside its tag: {status, via, from?} (no row = unknown). */
function sideOf(lemma) {
  if (!S.side || S.side.lang !== S.lang || S.effOn) return null;
  return S.side.rows.get(lemma) ?? { status: "unknown", via: "none" };
}

// ------------------------------------------------------------------ language
function syncLangButtons() {
  for (const b of $("langs").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.lang === S.lang));
}
$("langs").addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b || b.dataset.lang === S.lang) return;
  S.lang = b.dataset.lang;
  api.setPref("lang", S.lang);
  syncLangButtons();
  const mine = session;
  S.words = new Map(); S.now = 0; S.loaded = false; S.eff = null; S.side = null; S.effOn = false; S.effPk = false; S.events = null; S.eventsPromise = null;
  S.summary = null; S.revEvents = new Map(); S.wstate = new Map(); S.delayed = new Set();
  if (S.settings) detectPk();
  S.selected.clear();
  S.f = { status: "", source: "", kind: "", q: "", sort: S.f.sort };
  $("q").value = ""; $("kind").value = ""; $("eff").checked = false;
  const cached = api.loadCache(S.lang, S.user.uid);
  if (cached) { S.words = cached.words; S.now = cached.now; S.loaded = true; }
  rebuild({ top: true });
  await Promise.all([refresh(mine), loadStats(mine), loadSummary(mine)]);
});

// ------------------------------------------------------------------ editing
function lookup(lemma) {
  return S.items.find((i) => i.lemma === lemma) || S.base.find((i) => i.lemma === lemma) || null;
}

function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => api.saveCache(S.lang, S.user.uid, S.now, S.words), 400);
}

function putLocal(word, previous) {
  S.words.set(word.lemma, { lemma: word.lemma, status: word.status, pos: word.pos || null, source: word.source, inferred: !!word.inferred, updated_at: word.updated_at });
  if (S.eff) S.eff.set(word.lemma, { lemma: word.lemma, status: word.status, via: "explicit" });
  if (S.events) {
    const key = `${S.lang}\0${word.lemma}`;
    const list = S.events.get(key) || [];
    list.push({ lang: S.lang, lemma: word.lemma, old_status: previous ?? null, new_status: word.status, source: word.source, inferred: word.inferred ? 1 : 0, at: word.updated_at });
    S.events.set(key, list);
  }
  saveSoon();
}

async function setStatus(lemma, status) {
  const cur = lookup(lemma);
  const same = !!cur && cur.status === status && !cur.inferred;
  if (same && !(status === "learning" && pkSupported())) return;
  const lang = S.lang, mine = session;
  try {
    // A word shown known only because of its reviews would stay known after "learning": ask the API to delay.
    let viaReviews = false;
    if (status === "learning" && pkSupported()) {
      try { viaReviews = (await api.wordEffective(lang, lemma)).via === "reviews"; } catch { /* plain PUT below */ }
    }
    if (same && !viaReviews) return;
    if (!same) {
      const r = await api.request(`/words/${enc(lemma)}?lang=${lang}`, { method: "PUT", body: { status, source: api.SOURCE } });
      if (mine !== session || lang !== S.lang) return;
      putLocal(r.word, cur?.status);
    }
    if (viaReviews) {
      try { const d = await api.delay(lang, lemma); if (d.delayed) S.delayed.add(lemma); S.wstate.delete(lemma); } catch { /* the word is saved; Delay stays on the details */ }
      if (S.effOn && S.effPk) await loadEffective();
      if (mine !== session || lang !== S.lang) return;
    }
    hideBanner();
    S.sideStale = true; // (the edit may change other words' effective status too: its family)
    rebuild();
    if ($("detail").open && $("d-lemma").textContent === lemma) { fillDetail(lemma); loadReviewBits(lemma, mine); }
    return true;
  } catch (err) {
    if (!handleError(err, mine)) toast(`Couldn't change “${lemma}”: ${err.message}`, true);
    return false;
  }
}

// Bulk change: 500 words per request (the API's limit).
async function bulkSet(status) {
  const lemmas = [...S.selected];
  if (!lemmas.length) return;
  const note = S.effOn ? " In the effective view this writes an explicit entry for each word." : "";
  const ok = await confirmDlg(`Set ${plural(lemmas.length, "word")} to ${STATUS_LABEL[status].toLowerCase()}?${note} Each change is kept in the word's history.`, `Set ${lemmas.length.toLocaleString()} to ${STATUS_LABEL[status].toLowerCase()}`);
  if (!ok) return;
  const lang = S.lang, mine = session;
  let done = 0;
  try {
    for (let i = 0; i < lemmas.length; i += api.MAX_BATCH) {
      const chunk = lemmas.slice(i, i + api.MAX_BATCH);
      toast(`Updating… ${done.toLocaleString()} of ${lemmas.length.toLocaleString()}`, false, 0);
      const r = await api.request("/words/batch", { method: "POST", body: { lang, source: api.SOURCE, changes: chunk.map((lemma) => ({ lemma, status })) } });
      if (mine !== session || lang !== S.lang) return;
      const at = r.now || Date.now();
      for (const lemma of chunk) {
        const prev = S.words.get(lemma);
        putLocal({ lemma, status, pos: prev?.pos, source: api.SOURCE, inferred: false, updated_at: at }, prev?.status);
        S.selected.delete(lemma);
      }
      done += chunk.length;
    }
    toast(`Set ${plural(done, "word")} to ${STATUS_LABEL[status].toLowerCase()}.`);
  } catch (err) {
    if (!handleError(err, mine)) toast(`Stopped after ${plural(done, "word")}: ${err.message}`, true, 8000);
  }
  rebuild();
  refresh(mine);
}

function updateSelBar() {
  const n = S.selected.size;
  $("selbar").hidden = n === 0;
  $("selcount").textContent = `${plural(n, "word")} selected`;
}
$("selbar").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.id === "selclear") { S.selected.clear(); updateSelBar(); renderRows(); }
  else if (b.dataset.bulk) bulkSet(b.dataset.bulk);
});
$("selall").addEventListener("click", () => {
  S.selected = new Set(S.items.map((i) => i.lemma));
  updateSelBar();
  renderRows();
});

// ------------------------------------------------------------------ add a word
$("add").addEventListener("click", () => {
  $("add-lemma").value = "";
  $("add-msg").textContent = "";
  $("add-dlg").showModal();
  $("add-lemma").focus();
});
$("add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const lemma = normLemma($("add-lemma").value, S.lang);
  const status = $("add-status").value;
  if (!lemma || lemma.length > 100) { $("add-msg").textContent = "Enter a word of 1 to 100 characters."; return; }
  const existing = S.words.get(lemma);
  if (existing && existing.status === status && !existing.inferred) { $("add-msg").textContent = `“${lemma}” is already ${status}.`; return; }
  if (await setStatus(lemma, status)) {
    $("add-dlg").close();
    S.f = { status: "", source: "", kind: "", q: lemma, sort: S.f.sort };
    $("q").value = lemma; $("kind").value = "";
    S.selected.clear();
    rebuild({ top: true });
    toast(existing ? `“${lemma}” is now ${status}.` : `Added “${lemma}” as ${status}.`);
  } else $("add-msg").textContent = "Couldn't save it. See the message at the bottom.";
});

// ------------------------------------------------------------------ word details and history
function eventsKey(lemma) { return `${S.lang}\0${lemma}`; }

function loadEvents() {
  const mine = session;
  S.eventsPromise ??= api.request("/export?format=json&events=1").then((d) => {
    const map = new Map();
    for (const ev of d.events || []) {
      const k = `${ev.lang}\0${ev.lemma}`;
      (map.get(k) || map.set(k, []).get(k)).push(ev);
    }
    if (mine === session) S.events = map;
    return map;
  }).catch((err) => { S.eventsPromise = null; throw err; });
  return S.eventsPromise;
}

function fillDetail(lemma) {
  const it = lookup(lemma);
  $("d-lemma").textContent = lemma;
  const info = [];
  if (it) {
    info.push(STATUS_LABEL[it.status]);
    if (it.via) info.push(it.via === "explicit" ? "explicit" : `via ${it.via}`);
    if (it.source) info.push(`source ${it.source}`);
    if (it.pos) info.push(it.pos);
    info.push(it.inferred ? "a guess (an explicit change replaces it)" : "explicit");
    if (it.updated_at) info.push(`changed ${new Date(it.updated_at).toLocaleString()}`);
  }
  $("d-info").textContent = info.join(" · ");
  $("d-buttons").replaceWith(Object.assign(statusButtons(it?.status), { id: "d-buttons" }));
  renderHistory(lemma);
  renderReviews(lemma);
}

const delayBtn = () => $("d-delay"), resetBtn = () => $("d-reset");

/** Review block of the details: summary, probably-known state, delay buttons, review events. */
function renderReviews(lemma) {
  const box = $("d-reviews");
  box.hidden = !S.features.reviews;
  if (!S.features.reviews) return;
  const rv = S.summary?.get(lemma);
  $("d-rsum").textContent = rv
    ? `${plural(rv.count, "review")} of ${plural(rv.items, "item")} · last ${rv.last_at ? new Date(rv.last_at).toLocaleDateString() : "?"} (interval ${fmtDays(rv.last_interval)}) · longest interval ${fmtDays(rv.longest_interval)} · ${plural(rv.lapses || 0, "lapse")}` +
      (rv.by_type && Object.keys(rv.by_type).length ? ` · ${Object.entries(rv.by_type).map(([t, n]) => `${t} ${n}`).join(", ")}` : "")
    : "No reviews recorded for this word.";
  const st = S.wstate.get(lemma);
  const r = pkSupported() && st?.reviews;
  const isPk = !!r && st.status === "known" && st.via === "reviews";
  $("d-pk").textContent = !r ? "" : isPk
    ? `Probably known: ${plural(r.count, "item")} reviewed at ${fmtDays(r.required)} or more (${r.items_needed} needed), longest ${fmtDays(r.longest)}.`
    : `Not probably known: ${r.count} of ${r.items_needed} items reviewed at ${fmtDays(r.required)} or more.`;
  delayBtn().hidden = !isPk;
  const def = Number(settingsMap(S.settings)[`${S.lang}.probably_known_days`]);
  resetBtn().hidden = !(r && (S.delayed.has(lemma) || (def && Number(r.required) !== def)));
  const ul = $("d-revents");
  ul.replaceChildren();
  const evs = S.revEvents.get(lemma);
  $("d-rnote").textContent = evs ? (evs.length ? plural(evs.length, "review event") : "No review events.") : "Loading review events…";
  for (const ev of (evs || []).slice().sort((a, b) => b.at - a.at)) {
    ul.append(el("li", {}, new Date(ev.at).toLocaleString(),
      ` · ${ev.type} · ${ev.item} · ${ev.correct ? "correct" : "wrong"} · ${fmtDays(ev.interval_before)} → ${fmtDays(ev.interval_after)}`));
  }
}

/** Loads the word's probably-known state every time and its review events the first time. */
async function loadReviewBits(lemma, mine) {
  if (!S.features.reviews) return;
  const lang = S.lang;
  const stale = () => mine !== session || lang !== S.lang || $("d-lemma").textContent !== lemma;
  try {
    const jobs = [];
    if (pkSupported()) jobs.push(api.wordEffective(lang, lemma).then((a) => { S.wstate.set(lemma, a); }, (e) => { if (e.kind !== "notfound" && e.kind !== "bad") throw e; }));
    if (!S.revEvents.has(lemma)) jobs.push(api.wordReviews(lang, lemma).then((r) => { S.revEvents.set(lemma, r.reviews || []); }));
    await Promise.all(jobs);
  } catch (err) {
    if (err.kind === "notfound") { if (!stale()) reviewsGone(); return; }
    if (!stale() && !handleError(err, mine)) $("d-rnote").textContent = `Couldn't load the review events: ${err.message}`;
    return;
  }
  if (!stale()) renderReviews(lemma);
}

async function delayAction(reset) {
  const lemma = $("d-lemma").textContent, mine = session, lang = S.lang;
  const btns = [delayBtn(), resetBtn()];
  for (const b of btns) b.disabled = true;
  $("d-rmsg").textContent = reset ? "Resetting…" : "Delaying…";
  try {
    const r = reset ? await api.resetDelay(lang, lemma) : await api.delay(lang, lemma);
    if (mine !== session || lang !== S.lang) return;
    if (reset) { S.delayed.delete(lemma); $("d-rmsg").textContent = r.removed ? `Delay removed: back to ${fmtDays(r.required_days)}.` : "There was no delay to remove."; }
    else {
      if (r.delayed) S.delayed.add(lemma);
      $("d-rmsg").textContent = r.delayed
        ? `Delayed: it now needs an interval of ${fmtDays(r.required_days)} (was ${fmtDays(r.previous)})${r.capped ? ", the longest allowed" : ""}.`
        : "It isn't probably known right now, so nothing changed.";
    }
    S.wstate.delete(lemma);
    await Promise.all([loadReviewBits(lemma, mine), S.effOn && S.effPk ? loadEffective().then(() => rebuild()) : null]);
  } catch (err) {
    if (err.kind === "notfound" && mine === session) { S.features.pk = false; applyFeatures(); renderReviews(lemma); $("d-rmsg").textContent = ""; }
    else if (!handleError(err, mine)) $("d-rmsg").textContent = `Couldn't ${reset ? "reset" : "delay"}: ${err.message}`;
  } finally {
    for (const b of btns) b.disabled = false;
  }
}

function renderHistory(lemma) {
  const ul = $("d-history");
  ul.replaceChildren();
  if (!S.events) return;
  const list = (S.events.get(eventsKey(lemma)) || []).slice().sort((a, b) => b.at - a.at);
  $("d-note").textContent = list.length ? plural(list.length, "recorded change") : "No recorded changes for this word.";
  for (const ev of list) {
    const what = ev.old_status ? `${ev.old_status} → ${ev.new_status}` : `added as ${ev.new_status}`;
    ul.append(el("li", {}, new Date(ev.at).toLocaleString(), ` · ${what} · ${ev.source}${ev.inferred ? " · guess" : ""}`));
  }
}

async function openDetail(lemma) {
  const mine = session;
  fillDetail(lemma);
  $("d-note").textContent = S.events ? "" : "Loading the full history from the API. It holds every change of every word, so this is a large download; it only happens once per visit.";
  if (!$("detail").open) $("detail").showModal();
  $("d-rmsg").textContent = "";
  loadReviewBits(lemma, mine);
  try {
    await loadEvents();
    if (mine === session && $("d-lemma").textContent === lemma) renderHistory(lemma);
  } catch (err) {
    if (mine === session && !handleError(err, mine)) $("d-note").textContent = `Couldn't load the history: ${err.message}`;
  }
}
// The details buttons are replaced on every fill, so listen on the dialog.
$("detail").addEventListener("click", (e) => {
  const b = e.target.closest("#d-buttons button");
  if (b) setStatus($("d-lemma").textContent, b.dataset.s);
  else if (e.target.closest("#d-delay")) delayAction(false);
  else if (e.target.closest("#d-reset")) delayAction(true);
});

// ------------------------------------------------------------------ menu: export, import, backup, options, sign out
$("menu-btn").addEventListener("click", () => {
  const open = $("menu-list").hidden;
  $("menu-list").hidden = !open;
  $("menu-btn").setAttribute("aria-expanded", String(open));
});
document.addEventListener("click", (e) => {
  if (!e.target.closest("#menu")) { $("menu-list").hidden = true; $("menu-btn").setAttribute("aria-expanded", "false"); }
});
$("menu-list").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-act]");
  if (!b) return;
  $("menu-list").hidden = true;
  $("menu-btn").setAttribute("aria-expanded", "false");
  const act = b.dataset.act;
  if (act === "export-json") await exportFile("json");
  else if (act === "export-csv") await exportFile("csv");
  else if (act === "import") $("import-file").click();
  else if (act === "backup") await backupNow();
  else if (act === "options") await openOptions();
  else if (act === "signout") await auth.signOut();
});

async function exportFile(format) {
  const mine = session;
  try {
    toast("Preparing the download…", false, 0);
    const res = await api.request(`/export?format=${format}`, { raw: true });
    const blob = await res.blob();
    const a = el("a", { href: URL.createObjectURL(blob), download: `vocab-${new Date().toISOString().slice(0, 10)}.${format}` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    toast(`Downloaded the ${format.toUpperCase()} export (all languages).`);
  } catch (err) {
    if (!handleError(err, mine)) toast(`Export failed: ${err.message}`, true);
  }
}

async function backupNow() {
  const mine = session;
  try {
    const r = await api.request("/backup", { method: "POST" });
    toast(`Backed up ${plural(r.words ?? 0, "word")} and ${plural(r.events ?? 0, "change")} to ${r.key || "the backup bucket"}.`);
  } catch (err) {
    if (!handleError(err, mine)) toast(`Backup failed: ${err.message}`, true);
  }
}

// Import: an export file (JSON from "Download JSON", or a backup). Original times and sources are kept.
$("import-file").addEventListener("change", async () => {
  const file = $("import-file").files[0];
  $("import-file").value = "";
  if (!file) return;
  let data;
  try { data = JSON.parse(await file.text()); } catch { toast("That file isn't valid JSON. Import takes the JSON from “Download JSON”.", true, 8000); return; }
  const rows = Array.isArray(data) ? data : data?.words;
  if (!Array.isArray(rows)) { toast("No “words” list found in that file.", true, 8000); return; }
  const byLang = { ko: [], en: [] };
  let skipped = 0;
  for (const r of rows) {
    const lang = r?.lang ?? S.lang;
    if (!byLang[lang] || typeof r.lemma !== "string" || !api.STATUSES.includes(r.status)) { skipped++; continue; }
    const lemma = normLemma(r.lemma, lang);
    if (!lemma || lemma.length > 100 || /[\u0000-\u001f\u007f]/.test(lemma)) { skipped++; continue; }
    const c = { lemma, status: r.status };
    c.source = typeof r.source === "string" && /^[a-z0-9][a-z0-9._-]{0,39}$/.test(r.source) ? r.source : "import";
    if (typeof r.pos === "string" && r.pos.length <= 20) c.pos = r.pos;
    if (Number.isInteger(r.updated_at) && r.updated_at > 0) c.at = r.updated_at;
    if (r.inferred) c.inferred = true;
    byLang[lang].push(c);
  }
  const total = byLang.ko.length + byLang.en.length;
  if (!total) { toast("Nothing to import: no valid words in that file.", true, 8000); return; }
  const parts = Object.entries(byLang).filter(([, l]) => l.length).map(([l, list]) => `${list.length.toLocaleString()} ${l === "ko" ? "Korean" : "English"}`);
  const ok = await confirmDlg(
    `Import ${plural(total, "word")} (${parts.join(", ")}) from “${file.name}”?${skipped ? ` ${plural(skipped, "row")} can't be imported and will be skipped.` : ""} Words keep the time and source in the file. Newer changes already in the API are kept, and guesses never replace explicit changes.`,
    `Import ${total.toLocaleString()}`);
  if (!ok) return;
  const mine = session;
  let done = 0;
  try {
    for (const [lang, list] of Object.entries(byLang)) {
      for (let i = 0; i < list.length; i += api.MAX_BATCH) {
        toast(`Importing… ${done.toLocaleString()} of ${total.toLocaleString()}`, false, 0);
        await api.request("/words/batch", { method: "POST", body: { lang, source: "import", changes: list.slice(i, i + api.MAX_BATCH) } });
        done += Math.min(api.MAX_BATCH, list.length - i);
      }
    }
    toast(`Imported ${plural(done, "word")}.`);
  } catch (err) {
    if (!handleError(err, mine)) toast(`Import stopped after ${plural(done, "word")}: ${err.message}`, true, 8000);
  }
  S.events = null; S.eventsPromise = null;
  S.now = 0; // imported words keep their old times, which an incremental refresh would miss
  await Promise.all([refresh(mine), loadStats(mine)]);
});

// Options (the API's /settings, when it has them)
const settingsMap = (r) => (r && typeof r.settings === "object" && r.settings) || (r && typeof r.options === "object" && r.options) || r || {};

async function openOptions() {
  const mine = session;
  $("options-msg").textContent = "";
  $("options").showModal();
  try {
    S.settings = await api.request("/settings");
    detectPk();
    applyFeatures();
    renderOptions();
  } catch (err) {
    if (err.kind === "notfound") { S.features.settings = false; applyFeatures(); $("options").close(); toast("This API has no settings.", true); }
    else if (!handleError(err, mine)) $("options-msg").textContent = `Couldn't load the options: ${err.message}`;
  }
}

function renderOptions() {
  const box = $("options-list");
  box.replaceChildren();
  const entries = Object.entries(settingsMap(S.settings)).filter(([, v]) => typeof v === "boolean" || typeof v === "number");
  if (!entries.length) box.append(el("p", { class: "muted", text: "There are no options to change." }));
  for (const [key, value] of entries) {
    let cb;
    if (typeof value === "number") {
      const lim = NUM_LIMITS[key.split(".")[1]] || {};
      cb = el("input", { type: "number", "data-key": key, min: lim.min, max: lim.max, step: lim.step ?? "any", value: String(value) });
    } else {
      cb = el("input", { type: "checkbox", "data-key": key });
      cb.checked = value;
    }
    box.append(el("label", { class: "opt" }, cb, el("span", {}, OPTION_LABELS[key] || key, el("small", { text: key }))));
  }
}

$("options-list").addEventListener("change", async (e) => {
  const cb = e.target.closest("input[data-key]");
  if (!cb) return;
  const mine = session;
  const num = cb.type === "number";
  if (num && (cb.value.trim() === "" || !cb.checkValidity())) {
    $("options-msg").textContent = `Enter a number from ${cb.min} to ${cb.max}.`;
    return;
  }
  const body = { [cb.dataset.key]: num ? Number(cb.value) : cb.checked }; // the API takes a flat patch of {key: bool|number}
  try {
    const r = await api.request("/settings", { method: "PUT", body });
    S.settings = r && typeof r === "object" && Object.keys(settingsMap(r)).length ? r : S.settings;
    detectPk();
    renderOptions();
    $("options-msg").textContent = "Saved.";
    S.wstate = new Map();
    if (S.effOn) { await loadEffective(); rebuild(); }
    else { S.eff = null; S.sideStale = true; wantSide(); }
  } catch (err) {
    if (num) renderOptions(); else cb.checked = !cb.checked;
    if (!handleError(err, mine)) $("options-msg").textContent = `Couldn't save: ${err.message}`;
  }
});

// ------------------------------------------------------------------ gate buttons
$("signin").addEventListener("click", async () => {
  try { await auth.signIn(); } catch (err) {
    const cancelled = /popup-closed|cancelled-popup|user-cancel/.test(String(err?.code || err));
    showGate("signedout", cancelled ? "Sign-in was cancelled. Try again." : `Sign-in failed (${err?.code || err?.message || "unknown error"}).`);
  }
});
$("gate-retry").addEventListener("click", () => { $("gate").hidden = true; if (S.user) onUser(S.user); else location.reload(); });
$("gate-signout").addEventListener("click", () => auth.signOut());

// ------------------------------------------------------------------ start
try {
  auth = await import("./auth.js");
  api.setTokenSource((force) => auth.getToken(force));
  auth.onUser((u) => { onUser(u); });
} catch (err) {
  console.warn("sign-in failed to load:", err);
  $("boot").hidden = true;
  showGate("error", "The Google sign-in library couldn't be loaded. Check your connection and reload.");
}

// The update light is shared by Alex's Pages sites (github.com/alexknight0/pages-common).
// Loaded dynamically so the site still works if jsDelivr is unreachable.
import("https://cdn.jsdelivr.net/gh/alexknight0/pages-common@1.0.0/update.js")
  .then(({ initUpdateLight }) => initUpdateLight({ version: VERSION, buttons: "#version" }))
  .catch((e) => {
    console.warn("update light:", e);
    for (const b of document.querySelectorAll(".version")) {
      b.dataset.state = "unknown";
      b.title = "Couldn't load the update check (offline?).";
    }
  });
