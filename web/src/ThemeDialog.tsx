import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AUTO_DARK, AUTO_LIGHT, saveTheme, storedTheme, type Theme, THEMES, type ThemeChoice } from "./theme.ts";

const nameOf = (id: string) => THEMES.find((t) => t.id === id)?.name ?? id;

/** Settings: pick the theme. A pick applies at once; Escape, Done or a click outside closes it. */
export function ThemeDialog({ onClose }: { onClose: () => void }) {
  const [choice, setChoice] = useState<ThemeChoice>(storedTheme);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    ref.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const pick = (c: ThemeChoice) => {
    setChoice(c);
    saveTheme(c);
  };

  const group = (mode: Theme["mode"], title: string) => (
    <div>
      <div className="theme-group-title">{title}</div>
      <div className="theme-grid" role="radiogroup" aria-label={`${title} themes`}>
        {THEMES.filter((t) => t.mode === mode).map((t) => (
          <button key={t.id} className="theme-option" role="radio" aria-checked={choice === t.id} onClick={() => pick(t.id)} title={t.blurb}>
            <ThemePreview id={t.id} />
            <span className="theme-option-name">
              {t.name}
              {choice === t.id && <span className="check">✓</span>}
            </span>
          </button>
        ))}
      </div>
    </div>
  );

  // On <body>, so the nav's own stacking (sticky, z-index on narrow screens) can't trap it under the top bar.
  return createPortal(
    <div className="dialog-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="theme-dialog" role="dialog" aria-modal="true" aria-labelledby="theme-dialog-title" ref={ref}>
        <div className="theme-dialog-head">
          <h2 id="theme-dialog-title">Settings</h2>
          <button className="button" onClick={onClose}>
            Done
          </button>
        </div>
        <div className="theme-dialog-body">
          <button className="theme-auto" role="radio" aria-checked={choice === "auto"} onClick={() => pick("auto")}>
            <span>
              <strong>Match the system</strong>
              <span className="muted small">
                {" "}
                · {nameOf(AUTO_DARK)} when your Mac is dark, {nameOf(AUTO_LIGHT)} when it's light
              </span>
            </span>
            {choice === "auto" && <span className="check">✓</span>}
          </button>
          {group("dark", "Dark")}
          {group("light", "Light")}
          <p className="muted small" style={{ margin: 0 }}>
            Kept in this browser.
          </p>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** A tiny screen in the theme's own colours: it sets data-theme on itself, so themes.css styles it. */
function ThemePreview({ id }: { id: string }) {
  return (
    <span className="theme-preview" data-theme={id} aria-hidden>
      <span className="theme-preview-nav">
        <i />
        <i className="on" />
        <i />
        <i />
      </span>
      <span className="theme-preview-main">
        <span className="theme-preview-title">Status</span>
        <span className="theme-preview-cards">
          <span className="theme-preview-card">
            <b />
            <span>
              <i style={{ background: "var(--green)" }} />
              <i style={{ background: "var(--accent)" }} />
            </span>
          </span>
          <span className="theme-preview-card">
            <b />
            <span>
              <i style={{ background: "var(--red)" }} />
              <i style={{ background: "var(--blue)" }} />
            </span>
          </span>
        </span>
      </span>
    </span>
  );
}
