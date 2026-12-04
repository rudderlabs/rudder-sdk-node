/**
 * Bounded response-body reads. The status line and headers decide the delivery outcome;
 * the body only supplies the server's reason. A read keeps at most `maxBytes`, drains the
 * rest in chunks, and stops at the deadline, so a slow or endless body cannot hold a send
 * past its budget or change its classification.
 */

type NodeReadable = {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
  destroy(error?: Error): unknown;
  resume?: () => unknown;
  readableEnded?: boolean;
  destroyed?: boolean;
};

type WebReader = {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(reason?: unknown): Promise<void>;
};

type WebStream = { getReader(): WebReader };

function isNodeReadable(value: unknown): value is NodeReadable {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as NodeReadable).on === 'function' &&
    typeof (value as NodeReadable).destroy === 'function'
  );
}

function isWebStream(value: unknown): value is WebStream {
  return (
    !!value && typeof value === 'object' && typeof (value as WebStream).getReader === 'function'
  );
}

const ignoreError = (): void => {};

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length);
  return Buffer.from(String(chunk));
}

class BodyCollector {
  private readonly chunks: Buffer[] = [];

  private bytes = 0;

  constructor(private readonly maxBytes: number) {}

  add(chunk: unknown): void {
    if (this.bytes >= this.maxBytes) return;
    const buffer = toBuffer(chunk);
    // Copy the kept prefix, so a large chunk's memory is not held.
    const kept = Buffer.from(buffer.subarray(0, this.maxBytes - this.bytes));
    this.chunks.push(kept);
    this.bytes += kept.length;
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function readNodeStream(
  stream: NodeReadable,
  timeoutMs: number,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  const collector = new BodyCollector(maxBytes);
  if (stream.readableEnded || stream.destroyed) {
    return Promise.resolve('');
  }
  // eslint-disable-next-line compat/compat
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      stream.removeListener('data', onData);
      stream.removeListener('end', finish);
      stream.removeListener('error', finish);
      stream.removeListener('close', finish);
      resolve(collector.text());
    };
    const onData = (chunk: unknown): void => collector.add(chunk);
    // Keep an error listener after the read ends, so a late socket error is not uncaught.
    stream.on('error', ignoreError);
    stream.on('data', onData);
    stream.on('end', finish);
    stream.on('error', finish);
    stream.on('close', finish);
    const stop = (): void => {
      stream.destroy();
      finish();
    };
    timer = setTimeout(stop, Math.max(0, timeoutMs));
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    stream.resume?.();
  });
}

function readWebStream(
  stream: WebStream,
  timeoutMs: number,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  const collector = new BodyCollector(maxBytes);
  let reader: WebReader;
  try {
    reader = stream.getReader();
  } catch {
    // eslint-disable-next-line compat/compat
    return Promise.resolve('');
  }
  // eslint-disable-next-line compat/compat
  return new Promise((resolve) => {
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', stop);
      clearTimeout(timer);
      resolve(collector.text());
    };
    // One deadline for the whole read: cancel the reader, which ends a pending read.
    const stop = (): void => {
      reader.cancel().catch(ignoreError);
      finish();
    };
    const timer = setTimeout(stop, Math.max(0, timeoutMs));
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    const pump = async (): Promise<void> => {
      try {
        while (!finished) {
          const next = await reader.read();
          if (next.done) break;
          collector.add(next.value);
        }
      } catch {
        // A failed body read keeps the status classification.
      }
      finish();
    };
    void pump();
  });
}

/**
 * Read up to `maxBytes` of a response body within `timeoutMs`. Never rejects.
 *
 * @internal
 */
export async function readBoundedBody(
  data: unknown,
  timeoutMs: number,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  try {
    if (data === undefined || data === null) return '';
    if (typeof data === 'string') return data.slice(0, maxBytes);
    if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
      return toBuffer(data).subarray(0, maxBytes).toString('utf8');
    }
    if (data instanceof ArrayBuffer) {
      return Buffer.from(data).subarray(0, maxBytes).toString('utf8');
    }
    if (isNodeReadable(data)) return await readNodeStream(data, timeoutMs, maxBytes, signal);
    if (isWebStream(data)) return await readWebStream(data, timeoutMs, maxBytes, signal);
    return (JSON.stringify(data) ?? '').slice(0, maxBytes);
  } catch {
    return '';
  }
}
