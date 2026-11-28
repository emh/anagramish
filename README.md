# Anagramish

## Style ratings

Style uses the intermediate rows shown in the share. Any neutral/white tile gives 0; otherwise more than four rows gives 1. Valid hard-mode games cannot trigger either condition. The final screen shows `0/5` for zero; shares omit the zero style rating entirely. Positive ratings appear as one to five 💅 in both places.

For four-row, five-column boards, `style-ratings.mjs` contains the rounded mean of the submitted ratings for each reviewed design. Left/right reflection, upside-down reversal, and exchanging start/end colors share a rating. Unrated designs retain the geometric fallback: exact color symmetry 5, symmetry after exchanging colors 4, connected color regions 3, otherwise 2.

The November 27, 2026 snapshot in `scripts/data/style-ratings-2026-11-27.json` has 124 submissions covering 78 of the gallery's 651 distinct designs. These are submissions, not a count of distinct people; most designs have only one or two votes. The gallery displays its existing heuristic before voting, so the sample is not a blind or representative survey. There are no favourite-round submissions in this snapshot. Use observed ratings for the reviewed patterns without treating unreviewed patterns as negative votes or claiming predictive validation. The gallery's white/black tiles encode start/end letters; white in that gallery is not the neutral tile in the game.

The snapshot contains only board patterns and aggregate counts, without rater identifiers. Run `node scripts/calibrate-style.mjs` after updating it, or `node scripts/calibrate-style.mjs --check` to verify the generated module. Only the small rating lookup is shipped to players.

The frontend remains plain HTML, CSS, and JavaScript at the repository root. Production is served by GitHub Pages at `anagramish.com`.

## Backend and analytics milestone

- `workers/game`: Cloudflare Worker for daily/practice/archive puzzles, server-side ladder validation, anonymous sessions, completion records, and a durable analytics delivery outbox.
- `workers/analytics`: separate Cloudflare Worker and D1 database for the owner-only analytics dashboard and authenticated event ingestion.
- `workers/game/data`: original dictionary and puzzle pairs. Preserve line ordering and count: the daily puzzle algorithm depends on them. They are bundled into the game Worker, not downloaded by the frontend.
- Each Worker has its own `db/schema.ts`, generated `drizzle/` migrations, and build script. No third-party runtime libraries are required.

The preview is deployed at `https://anagramish-preview.emh.chatgpt.site`; the private dashboard is at `https://anagramish-analytics.emh.chatgpt.site`. `.openai/hosting.json` in each Worker records its existing Sites project identity. Dedicated Sites checkouts currently mirror the root frontend and Worker source for publication; they are not the production GitHub Pages deployment.

## Development

Install dependencies with `npm ci` in both `workers/game` and `workers/analytics`. Run `npm run build` in each directory, then `npm test` in `workers/game` for both Workers' API/D1 integration tests. `npm run dev` from `workers/game` serves the game on `http://127.0.0.1:4173` and local analytics on `http://127.0.0.1:4174`. Local databases are disposable. Only the development wrapper injects a test owner identity.

The browser walkthrough is `workers/game/tests/browser.cjs`. Set `PLAYWRIGHT_MODULE` if Playwright is not normally resolvable and `CHROMIUM_PATH` to the installed browser. It covers saved games, cleared cookies, failed requests, completion sync, past puzzles, mobile layout, and analytics.

`node workers/game/tests/interactions-browser.mjs` checks animated typing, tile selection, dragging and swapping, cancellation, hard-mode undo, and reduced motion. It uses the same Playwright settings; set `BASE_URL` to test a local server on a port other than 4173.

After schema edits, run `npm run db:generate` in the affected Worker and inspect the SQL. Never rewrite an applied migration. Builds emit ignored `dist/` output. Sites deployment archives contain `.openai/hosting.json`, `dist/`, and `drizzle/`, built from the pushed source.

## Puzzle difficulty

Each line of `workers/game/data/pairs.txt` contains `start,finish,original_count,full_dictionary_count`. The fourth field counts distinct five-move ladders through the full gameplay dictionary. Anagram spellings count as distinct intermediate words. All current pairs have disjoint endpoint letters, so five moves is the shortest solution and every five-move solution also works in hard mode.

The game and saved results read the stored count and apply the cutoffs in `puzzle-difficulty.mjs`. Up to 100 solutions earns five stars, up to 1,000 earns four, up to 10,000 earns three, up to 50,000 earns two, and more than 50,000 earns one. Each upper bound is inclusive.

