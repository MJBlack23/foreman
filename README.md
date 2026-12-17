# Foreman

Local tool that watches the work in flight and the floor it ships to. It follows my PRs in `CloudSpot/cloudspot` and the "Build and deploy Node.js services" run each one triggers after it merges, and it shows the health of the Prod and Staging clusters through Argo CD. It sends native macOS notifications when a PR merges, when a job in its run fails, and when the run completes. It serves its page at http://localhost:7896.

(It was called PR Dashboard, and before that merge-watch.)

## Run

Needs Node 20+, pnpm, and `gh` signed in (the token comes from `gh auth token` at startup and stays in memory).

```bash
pnpm install
pnpm start:doppler # the usual way: pnpm start with Foreman's secrets from Doppler (project foreman, config prd)
pnpm start        # builds the page and serves it on :7896; restarts the server and rebuilds the page when files change
pnpm start:once   # the same, without watching
pnpm dev          # server with reload + Vite dev server (proxies /api to :7896)
pnpm test         # Vitest: run matching, events, ETA math, seen diff, labels and reviews, Cluster page
pnpm typecheck
pnpm fake-argo    # a stand-in Argo CD API on :7899, for trying the Cluster page
pnpm fake-cloudflare # a stand-in Cloudflare Workers API on :7898, for trying the Workers page
```

## Cluster page (Argo CD)

`/cluster` shows the Argo apps from the `svc` and `job` ApplicationSets, their pods, the commit and PR each pod runs, and live logs. It can also refresh and sync an app and restart a Deployment. It talks only to the Argo CD API, never to kubeconfig.

It needs these variables in the server's environment. Start it through Doppler so no secret sits in a file (`pnpm start:doppler` runs `doppler run --project foreman --config prd -- pnpm start`):

```bash
pnpm start:doppler
```

`ARGO_PRD_URL`, `ARGO_PRD_TOKEN`, `ARGO_STG_URL`, `ARGO_STG_TOKEN`, `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. A missing or empty URL or token turns that tab into a "not set up" note, and the rest of the dashboard works as before. Without Doppler, the server also reads them from `argo.env` in the old data folder (see Data).

Services and Jobs are separate tabs. Hide an app with the eye button on its row; hidden names are saved in the database and apply to both environments.

Prod sync and restart ask twice: once in the page, then in a macOS dialog the server shows itself, so a local script can't make a prod change through the API alone. `ARGO_NATIVE_CONFIRM=0` turns the macOS dialog off. Every write is logged to the `cluster_actions` table.

To try it without a cluster:

```bash
pnpm fake-argo
```

```bash
ARGO_PRD_URL=http://127.0.0.1:7899 ARGO_PRD_TOKEN=fake-token ARGO_NATIVE_CONFIRM=0 pnpm start
```

## Workers page (Cloudflare)

`/workers` lists the Cloudflare Workers in the account, in Prod, Staging and Other tabs (`production-*` / `*-production`, `staging-*` / `*-staging`, everything else such as `preview-*`). For each Worker it shows the live version's commit and PR, when it was deployed and by whom, a gradual rollout's split, a live rollback, and, in Prod, when the app's Staging Worker runs a different commit. Click a Worker for its last few deployments. The commit comes from the message CI uploads each version with (`Commit: <sha> | By: <login>`), and the PR from GitHub, the same lookup as the Cluster page.

It's read-only: Foreman never deploys or rolls back a Worker. It fetches from Cloudflare only while the page is open (every 2 minutes at most, or on "Refresh"), and caches versions, which never change.

It needs two variables in Doppler project `foreman`:

- `CLOUDFLARE_API_TOKEN`: a token with only **Account → Workers Scripts → Read**.
- `CLOUDFLARE_ACCOUNT_ID`: the CloudSpot account ID.

Without them the page shows a "not set up" note. To try it without a token:

```bash
pnpm fake-cloudflare
```

```bash
CLOUDFLARE_API_BASE=http://127.0.0.1:7898 CLOUDFLARE_API_TOKEN=fake-token CLOUDFLARE_ACCOUNT_ID=fake pnpm start
```

## Night Shift page

`/night-shift` watches the night-shift app on DigitalOcean App Platform (`https://night-shift-5lcby.ondigitalocean.app`; the URL and app ID are in `core/nightShift.ts`). While the server runs it:

- checks `GET /health` every 10 minutes (down means a non-2xx answer or none within 10 seconds, two checks in a row);
- polls the App Platform status every 30 minutes, or every minute while a deployment is in progress;
- sends a macOS notification when health goes down or comes back, and when a deployment ends in `ERROR`;
- sends `POST /tick` when you click "Tick now", after a macOS confirm dialog;
- shows the app's App Platform logs: run logs live, plus the latest deployment's build and deploy logs, with the same include/exclude filters as the Cluster page. The server fetches them from DigitalOcean, so the signed log URLs never reach the browser.

Checks and manual ticks are kept in the database for 7 days. When the server isn't running nothing is checked, and the uptime strip shows that time as no data. The top-bar link carries a dot: green healthy, amber deploying, red down or the last deploy failed.

