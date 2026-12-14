/**
 * Bounded response-body reads. The status line and headers decide the delivery outcome;
 * the body only supplies the server's reason. A read keeps at most `maxBytes`, drains the
 * rest in chunks, and stops at the deadline, so a slow or endless body cannot hold a send
 * past its budget or change its classification.
 */

import { StringDecoder } from 'node:string_decoder';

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

function bytePrefix(chunk: unknown, limit: number): Buffer {
  if (typeof chunk === 'string') {
    // At most limit UTF-16 units can contribute to the first limit UTF-8 bytes.
    return Buffer.from(chunk.slice(0, limit)).subarray(0, limit);
  }
  if (chunk instanceof Uint8Array)
    return Buffer.from(chunk.buffer, chunk.byteOffset, Math.min(chunk.byteLength, limit));
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk, 0, Math.min(chunk.byteLength, limit));
  return Buffer.alloc(0);
}

// A prefix can end in the middle of a UTF-8 character. Exclude that incomplete character.
function decodePrefix(bytes: Buffer): string {
  return new StringDecoder('utf8').write(bytes);
}

class BodyCollector {
  private readonly chunks: Buffer[] = [];

  private bytes = 0;

  constructor(private readonly maxBytes: number) {}

  add(chunk: unknown): void {
    if (this.bytes >= this.maxBytes) return;
    const buffer = bytePrefix(chunk, this.maxBytes - this.bytes);
    if (buffer.length === 0) return;
    // Copy the kept prefix, so a large chunk's memory is not held.
    const kept = Buffer.from(buffer);
    this.chunks.push(kept);
    this.bytes += kept.length;
  }

  text(): string {
    return decodePrefix(Buffer.concat(this.chunks));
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

const MAX_REASON_LENGTH = 1024;

function diagnosticField(fields: Record<string, unknown>): unknown {
  const field = fields.error ?? fields.message ?? fields.reason;
  if (field && typeof field === 'object') {
    const nested = (field as Record<string, unknown>).message;
    if (typeof nested === 'string') return nested;
  }
  return field;
}

function extractServerReason(body: string): string {
  const text = body.trim();
  if (text.startsWith('{')) {
    try {
      const field = diagnosticField(JSON.parse(text));
      if (typeof field === 'string') return truncateReason(field);
      if (field && typeof field === 'object') return truncateReason(JSON.stringify(field));
    } catch {
      // The prefix may end before the JSON is complete.
    }
  }
  return truncateReason(text);
}

function serializeForReason(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    // A circular or otherwise unserializable body has no usable reason.
    return '';
  }
}

function truncateReason(reason: string): string {
  const value = reason.trim();
  return value.length > MAX_REASON_LENGTH ? `${value.slice(0, MAX_REASON_LENGTH)}…` : value;
}

/**
 * Read the diagnostic prefix within the byte and time limits and return the public reason.
 *
 * @internal
 */
export async function readServerReason(
  data: unknown,
  timeoutMs: number,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  try {
    let text: string;
    if (isNodeReadable(data)) text = await readNodeStream(data, timeoutMs, maxBytes, signal);
    else if (isWebStream(data)) text = await readWebStream(data, timeoutMs, maxBytes, signal);
    else if (!data || !maxBytes) return '';
    else if (
      typeof data === 'object' &&
      !(data instanceof Uint8Array || data instanceof ArrayBuffer)
    ) {
      // A caller's adapter may already have parsed JSON. Apply the same rules as a raw body:
      // a string field, else the serialized object field, else the serialized body.
      const field = diagnosticField(data as Record<string, unknown>);
      const reason =
        typeof field === 'string'
          ? field
          : serializeForReason(field && typeof field === 'object' ? field : data);
      return truncateReason(decodePrefix(bytePrefix(reason, maxBytes)));
    } else text = decodePrefix(bytePrefix(data, maxBytes));
    return extractServerReason(text);
  } catch {
    return '';
  }
}