Run `npm run experiment:difficulty --prefix workers/game` to export the catalog counts, stars, and one-hop neighbour counts to `experiments/puzzle-difficulty.csv`. After changing the dictionary or adding puzzle pairs, run `npm run experiment:difficulty --prefix workers/game -- --refresh-counts` to update the fourth column. This maintenance command groups anagrams and sums paths one move at a time. Changing a star cutoff takes effect from the stored counts alone.

## Production deployment

See [`docs/production.md`](docs/production.md) for the exact one-time Cloudflare and GitHub settings. `.github/workflows/production.yml` deploys analytics, then the API, then the frontend on pushes to `main`. Production remains on GitHub Pages at `anagramish.com`, with `anagramish-api.emh.workers.dev` and `analytics.emh.workers.dev`. No custom Worker domains are required.

The production browser uses a signed anonymous token stored on the frontend origin, with an explicit CORS allowlist; it does not depend on third-party cookies. Analytics uses verified Cloudflare Access JWTs for the owner dashboard and a private service binding plus ingestion secret for game events. Missing dashboard configuration denies access. Public API requests have a per-IP rate limit; a five-minute cron retries the analytics outbox.

GitHub Pages must use the **GitHub Actions** source before merging. The Pages artifact is an explicit frontend allowlist, not the repository root. Word data is bundled only into the API Worker. Cloudflare account credentials and repository settings are not configured by a feature-branch push.

## Preview runtime settings

Game: D1 `DB`, static `ASSETS`, `TRAFFIC_ENV=preview`, `ANALYTICS_URL`, secret `ANALYTICS_SERVICE_TOKEN`, and secret `ANALYTICS_INGEST_TOKEN`. Preview keeps same-origin cookies.

Analytics: separate D1 `DB`, `AUTH_MODE=sites`, secret `INGEST_TOKEN`, and secret `ADMIN_EMAIL`. The private Sites hosting layer authenticates its owner header. Never use this authentication mode for the public Cloudflare deployment. Production runtime settings are generated by `scripts/production-config.mjs`; generated account configuration and all secrets stay out of Git.

## Measurement limits

Daily puzzles keep the original browser-local dates; reports use UTC. Existing browser history is preserved, with no automatic upload of historical completions. A reopened unfinished game counts as activity on the day it is reopened. Events are idempotent and retained in an outbox through delivery failures; subsequent event-producing requests retry delivery, with a scheduled retry in production.

Anonymous identifiers estimate browsers, not people. Referrer paths and raw IPs are not stored; coarse location uses available Cloudflare request metadata. Preview traffic is separate from production. The preview's Clicky script is removed.

Ladders are server-validated, but times and mistakes are browser-reported. Do not use these as a verified leaderboard or publish competitive percentiles without strengthening the timing/comparison policy.

## Tutorial milestone

“Tutorial” opens three untimed, guided lessons: two three-letter puzzles for substitutions and rearrangement, followed by a four-letter ladder with optional hints. It reuses the game's keyboard and variable-size board, works without API connectivity, and supports skip/replay and a handoff to today's puzzle. Tutorial completion is a device-local onboarding preference; daily/practice history and hard-mode settings are preserved.

The `/api/tutorial` endpoint records separate, idempotent start/completion events. The analytics dashboard shows them separately from daily players and game results. `tutorial.mjs` contains the small authored lesson vocabulary, not the full game dictionary. Additional checks live in `workers/game/tests/tutorial.test.mjs` and `workers/game/tests/tutorial-browser.cjs`.

## SEO milestone

The root homepage now contains its welcome content before JavaScript runs. `/how-to-play.html` is a static rules page; `robots.txt` and `sitemap.xml` describe the intended public GitHub Pages site. Non-production Worker responses explicitly remain noindex. The shared `acquisition.mjs` preserves entry attribution from the rules page into the game, and the dashboard includes an estimated organic-search funnel.

See [`docs/seo/plan.md`](docs/seo/plan.md) for the production launch checklist, starting assumptions, measurement definitions, and review cadence. `weekly-metrics.csv` deliberately starts empty: the owner has added the Search Console property and supplied approximately zero organic traffic as a starting assumption; no historical performance export has been collected. No SEO or advertising automation has been scheduled.
