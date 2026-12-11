// The look: which theme is on, kept in this browser. themes.css holds the themes themselves.

export type ThemeId = "graphite" | "terminal" | "synthwave" | "mission" | "paper" | "nordic" | "sorbet";
export type ThemeChoice = ThemeId | "auto";

export interface Theme {
  id: ThemeId;
  name: string;
  mode: "dark" | "light";
  blurb: string;
}

export const THEMES: Theme[] = [
  { id: "graphite", name: "Graphite", mode: "dark", blurb: "Dark and calm, one violet accent" },
  { id: "terminal", name: "Terminal", mode: "dark", blurb: "Monospace, phosphor green on black" },
  { id: "synthwave", name: "Synthwave", mode: "dark", blurb: "Deep purple, neon magenta and cyan" },
  { id: "mission", name: "Mission Control", mode: "dark", blurb: "Navy instrument panel, signal orange" },
  { id: "paper", name: "Paper", mode: "light", blurb: "Cream, serif type, brick-red accent" },
  { id: "nordic", name: "Nordic", mode: "light", blurb: "Cool, airy, a calm blue" },
  { id: "sorbet", name: "Sorbet", mode: "light", blurb: "Pastel, round, lavender and violet" },
];

/** "auto" follows the system: these two. */
export const AUTO_DARK: ThemeId = "graphite";
export const AUTO_LIGHT: ThemeId = "nordic";

/** Same key as the inline script in index.html, which sets the theme before first paint. */
export const THEME_KEY = "foreman.theme";

const isChoice = (v: unknown): v is ThemeChoice => v === "auto" || THEMES.some((t) => t.id === v);

export function storedTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return isChoice(v) ? v : "auto";
  } catch {
    return "auto";
  }
}

const darkQuery = () => window.matchMedia("(prefers-color-scheme: dark)");

export const resolveTheme = (choice: ThemeChoice, systemDark: boolean): ThemeId =>
  choice === "auto" ? (systemDark ? AUTO_DARK : AUTO_LIGHT) : choice;

export function applyTheme(choice: ThemeChoice) {
  document.documentElement.dataset.theme = resolveTheme(choice, darkQuery().matches);
}

export function saveTheme(choice: ThemeChoice) {
  try {
    localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Blocked storage: the theme still applies until reload.
  }
  applyTheme(choice);
}

/** Keep "auto" in step with the system's light/dark switch. */
export function watchSystemTheme() {
  darkQuery().addEventListener("change", () => {
    if (storedTheme() === "auto") applyTheme("auto");
  });
}
