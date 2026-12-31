import { describe, expect, it, vi } from 'vitest';
import { MediaUploadError, isHeicMedia, uploadMedia, waitForMedia, type MediaClient } from './index';
import { HEIC_REFUSAL_MESSAGE, mediaPutHeaders } from './uploadMedia';
import { hasHeicBrand, sniffMediaType } from './mediaFormat';

const JPEG_HEAD = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
function ftyp(brand: string): Uint8Array {
  const out = new Uint8Array(16);
  out.set([0, 0, 0, 0x18], 0);
  out.set([...'ftyp'].map((c) => c.charCodeAt(0)), 4);
  out.set([...brand].map((c) => c.charCodeAt(0)), 8);
  return out;
}

function fakeClient(response: unknown = {
  id: 'doc_1',
  uploadUrl: 'https://upload.example.test/put',
  requiredHeaders: { 'Content-Type': 'image/jpeg', 'If-None-Match': '*' },
  media: { state: 'PROCESSING', url: 'https://route.example.test/token' },
}) {
  const uploadDocument = vi.fn(async () => response);
  const getDocument = vi.fn(async () => ({}));
  const client: MediaClient = { documents: { uploadDocument, getDocument } };
  return { client, uploadDocument, getDocument };
}

function okFetch() {
  return vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }));
}

describe('isHeicMedia', () => {
  it('recognises HEIC by media type, extension or the brand in its first bytes', () => {
    expect(isHeicMedia({ contentType: 'image/heic' })).toBe(true);
    expect(isHeicMedia({ contentType: 'IMAGE/HEIF; x=1' })).toBe(true);
    expect(isHeicMedia({ fileName: 'IMG_0001.HEIC' })).toBe(true);
    expect(isHeicMedia({ fileName: 'file:///var/mobile/IMG_0001.heif?x=1' })).toBe(true);
    expect(isHeicMedia({ contentType: 'image/jpeg', fileName: 'photo.jpg', head: ftyp('heic') })).toBe(true);
    expect(isHeicMedia({ contentType: 'image/jpeg', fileName: 'photo.jpg', head: JPEG_HEAD })).toBe(false);
    expect(isHeicMedia({})).toBe(false);
  });

  it('reads only a HEIC or HEIF brand as HEIC', () => {
    for (const brand of ['heic', 'heix', 'hevc', 'mif1', 'msf1']) expect(hasHeicBrand(ftyp(brand))).toBe(true);
    for (const brand of ['avif', 'isom', 'mp42']) expect(hasHeicBrand(ftyp(brand))).toBe(false);
    expect(hasHeicBrand(new Uint8Array(4))).toBe(false);
  });
});

