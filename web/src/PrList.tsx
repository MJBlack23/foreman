import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { formatAgo, HUMAN_VERIFIED_LABEL, NIGHT_SHIFT_APPROVED_LABEL, NIGHT_SHIFT_REVIEW_LABEL, type NeedsMeReason, needsMe, needsReReview } from "../../core/pr.ts";
import { STATUS_LABEL } from "../../core/status.ts";
import { matchesQuery } from "../../core/tickets.ts";
import { AUTHOR_KEYS, type PrView, type Ticket } from "../../core/types.ts";
import { isBlockedState, type TicketState } from "../../core/queue.ts";
import { Toasts, useToasts } from "./ClusterActions.tsx";
import { PrDetails, prTone } from "./PrDetails.tsx";
import { ChecksBadge, Ext, hhmm, PrLabels, ReviewBadge, ReviewDetail } from "./ui.tsx";

type PrTab = "open" | "done" | "hidden";
const TAB_KEY = "merge-watch:pr-tab";

type ViewTransitionDoc = Document & {
  startViewTransition?: (update: () => void) => { finished: Promise<void> };
};

/**
 * Apply a layout change with an eased morph between the old and new layout
 * (View Transitions API). Falls back to an instant change when the browser
 * lacks it or the user prefers reduced motion.
 */
function animateLayout(update: () => void): Promise<void> {
  const doc = document as ViewTransitionDoc;
  if (!doc.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) {
    update();
    return Promise.resolve();
  }
  return doc.startViewTransition(() => flushSync(update)).finished.catch(() => {});
}

const NO_STATES: Record<string, TicketState> = {};
const NO_HIDDEN: number[] = [];

/** Hide or unhide a PR on the server; the new list comes back in the next snapshot. */
async function setPrHidden(number: number, hidden: boolean) {
  const res = await fetch("/api/prs/hidden", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ number, hidden }),
  });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText);
}

