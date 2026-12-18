// The extension documents allowed to drive the validated panel protocol.
//
// The Side Panel is the runtime control plane; the settings page is its own document
// (options.html) and needs the same protocol to read the live projection and to issue
// global settings commands. The action popup reads the same live projection to show
// tools; it is display-only by design. All three are extension pages served under the
// page CSP (`script-src 'self'`), and the comparison below requires exact origin, exact
// pathname and no query string (allowing only a same-document `#fragment` such as the
// settings section anchors), so neither a web page nor a lookalike path or query URL
// can satisfy it. Keep this list as the single definition: the message router and the
// notification port both consult it, so they cannot drift apart.
const PANEL_PAGES = [
  '/sidepanel.html',
  '/options.html',
  '/popup.html',
] as const;
export type PanelPage = (typeof PANEL_PAGES)[number];

function matchesPanelPage(
  url: string | undefined,
  page: PanelPage | '/review.html' | '/market-review.html',
): boolean {
  if (url === undefined) return false;
  try {
    const actual = new URL(url);
    const expected = new URL(chrome.runtime.getURL(page));
    return (
      actual.origin === expected.origin &&
      actual.pathname === expected.pathname &&
      actual.search === ''
    );
  } catch {
    return false;
  }
}

export function isPanelPageUrl(url: string | undefined): boolean {
  if (url === undefined) return false;
  return PANEL_PAGES.some((page) => matchesPanelPage(url, page));
}

export function isExactPanelSender(
  sender: { id?: string; url?: string } | undefined,
  page: PanelPage | '/review.html' | '/market-review.html',
): boolean {
  if (!sender) return false;
  return sender.id === chrome.runtime.id && matchesPanelPage(sender.url, page);
}

export function isPanelSender(
  sender: { id?: string; url?: string } | undefined,
): boolean {
  if (!sender) return false;
  return sender.id === chrome.runtime.id && isPanelPageUrl(sender.url);
}