It reads two variables from Doppler project `foreman` (add them as references to `night-shift`/`prd` so rotation carries over):

- `DO_API_TOKEN`: a read-only DigitalOcean token. Without it the App Platform card says "not configured" and there are no logs.
- `NIGHT_SHIFT_TICK_SECRET`: night-shift's `TICK_SECRET`. Without it "Tick now" is disabled.

The health check needs neither.

## Ideas page

`/ideas` is a board for things I want to do someday but haven't planned or put in Linear: not a todo list. Each idea has a title, a pitch, a markdown "thinking so far", a stage (Spark, Shaping, Waiting on something, Ready for the line, Active project, On the line, Shelved), what it's waiting on, tags, a link once it's in Linear, and a thread of notes from me or Claude.

Under the board, **Active projects** lists the big things I'm working on in parallel with everything else (stage `active`), in the order they were added, with what each is waiting on. They open in the same drawer as ideas, so they keep notes and "Talk to Claude".

Claude reads and writes the same ideas through `/api/ideas` with curl; the [idea-board skill](.claude/skills/idea-board/SKILL.md) says how. "Talk to Claude" on an idea copies a `/grill-me` prompt to paste into any Claude Code session. Changes show up on the page live.

Writes from a browser are only accepted from the dashboard's own origin; local clients that send no `Origin` (curl) are allowed. Every write must be `content-type: application/json`.

## Status page

`/status` (formerly Queue; `/queue` still works) lists the Linear work I've queued that has no open PR yet. Linear is the source of truth, and the page only reads from it. Every 3 minutes, and on "Refresh", it fetches the issues that are started or to do (not backlog or triage), either assigned to me or in a project I lead. Delegated issues show up as mine.

An issue drops off the page once a PR for it is open, either one Linear has linked or one the PRs tab already knows about. Merged or closed PRs don't count, so multi-PR work stays on the page with an "earlier PRs merged" note. Two kinds of ticket stay on the board with an open PR, and their card links to it: Blocked ones (below) and ones in an In Review status (any started status with "review" in its name), which get their own In Review column and are never marked Stale.

Projects are picked from a list down the left: projects in progress first, then planned, backlog and paused, then issues with no project, each with its count; "All projects" shows every board one after another. The pick is remembered in this browser. Each project gets a card with its Linear status, lead, target date and progress, and its own kanban board. Columns are the Linear statuses of everything on the page, the same for every project so they don't move when you switch, with Blocked at the far left and its cards in red, then the rest in the team's workflow order. Swim lanes are the project's milestones, in Linear's order, each with its due date (red once overdue) and progress, then "No milestone" last. Within each cell, cards are in ticket-number order (team, then number), which follows the order the work was filed in. Milestone lanes start folded, so a project opens as a list of its milestones; open the ones you want. Projects can be folded too. What you've opened and folded is remembered in this browser.

A card with a branch on `CloudSpot/cloudspot` that names the issue (found with one GitHub GraphQL call) but no PR gets an accent border and shows the branch. A started card is marked Stale after 3 days with nothing pushed. Sub-issues show their parent under the title. A card whose ticket is blocked by other Linear issues (a "blocked by" relation) lists them in a red "Blocked by" box with each one's status; blockers that are done or canceled are left out.

On each card, the copy icon copies Linear's branch name, so the PR links back to the ticket. "Send to Night-Shift" makes one Linear update that assigns the ticket to you, moves it to the team's To Do and adds the team's `night-shift-ready` label, and night-shift picks the ticket up on its next tick. Issues that have the label and are In Progress show "With Night-Shift" instead. A labelled issue in any other state (To Do, Blocked and so on) hasn't been picked up, so its card offers "Re-send to Night-Shift", which makes the same update again. The button is disabled on tickets in To Do or In Progress, and the server refuses those too.

The Status pill in the side nav counts tickets assigned to you that are blocked, PR or not, and they sit in the Blocked column at the far left of the board, in red, PR or not (a blocked ticket with a PR links to it). When a ticket assigned to you moves into a Blocked state, Foreman sends a macOS notification that opens the ticket in Linear, whether or not it has a PR. It alerts once per trip into Blocked, so a ticket that leaves Blocked and comes back alerts again; after a restart, several blocked tickets collapse into one notification.

On the PRs page, each open PR's Linear ticket chip shows the ticket's status, and turns red when it's Blocked. Your queued tickets get their status from the queue poll; any other tickets on open PRs are looked up in the same poll, every 3 minutes.

It needs `LINEAR_API_KEY`, a personal Linear key, in Doppler project `foreman`. Read access is enough for the page; "Send to Night-Shift" also needs Write. Without it the page shows a "not set up" note.

## Themes

Settings, at the bottom of the side nav, picks the look: four dark themes (Graphite, Terminal, Synthwave, Mission Control) and three light ones (Paper, Nordic, Sorbet), or "Match the system", which is Graphite when macOS is dark and Nordic when it's light. A pick applies at once and is kept in this browser (`foreman.theme` in local storage). The themes live in `web/src/themes.css`; each sets the colour, font and corner tokens that `styles.css` reads.

## Data

