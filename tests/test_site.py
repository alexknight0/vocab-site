"""Playwright tests for the Vocabulary site against a fake API (no network, no real sign-in).

Run:  ~/projects/ai-tool-venv/bin/python tests/test_site.py
The site is served from this repo on a local port; the Firebase modules, the jsDelivr update
light and the vocabulary API are all answered by page routes.
"""
import json
import os
import re
import sys
import tempfile
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
API = "https://vocab-api.alexknight0.workers.dev"
ALEX = {"uid": "u-alex", "email": "alex@example.com"}
OTHER = {"uid": "u-other", "email": "other@example.com"}

failures = []


def check(cond, label):
    print(("PASS " if cond else "FAIL ") + label)
    if not cond:
        failures.append(label)


# ---------------------------------------------------------------- fake Firebase
FAKE_APP = "export function initializeApp(c, n) { return { n }; }"
FAKE_AUTH = """
export const browserLocalPersistence = {}, browserPopupRedirectResolver = {};
export class GoogleAuthProvider {}
const listeners = [];
const auth = { currentUser: null };
function user(raw) { return raw && { ...raw, getIdToken: async () => 'tok:' + raw.email }; }
function set(raw) {
  if (raw) localStorage.setItem('fake:user', JSON.stringify(raw)); else localStorage.removeItem('fake:user');
  auth.currentUser = user(raw);
  for (const l of listeners) l(auth.currentUser);
}
export function initializeAuth() { return auth; }
export function onAuthStateChanged(a, cb) {
  listeners.push(cb);
  setTimeout(() => { auth.currentUser = user(JSON.parse(localStorage.getItem('fake:user') || 'null')); cb(auth.currentUser); }, 30);
}
export async function signInWithPopup() {
  if (window.__popupError) throw Object.assign(new Error('x'), { code: window.__popupError });
  set(window.__popupUser);
}
export async function signOut() { set(null); }
"""