describe('uploadMedia', () => {
  it('declares size as the exact length of the bytes it sends, for each kind of body', async () => {
    const bodies = [
      new Uint8Array(1234),
      new Uint8Array(4096).subarray(100, 1334),
      new ArrayBuffer(1234),
      new Blob([new Uint8Array(1234)], { type: 'image/jpeg' }),
    ];
    for (const bytes of bodies) {
      const { client, uploadDocument } = fakeClient();
      const fetchFn = okFetch();
      await uploadMedia(client, { schemaId: 'sch_photo', bytes, contentType: 'image/jpeg', fileName: 'a.jpg', fetch: fetchFn });
      expect(uploadDocument).toHaveBeenCalledWith(expect.objectContaining({ size: 1234, fileType: 'image/jpeg', schemaId: 'sch_photo' }));
      expect(fetchFn.mock.calls[0]?.[1]?.body).toBe(bytes);
    }
  });

  it('PUTs with exactly the requiredHeaders of the response and returns the id and media URL', async () => {
    const { client } = fakeClient();
    const fetchFn = okFetch();
    const out = await uploadMedia(client, {
      schemaId: 'sch_photo',
      bytes: JPEG_HEAD,
      contentType: 'Image/JPEG',
      fileName: 'a.jpg',
      payload: { altText: 'A red door' },
      fetch: fetchFn,
    });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://upload.example.test/put');
    expect(init?.method).toBe('PUT');
    expect(init?.headers).toEqual({ 'Content-Type': 'image/jpeg', 'If-None-Match': '*' });
    expect(out).toEqual({ documentId: 'doc_1', url: 'https://route.example.test/token', state: 'PROCESSING' });
  });

  it('falls back to the single header pair when a response has no requiredHeaders', () => {
    expect(mediaPutHeaders({ requiredHeaderName: 'If-None-Match', requiredHeaderValue: '*' }, 'image/png')).toEqual({
      'Content-Type': 'image/png',
      'If-None-Match': '*',
    });
  });

  it('refuses a HEIC file before any request, with the code and convertTo the API uses', async () => {
    const cases = [
      { contentType: 'image/heic', fileName: 'IMG_1.HEIC', bytes: ftyp('heic') },
      { contentType: 'image/jpeg', fileName: 'renamed.jpg', bytes: ftyp('heic') },
      { contentType: 'application/octet-stream', fileName: 'IMG_2.heif', bytes: new Uint8Array(16) },
      { contentType: 'image/jpeg', fileName: 'blob.jpg', bytes: new Blob([ftyp('mif1')]) },
    ];
    for (const c of cases) {
      const { client, uploadDocument } = fakeClient();
      const fetchFn = okFetch();
      const err = await uploadMedia(client, { schemaId: 's', ...c, fetch: fetchFn }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MediaUploadError);
      expect((err as MediaUploadError).code).toBe('MEDIA_FORMAT_NOT_ACCEPTED');
      expect((err as MediaUploadError).convertTo).toBe('image/jpeg');
      expect((err as MediaUploadError).message).toBe(HEIC_REFUSAL_MESSAGE);
      expect(uploadDocument).not.toHaveBeenCalled();
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it('carries the API refusal code, status, acceptedTypes and convertTo', async () => {
    const apiError = Object.assign(new Error('400'), {
      statusCode: 400,
      body: {
        message: 'This document type does not accept image/avif.',
        errorCode: 'MEDIA_FORMAT_NOT_ACCEPTED',
        acceptedTypes: ['image/jpeg', 'image/png'],
        requestId: 'req_1',
      },
    });
    const client: MediaClient = {
      documents: { uploadDocument: vi.fn(async () => Promise.reject(apiError)), getDocument: vi.fn() },
    };
    const err = (await uploadMedia(client, {
      schemaId: 's',
      bytes: new Uint8Array(10),
      contentType: 'image/avif',
      fileName: 'a.avif',
      fetch: okFetch(),
    }).catch((e: unknown) => e)) as MediaUploadError;
    expect(err.code).toBe('MEDIA_FORMAT_NOT_ACCEPTED');
    expect(err.status).toBe(400);
    expect(err.acceptedTypes).toEqual(['image/jpeg', 'image/png']);
    expect(err.convertTo).toBeUndefined();
    expect(err.cause).toBe(apiError);

    const tooLarge = Object.assign(new Error('400'), { statusCode: 400, body: { message: 'Too large.', errorCode: 'MEDIA_TOO_LARGE' } });
    const client2: MediaClient = { documents: { uploadDocument: vi.fn(async () => Promise.reject(tooLarge)), getDocument: vi.fn() } };
    const err2 = (await uploadMedia(client2, { schemaId: 's', bytes: new Uint8Array(10), contentType: 'image/jpeg', fileName: 'a.jpg', fetch: okFetch() }).catch(
      (e: unknown) => e,
    )) as MediaUploadError;
    expect(err2.code).toBe('MEDIA_TOO_LARGE');
  });

  it('reports a refused or failed PUT as MEDIA_UPLOAD_FAILED', async () => {
    const { client } = fakeClient();
    const refused = vi.fn(async (_url: string, _init: RequestInit) => new Response('SignatureDoesNotMatch', { status: 403 }));
    const err = (await uploadMedia(client, { schemaId: 's', bytes: JPEG_HEAD, contentType: 'image/jpeg', fileName: 'a.jpg', fetch: refused }).catch(
      (e: unknown) => e,
    )) as MediaUploadError;
    expect(err.code).toBe('MEDIA_UPLOAD_FAILED');
    expect(err.status).toBe(403);

    const offline = vi.fn(async (_url: string, _init: RequestInit) => Promise.reject(new TypeError('Network request failed')));
    const err2 = (await uploadMedia(client, { schemaId: 's', bytes: JPEG_HEAD, contentType: 'image/jpeg', fileName: 'a.jpg', fetch: offline }).catch(
      (e: unknown) => e,
    )) as MediaUploadError;
    expect(err2.code).toBe('MEDIA_UPLOAD_FAILED');
    expect(err2.status).toBeUndefined();
  });

  it('refuses a response without an id or upload URL', async () => {
    const { client } = fakeClient({ id: 'doc_1' });
    const fetchFn = okFetch();
    const err = (await uploadMedia(client, { schemaId: 's', bytes: JPEG_HEAD, contentType: 'image/jpeg', fileName: 'a.jpg', fetch: fetchFn }).catch(
      (e: unknown) => e,
    )) as MediaUploadError;
    expect(err.code).toBe('MEDIA_UPLOAD_FAILED');
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('waitForMedia', () => {
  it('reads until a settled state, treating an unknown state as still processing', async () => {
    const states = ['PROCESSING', 'SOMETHING_NEW', 'READY'];
    const getDocument = vi.fn(async () => ({ media: { state: states.shift() } }));
    const client: MediaClient = { documents: { uploadDocument: vi.fn(), getDocument } };
    const out = await waitForMedia(client, 'doc_1', { intervalMs: 1, timeoutMs: 1000 });
    expect(out).toEqual({ settled: true, media: { state: 'READY' } });
    expect(getDocument).toHaveBeenCalledTimes(3);
    expect(getDocument).toHaveBeenCalledWith({ id: 'doc_1' });
  });

  it('returns REJECTED with its reason as settled', async () => {
    const client: MediaClient = {
      documents: { uploadDocument: vi.fn(), getDocument: vi.fn(async () => ({ media: { state: 'REJECTED', rejectReason: 'UNDECODABLE' } })) },
    };
    expect(await waitForMedia(client, 'doc_1', { intervalMs: 1 })).toEqual({
      settled: true,
      media: { state: 'REJECTED', rejectReason: 'UNDECODABLE' },
    });
  });

  it('stops at the timeout with settled false, and stops at once on abort', async () => {
    const client: MediaClient = { documents: { uploadDocument: vi.fn(), getDocument: vi.fn(async () => ({ media: { state: 'PROCESSING' } })) } };
    vi.useFakeTimers();
    try {
      // Reads at 0, 1000 and 2000 ms; after the third a fourth pause would end past the 2500 ms deadline, so it stops.
      const timedOut = waitForMedia(client, 'doc_1', { intervalMs: 1_000, timeoutMs: 2_500 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await timedOut).toEqual({ settled: false, media: { state: 'PROCESSING' } });
      expect(client.documents.getDocument).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }

    const controller = new AbortController();
    const pending = waitForMedia(client, 'doc_1', { intervalMs: 10_000, timeoutMs: 60_000, signal: controller.signal });
    controller.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
  });

  it('waits two minutes by default', async () => {
    const client: MediaClient = { documents: { uploadDocument: vi.fn(), getDocument: vi.fn(async () => ({ media: { state: 'PROCESSING' } })) } };
    vi.useFakeTimers();
    try {
      let result: unknown;
      void waitForMedia(client, 'doc_1', { intervalMs: 10_000 }).then((r) => (result = r));
      await vi.advanceTimersByTimeAsync(109_000);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(12_000);
      expect(result).toEqual({ settled: false, media: { state: 'PROCESSING' } });
      expect(client.documents.getDocument).toHaveBeenCalledTimes(13);   // at 0, 10, ... 120 s
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('uploadMedia: review cases', () => {
  it('refuses an empty file before any request', async () => {
    const { client, uploadDocument } = fakeClient();
    const err = (await uploadMedia(client, { schemaId: 's', bytes: new Uint8Array(0), contentType: 'image/jpeg', fileName: 'a.jpg', fetch: okFetch() }).catch(
      (e: unknown) => e,
    )) as MediaUploadError;
    expect(err.code).toBe('MEDIA_UPLOAD_FAILED');
    expect(uploadDocument).not.toHaveBeenCalled();
  });

  it('recognises a HEIC brand inside a typed-array view with an offset', async () => {
    const buf = new Uint8Array(64);
    buf.set(ftyp('heic'), 8);
    const { client, uploadDocument } = fakeClient();
    const err = (await uploadMedia(client, { schemaId: 's', bytes: buf.subarray(8), contentType: 'image/jpeg', fileName: 'a.jpg', fetch: okFetch() }).catch(
      (e: unknown) => e,
    )) as MediaUploadError;
    expect(err.code).toBe('MEDIA_FORMAT_NOT_ACCEPTED');
    expect(err.acceptedTypes).toBeUndefined();
    expect(uploadDocument).not.toHaveBeenCalled();
  });

  it('does not read an AVIF file with the generic mif1 major brand as HEIC', () => {
    const avif = new Uint8Array(32);
    avif.set([0, 0, 0, 0x1c, ...[...'ftypmif1'].map((c) => c.charCodeAt(0)), 0, 0, 0, 0, ...[...'avifmiaf'].map((c) => c.charCodeAt(0))]);
    expect(hasHeicBrand(avif)).toBe(false);
    const heif = new Uint8Array(32);
    heif.set([0, 0, 0, 0x18, ...[...'ftypmif1'].map((c) => c.charCodeAt(0)), 0, 0, 0, 0, ...[...'heic'].map((c) => c.charCodeAt(0))]);
    expect(hasHeicBrand(heif)).toBe(true);
  });

  it('passes other upload fields through, and its own fields win', async () => {
    const { client, uploadDocument } = fakeClient();
    await uploadMedia(client, {
      schemaId: 'sch_photo',
      bytes: JPEG_HEAD,
      contentType: 'image/jpeg',
      fileName: 'a.jpg',
      uploadFields: { userId: 'u_1', scopes: ['org:o1'], size: 999, schemaId: 'other' },
      fetch: okFetch(),
    });
    expect(uploadDocument).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u_1', scopes: ['org:o1'], size: 12, schemaId: 'sch_photo' }),
    );
  });

  it('reports a network failure of the upload request without calling it a refusal', async () => {
    const client: MediaClient = {
      documents: { uploadDocument: vi.fn(async () => Promise.reject(new TypeError('Network request failed'))), getDocument: vi.fn() },
    };
    const err = (await uploadMedia(client, { schemaId: 's', bytes: JPEG_HEAD, contentType: 'image/jpeg', fileName: 'a.jpg', fetch: okFetch() }).catch(
      (e: unknown) => e,
    )) as MediaUploadError;
    expect(err.code).toBe('MEDIA_UPLOAD_FAILED');
    expect(err.status).toBeUndefined();
    expect(err.message).not.toMatch(/refused/);
  });

  it('an abort before the start sends nothing and throws the abort reason', async () => {
    const { client, uploadDocument } = fakeClient();
    const controller = new AbortController();
    const reason = new Error('cancelled by the user');
    controller.abort(reason);
    await expect(
      uploadMedia(client, { schemaId: 's', bytes: JPEG_HEAD, contentType: 'image/jpeg', fileName: 'a.jpg', signal: controller.signal, fetch: okFetch() }),
    ).rejects.toBe(reason);
    expect(uploadDocument).not.toHaveBeenCalled();
  });

  it('an abort during the PUT throws the abort reason, not MEDIA_UPLOAD_FAILED, and the signal reaches both requests', async () => {
    const { client, uploadDocument } = fakeClient();
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.signal).toBe(controller.signal);
      controller.abort(reason);
      throw new DOMException('aborted', 'AbortError');
    });
    await expect(
      uploadMedia(client, { schemaId: 's', bytes: JPEG_HEAD, contentType: 'image/jpeg', fileName: 'a.jpg', signal: controller.signal, fetch: fetchFn }),
    ).rejects.toBe(reason);
    expect(uploadDocument).toHaveBeenCalledWith(expect.anything(), { abortSignal: controller.signal });
  });

  it('waitForMedia returns at once for a document without media, and does not read after an abort', async () => {
    const getDocument = vi.fn(async () => ({ id: 'doc_1' }));
    const client: MediaClient = { documents: { uploadDocument: vi.fn(), getDocument } };
    expect(await waitForMedia(client, 'doc_1', { intervalMs: 1 })).toEqual({ settled: false });
    expect(getDocument).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(waitForMedia(client, 'doc_1', { signal: controller.signal })).rejects.toThrow('stop');
    expect(getDocument).toHaveBeenCalledTimes(1);
  });

  it('waitForMedia throws a failed read as the client threw it', async () => {
    const failure = Object.assign(new Error('503'), { statusCode: 503 });
    const client: MediaClient = { documents: { uploadDocument: vi.fn(), getDocument: vi.fn(async () => Promise.reject(failure)) } };
    await expect(waitForMedia(client, 'doc_1')).rejects.toBe(failure);
  });
});

describe('format detection, headers, byte types and abort: edge cases', () => {
  it('the bytes win over a .heic name: a JPEG named .HEIC uploads', async () => {
    const { client, uploadDocument } = fakeClient();
    await uploadMedia(client, { schemaId: 's', bytes: JPEG_HEAD, contentType: 'image/jpeg', fileName: 'IMG_1.HEIC', fetch: okFetch() });
    expect(uploadDocument).toHaveBeenCalled();
    expect(isHeicMedia({ fileName: 'IMG_1.HEIC', head: JPEG_HEAD })).toBe(false);
  });

  it('a truncated ftyp (8 to 11 bytes) is not read as a brand; the type or name decides', () => {
    for (const len of [8, 9, 10, 11]) {
      const head = ftyp('heic').subarray(0, len);
      expect(hasHeicBrand(head)).toBe(false);
      expect(isHeicMedia({ head, contentType: 'image/jpeg', fileName: 'a.jpg' })).toBe(false);
      expect(isHeicMedia({ head, fileName: 'a.heic' })).toBe(true);
    }
  });

  it('reads compatible brands to the end of the bytes for a box size of 0 or 1, and finds a late avif brand', () => {
    // A box size of 1 puts a 64-bit size at bytes 8-15, so the major brand is at 16, the minor version at 20 and the
    // compatible brands from 24. Otherwise the major brand is at 8 and the compatible brands start at 16.
    const enc = (t: string) => [...t].map((c) => c.charCodeAt(0));
    const build = (size: number, major: string, brands: string[]) => {
      const out = new Uint8Array(64);
      out.set([0, 0, 0, size], 0);
      out.set(enc('ftyp'), 4);
      const brandAt = size === 1 ? 16 : 8;
      if (size === 1) out.set([0, 0, 0, 0, 0, 0, 0, 64], 8);
      out.set(enc(major), brandAt);
      brands.forEach((b, i) => out.set(enc(b), brandAt + 8 + 4 * i));
      return out;
    };
    expect(hasHeicBrand(build(0, 'mif1', ['mif1', 'miaf', 'MA1B', 'avif']))).toBe(false);
    expect(hasHeicBrand(build(1, 'mif1', ['mif1', 'avif']))).toBe(false);
    expect(hasHeicBrand(build(0x2c, 'mif1', ['mif1', 'miaf', 'MA1A', 'MA1B', 'mif2', 'avif']))).toBe(false);
    expect(hasHeicBrand(build(0, 'mif1', ['mif1', 'heic']))).toBe(true);
    // A real size-1 HEIC: recognised by its major brand at byte 16, whatever its name or declared type.
    const largeHeic = build(1, 'heic', ['mif1', 'heic']);
    expect(hasHeicBrand(largeHeic)).toBe(true);
    expect(sniffMediaType(largeHeic)).toBe('image/heic');
    expect(isHeicMedia({ head: largeHeic, contentType: 'image/jpeg', fileName: 'a.jpg' })).toBe(true);
    expect(sniffMediaType(build(1, 'avif', ['mif1', 'avif']))).toBe('image/avif');
    // A size-1 box cut off before its major brand shows no format.
    expect(sniffMediaType(largeHeic.subarray(0, 19))).toBe('');
    expect(hasHeicBrand(largeHeic.subarray(0, 19))).toBe(false);
  });

  it('an AVIF file is not refused locally: it is sent, and the API decides', async () => {
    const avif = new Uint8Array(32);
    avif.set([0, 0, 0, 0x1c, ...[...'ftypavif'].map((c) => c.charCodeAt(0))]);
    expect(sniffMediaType(avif)).toBe('image/avif');
    const { client, uploadDocument } = fakeClient();
    await uploadMedia(client, { schemaId: 's', bytes: avif, contentType: 'image/avif', fileName: 'a.avif', fetch: okFetch() });
    expect(uploadDocument).toHaveBeenCalledWith(expect.objectContaining({ fileType: 'image/avif', size: 32 }));
  });

  it('the local HEIC refusal always suggests JPEG, even for a type that does not accept it (documented)', async () => {
    const { client } = fakeClient();
    const err = (await uploadMedia(client, { schemaId: 'png_only', bytes: ftyp('heic'), contentType: 'image/heic', fileName: 'a.heic', fetch: okFetch() }).catch(
      (e: unknown) => e,
    )) as MediaUploadError;
    expect(err.convertTo).toBe('image/jpeg');
    expect(err.acceptedTypes).toBeUndefined();
  });

  it('sends requiredHeaders as given, even without Content-Type, and a typed Blob as the body', async () => {
    const { client } = fakeClient({ id: 'doc_1', uploadUrl: 'https://upload.example.test/put', requiredHeaders: { 'If-None-Match': '*' } });
    const fetchFn = okFetch();
    const blob = new Blob([JPEG_HEAD], { type: 'image/jpeg' });
    await uploadMedia(client, { schemaId: 's', bytes: blob, contentType: 'image/jpeg', fileName: 'a.jpg', fetch: fetchFn });
    expect(fetchFn.mock.calls[0]?.[1]?.headers).toEqual({ 'If-None-Match': '*' });
    expect(fetchFn.mock.calls[0]?.[1]?.body).toBe(blob);
  });

  it('reads the first bytes of a Blob without arrayBuffer through FileReader, and refuses a HEIC inside it', async () => {
    // A React Native Blob: its slices have no arrayBuffer(), so the first bytes are read with FileReader.
    const inner = new Blob([ftyp('heic')]);
    const rnBlob = new Blob([ftyp('heic')]);
    Object.defineProperty(rnBlob, 'slice', { value: (from?: number, to?: number) => ({ _inner: inner.slice(from, to) }) });
    const realReader = globalThis.FileReader;
    class FakeReader {
      result: ArrayBuffer | null = null;
      error: unknown = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsArrayBuffer(b: { _inner: Blob }) {
        void b._inner.arrayBuffer().then((buf) => {
          this.result = buf;
          this.onload?.();
        });
      }
    }
    globalThis.FileReader = FakeReader as never;
    try {
      const { client, uploadDocument } = fakeClient();
      const err = (await uploadMedia(client, { schemaId: 's', bytes: rnBlob as never, contentType: 'image/jpeg', fileName: 'a.jpg', fetch: okFetch() }).catch(
        (e: unknown) => e,
      )) as MediaUploadError;
      expect(err.code).toBe('MEDIA_FORMAT_NOT_ACCEPTED');
      expect(uploadDocument).not.toHaveBeenCalled();
    } finally {
      globalThis.FileReader = realReader;
    }
  });

  it('rejects bytes of an unsupported type with a TypeError before any request', async () => {
    const { client, uploadDocument } = fakeClient();
    await expect(
      uploadMedia(client, { schemaId: 's', bytes: { uri: 'file:///a.jpg' } as never, contentType: 'image/jpeg', fileName: 'a.jpg', fetch: okFetch() }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(uploadDocument).not.toHaveBeenCalled();
  });

  it('waitForMedia: an abort with no reason, during the pause and while a read is in flight, still rejects with an error', async () => {
    const client: MediaClient = { documents: { uploadDocument: vi.fn(), getDocument: vi.fn(async () => ({ media: { state: 'PROCESSING' } })) } };
    const noReason = () => {
      const c = new AbortController();
      const signal = c.signal;
      Object.defineProperty(signal, 'reason', { get: () => undefined });
      return { c, signal };
    };
    const a = noReason();
    const pausing = waitForMedia(client, 'doc_1', { intervalMs: 10_000, signal: a.signal });
    await Promise.resolve();
    a.c.abort();
    await expect(pausing).rejects.toThrow('The operation was aborted.');

    const b = noReason();
    let release: (v: unknown) => void = () => {};
    const slow: MediaClient = {
      documents: { uploadDocument: vi.fn(), getDocument: vi.fn(() => new Promise((r) => { release = r; })) },
    };
    const inFlight = waitForMedia(slow, 'doc_1', { intervalMs: 1, signal: b.signal });
    b.c.abort();
    release({ media: { state: 'PROCESSING' } });
    await expect(inFlight).rejects.toThrow('The operation was aborted.');
    expect(slow.documents.getDocument).toHaveBeenCalledWith({ id: 'doc_1' }, { abortSignal: b.signal });
  });

  it('waitForMedia: an abort while the pause timer is pending rejects with the reason and reads no more', async () => {
    const getDocument = vi.fn(async () => ({ media: { state: 'PROCESSING' } }));
    const client: MediaClient = { documents: { uploadDocument: vi.fn(), getDocument } };
    const controller = new AbortController();
    const reason = new Error('left the screen');
    const pending = waitForMedia(client, 'doc_1', { intervalMs: 10_000, timeoutMs: 60_000, signal: controller.signal });
    // Let the first read finish, so the wait is inside the pause and its timer is pending.
    await vi.waitFor(() => expect(getDocument).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(getDocument).toHaveBeenCalledTimes(1);
  });

  it('waitForMedia: an abort during a read throws the abort reason, not the error the client threw', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled by the user');
    const client: MediaClient = {
      documents: {
        uploadDocument: vi.fn(),
        getDocument: vi.fn(async () => {
          controller.abort(reason);
          throw Object.assign(new Error('request aborted'), { name: 'VectrosTimeoutError' });
        }),
      },
    };
    await expect(waitForMedia(client, 'doc_1', { signal: controller.signal })).rejects.toBe(reason);
  });

  it('a signal aborted without a reason rejects with an Error named AbortError', async () => {
    const c = new AbortController();
    Object.defineProperty(c.signal, 'reason', { get: () => undefined });
    c.abort();
    const client: MediaClient = { documents: { uploadDocument: vi.fn(), getDocument: vi.fn() } };
    await expect(waitForMedia(client, 'doc_1', { signal: c.signal })).rejects.toMatchObject({ name: 'AbortError' });
    const { client: up, uploadDocument } = fakeClient();
    await expect(
      uploadMedia(up, { schemaId: 's', bytes: JPEG_HEAD, contentType: 'image/jpeg', fileName: 'a.jpg', signal: c.signal, fetch: okFetch() }),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'The operation was aborted.' });
    expect(uploadDocument).not.toHaveBeenCalled();
  });
});

describe('test-adequacy cases', () => {
  it('an abort while the upload request is in flight throws the abort reason, not the API error', async () => {
    const controller = new AbortController();
    const reason = new Error('the user closed the sheet');
    const apiShaped = Object.assign(new Error('aborted'), { statusCode: 400, body: { errorCode: 'BAD_REQUEST', message: 'x' } });
    const uploadDocument = vi.fn(async () => {
      controller.abort(reason);
      throw apiShaped;
    });
    const client: MediaClient = { documents: { uploadDocument, getDocument: vi.fn() } };
    const fetchFn = okFetch();
    const err = await uploadMedia(client, {
      schemaId: 's', bytes: JPEG_HEAD, contentType: 'image/jpeg', fileName: 'a.jpg', signal: controller.signal, fetch: fetchFn,
    }).catch((e: unknown) => e);
    expect(err).toBe(reason);
    expect(err).not.toBeInstanceOf(MediaUploadError);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('carries convertTo and acceptedTypes from the API; drops an acceptedTypes list with a non-string; falls back without a message', async () => {
    const run = async (body: Record<string, unknown>, statusCode: number | null = 400) => {
      const apiError = Object.assign(new Error('refused'), { ...(statusCode !== null ? { statusCode } : {}), body });
      const client: MediaClient = { documents: { uploadDocument: vi.fn(async () => Promise.reject(apiError)), getDocument: vi.fn() } };
      return (await uploadMedia(client, {
        schemaId: 's', bytes: JPEG_HEAD, contentType: 'image/jpeg', fileName: 'a.jpg', fetch: okFetch(),
      }).catch((e: unknown) => e)) as MediaUploadError;
    };
    const both = await run({
      errorCode: 'MEDIA_FORMAT_NOT_ACCEPTED', message: 'Not accepted.', acceptedTypes: ['image/jpeg', 'image/png'], convertTo: 'image/jpeg',
    });
    expect(both).toBeInstanceOf(MediaUploadError);
    expect(both.code).toBe('MEDIA_FORMAT_NOT_ACCEPTED');
    expect(both.convertTo).toBe('image/jpeg');
    expect(both.acceptedTypes).toEqual(['image/jpeg', 'image/png']);
    expect(both.message).toBe('Not accepted.');

    const mixed = await run({ errorCode: 'MEDIA_FORMAT_NOT_ACCEPTED', acceptedTypes: ['image/jpeg', 7], convertTo: 42 });
    expect(mixed.acceptedTypes).toBeUndefined();
    expect(mixed.convertTo).toBeUndefined();
    expect(mixed.message).toBe('The upload was refused (HTTP 400).');

    const bare = await run({}, null);
    expect(bare.code).toBe('MEDIA_UPLOAD_FAILED');
    expect(bare.status).toBeUndefined();
    expect(bare.message).toBe('The upload could not be started. Check the connection and try again.');
  });

  it('waitForMedia settles on PUBLISHED, and keeps waiting while the media has no state', async () => {
    const published: MediaClient = { documents: { uploadDocument: vi.fn(), getDocument: vi.fn(async () => ({ media: { state: 'PUBLISHED', url: 'u' } })) } };
    expect(await waitForMedia(published, 'doc_1')).toEqual({ settled: true, media: { state: 'PUBLISHED', url: 'u' } });

    const getDocument = vi.fn().mockResolvedValueOnce({ media: {} }).mockResolvedValueOnce({ media: { state: 'READY' } });
    const client: MediaClient = { documents: { uploadDocument: vi.fn(), getDocument } };
    vi.useFakeTimers();
    try {
      const pending = waitForMedia(client, 'doc_1', { intervalMs: 1_000, timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await pending).toEqual({ settled: true, media: { state: 'READY' } });
      expect(getDocument).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a compatible brand past the end of a sized ftyp box', () => {
    const enc = (t: string) => [...t].map((c) => c.charCodeAt(0));
    const head = new Uint8Array(32);
    head.set([0, 0, 0, 24], 0); // a 24-byte box: header, major brand, minor version and two compatible brands
    head.set(enc('ftypmif1'), 4);
    head.set(enc('mif1miaf'), 16);
    head.set(enc('avif'), 24); // the next box's bytes, not a compatible brand
    expect(hasHeicBrand(head)).toBe(true);
    head.set([0, 0, 0, 28], 0); // the same brand inside a 28-byte box is a compatible brand
    expect(hasHeicBrand(head)).toBe(false);
  });

  it('recognises the HEIC sequence media types and the .heics and .hif extensions', () => {
    expect(isHeicMedia({ contentType: 'image/heic-sequence' })).toBe(true);
    expect(isHeicMedia({ contentType: 'image/heif-sequence' })).toBe(true);
    expect(isHeicMedia({ fileName: 'burst.heics' })).toBe(true);
    expect(isHeicMedia({ fileName: 'DSC_0001.HIF' })).toBe(true);
    expect(isHeicMedia({ fileName: 'a.heic.jpg' })).toBe(false);
  });
});
