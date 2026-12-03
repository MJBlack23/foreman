import type { Hono } from "hono";
import { originAllowed } from "./cluster.ts";
import type { Db } from "./db.ts";

/** PRs hidden from the PR page's tabs, by number, in the `hidden_prs` table. */
export class HiddenPrsStore {
  constructor(private db: Db) {}

  list(): number[] {
    return (this.db.prepare("SELECT number FROM hidden_prs ORDER BY number").all() as { number: number }[]).map((r) => r.number);
  }

  /** Returns false for something that can't be a PR number. */
  set(number: number, hidden: boolean): boolean {
    if (!Number.isSafeInteger(number) || number <= 0) return false;
    if (hidden) this.db.prepare("INSERT OR IGNORE INTO hidden_prs (number, hidden_at) VALUES (?, ?)").run(number, new Date().toISOString());
    else this.db.prepare("DELETE FROM hidden_prs WHERE number = ?").run(number);
    return true;
  }
}

/**
 * POST /api/prs/hidden { number, hidden } hides or unhides a PR, from the
 * dashboard page only. `changed` runs after a change (the poller republishes,
 * so the new list reaches every page in the snapshot).
 */
export function hiddenPrRoutes(app: Hono, store: HiddenPrsStore, origins: string[], changed: () => void) {
  app.get("/api/prs/hidden", (c) => c.json({ hidden: store.list() }));

  app.post("/api/prs/hidden", async (c) => {
    if (!originAllowed(c.req.header("origin"), c.req.header("content-type"), origins)) {
      return c.json({ error: "Forbidden: PR changes must come from the dashboard page." }, 403);
    }
    const body = await c.req.json<{ number?: unknown; hidden?: unknown }>().catch(() => ({}) as { number?: unknown; hidden?: unknown });
    if (typeof body.number !== "number" || typeof body.hidden !== "boolean") return c.json({ error: "Send { number, hidden }." }, 400);
    if (!store.set(body.number, body.hidden)) return c.json({ error: "bad PR number" }, 400);
    changed();
    return c.json({ hidden: store.list() });
  });
}