# ---------------------------------------------------------------- fake API
class FakeApi:
    def __init__(self, effective=True, settings=True, reviews=True, pk=True, incremental=False):
        self.effective = effective
        self.incremental = incremental  # /effective answers cursor/rules and understands since/after (new API)
        self.rules = 1
        self.estamp = 0
        self.eff_prev = {}  # (lang, pk) -> lemma -> (stamp, row)
        self.settings = settings
        self.reviews_on = reviews  # /reviews, /reviews/summary
        self.pk_on = pk  # probably_known, delay, numeric settings
        self.pk_items = 5
        self.pk_days = 60
        self.overrides = {}  # lemma -> required days
        self.mode = "ok"  # ok | down
        self.delay = 0
        self.t0 = int(time.time() * 1000) - 10_000_000
        self.words = {}
        self.events = []
        self.log = []  # (method, path, query, body)
        self.batch_sizes = []
        self.opts = {"ko.families_known": True, "ko.loanwords_known": True}
        self.tick = 0
        sources = ["smarter-subs", "korean-dict", "base-list", "anki"]
        statuses = ["known", "learning", "ignored", "unknown"]
        for i in range(10000):
            lemma = chr(0xAC00 + i)
            src = sources[i % 4]
            self.words[("ko", lemma)] = dict(lemma=lemma, status=statuses[i % 4], pos=None, source=src,
                                             inferred=1 if src in ("base-list", "anki") else 0,
                                             updated_at=self.t0 + i * 1000)
        for lemma, status, src, inf in [("먹다", "known", "smarter-subs", 0), ("공부하다", "learning", "korean-dict", 0),
                                        ("사과나무", "known", "base-list", 1)]:
            self.words[("ko", lemma)] = dict(lemma=lemma, status=status, pos=None, source=src, inferred=inf,
                                             updated_at=self.t0 + 20_000_000)
        self.words[("en", "apple")] = dict(lemma="apple", status="learning", pos=None, source="anki", inferred=0, updated_at=self.t0)
        self.words[("en", "banana")] = dict(lemma="banana", status="known", pos=None, source="anki", inferred=1, updated_at=self.t0 + 5)
        self.words[("ko", "복습중")] = dict(lemma="복습중", status="learning", pos=None, source="anki", inferred=0, updated_at=self.t0 + 30_000_000)
        self.revs = {"복습중": [dict(source="anki", id=f"r{i}", type="anki-type", item=f"card{i}", at=self.t0 + 1000 * i, correct=1,
                                    interval_before=50, interval_after=100) for i in range(5)],
                     "먹다": [dict(source="smarter-subs", id=f"m{i}", type="netflix-sentence", item=f"s{i}", at=self.t0 + 500 * i, correct=i != 1,
                                  interval_before=i, interval_after=i + 1) for i in range(3)]}
        self.events = [
            dict(id=1, lang="ko", lemma="먹다", old_status=None, new_status="learning", source="smarter-subs", inferred=0, at=self.t0 + 100),
            dict(id=2, lang="ko", lemma="먹다", old_status="learning", new_status="known", source="smarter-subs", inferred=0, at=self.t0 + 200),
        ]

    def now(self):
        return int(time.time() * 1000)

    def word(self, lang, lemma):
        return self.words.get((lang, lemma))

    def apply(self, lang, c):
        key = (lang, c["lemma"])
        old = self.words.get(key)
        at = c.get("at") or self.now()
        w = dict(lemma=c["lemma"], status=c["status"], pos=c.get("pos"), source=c.get("source", "api"),
                 inferred=1 if c.get("inferred") else 0, updated_at=at)
        self.words[key] = w
        self.events.append(dict(id=len(self.events) + 1, lang=lang, lemma=c["lemma"], old_status=old["status"] if old else None,
                                new_status=c["status"], source=w["source"], inferred=w["inferred"], at=at))
        return w

    def required(self, lemma):
        return self.overrides.get(lemma, self.pk_days)

    def qualifying(self, lemma, required=None):
        req = self.required(lemma) if required is None else required
        newest = {}
        for e in sorted(self.revs.get(lemma, []), key=lambda e: e["at"]):
            newest[e["item"]] = e["interval_after"]
        return [v for v in newest.values() if v >= req]

    def is_pk(self, lemma):
        w = self.words.get(("ko", lemma))
        return bool(self.pk_on and w and w["status"] == "learning" and len(self.qualifying(lemma)) >= self.pk_items)

    def reviews_info(self, lemma):
        q = self.qualifying(lemma)
        return dict(count=len(q), longest=max(q) if q else None, required=self.required(lemma))

    def summary(self):
        out = []
        for lemma, evs in self.revs.items():
            newest = sorted(evs, key=lambda e: e["at"])[-1]
            types = {}
            for e in evs:
                types[e["type"]] = types.get(e["type"], 0) + 1
            out.append(dict(lemma=lemma, count=len(evs), items=len({e["item"] for e in evs}), last_at=newest["at"],
                            last_interval=newest["interval_after"], longest_interval=max(e["interval_after"] for e in evs),
                            lapses=sum(1 for e in evs if not e["correct"]), by_type=types))
        return out

    def effective_rows(self, lang, pk=False):
        rows = []
        for (l, lemma), w in self.words.items():
            if l == lang and w["status"] != "unknown":
                if pk and lang == "ko" and self.is_pk(lemma):
                    rows.append(dict(lemma=lemma, status="known", via="reviews", reviews=self.reviews_info(lemma)))
                else:
                    rows.append(dict(lemma=lemma, status=w["status"], via="explicit"))
        if lang == "ko":
            for i, lemma in enumerate(sorted(x for (l, x), w in self.words.items() if l == "ko" and w["status"] == "known")[:5]):
                rows.append(dict(lemma=lemma + "하다", status="known", via="family") if (lemma + "하다") not in [r["lemma"] for r in rows] else dict(lemma=lemma, status="known", via="explicit"))
            rows.append(dict(lemma="커피", status="known", via="loanword"))
        return rows

    def eff_stamped(self, lang, pk):
        """Diffs the derived rows against the last answer, stamping changed lemmas; vanished ones become tombstones."""
        prev = self.eff_prev.setdefault((lang, pk), {})
        cur = {r["lemma"]: r for r in self.effective_rows(lang, pk)}
        for lemma, r in cur.items():
            if lemma not in prev or prev[lemma][1] != r:
                self.estamp += 1
                prev[lemma] = (self.estamp, r)
        for lemma in list(prev):
            if lemma not in cur and prev[lemma][1]["via"] != "none":
                self.estamp += 1
                prev[lemma] = (self.estamp, dict(lemma=lemma, status="unknown", via="none"))
        return prev

    def handle(self, route):
        req = route.request
        u = urlparse(req.url)
        h = {"access-control-allow-origin": "*", "access-control-allow-headers": "authorization,content-type",
             "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS"}
        if req.method == "OPTIONS":
            return route.fulfill(status=204, headers=h)
        if self.mode == "down":
            return route.abort()
        if self.delay:
            time.sleep(self.delay)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        body = json.loads(req.post_data) if req.post_data else None
        path = unquote(u.path)
        self.log.append((req.method, path, q, body))
        auth = req.headers.get("authorization", "")
        if auth != "Bearer tok:" + ALEX["email"]:
            return route.fulfill(status=403 if auth.startswith("Bearer tok:") else 401, headers=h, content_type="application/json",
                                 body=json.dumps({"error": "not allowed"}))

        def ok(data, status=200, ctype="application/json", raw=False):
            route.fulfill(status=status, headers=h, content_type=ctype, body=data if raw else json.dumps(data))

        lang = q.get("lang", "ko")
        now = self.now()
        if path == "/words" and req.method == "GET":
            since = int(q["since"]) if "since" in q else None
            rows = [w for (l, _), w in self.words.items() if l == lang]
            if since is None:
                rows = [w for w in rows if w["status"] != "unknown"]
            else:
                rows = [w for w in rows if w["updated_at"] >= since]
            rows.sort(key=lambda w: (w["updated_at"], w["lemma"]))
            limit = int(q.get("limit", 5000))
            more = len(rows) > limit
            return ok(dict(words=rows[:limit], more=more, now=now))
        if path == "/words/batch" and req.method == "POST":
            ch = body["changes"]
            if not 1 <= len(ch) <= 500:
                return ok({"error": "changes must be a list of 1-500"}, 400)
            for c in ch:
                if not re.match(r"^[a-z0-9][a-z0-9._-]{0,39}$", c.get("source") or body.get("source") or "api"):
                    return ok({"error": "bad source"}, 400)
            self.batch_sizes.append(len(ch))
            for c in ch:
                c.setdefault("source", body.get("source", "api"))
                self.apply(body["lang"], c)
            return ok(dict(applied=len(ch), ignored=0, now=now))
        if path == "/reviews/summary" and self.reviews_on:
            return ok(dict(lang=lang, words=self.summary(), now=now))
        if path == "/reviews" and self.reviews_on:
            evs = sorted(self.revs.get(q.get("lemma"), []), key=lambda e: -e["at"])
            return ok(dict(lang=lang, lemma=q.get("lemma"), reviews=evs[: int(q.get("limit", 100))], now=now))
        m = re.match(r"^/words/([^/]+)/delay$", path)
        if m and self.pk_on and req.method in ("POST", "DELETE"):
            lemma = m.group(1)
            prev = self.required(lemma)
            if req.method == "DELETE":
                removed = self.overrides.pop(lemma, None) is not None
                return ok(dict(lemma=lemma, required_days=self.pk_days, previous=prev, removed=removed, now=now))
            if not self.is_pk(lemma):
                return ok(dict(lemma=lemma, required_days=prev, previous=prev, delayed=False, qualifies=False, now=now))
            req_days = prev
            while len(self.qualifying(lemma, req_days)) >= self.pk_items and req_days < 3650:
                req_days *= 2
            self.overrides[lemma] = req_days
            return ok(dict(lemma=lemma, required_days=req_days, previous=prev, delayed=True, qualifies=False, now=now))
        m = re.match(r"^/words/([^/]+)$", path)
        if m and req.method == "GET" and q.get("effective"):
            lemma = m.group(1)
            w = self.words.get((lang, lemma))
            ans = dict(lang=lang, lemma=lemma, status=w["status"] if w else "unknown", via="explicit" if w else "none", row=w, now=now)
            if q.get("probably_known") and self.pk_on:
                ans["reviews"] = dict(self.reviews_info(lemma), items_needed=self.pk_items)
                if self.is_pk(lemma):
                    ans.update(status="known", via="reviews")
            return ok(ans)
        if m and req.method == "PUT":
            w = self.apply(lang, dict(body, lemma=m.group(1)))
            return ok(dict(applied=True, word=w, now=now))
        if path == "/stats":
            counts = {}
            for (l, _), w in self.words.items():
                counts.setdefault(l, {}).setdefault(w["status"], 0)
                counts[l][w["status"]] += 1
            return ok(dict(counts=counts, now=now))
        if path == "/export":
            words = [dict(lang=l, **w) for (l, _), w in self.words.items()]
            if q.get("format") == "csv":
                return ok("lang,lemma,status\n" + "\n".join(f"{w['lang']},{w['lemma']},{w['status']}" for w in words[:5]) + "\n", ctype="text/csv", raw=True)
            data = dict(version=1, exported_at=now, words=words)
            if q.get("events") == "1":
                data["events"] = self.events
            return ok(data)
        if path == "/backup" and req.method == "POST":
            return ok(dict(key="backups/vocab-test.json", words=len(self.words), events=len(self.events), deleted=0))
        if path == "/effective" and self.effective:
            if lang not in ("ko", "en"):
                return ok({"error": "lang must be one of ko, en"}, 400)
            pk = q.get("probably_known") == "1" and self.pk_on
            data = dict(lang=lang, words=self.effective_rows(lang, pk), now=now)
            if self.incremental:
                stamped = self.eff_stamped(lang, pk)
                if "since" in q:
                    since, after = int(q["since"]), q.get("after")
                    rows = sorted(((st, l) for l, (st, r) in stamped.items()
                                   if st >= since and (after is None or (st, l) > (since, after))))
                    limit = int(q.get("limit", 2))  # small pages so the client has to follow `more`
                    page = rows[:limit]
                    data["words"] = [stamped[l][1] for _, l in page]
                    data["more"] = len(rows) > limit
                    data["cursor"] = page[-1][0] if data["more"] else self.estamp
                    if data["more"]:
                        data["after"] = page[-1][1]
                else:
                    data["words"] = [r for _, r in stamped.values() if r["via"] != "none"]
                    data["cursor"] = self.estamp
                data["rules"] = self.rules
            if pk:
                data["options"] = dict(probably_known_items=self.pk_items, probably_known_days=self.pk_days)
            return ok(data)
        if path == "/settings" and self.settings:
            if req.method == "PUT":
                for k, v in body.items():
                    if k.endswith("probably_known_items"):
                        self.pk_items = v
                    elif k.endswith("probably_known_days"):
                        self.pk_days = v
                    else:
                        self.opts[k] = v
            nums = {"ko.probably_known_items": self.pk_items, "ko.probably_known_days": self.pk_days} if self.pk_on else {}
            return ok(dict(settings=dict(self.opts, **nums)))
        return ok({"error": "not found"}, 404)

    def calls(self, method, prefix):
        return [c for c in self.log if c[0] == method and c[1].startswith(prefix)]


