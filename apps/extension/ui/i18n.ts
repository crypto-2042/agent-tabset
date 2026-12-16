import { zh } from './zh-CN.js';

export let language: 'en' | 'zh-CN' = 'en';
export let theme: 'system' | 'dark' | 'light' = 'system';

export function t(message: keyof typeof zh): string {
  return language === 'en' ? message : zh[message];
}

export function watchAppearance(render: () => void) {
  const system = matchMedia('(prefers-color-scheme: dark)');
  const title = document.title;
  function applyTheme() {
    document.documentElement.dataset.theme =
      theme === 'system' ? (system.matches ? 'dark' : 'light') : theme;
  }
  function refresh() {
    language = localStorage.getItem('language') === 'zh-CN' ? 'zh-CN' : 'en';
    const saved = localStorage.getItem('theme');
    theme = saved === 'dark' || saved === 'light' ? saved : 'system';
    document.documentElement.lang = language;
    document.title =
      title === 'AgentTabset Settings' ||
      title === 'Review adapter · AgentTabset'
        ? t(title)
        : title;
    applyTheme();
    render();
  }
  system.addEventListener('change', applyTheme);
  window.addEventListener('storage', refresh);
  window.addEventListener('appearancechange', refresh);
  refresh();
}

export function countLabel(
  count: number,
  noun:
    | 'tool'
    | 'call'
    | 'site grant'
    | 'open page'
    | 'match'
    | 'verified runtime issue',
) {
  const suffix =
    language === 'en' && count !== 1 ? (noun === 'match' ? 'es' : 's') : '';
  return `${count} ${t(noun)}${suffix}`;
}
