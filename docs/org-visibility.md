# Seeing what the engineering org is working on

Research notes, December 2026. Question: how can I get a better picture of what everyone in the engineering org is working on, from Linear and GitHub, and how should it be presented?

## What already exists

Foreman already has most of the plumbing. It's just pointed only at my own work.

- **Linear:** a GraphQL client using `LINEAR_API_KEY` from Doppler, in `server/queue.ts`. `ISSUES_QUERY` (lines 28-49) fetches started and unstarted issues assigned to me or in projects I lead. It includes state, project, milestone, cycle, assignee, parent, blocked-by relations and GitHub attachments, and runs every 3 minutes.
- **GitHub:** Octokit using the token from `gh auth token`, in `server/github.ts` and `server/poller.ts`. It uses REST search with ETags and checks the rate-limit budget before each call. It runs only while a Foreman page is focused.
- **Matching PRs to tickets:** `core/tickets.ts` already does this three ways: Linear's linkback comment, `linear.app` URLs in the PR body, and the issue key in the branch name.
- **Storage:** SQLite (`foreman.db`) with versioned migrations (`server/db.ts`). State reaches the page over SSE.
- **The Status page** (`web/src/QueuePage.tsx`) already has the right layout: a project picker, milestone swim lanes, a Blocked column, Stale after 3 days, and branches that have no PR.

The **vp-eng-briefing skill** (`~/.claude/skills/vp-eng-briefing/`) produces an on-demand artifact covering the sprint snapshot, PR review queue, recent merges and bugs. It has gaps:
- It covers only Platform and Growth.
- Its team roster is hardcoded.
- It keeps no history, so it can't show what changed since last time.

## What the data looks like

A small read-only sample, taken 2026-12-17:

- **Teams:** Linear has Platform, Growth, PLG, Scrum, Support, Marketing & Design, and Feature Requests. About 8 people author PRs in `CloudSpot/cloudspot`.
- **Linking is mostly good and easy to automate.** Linear branch names follow `feature/<team>-<n>-slug`. 77 of 100 recent merged PRs and 57 of 96 open PRs (excluding bot PRs) carry an issue key. GitHub's own `closingIssuesReferences` was always empty, so use the issue key and Linear's GitHub attachments instead. Roughly 25–40% of PRs have no ticket, which is worth showing.
- **Open PRs are old:** median age about 30 days, 47 of 96 older than 30 days, 45 are drafts. One engineer holds 43 open PRs, 35 of them drafts.
- **Started issues:** 150+ are In Progress or In Review, and most have no project.
  - Work in progress is uneven: one engineer has about 70 started issues, many dating from September and October.
  - There are zombie issues: Scrum issues started in December 2024, and started issues with no assignee.
- **Raw ticket counts mislead.** One engineer had 14 issues move to In Progress within an hour, which looks like AI-split work. Group by parent issue, project or branch stack before counting.
- **Status names vary by team.** For example, Marketing & Design uses "Needs Review from Kristi" and "On Hold". Group statuses by `state.type`, plus a name match, as Foreman already does for "review".

## Signals to collect

**Per person, framed as "where is their work":**
- What they're doing now: In Progress and In Review issues, grouped by parent issue or project.
- Their open PRs: age, whether they're drafts, review state, conflicts.
- Reviews waiting on them.
- When they were last active.

**Per team:**
- Cycle progress and how much scope changed.
- Project and milestone drift: target date against progress, overdue milestones.
- Blocked items and what blocks them.
- How many items sit in In Review, and for how long.
- How many PRs merge each week.

**Mismatches between Linear and GitHub (the most useful part):**
- An issue In Progress or In Review with no PR or branch for N days.
- A PR with no ticket.
- A PR merged while its ticket is still open, or a ticket Done while its PR is still open.
- A ticket In Review whose PR is still a draft.
- Zombie started issues: no updates for more than 60 days.
- Started issues with no assignee.

## Matching Linear and GitHub

