export function reviewBounds(parent: {
  left?: number | undefined;
  top?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
}) {
  const width = Math.min(540, parent.width ?? 540);
  const height = Math.min(590, parent.height ?? 590);
  return {
    width,
    height,
    ...(parent.left !== undefined && parent.width !== undefined
      ? { left: parent.left + Math.round((parent.width - width) / 2) }
      : {}),
    ...(parent.top !== undefined && parent.height !== undefined
      ? { top: parent.top + Math.round((parent.height - height) / 2) }
      : {}),
  };
}

// The fragment only prompts an existing document to refresh. It grants no authority.
export async function openAdapterReview(
  parentId?: number,
): Promise<number | undefined> {
  const explicit = parentId === undefined;
  const base = chrome.runtime.getURL('/review.html');
  const url = base + '#' + crypto.randomUUID();
  try {
    const parent = await (
      parentId === undefined
        ? chrome.windows.getLastFocused({ windowTypes: ['normal'] })
        : chrome.windows.get(parentId)
    ).catch(() => undefined);
    const bounds = reviewBounds(parent ?? {});
    const tab = (await chrome.tabs.query({})).find(
      (item) => item.url === base || item.url?.startsWith(base + '#'),
    );
    if (tab?.id !== undefined) {
      await chrome.tabs.update(tab.id, { url, active: explicit });
      const existing = await chrome.windows.get(tab.windowId);
      if (explicit)
        await chrome.windows.update(tab.windowId, {
          focused: true,
          ...(existing.type === 'popup' ? bounds : {}),
        });
      return tab.id;
    }
    const created = await chrome.windows.create({
      type: 'popup',
      url,
      ...bounds,
      focused: explicit,
    });
    return created?.tabs?.[0]?.id;
  } catch {
    return (
      await chrome.tabs.create({ url, active: explicit }).catch(() => undefined)
    )?.id;
  }
}