# ---------------------------------------------------------------- harness
class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


def serve():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), partial(Quiet, directory=str(ROOT)))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}/"


def js(body):
    return dict(status=200, content_type="text/javascript", headers={"access-control-allow-origin": "*"}, body=body)


def fulfiller(kw):
    return lambda route: route.fulfill(**kw)


UPDATE_JS = Path.home().joinpath("projects/pages-common/update.js").read_text()


def open_page(browser, base, api, user=ALEX, popup=None, viewport=None, errors=None):
    ctx = browser.new_context(viewport=viewport or {"width": 1000, "height": 800}, accept_downloads=True)
    ctx.route("https://www.gstatic.com/firebasejs/13.0.0/firebase-app.js", fulfiller(js(FAKE_APP)))
    ctx.route("https://www.gstatic.com/firebasejs/13.0.0/firebase-auth.js", fulfiller(js(FAKE_AUTH)))
    ctx.route("https://cdn.jsdelivr.net/**", fulfiller(js(UPDATE_JS)))
    ctx.route(API + "/**", api.handle)
    init = "if (!sessionStorage.getItem('fake:init')) { sessionStorage.setItem('fake:init', '1');"
    if user:
        init += f"localStorage.setItem('fake:user', {json.dumps(json.dumps(user))});"
    init += "}"
    if popup:
        init += f"window.__popupUser = {json.dumps(popup)};"
    ctx.add_init_script(init)
    page = ctx.new_page()
    page.on("dialog", lambda d: d.accept())
    errs = [] if errors is None else errors
    page.on("pageerror", lambda e: errs.append(str(e)))
    page.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
    page.goto(base)
    return ctx, page


def wait_list(page):
    page.wait_for_selector(".row", timeout=10000)


def row(page, lemma):
    return page.locator(f'.row[data-lemma="{lemma}"]')


def first_lemmas(page, n=3):
    return page.eval_on_selector_all(".row", "(els, n) => els.sort((a,b)=>a.offsetTop-b.offsetTop).slice(0,n).map(e=>e.dataset.lemma)", n)


def search(page, text):
    page.fill("#q", text)
    page.wait_for_timeout(250)


def count_text(page):
    return page.inner_text("#count")


def chip(page, status):
    return page.locator(f'.chip[data-s="{status}"] b').inner_text().replace(",", "")


