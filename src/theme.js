// Colour themes. electron/themes.json holds six colours per theme, darkest first; styles.css derives
// every other colour from them, so a theme is only those six values.
import THEMES from '../electron/themes.json';

export { THEMES };
export const DEFAULT_THEME = 'slate';
const SAVED = 'k3-theme'; // remembered so the window opens in the right colours

export function applyTheme(id) {
  const theme = THEMES[id] || THEMES[DEFAULT_THEME];
  const root = document.documentElement;
  theme.colors.forEach((c, i) => root.style.setProperty(`--c${i + 1}`, c));
  root.dataset.theme = THEMES[id] ? id : DEFAULT_THEME;
  try {
    localStorage.setItem(SAVED, root.dataset.theme);
  } catch {
    /* storage is off: the default shows until settings load */
  }
}

export function savedTheme() {
  try {
    return localStorage.getItem(SAVED);
  } catch {
    return null;
  }
}
