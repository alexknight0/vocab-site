# Vocabulary

Browse and edit the data of Alex's vocabulary API (`~/projects/vocab-api`,
https://vocab-api.alexknight0.workers.dev) from a phone or laptop.
Live: https://alexknight0.github.io/vocab-site/ (GitHub Pages, repo alexknight0/vocab-site).

Static site, no build step: `index.html`, `style.css`, `app.js` (UI), `api.js` (API client and local
cache), `auth.js` (Google sign-in, Firebase project dual-subs-2b0407, named app `vocab-site`).
The site holds no data or secrets: every call carries the signed-in user's Firebase ID token and the
API only lets Alex's email through.

Test: `~/projects/ai-tool-venv/bin/python tests/test_site.py` (Playwright, fake API and fake Firebase).
Icons: `tools/make_icons.py`. After a fresh clone: `ln -sf ../../tools/pre-commit .git/hooks/pre-commit`.
