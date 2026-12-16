import {
  PanelReadRequestSchema,
  PanelReadResponseSchema,
  parse,
  RuntimeFailure,
} from '@agent-tabset/protocol';
import type { PanelSection } from '@agent-tabset/protocol';

async function requestPage(section: PanelSection, cursor?: string) {
  const raw: unknown = await chrome.runtime.sendMessage(
    parse(PanelReadRequestSchema, {
      method: 'panel.read',
      section,
      ...(cursor ? { cursor } : {}),
    }),
  );
  const response = parse(PanelReadResponseSchema, raw);
  if (!response.ok) throw new RuntimeFailure(response.error.code);
  return response.page;
}

type Page = Awaited<ReturnType<typeof requestPage>>;
export function readPage<S extends PanelSection>(
  section: S,
  cursor?: string,
): Promise<Extract<Page, { section: S }>>;
export async function readPage(section: PanelSection, cursor?: string) {
  const page = await requestPage(section, cursor);
  if (page.section !== section) throw new RuntimeFailure('INVALID_ARGUMENT');
  return page;
}

export async function readLive() {
  return (await readPage('live')).data;
}
export async function readAdapters() {
  return (await readPage('adapters')).data;
}