def main():
    srv, base = serve()
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch()

        # ---- signed out
        api = FakeApi()
        ctx, page = open_page(browser, base, api, user=None, popup=ALEX, errors=errors)
        page.wait_for_selector("#gate:not([hidden])")
        check(page.inner_text("#gate-title") == "Sign in" and page.is_visible("#signin"), "signed out: sign-in button shown")
        check(not api.log, "signed out: no API calls")
        check(page.evaluate("document.getElementById('version').dataset.state") != "unknown", "version light loaded (not grey)")
        # ---- sign in
        page.click("#signin")
        wait_list(page)
        check(page.is_hidden("#gate"), "signing in shows the app")
        check(api.calls("GET", "/words") and api.log[0][0] == "GET", "words fetched after sign-in")
        check(api.calls("GET", "/words")[0][2].get("since") == "0", "first load is a full pull (since=0)")
        ctx.close()

        # ---- popup cancelled
        ctx, page = open_page(browser, base, FakeApi(), user=None, popup=ALEX, errors=[])
        page.add_init_script("window.__popupError = 'auth/popup-closed-by-user'")
        page.reload()
        page.wait_for_selector("#signin:not([hidden])")
        page.click("#signin")
        page.wait_for_function("document.getElementById('gate-msg').textContent.includes('cancelled')")
        check(True, "cancelled sign-in popup shows a message")
        ctx.close()

        # ---- 403
        api = FakeApi()
        ctx, page = open_page(browser, base, api, user=OTHER, errors=errors)
        page.wait_for_selector("#gate:not([hidden])")
        check("isn't allowed" in page.inner_text("#gate-msg") and "other@example.com" in page.inner_text("#gate-msg"), "403: not-allowed message names the account")
        check(page.is_visible("#gate-signout") and page.is_hidden("#app"), "403: sign out offered, app hidden")
        check(page.evaluate("Object.keys(localStorage).filter(k=>k.startsWith('vocab-site:words')).length") == 0, "403: no cached words")
        page.click("#gate-signout")
        page.wait_for_function("document.getElementById('signin') && !document.getElementById('signin').hidden")
        check(True, "403: sign out returns to the sign-in")
        ctx.close()

        # ---- API unreachable, nothing cached
        api = FakeApi()
        api.mode = "down"
        ctx, page = open_page(browser, base, api, errors=[])
        page.wait_for_selector("#banner:not([hidden])")
        check("Can't reach" in page.inner_text("#banner"), "unreachable: banner says so")
        check("Couldn't load" in page.inner_text("#list-msg"), "unreachable: list says it couldn't load")
        ctx.close()

        # ---- main flows, desktop
        api = FakeApi()
        ctx, page = open_page(browser, base, api, errors=errors)
        wait_list(page)
        page.wait_for_function("document.getElementById('count').textContent.includes('10,004') || document.getElementById('count').textContent.includes('10004')")
        check(page.locator(".row").count() < 80, "virtualised: few DOM rows for 10k words (%d)" % page.locator(".row").count())
        check(chip(page, "") == "10,004".replace(",", "") or chip(page, "") == "10004", "chips: All count")
        known = sum(1 for w in api.words.values() if w["lang"] == "ko" and w["status"] == "known") if False else sum(1 for (l, _), w in api.words.items() if l == "ko" and w["status"] == "known")
        check(chip(page, "known") == str(known), "chips: known count matches data")
        check("smarter-subs" in page.inner_text("#sources"), "per-source summary shown")
        check(api.calls("GET", "/stats"), "stats requested")

        # scrolling reaches the end
        page.evaluate("document.getElementById('list').scrollTop = 1e9")
        page.wait_for_timeout(300)
        last = page.eval_on_selector_all(".row", "els => els.sort((a,b)=>a.offsetTop-b.offsetTop).pop().dataset.lemma")
        check(last in ("힣", chr(0xAC00 + 9999)) or last >= chr(0xAC00 + 9990) or last == "힣", "scroll: last rows reachable (%s)" % last)
        page.evaluate("document.getElementById('list').scrollTop = 0")

        # search: prefix first, anywhere matches
        search(page, "먹")
        lem = first_lemmas(page, 3)
        check(lem[0] == "먹" or lem[0] == "먹다", "search: prefix match first %s" % lem)
        search(page, "나무")
        check(first_lemmas(page, 1) == ["사과나무"], "search: matches anywhere in the word")
        search(page, "")

        # filters
        page.click('.chip[data-s="learning"]')
        n_learning = sum(1 for (l, _), w in api.words.items() if l == "ko" and w["status"] == "learning")
        check(count_text(page).startswith(f"{n_learning:,} of"), "filter: status chip (%s)" % count_text(page))
        page.select_option("#source", "korean-dict")
        check("of" in count_text(page) and page.locator(".row").count() > 0, "filter: source (%s)" % count_text(page))
        page.select_option("#kind", "guess")
        check(page.locator(".row").count() == 0 and "No words match" in page.inner_text("#list-msg"), "filter: learning + korean-dict + guess is empty")
        page.select_option("#kind", "explicit")
        check(page.locator(".row").count() > 0, "filter: explicit shows rows")
        page.click('.chip[data-s="learning"]')  # off
        page.select_option("#source", "")
        page.select_option("#kind", "guess")
        page.wait_for_timeout(100)
        check(all("guess" in t for t in page.eval_on_selector_all(".row .meta", "e=>e.map(x=>x.textContent)")), "filter: guesses show the guess marker")
        page.select_option("#kind", "")

        # sort
        page.select_option("#sort", "updated")
        check(first_lemmas(page, 1)[0] in ("먹다", "공부하다", "사과나무", "복습중"), "sort: newest first")
        page.select_option("#sort", "status")
        check(page.eval_on_selector(".row", "e=>e.querySelector('[aria-pressed=true]').dataset.s") == "known", "sort: status puts known first")
        page.select_option("#sort", "word")

        # row content
        search(page, "공부하다")
        r = row(page, "공부하다")
        check("korean-dict" in r.inner_text() and r.locator('[data-s="learning"][aria-pressed="true"]').count() == 1, "row: source and status shown")
        search(page, "사과나무")
        check("guess" in row(page, "사과나무").inner_text(), "row: guess marker")

        # status change
        search(page, "공부하다")
        row(page, "공부하다").locator('[data-s="known"]').click()
        page.wait_for_function("document.querySelector('.row[data-lemma=\"공부하다\"] [data-s=known]').getAttribute('aria-pressed')==='true'")
        put = api.calls("PUT", "/words/")[-1]
        check(put[3] == {"status": "known", "source": "vocab-site"} and put[2]["lang"] == "ko", "status change: PUT with source vocab-site")
        check("vocab-site" in row(page, "공부하다").inner_text(), "status change: row shows new source")
        # changing a guess to the same status still writes (makes it explicit)
        search(page, "사과나무")
        n = len(api.calls("PUT", "/words/"))
        row(page, "사과나무").locator('[data-s="known"]').click()
        page.wait_for_timeout(300)
        check(len(api.calls("PUT", "/words/")) == n + 1 and "guess" not in row(page, "사과나무").inner_text(), "guess -> same status becomes explicit")
        # explicit same status does nothing
        n = len(api.calls("PUT", "/words/"))
        row(page, "사과나무").locator('[data-s="known"]').click()
        page.wait_for_timeout(200)
        check(len(api.calls("PUT", "/words/")) == n, "explicit same status sends nothing")

        # add word
        search(page, "")
        page.click("#add")
        page.fill("#add-lemma", "새단어")
        page.select_option("#add-status", "learning")
        page.click("#add-form button[type=submit]")
        page.wait_for_selector('.row[data-lemma="새단어"]')
        check(api.words[("ko", "새단어")]["status"] == "learning" and api.words[("ko", "새단어")]["source"] == "vocab-site", "add word: saved with source vocab-site")
        check(page.input_value("#q") == "새단어", "add word: list jumps to it")

        # bulk change in batches
        search(page, "")
        page.click('.chip[data-s="unknown"]')
        n_unknown = sum(1 for (l, _), w in api.words.items() if l == "ko" and w["status"] == "unknown")
        page.click("#selall")
        check(f"{n_unknown:,} words selected" in page.inner_text("#selcount"), "bulk: select all shown count")
        api.batch_sizes.clear()
        page.click('#selbar [data-bulk="ignored"]')
        check(f"{n_unknown:,} words" in page.inner_text("#confirm-msg"), "bulk: confirm shows the count")
        page.click('#confirm button[value="cancel"]')
        check(not api.batch_sizes, "bulk: cancel sends nothing")
        page.click('#selbar [data-bulk="ignored"]')
        page.click("#confirm-ok")
        page.wait_for_function("document.getElementById('selbar').hidden")
        check(api.batch_sizes == [500] * (n_unknown // 500) + ([n_unknown % 500] if n_unknown % 500 else []), "bulk: batches of 500 %s" % api.batch_sizes)
        check(sum(1 for (l, _), w in api.words.items() if l == "ko" and w["status"] == "unknown") == 0, "bulk: all unknown words changed")
        page.wait_for_timeout(300)
        check(chip(page, "unknown") == "0", "bulk: chip counts update")
        page.click('.chip[data-s="unknown"]')  # clear filter if still on

        # history is lazy
        page.click('.chip[data-s=""]')
        search(page, "먹다")
        check(not api.calls("GET", "/export"), "history: nothing loaded before opening one")
        row(page, "먹다").locator(".main").click()
        page.wait_for_function("document.querySelectorAll('#d-history li').length >= 2")
        check(len(api.calls("GET", "/export")) == 1 and api.calls("GET", "/export")[0][2].get("events") == "1", "history: one export?events=1 call")
        check("large" in page.inner_text("#d-note") or "2 recorded" in page.inner_text("#d-note"), "history: note about size / count")
        check("learning → known" in page.inner_text("#d-history") and "added as learning" in page.inner_text("#d-history"), "history: events listed")
        page.click('#d-buttons [data-s="ignored"]')
        page.wait_for_function("document.querySelectorAll('#d-history li').length >= 3")
        check("known → ignored" in page.inner_text("#d-history"), "history: change from the dialog shows up")
        page.click("#detail [data-close]")
        row(page, "먹다").locator(".main").click()
        page.wait_for_timeout(200)
        check(len(api.calls("GET", "/export")) == 1, "history: second open reuses the download")
        page.click("#detail [data-close]")
        search(page, "")

        # export
        page.click("#menu-btn")
        with page.expect_download() as d:
            page.click('[data-act="export-json"]')
        data = json.loads(Path(d.value.path()).read_text())
        check(d.value.suggested_filename.endswith(".json") and len(data["words"]) > 10000, "export: JSON downloaded with all words")
        page.click("#menu-btn")
        with page.expect_download() as d:
            page.click('[data-act="export-csv"]')
        check(d.value.suggested_filename.endswith(".csv") and Path(d.value.path()).read_text().startswith("lang,lemma"), "export: CSV downloaded")

        # backup
        page.click("#menu-btn")
        page.click('[data-act="backup"]')
        page.wait_for_function("document.getElementById('toast').textContent.includes('Backed up')")
        check(api.calls("POST", "/backup"), "backup: POST /backup and toast")

        # import
        tmp = Path(tempfile.mkdtemp()) / "in.json"
        tmp.write_text(json.dumps({"version": 1, "words": [
            {"lang": "ko", "lemma": "가져오기", "status": "known", "source": "anki", "inferred": 1, "updated_at": 1700000000000},
            {"lang": "ko", "lemma": "두번째", "status": "learning", "source": "Bad Source!", "updated_at": 1700000001000},
            {"lang": "en", "lemma": "Pear", "status": "ignored", "source": "anki", "updated_at": 1700000002000},
            {"lang": "ko", "lemma": "나쁜", "status": "nonsense"},
        ]}))
        api.batch_sizes.clear()
        page.click("#menu-btn")
        page.set_input_files("#import-file", str(tmp))
        page.wait_for_selector("#confirm[open]")
        msg = page.inner_text("#confirm-msg")
        check("3 words" in msg and "1 row" in msg and "skipped" in msg, "import: confirm shows count and skipped rows (%s)" % msg[:80])
        page.click('#confirm button[value="cancel"]')
        check(not api.batch_sizes and ("ko", "가져오기") not in api.words, "import: cancel sends nothing")
        page.set_input_files("#import-file", str(tmp))
        page.wait_for_selector("#confirm[open]")
        page.click("#confirm-ok")
        page.wait_for_function("document.getElementById('toast').textContent.includes('Imported')")
        w = api.words[("ko", "가져오기")]
        check(w["updated_at"] == 1700000000000 and w["source"] == "anki" and w["inferred"] == 1, "import: keeps source, time and guess flag")
        check(api.words[("ko", "두번째")]["source"] == "import" and ("en", "pear") in api.words, "import: bad source -> import, English lower-cased")
        page.wait_for_timeout(300)
        search(page, "가져오기")
        check(row(page, "가져오기").count() == 1, "import: new word visible after refresh")
        search(page, "")
        # bad file
        bad = Path(tempfile.mkdtemp()) / "bad.json"
        bad.write_text("not json")
        page.set_input_files("#import-file", str(bad))
        page.wait_for_function("document.getElementById('toast').textContent.includes('valid JSON')")
        check(True, "import: invalid file reported")

        # language switch
        page.click('#langs [data-lang="en"]')
        page.wait_for_function("document.getElementById('count').textContent.startsWith('3 words') || document.getElementById('count').textContent.startsWith('4 words')")
        check(first_lemmas(page, 5)[0] in ("apple", "banana", "pear"), "language: English list shown")
        search(page, "ban")
        check(first_lemmas(page, 1) == ["banana"], "language: English search")
        search(page, "")
        page.click("#add")
        page.fill("#add-lemma", "Kiwi")
        page.click("#add-form button[type=submit]")
        page.wait_for_function("document.querySelector('.row[data-lemma=kiwi]')")
        check(api.words[("en", "kiwi")]["status"] == "learning", "language: English word added lower-cased")
        page.click('#langs [data-lang="ko"]')
        wait_list(page)
        ctx.close()

        # ---- effective view and options (present)
        api = FakeApi(effective=True, settings=True)
        ctx, page = open_page(browser, base, api, errors=errors)
        wait_list(page)
        page.wait_for_selector("#eff-wrap:not([hidden])")
        check(page.is_visible("#eff-wrap"), "features present: Effective toggle visible")
        page.click("#menu-btn")
        check(page.is_visible("#menu-options"), "features present: Options in menu")
        page.click("#menu-btn")
        probe = [c for c in api.log if c[1] == "/effective"][0]
        check(probe[2].get("lang") == "xx", "probe: invalid-lang request used (cheap)")
        # the normal list shows each word's effective status beside its tag
        page.wait_for_selector(".row .effchip")
        chips = page.eval_on_selector_all(".row", "rs => rs.slice(0, 8).map(r => [r.dataset.lemma, r.querySelector('[aria-pressed=true]')?.dataset.s, r.querySelector('.effchip')?.dataset.eff])")
        eff_rows = {r["lemma"]: r["status"] for r in api.effective_rows("ko")}
        check(all(c[2] == eff_rows.get(c[0], "unknown") for c in chips) and len(chips) > 0, f"list: every row shows its effective status from /effective {chips[:3]}")
        some = chips[0][0]
        api.words[("ko", some)]["status"] = "ignored" if api.words[("ko", some)]["status"] != "ignored" else "known"
        api.eff_prev = {}  # (the fake's next answer treats every row as changed)
        page.click(f'.row[data-lemma="{some}"] [data-s="learning"]')
        page.wait_for_timeout(600)
        check(page.eval_on_selector(f'.row[data-lemma="{some}"] .effchip', "e => e.dataset.eff") == "learning", "list: after an edit the effective status is read again")
        if os.environ.get("SHOTS"):
            page.set_viewport_size({"width": 390, "height": 700}); page.wait_for_timeout(300); page.screenshot(path=os.environ["SHOTS"] + "/vocab-eff.png"); page.set_viewport_size({"width": 1000, "height": 800})
        page.check("#eff")
        page.wait_for_function("document.getElementById('count').textContent.includes('effective')")
        check(page.locator(".row .effchip").count() == 0, "effective view: no separate effective chip (the rows are effective)")
        page.select_option("#source", "family")
        check(page.locator(".row").count() >= 1 and "via family" in page.inner_text(".row"), "effective: derived rows show via family")
        lemma_family = page.eval_on_selector(".row", "e=>e.dataset.lemma")
        row(page, lemma_family).locator('[data-s="learning"]').click()
        page.wait_for_timeout(400)
        check(api.words[("ko", lemma_family)]["status"] == "learning" and api.words[("ko", lemma_family)]["source"] == "vocab-site", "effective: editing writes an explicit row")
        page.select_option("#source", "")
        page.uncheck("#eff")
        page.wait_for_function("!document.getElementById('count').textContent.includes('effective')")
        page.click("#menu-btn")
        page.click('[data-act="options"]')
        page.wait_for_selector('#options-list input[data-key="ko.loanwords_known"]')
        page.uncheck('#options-list input[data-key="ko.loanwords_known"]')
        page.wait_for_function("document.getElementById('options-msg').textContent==='Saved.'")
        check(api.opts["ko.loanwords_known"] is False and api.opts["ko.families_known"] is True, "options: toggle saved through PUT /settings")
        ctx.close()

        # ---- incremental effective sync (new API: cursor/rules/since)
        api = FakeApi(incremental=True)
        ctx, page = open_page(browser, base, api, errors=errors)
        wait_list(page)
        page.wait_for_selector("#eff-wrap:not([hidden])")
        effs = lambda: [c for c in api.calls("GET", "/effective") if c[2].get("lang") != "xx"]
        page.check("#eff")
        page.wait_for_function("document.getElementById('count').textContent.includes('effective')")
        # (the normal list's effective statuses load first, a full load; the view then continues from its cursor)
        check(len(effs()) >= 1 and "since" not in effs()[0][2] and all("since" in c[2] for c in effs()[1:]), "incremental: first use is a full load")
        c1 = api.estamp
        search(page, "커피")
        check(page.locator('.row[data-lemma="커피"]').count() == 1, "incremental: full load shows the loanword")
        # a word appears in the derived rows (changed outside the page)
        api.words[("ko", "새단어")] = dict(lemma="새단어", status="known", pos=None, source="anki", inferred=0, updated_at=api.now())
        page.uncheck("#eff")
        page.check("#eff")
        page.wait_for_function("document.getElementById('count').textContent.includes('effective')")
        last = effs()[-1][2]
        check("since" in last, "incremental: re-entering sends since=<cursor> (%s)" % last)
        search(page, "새단어")
        check(page.locator('.row[data-lemma="새단어"]').count() == 1, "incremental: since row merged (followed more pages)")
        check(page.locator(".row").count() == 1 and len(effs()) >= 2, "incremental: merge keeps the rest of the rows")
        # tombstone: the word stops being known
        api.words[("ko", "새단어")]["status"] = "unknown"
        api.words[("ko", "새단어")]["updated_at"] = api.now()
        page.uncheck("#eff")
        page.check("#eff")
        page.wait_for_function("document.getElementById('count').textContent.includes('effective')")
        search(page, "새단어")
        check("since" in effs()[-1][2], "incremental: second return still uses since")
        check(page.locator('.row[data-lemma="새단어"]').count() == 0, "incremental: via none tombstone removes the row")
        search(page, "")
        check(page.locator(".row").count() > 5, "incremental: other rows remain after the tombstone")
        # an edit refreshes through since, not a full load
        row(page, first_lemmas(page, 1)[0]).locator('[data-s="learning"]').click()
        page.wait_for_timeout(400)
        # rules change: full load again
        n = len(effs())
        api.rules += 1
        page.uncheck("#eff")
        page.check("#eff")
        page.wait_for_function("document.getElementById('count').textContent.includes('effective')")
        mine = effs()[n:]
        full_at = [i for i, c in enumerate(mine) if "since" not in c[2]]
        check(len(full_at) == 1 and full_at[0] >= 1 and "since" in mine[full_at[0] - 1][2], "incremental: rules change -> since answer discarded, full load (%s)" % [c[2] for c in mine])
        n = len(effs())
        page.uncheck("#eff")
        page.check("#eff")
        page.wait_for_function("document.getElementById('count').textContent.includes('effective')")
        check(len(effs()) == n + 1 and "since" in effs()[-1][2], "incremental: after the full load, back to since")
        # stale state (> 30 days) -> full load
        n = len(effs())
        page.evaluate("(() => { const d = Date.now; Date.now = () => d() + 31 * 86400000; })()")
        page.uncheck("#eff")
        page.check("#eff")
        page.wait_for_function("document.getElementById('count').textContent.includes('effective')")
        check(len(effs()) == n + 1 and "since" not in effs()[-1][2], "incremental: state older than 30 days -> full load")
        ctx.close()

        # ---- old API shape (no cursor): every load is a full load
        api = FakeApi(incremental=False)
        ctx, page = open_page(browser, base, api, errors=errors)
        wait_list(page)
        page.wait_for_selector("#eff-wrap:not([hidden])")
        effs = lambda: [c for c in api.calls("GET", "/effective") if c[2].get("lang") != "xx"]
        page.check("#eff")
        page.wait_for_function("document.getElementById('count').textContent.includes('effective')")
        page.uncheck("#eff")
        page.check("#eff")
        page.wait_for_function("document.getElementById('count').textContent.includes('effective')")
        check(len(effs()) >= 2 and all("since" not in c[2] for c in effs()), "old API: no cursor -> full loads, since never sent")
        ctx.close()

        # ---- features missing (404): hidden
        api = FakeApi(effective=False, settings=False)
        ctx, page = open_page(browser, base, api, errors=errors)
        wait_list(page)
        page.wait_for_timeout(500)
        check(page.is_hidden("#eff-wrap") and page.is_hidden("#menu-options"), "features missing: Effective toggle and Options hidden")
        check(page.is_visible(".row"), "features missing: site otherwise works")
        ctx.close()

        # ---- feature disappears at runtime (404 later)
        api = FakeApi()
        ctx, page = open_page(browser, base, api, errors=[])
        wait_list(page)
        page.wait_for_selector("#eff-wrap:not([hidden])")
        api.effective = False
        page.check("#eff")
        page.wait_for_function("document.getElementById('eff-wrap').hidden")
        check(not page.is_checked("#eff"), "runtime 404: toggle hidden and unchecked")
        ctx.close()

        # ---- reviews: summary, probably known, delay, numeric options
        api = FakeApi()
        errs2 = []
        ctx, page = open_page(browser, base, api, errors=errs2)
        wait_list(page)
        page.wait_for_selector("#pk-wrap:not([hidden])")
        sums = api.calls("GET", "/reviews/summary")
        check(len(sums) == 1 and sums[0][2].get("lang") == "ko", "reviews: one summary read for the language")
        check(not api.calls("GET", "/reviews") or all(c[1] == "/reviews/summary" for c in api.calls("GET", "/reviews")), "reviews: no per-word reads for the list")
        search(page, "먹다")
        rv = row(page, "먹다").locator(".rv").inner_text()
        check("3 reviews" in rv and "up to 3 d" in rv, "reviews: list row shows count and longest interval (%s)" % rv)
        check(page.is_checked("#pk"), "probably known: toggle on by default")
        page.check("#eff")
        page.wait_for_function("document.getElementById('count').textContent.includes('effective')")
        check(api.calls("GET", "/effective")[-1][2].get("probably_known") == "1", "probably known: effective asks with probably_known=1")
        search(page, "복습중")
        r = row(page, "복습중")
        check("probably known" in r.inner_text() and r.locator('[data-s="known"][aria-pressed="true"]').count() == 1, "probably known: row labelled and shown as known")
        tip = r.locator(".meta").get_attribute("title")
        check("Probably known" in tip and "5 items" in tip and "60 d" in tip and "100 d" in tip, "probably known: tooltip (%s)" % tip)
        page.uncheck("#pk")
        page.wait_for_function("!document.querySelector('.row[data-lemma=복습중]').textContent.includes('probably known')")
        check("probably_known" not in api.calls("GET", "/effective")[-1][2], "probably known: off asks for the plain view")
        check(row(page, "복습중").locator('[data-s="learning"][aria-pressed="true"]').count() == 1, "probably known: off shows it as learning")
        check(page.evaluate("localStorage.getItem('vocab-site:pk')") == "0", "probably known: toggle persisted")
        page.check("#pk")
        page.wait_for_selector('.row[data-lemma="복습중"]:has-text("probably known")')
        # details: summary, events, delay, reset
        n_before = len(api.calls("GET", "/reviews"))
        row(page, "복습중").locator(".main").click()
        page.wait_for_function("document.querySelectorAll('#d-revents li').length === 5")
        check(len([c for c in api.calls("GET", "/reviews") if c[1] == "/reviews"]) == 1 and api.calls("GET", "/reviews")[-1][2].get("lemma") == "복습중", "details: review events read once, on opening")
        check("5 reviews" in page.inner_text("#d-rsum") and "anki-type 5" in page.inner_text("#d-rsum"), "details: summary block (%s)" % page.inner_text("#d-rsum"))
        li = page.inner_text("#d-revents li")
        check("anki-type" in li and "card" in li and "correct" in li and "50 d → 100 d" in li, "details: event line shows type, item, result, interval (%s)" % li)
        page.wait_for_selector("#d-delay:not([hidden])")
        check("Probably known" in page.inner_text("#d-pk") and page.is_hidden("#d-reset"), "details: probably-known text, Delay shown, Reset hidden")
        page.click("#d-delay")
        page.wait_for_function("document.getElementById('d-rmsg').textContent.includes('120')")
        check(api.calls("POST", "/words/")[-1][1] == "/words/복습중/delay" and api.overrides == {"복습중": 120}, "delay: POST and required days doubled")
        page.wait_for_function("document.getElementById('d-delay').hidden")
        check(page.is_visible("#d-reset") and "Not probably known" in page.inner_text("#d-pk"), "delay: word no longer probably known, Reset offered")
        page.click("#detail [data-close]")
        check("probably known" not in row(page, "복습중").inner_text(), "delay: word left the probably-known view")
        row(page, "복습중").locator(".main").click()
        page.wait_for_selector("#d-reset:not([hidden])")
        page.click("#d-reset")
        page.wait_for_function("document.getElementById('d-rmsg').textContent.includes('60')")
        check(api.calls("DELETE", "/words/") and not api.overrides, "reset: DELETE removes the delay")
        page.wait_for_selector("#d-delay:not([hidden])")
        page.click("#detail [data-close]")
        check("probably known" in row(page, "복습중").inner_text(), "reset: word is probably known again")
        # marking a probably-known word as learning delays it, as the dictionary does
        n_post = len(api.calls("POST", "/words/"))
        row(page, "복습중").locator('[data-s="learning"]').click()
        page.wait_for_function("document.querySelector('.row[data-lemma=복습중]') && !document.querySelector('.row[data-lemma=복습중]').textContent.includes('probably known')")
        check(len(api.calls("POST", "/words/")) == n_post + 1 and api.calls("POST", "/words/")[-1][1] == "/words/복습중/delay" and api.overrides.get("복습중") == 120,
              "learning on a probably-known word: delay POSTed")
        row(page, "복습중").locator(".main").click()
        page.wait_for_selector("#d-reset:not([hidden])")
        page.click("#d-reset")
        page.wait_for_function("document.getElementById('d-rmsg').textContent.includes('60')")
        page.click("#detail [data-close]")
        # numeric option
        page.click("#menu-btn")
        page.click('[data-act="options"]')
        page.wait_for_selector('#options-list input[type=number][data-key="ko.probably_known_items"]')
        check(page.locator('#options-list input[type=checkbox]').count() == 2, "options: booleans stay checkboxes")
        page.fill('#options-list input[data-key="ko.probably_known_items"]', "7")
        page.dispatch_event('#options-list input[data-key="ko.probably_known_items"]', "change")
        page.wait_for_function("document.getElementById('options-msg').textContent==='Saved.'")
        put = api.calls("PUT", "/settings")[-1]
        check(put[3] == {"ko.probably_known_items": 7} and api.pk_items == 7, "options: number saved through PUT /settings")
        check(page.input_value('#options-list input[data-key="ko.probably_known_days"]') == "60", "options: days input shown")
        page.wait_for_timeout(200)
        n_put = len(api.calls("PUT", "/settings"))
        page.fill('#options-list input[data-key="ko.probably_known_items"]', "")
        page.dispatch_event('#options-list input[data-key="ko.probably_known_items"]', "change")
        page.wait_for_timeout(200)
        check(len(api.calls("PUT", "/settings")) == n_put, "options: empty number is not sent")
        page.click("#options [data-close]")
        ctx.close()
        check(not [e for e in errs2 if "Failed to load resource" not in e], "reviews present: no console errors")

        # ---- reviews missing (404): no review UI, no errors
        api = FakeApi(reviews=False, pk=False)
        errs3 = []
        ctx, page = open_page(browser, base, api, errors=errs3)
        wait_list(page)
        page.wait_for_timeout(500)
        search(page, "먹다")
        check(page.locator(".rv").count() == 0 and page.is_hidden("#pk-wrap"), "reviews missing: no summary text, no toggle")
        row(page, "먹다").locator(".main").click()
        page.wait_for_function("document.querySelectorAll('#d-history li').length >= 2")
        check(page.is_hidden("#d-reviews") and page.is_hidden("#d-delay"), "reviews missing: details have no review block")
        page.click("#detail [data-close]")
        page.check("#eff")
        page.wait_for_function("document.getElementById('count').textContent.includes('effective')")
        check("probably_known" not in api.calls("GET", "/effective")[-1][2], "reviews missing: effective asked without probably_known")
        page.click("#menu-btn")
        page.click('[data-act="options"]')
        page.wait_for_selector("#options-list input")
        check(page.locator('#options-list input[type=number]').count() == 0, "reviews missing: no numeric options")
        check([c[1] for c in api.log if c[1].startswith("/reviews")] == ["/reviews/summary"], "reviews missing: only the summary probe was sent")
        ctx.close()
        check(not [e for e in errs3 if "Failed to load resource" not in e], "reviews missing: no console errors")

        # ---- reviews vanish mid-session
        api = FakeApi()
        errs4 = []
        ctx, page = open_page(browser, base, api, errors=errs4)
        wait_list(page)
        page.wait_for_selector("#pk-wrap:not([hidden])")
        search(page, "먹다")
        check(page.locator(".rv").count() == 1, "reviews vanish: summary shown first")
        api.reviews_on = False
        row(page, "먹다").locator(".main").click()
        page.wait_for_function("document.getElementById('d-reviews').hidden")
        page.wait_for_function("document.querySelectorAll('.rv').length === 0")
        check(page.is_hidden("#pk-wrap"), "reviews vanish: review UI hidden after a 404")
        check(not [e for e in errs4 if "Failed to load resource" not in e], "reviews vanish: no console errors")
        ctx.close()

        # ---- cache: instant reopen, incremental refresh, cleared on sign-out/account change
        api = FakeApi()
        ctx, page = open_page(browser, base, api, errors=errors)
        wait_list(page)
        page.wait_for_timeout(600)
        check(page.evaluate("!!localStorage.getItem('vocab-site:words:ko')"), "cache: saved to localStorage")
        api.log.clear()
        api.delay = 1.5
        page.reload()
        page.wait_for_selector(".row", timeout=1000)
        check(len(api.calls("GET", "/words")) <= 1 and page.locator(".row").count() > 5, "cache: rows shown before the API answers")
        page.wait_for_timeout(2500)
        api.delay = 0
        ws = api.calls("GET", "/words")
        check(ws and int(ws[0][2]["since"]) > 1_000_000_000_000, "cache: refresh uses ?since= (%s)" % (ws[0][2] if ws else None))
        api.words[("ko", "외부변경")] = dict(lemma="외부변경", status="known", pos=None, source="anki", inferred=0, updated_at=api.now())
        page.reload()
        page.wait_for_function("localStorage.getItem('vocab-site:words:ko').includes('외부변경')", timeout=8000)
        check(True, "cache: incremental refresh picks up outside changes")
        # account change: someone else's cache must not be used
        page.evaluate("localStorage.setItem('fake:user', JSON.stringify({uid:'u-other', email:'alex@example.com'}))")
        page.reload()
        wait_list(page)
        page.wait_for_timeout(300)
        check(api.calls("GET", "/words")[-1][2]["since"] == "0", "cache: different account -> full pull, old cache dropped")
        # sign out clears
        page.click("#menu-btn")
        page.click('[data-act="signout"]')
        page.wait_for_selector("#signin:not([hidden])")
        check(page.evaluate("Object.keys(localStorage).filter(k=>k.startsWith('vocab-site:')).length") == 0, "cache: cleared on sign-out")
        ctx.close()

        # ---- phone layout
        api = FakeApi()
        ctx, page = open_page(browser, base, api, viewport={"width": 390, "height": 844}, errors=errors)
        wait_list(page)
        page.wait_for_timeout(300)
        m = page.evaluate("({sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, sh: document.documentElement.scrollHeight, ch: document.documentElement.clientHeight})")
        check(m["sw"] <= m["cw"] and m["sh"] <= m["ch"], "phone: no page scroll %s" % m)
        over = page.evaluate("[...document.querySelectorAll('.row')].filter(r => r.scrollWidth > r.clientWidth + 1).length")
        check(over == 0, "phone: rows don't overflow")
        hdr = page.evaluate("(() => { const h = document.querySelector('header'); return h.scrollWidth <= h.clientWidth + 1; })()")
        check(hdr, "phone: header fits")
        page.locator(".row input[type=checkbox]").first.check()
        sel_vis = page.is_visible("#selbar")
        check(sel_vis, "phone: selection bar appears")
        page.screenshot(path=str(Path(tempfile.gettempdir()) / "vocab-site-phone.png"))
        ctx.close()

        browser.close()
    srv.shutdown()
    bad = [e for e in errors if "Failed to load resource" not in e]
    check(not bad, "no console errors / page errors %s" % bad[:3])
    print("\n%d failure(s)" % len(failures))
    for f in failures:
        print(" -", f)
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
