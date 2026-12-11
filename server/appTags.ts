import type { AppTag } from "../core/types.ts";
import type { Db } from "./db.ts";

const NAME_RE = /^[a-z0-9][a-z0-9.-]{0,252}$/;
/** Lower case, digits, spaces and dashes: "event system", "node-18". */
const TAG_RE = /^[a-z0-9][a-z0-9 -]{0,30}[a-z0-9]$|^[a-z0-9]$/;

/**
 * Our own tags on Argo apps, in SQLite: the tag list in `tags` (with its display
 * order) and each app's tags in `app_tags`. One set per app name, shared by both
 * environments like the hidden list.
 */
export class AppTagsStore {
  constructor(private db: Db) {}

  /** Every tag, in display order. */
  names(): AppTag[] {
    return (this.db.prepare("SELECT name FROM tags ORDER BY position, name").all() as { name: string }[]).map((r) => r.name);
  }

  /** Adds a tag at the end of the list. Returns false for a malformed name; adding one that exists is a no-op. */
  addName(name: string): boolean {
    const n = name.trim().toLowerCase().replace(/\s+/g, " ");
    if (!TAG_RE.test(n)) return false;
    this.db
      .prepare("INSERT OR IGNORE INTO tags (name, position, created_at) VALUES (?, (SELECT COALESCE(MAX(position), 0) + 1 FROM tags), ?)")
      .run(n, new Date().toISOString());
    return true;
  }

  /** Every tagged app, its tags in display order. */
  all(): Record<string, AppTag[]> {
    const rows = this.db
      .prepare("SELECT a.app, a.tag FROM app_tags a JOIN tags t ON t.name = a.tag ORDER BY a.app, t.position, t.name")
      .all() as { app: string; tag: string }[];
    const out: Record<string, AppTag[]> = {};
    for (const r of rows) (out[r.app] ??= []).push(r.tag);
    return out;
  }

  /** Replaces an app's tags. Returns false for a bad app name or a tag not in the list. */
  set(app: string, tags: unknown[]): boolean {
    const known = new Set(this.names());
    if (!NAME_RE.test(app) || !tags.every((t) => typeof t === "string" && known.has(t))) return false;
    const at = new Date().toISOString();
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM app_tags WHERE app = ?").run(app);
      const add = this.db.prepare("INSERT OR IGNORE INTO app_tags (app, tag, tagged_at) VALUES (?, ?, ?)");
      for (const t of tags as string[]) add.run(app, t, at);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }
}