- **First choice:** Linear's GitHub attachments (`attachments(sourceType: github)`), which Foreman already queries.
- **Fallback:** the issue-key regex on branch name, PR title and body (`core/tickets.ts`).
- **People:** a `people` table that maps GitHub logins to Linear users, seeded from the briefing skill's roster instead of being hardcoded in prompts.
- **Fetching org-wide cheaply:**
  - Linear: one paged GraphQL query for started issues, or issues updated in the last 14 days, across the engineering teams.
  - GitHub: one paged list of open PRs using ETags, plus one search for PRs merged in the last 14 days. Don't search once per person.

## Ways to present it

1. **A per-person "Now / Waiting / Stuck" board:** one column per person, with work grouped by parent issue or project.
2. **Team swim lanes:** the Status page layout, with a lane per person instead of per milestone.
3. **"Since you last looked":** keep a daily snapshot in SQLite and show what moved: merged, newly blocked, newly stale, new projects started.
4. **A weekly AI-written summary per team:** themes rather than tickets, in the briefing artifact or a Slack DM to myself.
5. **A "needs a decision" list:** each flag is a fact with a link. For example: a PR open more than 14 days with no review; an In Review ticket with no PR; a zombie issue; PRs with no ticket; an overdue milestone.

## Caveats

- **Show work and flow, not scores.** No rankings, no per-person PR or issue counts as a metric, no leaderboards. Ticket counts mean little when AI splits work into many tickets.
- **Frame flags as decisions,** such as close, unblock or re-scope, not as "who's slow".
- **Consider sharing the view with the team,** or using it as the agenda for standups and 1:1s, so it doesn't feel like surveillance.
- **Most flags are hygiene problems** that the team can fix itself.

## Recommended first version: a `/team` page in Foreman

A read-only page. For each engineering team, it shows each person's work in flight matched to PRs, plus a short "needs a decision" list. A nightly snapshot can come later, for "since you last looked".

**Data model** (new migrations in `server/db.ts`):
- `people(linear_id, gh_login, name, team)`
- `org_issues(id, team, assignee_id, state_type, state_name, project, milestone, parent_id, started_at, updated_at, blocked_by_json)`
- `org_prs(number, author, head_ref, draft, created_at, updated_at, review_decision, mergeable, merged_at, issue_key)`
- `org_snapshot(day, json)`, for the later diff view

**How often to fetch:**
- Linear: every 15 minutes, without the focus gate. Reuse `gql()` from `server/queue.ts` with a query scoped to teams.
- GitHub: open PRs every 10 minutes while the page is focused, using ETags. PRs merged in the last 14 days, once an hour. Respect the existing rate-limit budget and kill switch.

**Matching and flags:** in a pure `core/team.ts` with tests, following the `core/queue.ts` pattern.

**Mockup:**

```
Team                                    updated 2m ago   [Platform] [Growth] [All]
-------------------------------------------------------------------------------
NEEDS A DECISION (Platform)
 ! 9 started issues untouched >60d        -> close or re-plan
 ! PR #48xx open 31d, no review           -> assign reviewer
 ! PLAT-2980 Blocked by PLAT-2964 (In Progress)
 ! 3 merged PRs with no ticket this week

PERSON     NOW (grouped)                      IN REVIEW / PRs              WAITING ON THEM
Ben        Image transformation (14 issues)   6 PRs, 2 > 14d, 1 conflict   2 reviews
           TS lint cleanup (9)
Matheus    PLAT-3005 heap leak (3d)           PR #49xx approved            -
JP         Night-shift retro (2)              PR #49xx awaiting review     1 review

PROJECTS   Alpha ▓▓▓░░ 58%  target Jan 15  (milestone M2 overdue 3d)
```

**After the first version:**
- A snapshot diff, for example "since Monday: 11 merged, 2 newly blocked, 1 project slipped".
- Point the vp-eng-briefing skill at `/api/team` instead of fetching again, and add a weekly AI-written summary per team.
