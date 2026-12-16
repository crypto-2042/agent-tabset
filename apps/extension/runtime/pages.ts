import {
  PAGE_BYTES,
  PAGE_TTL_MS,
  RuntimeFailure,
  parse,
  CursorSchema,
} from '@agent-tabset/protocol';
import { ReadCursorPayloadSchema } from '@agent-tabset/protocol';
const encoder = new TextEncoder();
function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}
export class ReadPages {
  private readonly key = crypto.subtle.importKey(
    'raw',
    crypto.getRandomValues(new Uint8Array(32)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
  async read<T>(
    scope: string,
    items: T[],
    limit: number,
    cursor?: string,
  ): Promise<{ items: T[]; revision: string; nextCursor?: string }> {
    const revision = hex(
      await crypto.subtle.digest(
        'SHA-256',
        encoder.encode(JSON.stringify(items)),
      ),
    );
    let offset = 0;
    let expiresAt = Date.now() + PAGE_TTL_MS;
    if (cursor !== undefined) {
      try {
        parse(CursorSchema, cursor);
        const [encoded, signature] = cursor.split('.');
        if (!encoded || !signature) throw new Error();
        const verified = await crypto.subtle.verify(
          'HMAC',
          await this.key,
          Uint8Array.from(signature.match(/../g) ?? [], (byte) =>
            Number.parseInt(byte, 16),
          ),
          encoder.encode(encoded),
        );
        if (!verified) throw new Error();
        const raw: unknown = JSON.parse(
          atob(encoded.replaceAll('-', '+').replaceAll('_', '/')),
        );
        const token = parse(ReadCursorPayloadSchema, raw);
        if (
          token.scope !== scope ||
          token.revision !== revision ||
          token.expiresAt <= Date.now() ||
          token.offset >= items.length
        )
          throw new Error();
        offset = token.offset;
        expiresAt = token.expiresAt;
      } catch {
        throw new RuntimeFailure('CURSOR_INVALID');
      }
    }
    const selected: T[] = [];
    let bytes = 2048; // Budget includes the bounded cursor and response envelope.
    for (const item of items.slice(offset, offset + limit)) {
      const size = encoder.encode(JSON.stringify(item)).length + 1;
      if (bytes + size > PAGE_BYTES) {
        if (!selected.length) throw new RuntimeFailure('RESPONSE_TOO_LARGE');
        break;
      }
      bytes += size;
      selected.push(item);
    }
    const next = offset + selected.length;
    if (next === items.length) return { items: selected, revision };
    const encoded = btoa(
      JSON.stringify({ scope, revision, offset: next, expiresAt }),
    )
      .replaceAll('+', '-')
      .replaceAll('/', '_');
    const signature = hex(
      await crypto.subtle.sign('HMAC', await this.key, encoder.encode(encoded)),
    );
    return { items: selected, revision, nextCursor: `${encoded}.${signature}` };
  }
}
