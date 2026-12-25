export type ThemeChoice = "system" | "light" | "dark";
export const THEME_KEY = "bustlebox.theme";

const media = window.matchMedia("(prefers-color-scheme: dark)");

export function getTheme(): ThemeChoice {
  const stored = localStorage.getItem(THEME_KEY);
  return stored === "light" || stored === "dark" ? stored : "system";
}

function apply(): void {
  const choice = getTheme();
  const dark = choice === "dark" || (choice === "system" && media.matches);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
  // Phone: status bar and home indicator take the app's background (Android uses theme-color).
  // The Android navigation bar of an installed app ignores this tag: recent Chrome takes it from
  // the manifest's theme_color, fixed at install. The manifest has none on purpose, so the bar
  // follows the system's light/dark setting.
  // Same as --background (oklch 1 / oklch 0.145) in hex: theme-color needs a plain colour.
  const background = dark ? "#0a0a0a" : "#ffffff";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", background);
  document.documentElement.style.backgroundColor = background;
}

export function setTheme(choice: ThemeChoice): void {
  if (choice === "system") localStorage.removeItem(THEME_KEY);
  else localStorage.setItem(THEME_KEY, choice);
  apply();
}

export function initTheme(): void {
  apply();
  media.addEventListener("change", apply);
}