Everything the app remembers is in `foreman.db`, a SQLite database in the project root (git-ignored). `FOREMAN_DB` points it somewhere else. It uses Node's built-in `node:sqlite`, so there's nothing native to install.

| Table | Holds |
|---|---|
| `settings` | `prefs` (whose PRs to watch), `sound`, `port`, and a record of the one-time import |
| `seen` | Event ids already notified (so a restart doesn't re-notify) and ids viewed in the page (others show "New"). Ids older than 7 days are pruned. |
| `hidden_apps` | Apps hidden from the Cluster list |
| `hidden_prs` | PRs hidden from the PR tabs, by number |
| `cluster_actions` | Every sync and restart, with Argo's answer |
| `night_shift_*` | Night Shift health checks, status polls and ticks (7 days) |
| `ideas`, `idea_notes` | The Ideas board and each idea's notes |

`sound` is `false` (default, silent), `true` (macOS default sound) or a sound name such as `"Glass"`. There's no settings page yet, so set it with `sqlite3 foreman.db "INSERT OR REPLACE INTO settings VALUES ('sound', '\"Glass\"')"`, or override it with env vars: `MERGE_WATCH_SOUND` (`0`, `1` or a sound name) and `PORT`.

The schema is versioned with `PRAGMA user_version`; the steps are in `server/db.ts`.

On its first start the database imports the old JSON files from `~/Library/Application Support/merge-watch` (`config.json`, `prefs.json`, `seen.json`, `cluster-hidden.json`, `cluster-actions.log`) and leaves them in place. That folder is still where the optional `argo.env` lives, so secrets stay out of the project. `MERGE_WATCH_DATA_DIR` moves it. The Argo account is still `pr-dashboard`; see [TODO.md](TODO.md).

## How it works

- `core/`: pure logic shared by server and page. It matches runs to PRs, maps PR state to a row status, builds the 24-hour event log, does the ETA math, and plans notifications. Tests are in `core/core.test.ts`.
- `server/`: Hono on 127.0.0.1. Every 60s it finds your PRs with a REST search (GitHub's search budget, 30 a minute), then fetches each changed PR's size, reviews, Linear linkback and checks over REST with ETags. Unchanged PRs cost nothing: a `304 Not Modified` doesn't count against the budget. Review decision is worked out from each reviewer's latest review, and the checks state from each check's latest run, since REST has neither. Every 30s it polls runs and active jobs the same way. Only the Status page's branch lookup uses GraphQL (one point a call), because GraphQL's budget is shared with `gh`, GitLens and every other tool signed in as you, and it has no free 304s. The poll bar's tooltip shows what's left in each budget, and a poll that would run a budget dry is skipped until it resets. The "GitHub on" light at the left of the poll bar is green while GitHub polling works, and red when it's switched off, rate-limited or failing. Clicking it is a kill switch: off, Foreman makes no GitHub calls at all until you switch it back on, and that choice survives restarts (`githubPolling` in `settings`). When GitHub answers with a rate limit, Foreman stops calling it for as long as GitHub asks (`Retry-After`), until an exhausted budget resets, or else for a minute, doubling while it repeats up to 15 minutes; that pause is saved too (`githubCooldown`), so a restart doesn't retry early. GitHub is polled only while a Foreman page is focused (each page reports its focus to `POST /api/focus`), to stay under GitHub's rate limits: with no page focused the poller and the Status page's branch lookup pause, so merge and run-failure notifications wait until you look again. Linear polling and Blocked alerts keep running. It notifies through node-notifier (clicking a notification opens the GitHub URL) and falls back to `osascript`. State is pushed over SSE at `GET /api/events`.
- `web/`: React + Vite page. It reads only from the server and never calls GitHub.
  - `/` shows a 90-day merge chart with a 7-day average and 24h / 7d / 30d totals, the PR cards (click one to expand it to full width with its summary and CI run), and the deploy-runs panel (a live hero for one run plus the list).
  - Hide a PR with the eye button on its card: it leaves Open and Merged & closed for a Hidden tab (shown only while something is hidden) with Unhide, and its events stop notifying and counting as new. Hidden PR numbers are saved in the `hidden_prs` table.
  - An open PR that still has `night-shift-review`, doesn't have `night-shift-approved`, and hasn't changed for 10 minutes shows Re-review. Night-shift's review task removes that label as soon as it starts, so a label left on means the review never ran. Re-review removes the label and adds it back, which sends GitHub a new `labeled` event and starts the review task again. The server checks the PR's labels again first, and does nothing if the review has started or the PR is approved.
  - `/notifications` (the bell) shows each event in detail. Events count as read after the page has been in view for a few seconds.
  - The Options menu in the top bar picks whose PRs to watch: mine (`author:@me`), claude[bot] (`author:app/claude`), or both. It's saved in the database and also filters notifications.

Notes:

- A run matches a PR when `event` is `pull_request` and `head_branch` equals the PR's head ref. If more than one run matches, the newest wins. Runs created more than 2 minutes before the merge are ignored, so a reused branch name can't match an old run.
- On startup, more than one unseen event is collapsed into one notification: "N updates since you last ran this".
- If no run matches 5 minutes after the merge, the PR shows "No services build".
