// Loaded in <head> on every page so the theme is set before the page paints.
// "system" follows the OS setting; the choice is kept per browser.
(() => {
  const THEMES = ['system', 'light', 'dark'];
  const root = document.documentElement;
  const media = matchMedia('(prefers-color-scheme: light)');
  let theme = 'system';
  try {
    theme = localStorage.getItem('theme') || 'system';
  } catch { /* storage blocked: keep the system theme */ }
  if (!THEMES.includes(theme)) theme = 'system';

  const apply = () => {
    root.dataset.theme = theme === 'system' ? (media.matches ? 'light' : 'dark') : theme;
    const button = document.getElementById('theme');
    if (button) {
      button.textContent = `Theme: ${theme}`;
      button.title = 'Switch between the system, light and dark themes';
    }
  };
  apply();
  media.addEventListener('change', apply);
  // Keep other open tabs in step.
  addEventListener('storage', (e) => {
    if (e.key !== 'theme') return;
    theme = THEMES.includes(e.newValue) ? e.newValue : 'system';
    apply();
  });

  document.addEventListener('DOMContentLoaded', () => {
    apply();
    document.getElementById('theme')?.addEventListener('click', () => {
      theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
      try {
        localStorage.setItem('theme', theme);
      } catch { /* storage blocked: the choice lasts until reload */ }
      apply();
    });
  });
})();