/** Remove and re-add night-shift-review, so night-shift's review task runs again. */
async function requestReReview(number: number): Promise<"started" | "not-labelled" | "approved"> {
  const res = await fetch(`/api/prs/${number}/re-review`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const body = (await res.json().catch(() => ({}))) as { result?: "started" | "not-labelled" | "approved"; error?: string };
  if (!res.ok || !body.result) throw new Error(body.error ?? res.statusText);
  return body.result;
}

export function PrTabs({
  prs,
  typicalMs,
  now,
  ticketStates = NO_STATES,
  hidden = NO_HIDDEN,
}: {
  prs: PrView[];
  /** PR numbers hidden from Open and Merged & closed (saved on the server). */
  hidden?: number[];
  typicalMs: number | null;
  now: number;
  /** Linear state of open PRs' tickets, from the queue poll. */
  ticketStates?: Record<string, TicketState>;
}) {
  const [tab, setTab] = useState<PrTab>(() => {
    try {
      const saved = localStorage.getItem(TAB_KEY);
      return saved === "done" || saved === "hidden" ? saved : "open";
    } catch {
      return "open";
    }
  });
  const [expanded, setExpanded] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  // Hides and unhides clicked but not yet back from the server, so the card moves at once.
  const [pending, setPending] = useState<Record<number, boolean>>({});
  useEffect(() => setPending({}), [hidden.join(",")]);
  const hiddenSet = useMemo(() => {
    const set = new Set(hidden);
    for (const [n, h] of Object.entries(pending)) h ? set.add(Number(n)) : set.delete(Number(n));
    return set;
  }, [hidden, pending]);
  const searchRef = useRef<HTMLInputElement>(null);
  const toasts = useToasts();
  // PRs with a re-review on its way to GitHub, so the button can't be clicked twice.
  const [reReviewing, setReReviewing] = useState<Set<number>>(() => new Set());

  const reReview = async (n: number) => {
    setReReviewing((s) => new Set(s).add(n));
    try {
      const result = await requestReReview(n);
      if (result === "started") toasts.push(`Re-labelled #${n} with ${NIGHT_SHIFT_REVIEW_LABEL}: night-shift's review task should start shortly.`);
      else if (result === "approved") toasts.push(`#${n} is already night-shift-approved.`);
      else toasts.push(`#${n} no longer has ${NIGHT_SHIFT_REVIEW_LABEL}: the review has probably started.`);
    } catch (e) {
      toasts.push(`Couldn’t re-review #${n}: ${(e as Error).message}`, "bad");
    } finally {
      setReReviewing((s) => {
        const next = new Set(s);
        next.delete(n);
        return next;
      });
    }
  };

  // "/" jumps to the search box, like GitHub.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
      if (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const choose = (t: PrTab) => {
    setTab(t);
    setExpanded(null);
    try {
      localStorage.setItem(TAB_KEY, t);
    } catch {
      /* per-viewer convenience only */
    }
  };

  const toggle = (n: number) => {
    const next = expanded === n ? null : n;
    void animateLayout(() => setExpanded(next)).then(() => {
      if (next != null) document.getElementById(`pr-${next}`)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  };

  // Escape closes the open card.
  useEffect(() => {
    if (expanded == null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") void animateLayout(() => setExpanded(null));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  const setHidden = async (n: number, hide: boolean) => {
    if (expanded === n) setExpanded(null);
    setPending((p) => ({ ...p, [n]: hide }));
    try {
      await setPrHidden(n, hide);
    } catch (e) {
      setPending(({ [n]: _, ...rest }) => rest);
      alert(`Couldn't ${hide ? "hide" : "unhide"} #${n}: ${(e as Error).message}`);
    }
  };

  const matching = prs.filter((p) => matchesQuery(p, query));
  const hiddenPrs = matching.filter((p) => hiddenSet.has(p.number));
  const visible = matching.filter((p) => !hiddenSet.has(p.number));
  // Top lane: open PRs waiting on me. Bottom lane: everything else, in the tabs.
  const reasons = new Map(visible.map((p) => [p.number, needsMe(p, now)] as const));
  const needsYou = visible.filter((p) => reasons.get(p.number)!.length > 0);
  // Teammates' PRs are fetched only for the top lane.
  const own = (p: PrView) => AUTHOR_KEYS.includes(p.author);
  const open = visible.filter((p) => p.state === "open" && own(p) && !reasons.get(p.number)!.length);
  const done = visible.filter((p) => p.state === "closed" && own(p));
  const anyHidden = prs.some((p) => hiddenSet.has(p.number));
  // The Hidden tab only shows while something is hidden; with nothing left in it, fall back to Open.
  const current: PrTab = tab === "hidden" && !anyHidden ? "open" : tab;
  const shown = current === "open" ? open : current === "done" ? done : hiddenPrs;
  const other = current === "open" ? done : open;
  const searching = query.trim().length > 0;
  const card = (pr: PrView, inHidden: boolean, why: NeedsMeReason[] = []) => (
    <PrCard
      key={pr.number}
      pr={pr}
      expanded={pr.number === expanded}
      onToggle={() => toggle(pr.number)}
      typicalMs={typicalMs}
      now={now}
      ticketStates={ticketStates}
      hidden={inHidden}
      onHide={(hide) => void setHidden(pr.number, hide)}
      reReviewing={reReviewing.has(pr.number)}
      onReReview={() => void reReview(pr.number)}
      reasons={why}
    />
  );

  return (
    <section>
      <Toasts items={toasts.items} onDismiss={toasts.dismiss} />
      <div className="search">
        <SearchIcon />
        <input
          ref={searchRef}
          type="search"
          placeholder="Search by title, PR number or Linear ticket"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setExpanded(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setQuery("");
              e.currentTarget.blur();
            }
          }}
          aria-label="Search PRs"
        />
        {searching ? (
          <span className="search-meta">
            {matching.length} of {prs.length}
          </span>
        ) : (
          <kbd className="search-meta">/</kbd>
        )}
      </div>
      <section className="pr-lane needs-you" aria-label="Needs you">
        <h2 className="pr-lane-head">
          Needs you <span className="count">{needsYou.length}</span>
          <span className="muted small pr-lane-hint">
            risk:4–5 without {HUMAN_VERIFIED_LABEL}, or claude[bot] / Kristi PRs over 10 min old without {NIGHT_SHIFT_APPROVED_LABEL}
          </span>
        </h2>
        {needsYou.length === 0 ? (
          <p className="muted small pr-lane-empty">{searching ? `Nothing waiting on you matches “${query.trim()}”.` : "Nothing is waiting on you."}</p>
        ) : (
          <ul className="pr-list">{needsYou.map((pr) => card(pr, false, reasons.get(pr.number)))}</ul>
        )}
      </section>
      <h2 className="pr-lane-head">Everything else</h2>
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={current === "open"} className={current === "open" ? "active" : ""} onClick={() => choose("open")}>
          Open <span className="count">{open.length}</span>
        </button>
        <button role="tab" aria-selected={current === "done"} className={current === "done" ? "active" : ""} onClick={() => choose("done")}>
          Merged &amp; closed · 24h <span className="count">{done.length}</span>
        </button>
        {anyHidden && (
          <button
            role="tab"
            aria-selected={current === "hidden"}
            className={`tab-secondary ${current === "hidden" ? "active" : ""}`}
            onClick={() => choose("hidden")}
          >
            Hidden <span className="count">{hiddenPrs.length}</span>
          </button>
        )}
      </div>
      {shown.length === 0 ? (
        <p className="muted">
          {searching ? (
            <>
              No {current === "open" ? "open" : current === "done" ? "merged or closed" : "hidden"} PRs match “{query.trim()}”.
              {other.length > 0 && (
                <>
                  {" "}
                  <button className="link-button" onClick={() => choose(current === "open" ? "done" : "open")}>
                    {other.length} in {current === "open" ? "Merged & closed" : "Open"}
                  </button>
                </>
              )}
            </>
          ) : current === "hidden" ? (
            "No hidden PRs."
          ) : current === "open" ? (
            "No open PRs."
          ) : (
            "Nothing merged or closed in the last 24 hours."
          )}
        </p>
      ) : (
        <ul className="pr-list">
          {shown.map((pr) => card(pr, current === "hidden"))}
        </ul>
      )}
    </section>
  );
}

function PrCard({
  pr,
  expanded,
  onToggle,
  typicalMs,
  now,
  ticketStates,
  hidden,
  onHide,
  reReviewing,
  onReReview,
  reasons,
}: {
  pr: PrView;
  expanded: boolean;
  onToggle: () => void;
  typicalMs: number | null;
  now: number;
  ticketStates: Record<string, TicketState>;
  /** Shown in the Hidden tab: offers Unhide instead of the hide button. */
  hidden: boolean;
  onHide: (hide: boolean) => void;
  /** A re-review request is in flight. */
  reReviewing: boolean;
  onReReview: () => void;
  /** Why it's in "Needs you"; empty elsewhere. */
  reasons: NeedsMeReason[];
}) {
  return (
    <li
      id={`pr-${pr.number}`}
      className={`pr-row ${expanded ? `expanded tone-${prTone(pr)}` : ""} ${hidden ? "is-hidden" : ""}`}
      style={{ viewTransitionName: `pr-${pr.number}` }}
      // A collapsed card opens on click anywhere; an open one closes from its header,
      // so selecting text or clicking inside the details doesn't fold it away.
      onClick={expanded ? undefined : onToggle}
      onKeyDown={(e) => {
        if (!expanded && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onToggle();
        }
      }}
      tabIndex={expanded ? -1 : 0}
      aria-expanded={expanded}
    >
      <div className="pr-head" onClick={expanded ? onToggle : undefined}>
        <span className={`pill ${pr.status}`}>{STATUS_LABEL[pr.status]}</span>
        {pr.isDraft && pr.state === "open" && <span className="pill draft">Draft</span>}
        {pr.author === "claude" && <span className="pill bot">claude[bot]</span>}
        {pr.author === "kristi" && <span className="pill info">Kristi</span>}
        <TicketChips tickets={pr.tickets} states={ticketStates} />
        <span className="pr-num muted">#{pr.number}</span>
        {hidden ? (
          <button
            className="link-button"
            onClick={(e) => {
              e.stopPropagation();
              onHide(false);
            }}
          >
            Unhide
          </button>
        ) : (
          <button
            className="icon-button pr-hide"
            title="Hide this PR"
            aria-label={`Hide PR #${pr.number}`}
            onClick={(e) => {
              e.stopPropagation();
              onHide(true);
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <EyeOffIcon />
          </button>
        )}
        {expanded && (
          <button
            className="close"
            aria-label="Collapse"
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
          >
            ×
          </button>
        )}
      </div>

      <Ext className="pr-title" href={pr.htmlUrl}>
        {pr.title}
      </Ext>

      {reasons.length > 0 && (
        <div className="pr-needs">
          {reasons.includes("risk") && (
            <span className="pill bad" title={`High risk and no ${HUMAN_VERIFIED_LABEL} label`}>
              risk:{pr.risk} · not human-verified
            </span>
          )}
          {reasons.includes("unapproved") && (
            <span className="pill warn" title={`Opened ${formatAgo(pr.createdAt, now)} and still no ${NIGHT_SHIFT_APPROVED_LABEL} label`}>
              No night-shift approval
            </span>
          )}
        </div>
      )}

      <div className="pr-review">
        <ReviewBadge review={pr.review} />
        {pr.state === "open" && <ChecksBadge checks={pr.checks} />}
        {needsReReview(pr, now) && (
          <button
            className="button re-review"
            disabled={reReviewing}
            title={`Has ${NIGHT_SHIFT_REVIEW_LABEL} but no review started in ${formatAgo(pr.updatedAt, now).replace(" ago", "")}. Removes and re-adds the label so night-shift reviews it again.`}
            onClick={(e) => {
              e.stopPropagation();
              onReReview();
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            {reReviewing ? "Re-reviewing…" : "Re-review"}
          </button>
        )}
      </div>
      <ReviewDetail review={pr.review} />

      <PrLabels pr={pr} />

      {expanded && <PrDetails pr={pr} typicalMs={typicalMs} now={now} />}

      <div className="pr-foot">
        <span className="pr-facts muted">
          <span>
            +{pr.additions.toLocaleString()} −{pr.deletions.toLocaleString()} · {plural(pr.changedFiles, "file")}
          </span>
          {pr.comments > 0 && <span>{plural(pr.comments, "comment")}</span>}
          <span>
            {pr.mergedAt
              ? `merged ${hhmm(pr.mergedAt)}`
              : pr.closedAt
                ? `closed ${hhmm(pr.closedAt)}`
                : `opened ${formatAgo(pr.createdAt, now)} · updated ${formatAgo(pr.updatedAt, now)}`}
          </span>
          {!expanded && pr.link && <Ext href={pr.link.url}>{pr.link.label}</Ext>}
        </span>
      </div>
    </li>
  );
}

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

/**
 * The Linear ticket(s) as links, or a red "No ticket" when nothing is attached.
 * Each shows its Linear status once the queue poll knows it; Blocked is red.
 */
function TicketChips({ tickets, states }: { tickets: Ticket[]; states: Record<string, TicketState> }) {
  if (tickets.length === 0) {
    return (
      <span className="ticket none" title="No Linear ticket attached to this PR">
        No ticket
      </span>
    );
  }
  return (
    <>
      {tickets.map((t) => (
        <TicketChip key={t.id} ticket={t} state={states[t.id]} />
      ))}
    </>
  );
}

function TicketChip({ ticket, state }: { ticket: Ticket; state: TicketState | undefined }) {
  const blocked = !!state && isBlockedState(state);
  const tip = [ticket.title, state && `Linear: ${state.name}`, blocked && "Blocked: it's waiting on you"].filter(Boolean).join("\n");
  return (
    <Ext className={`ticket${blocked ? " blocked" : ""}`} href={ticket.url}>
      <LinearIcon />
      <span title={tip || undefined}>{ticket.id}</span>
      {state && (
        <span className="ticket-state" title={tip}>
          <span className="ticket-dot" style={{ background: state.color }} aria-hidden />
          {state.name}
        </span>
      )}
    </Ext>
  );
}

function LinearIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 100 100" aria-hidden fill="currentColor">
      <path d="M1.2 61.5c-.2-.9.9-1.5 1.6-.8l36.5 36.5c.7.7.1 1.8-.8 1.6C20 94.9 5.1 80 1.2 61.5ZM0 46.9c0 .4.1.7.4 1l51.7 51.7c.3.3.6.4 1 .4 2.3-.1 4.6-.4 6.8-.8.8-.2 1.1-1.1.5-1.7L2.5 39.6c-.6-.6-1.5-.3-1.7.5-.4 2.2-.7 4.5-.8 6.8Zm4.2-17.1c-.2.4-.1.9.2 1.2l64.6 64.6c.3.3.8.4 1.2.2 1.8-.8 3.5-1.7 5.1-2.7.6-.4.7-1.2.2-1.7L8.6 24.5c-.5-.5-1.3-.4-1.7.2-1 1.6-1.9 3.3-2.7 5.1Zm8.5-11.6c-.4-.4-.4-1 0-1.4C21.8 6.5 35.2 0 50 0c27.6 0 50 22.4 50 50 0 14.8-6.4 28.2-16.7 37.3-.4.4-1 .4-1.4 0L12.7 18.2Z" />
    </svg>
  );
}

function EyeOffIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
      <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" />
      <path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" />
      <line x1="2" x2="22" y1="2" y2="22" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}
