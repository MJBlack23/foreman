import { useEffect, useRef, useState } from "react";
import type { AppTag } from "../../core/types.ts";

/** Save an app's whole tag set. */
export async function saveTags(app: string, tags: AppTag[]): Promise<void> {
  const res = await fetch("/api/cluster/tags", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app, tags }),
  });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText);
}

/** An app's tags as small chips. Nothing when it has none. */
export function TagChips({ tags }: { tags: AppTag[] }) {
  if (!tags.length) return null;
  return (
    <span className="tag-chips">
      {tags.map((t) => (
        <span key={t} className={`tag-chip tag-${t.replace(/\s+/g, "-")}`}>
          {t}
        </span>
      ))}
    </span>
  );
}

/**
 * A tag button that opens a checklist of every tag. Each click saves at once.
 * `label` shows text beside the icon (for the app's own page).
 */
export function TagEditor({
  app,
  tags,
  names,
  onChange,
  label = false,
}: {
  app: string;
  tags: AppTag[];
  /** Every tag, in display order. */
  names: AppTag[];
  onChange: (next: AppTag[]) => void;
  label?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const toggle = (t: AppTag) => {
    const next = tags.includes(t) ? tags.filter((x) => x !== t) : names.filter((x) => x === t || tags.includes(x));
    onChange(next);
  };

  return (
    <span className={`tag-editor ${open ? "open" : ""}`} ref={ref}>
      <button
        type="button"
        className={label ? "tag-editor-button labeled" : "icon-button tag-editor-button"}
        onClick={(e) => {
          e.preventDefault();
          setOpen(!open);
        }}
        aria-expanded={open}
        aria-haspopup="true"
        title={`Tags for ${app}`}
        aria-label={`Edit tags for ${app}`}
      >
        <TagIcon />
        {label && <span>{tags.length ? "Edit tags" : "Add tags"}</span>}
      </button>
      {open && (
        <div className="tag-menu" role="menu" aria-label={`Tags for ${app}`}>
          <div className="options-title">Tags</div>
          {names.map((t) => (
            <label key={t} className="options-item">
              <input type="checkbox" role="menuitemcheckbox" checked={tags.includes(t)} onChange={() => toggle(t)} />
              <span className={`tag-chip tag-${t.replace(/\s+/g, "-")}`}>{t}</span>
            </label>
          ))}
        </div>
      )}
    </span>
  );
}

function TagIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z" />
      <path d="M7.5 7.5h.01" />
    </svg>
  );
}

/** Every tag as a toggle: the app's own are filled in, the rest faint. Each click saves at once. */
export function TagToggles({ tags, names, onChange }: { tags: AppTag[]; names: AppTag[]; onChange: (next: AppTag[]) => void }) {
  return (
    <span className="tag-toggles" role="group" aria-label="Tags">
      {names.map((t) => {
        const on = tags.includes(t);
        return (
          <button
            key={t}
            type="button"
            className={`tag-chip tag-toggle tag-${t.replace(/\s+/g, "-")} ${on ? "on" : "off"}`}
            aria-pressed={on}
            title={on ? `Remove ${t}` : `Add ${t}`}
            onClick={() => onChange(on ? tags.filter((x) => x !== t) : names.filter((x) => x === t || tags.includes(x)))}
          >
            {t}
          </button>
        );
      })}
    </span>
  );
}
