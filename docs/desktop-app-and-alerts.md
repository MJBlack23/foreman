# Desktop app and better alerts

Research notes, December 2026. Question: what would it take to turn Foreman into a desktop app (Go, Rust or Electron), with better alerts, and alerts on more things?

## Short answer

**Electron is the best fit.** Foreman is already one TypeScript process: a Hono server plus a React/Vite page. That server can run inside Electron's main process nearly unchanged. Tauri (Rust) or Wails (Go) would need Node running beside the app as a separate process, or a backend rewrite, and either way adds a second language. That goes against the plan to keep the stack all TypeScript.

**A desktop app won't fix the main alert problem on its own.** Foreman checks GitHub only while a Foreman page is focused (`server/index.ts:44-46`, `server/focus.ts`, `web/src/hooks.ts:42-47`), to stay under GitHub's rate limits. So PR and CI alerts never fire while you're looking at something else. That needs fixing whichever option is chosen.

## How Foreman works today

- **Backend:** Node with Hono, started with `tsx` (`server/index.ts`). It serves the built page from `dist/web` on :7896 and accepts only loopback hosts (`server/index.ts:90-95`). It's started with `pnpm start:doppler`, which injects secrets from Doppler. The GitHub token comes from `gh auth token` (`server/github.ts:22`).
- **Frontend:** React 19 built with Vite (root `web/`). The server pushes live state to the page over one event stream, `/api/events` (`server/index.ts:99-140`).
- **Storage:** a SQLite file, `foreman.db`, opened with `node:sqlite` (`server/db.ts`).
- **Data sources:**
  - GitHub, through Octokit: PRs every 60s, checks and workflow runs every 30s, merge stats every 10 min (`server/config.ts:9-14`).
  - Linear: tickets every 3 min (`core/queue.ts:8`).
  - The night-shift app on DigitalOcean: health every 10 min, status every 30 min, or every 1 min while deploying (`core/nightShift.ts:8-12`).
  - Argo CD: fetched only while a page is subscribed (`server/cluster.ts:212-223`).
  - Cloudflare Workers: fetched only while that page is open.

## Alerts today

- **How they're sent:** native macOS notifications through `node-notifier`, with click-to-open and a sound setting. It falls back to `osascript` (`server/notify.ts`).
- **What triggers them:**
  - PR merged, CI failed, CI finished (`core/events.ts:36-86`)
  - A Linear ticket of yours moved to Blocked (`server/queue.ts:154-169`)
  - The night-shift app going down or coming back up, or a deploy ending in ERROR (`server/nightShift.ts:391-398`)
- At startup, several alerts are collapsed into one summary (`core/seen.ts:21-36`).

**Limitations:**
- PR and CI alerts are silent unless a Foreman page is focused.
- Nothing runs once the terminal process stops.
- Notifications have no action buttons, and there's no badge or menu-bar count.
- The alert list is fixed in code. The only setting is `sound`, which can only be set with `sqlite3`.
- Cluster health never triggers an alert.

## Options compared

| | Electron | Tauri (Rust) | Wails (Go) |
|---|---|---|---|
| How the backend runs | Inside Electron's main Node process, almost as is | Node as a separate process, or rewrite in Rust | Node as a separate process, or rewrite in Go |
| Frontend reuse | 100% | 100% (WKWebView; SSE works) | 100% (WKWebView) |
| Notifications, tray, badge | `Notification` with actions, `Tray`, `app.dock.setBadge`, all from TypeScript | Rust plugins, called over IPC | Go APIs, fewer features |
| Packaging, signing, auto-update | electron-builder plus electron-updater: mature | Good, but the Node process must be signed separately | Weakest auto-update support |
| Size | ~150–200 MB | ~50–100 MB with Node | Similar to Tauri |
| Effort | **4–6 days** | 7–10 days, or weeks for a rewrite | About the same as Tauri |
| Fit with an all-TypeScript stack | All TypeScript | Adds Rust | Adds Go (treated as legacy) |
| Risks | Memory use; Electron's bundled Node version must support `node:sqlite` | Two runtimes; managing and signing the Node process | Legacy language |

**What Electron changes:**
- The Hono server moves into the main process.
- Electron's `Notification` replaces `node-notifier`.
- `gh auth token` needs a full PATH, because GUI apps don't inherit the shell's PATH.
- Doppler secrets move to the macOS Keychain (`safeStorage`), or the app launches through `doppler run`.
- `foreman.db` moves to `app.getPath('userData')`.
- Signing needs an Apple Developer ID.

## Lighter options

- **Background checking plus a launchd agent (about 1–2 days):** keep the server running, and replace the focus gate with slower checks when unfocused, about every 5 minutes. Use ETags: GitHub doesn't count requests whose results haven't changed against the rate limit. This makes the existing alerts actually reach you, and it's the biggest win.
- **A menu-bar-only wrapper (about 2–3 days):** a small Electron tray app that runs the existing server and shows the page in a popover. It's always running and has a badge and notifications.
- **A PWA:** adds a Dock icon and `navigator.setAppBadge`, but no tray and no notification buttons.

## New alerts

Each uses data Foreman already has, or could get cheaply:

- **Review requested of you:** a new search, `review-requested:@me`.
- **Reviews on your PRs:** "changes requested" or "approved" (`reviewDecision` is already fetched).
- **Night-shift review results:** finished (the `night-shift-approved` label appears), failed, or stalled (the existing `needsReReview` check).
- **Merge state:** a PR becomes ready to merge (approved and green), or goes stale or conflicted.
- **Linear:** a ticket newly assigned to you, or moved to In Review or Done.
- **Cluster:** a prod app Degraded, Missing or OutOfSync for N minutes, or a sync fails. This needs a slow background check instead of fetching only while the page is open.
- **Deploys:** a staging/prod mismatch that persists, or a build running well past its usual time (`typicalMs` already exists).
- **Workers:** a gradual rollout stuck partway.
- **Claude sessions waiting on input:** Foreman has no data source for this yet. The cheapest path is Claude Code hooks (Notification and Stop) posting to a new `/api/hooks` endpoint.

## Alert rules design

- **Events:** each watcher emits typed events: `{source, kind, key, severity, title, url, data}`. `planNotifications` is already close to this shape.
- **Rules:** a new `rules` table: `{id, source, kind, filter (env, app, author, label), quietHours, throttle, channels[]}`.
- **Channels:**
  - a native notification with actions (Open, Re-review, Snooze 1h)
  - a menu-bar badge count
  - a sound per severity
  - later, a Slack DM
- **Duplicates:** the existing seen store suppresses repeats.
- **Quiet time:** macOS Focus modes apply automatically. Add app-level quiet hours on top.
- **Settings:** a Settings page edits the rules. This also covers the TODO item for a sound setting.

## Suggested order

1. **1–2 days:** a background checking policy instead of the focus gate, plus a launchd agent.
2. **2–3 days:** the event bus, the rules table and a Settings page. Add alerts for review requests, review decisions, night-shift results and a degraded cluster.
3. **4–6 days:** the Electron app: tray with badge, notifications with actions, keeps running with the window closed, starts at login, signing and notarization, auto-update.
4. **Optional:** the Claude Code hook endpoint, and a Slack channel.
