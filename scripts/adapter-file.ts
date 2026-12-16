import { open } from 'node:fs/promises';
export async function readBounded(
  path: string,
  limit: number,
): Promise<Uint8Array> {
  const file = await open(path, 'r');
  try {
    if (!(await file.stat()).isFile()) throw new Error('Expected a file');
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        length,
        buffer.length - length,
        null,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) throw new Error('Size limit');
    return buffer.subarray(0, length);
  } finally {
    await file.close();
  }
}
