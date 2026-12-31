import { describe, expect, it, vi } from 'vitest';
import { MediaUploadError, prepareMediaForUpload, uploadMedia, type ExpoImageManipulatorModule, type MediaClient } from './index';
import { mediaByteLength } from './uploadMedia';

// A fake device: each file URI holds some bytes; "converting" writes a new JPEG file whose length depends on quality and width.
function fakeDevice(original: { uri: string; length: number }, jpegLength: (compress: number, width?: number) => number) {
  const files = new Map<string, Uint8Array>([[original.uri, new Uint8Array(original.length)]]);
  let n = 0;
  const save = (compress: number, width?: number) => {
    const uri = `file:///cache/converted-${++n}.jpg`;
    const bytes = new Uint8Array(jpegLength(compress, width));
    bytes.set([0xff, 0xd8, 0xff], 0);
    files.set(uri, bytes);
    return { uri, width: width ?? 4032, height: width ? Math.round((width * 3) / 4) : 3024 };
  };
  const calls: Array<{ uri: string; compress: number | undefined; width: number | undefined; format: string | undefined }> = [];
  const current: ExpoImageManipulatorModule = {
    ImageManipulator: {
      manipulate(uri: string) {
        let width: number | undefined;
        const context = {
          resize(size: { width?: number | null }) {
            width = size.width ?? undefined;
            return context;
          },
          async renderAsync() {
            return {
              async saveAsync(options: { format?: string; compress?: number }) {
                calls.push({ uri, compress: options.compress, width, format: options.format });
                return save(options.compress ?? 1, width);
              },
            };
          },
        };
        return context;
      },
    },
  };
  const legacy: ExpoImageManipulatorModule = {
    manipulateAsync: async (uri, actions, options) => {
      const width = (actions?.[0] as { resize?: { width?: number } } | undefined)?.resize?.width;
      calls.push({ uri, compress: options?.compress, width, format: options?.format as string | undefined });
      return save(options?.compress ?? 1, width);
    },
  };
  const readBytes = vi.fn(async (uri: string) => {
    const bytes = files.get(uri);
    if (!bytes) throw new Error(`no file at ${uri}`);
    return bytes;
  });
  return { current, legacy, readBytes, calls };
}

const HEIC_ASSET = { uri: 'file:///DCIM/IMG_0001.HEIC', mimeType: 'image/heic', fileName: 'IMG_0001.HEIC', width: 4032, height: 3024 };

describe('prepareMediaForUpload', () => {
  it('converts a HEIC photo to JPEG on the device, with the current and the older manipulator API', async () => {
    for (const api of ['current', 'legacy'] as const) {
      const device = fakeDevice({ uri: HEIC_ASSET.uri, length: 2_000_000 }, () => 1_500_000);
      const out = await prepareMediaForUpload(HEIC_ASSET, { imageManipulator: device[api], readBytes: device.readBytes });
      expect(out.converted).toBe(true);
      expect(out.contentType).toBe('image/jpeg');
      expect(out.fileName).toBe('IMG_0001.jpg');
      expect(device.calls).toEqual([{ uri: HEIC_ASSET.uri, compress: 0.9, width: undefined, format: 'jpeg' }]);
      expect(device.readBytes).toHaveBeenCalledWith('file:///cache/converted-1.jpg');
    }
  });

  it('recognises a HEIC photo by its file URI when the picker gives no media type', async () => {
    const device = fakeDevice({ uri: 'file:///DCIM/IMG_0002.heic', length: 10 }, () => 20);
    const out = await prepareMediaForUpload({ uri: 'file:///DCIM/IMG_0002.heic' }, { imageManipulator: device.current, readBytes: device.readBytes });
    expect(out.converted).toBe(true);
    expect(out.fileName).toBe('IMG_0002.jpg');
  });

  it('declares size from the CONVERTED file, not the original, through uploadMedia', async () => {
    const device = fakeDevice({ uri: HEIC_ASSET.uri, length: 2_000_000 }, () => 1_234_567);
    const prepared = await prepareMediaForUpload(HEIC_ASSET, { imageManipulator: device.current, readBytes: device.readBytes });
    const uploadDocument = vi.fn(async () => ({ id: 'doc_1', uploadUrl: 'https://upload.example.test/put', requiredHeaders: { 'Content-Type': 'image/jpeg' } }));
    const client: MediaClient = { documents: { uploadDocument, getDocument: vi.fn() } };
    const fetchFn = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }));
    await uploadMedia(client, { schemaId: 'sch_photo', ...prepared, fetch: fetchFn });
    expect(uploadDocument).toHaveBeenCalledWith(expect.objectContaining({ size: 1_234_567, fileType: 'image/jpeg', fileName: 'IMG_0001.jpg' }));
    expect((fetchFn.mock.calls[0]?.[1]?.body as Uint8Array).byteLength).toBe(1_234_567);
  });

  it('passes a JPEG photo through untouched', async () => {
    const device = fakeDevice({ uri: 'file:///DCIM/IMG_0003.JPG', length: 900 }, () => 1);
    const out = await prepareMediaForUpload(
      { uri: 'file:///DCIM/IMG_0003.JPG', mimeType: 'image/jpeg', fileName: 'IMG_0003.JPG', width: 10, height: 10 },
      { imageManipulator: device.current, readBytes: device.readBytes },
    );
    expect(out).toMatchObject({ converted: false, contentType: 'image/jpeg', fileName: 'IMG_0003.JPG', width: 10 });
    expect((out.bytes as Uint8Array).byteLength).toBe(900);
    expect(device.calls).toEqual([]);
  });

  it('throws MEDIA_CONVERSION_FAILED, never a HEIC file, when the conversion or the read fails', async () => {
    const failing: ExpoImageManipulatorModule = { manipulateAsync: async () => Promise.reject(new Error('decoder unavailable')) };
    const err = (await prepareMediaForUpload(HEIC_ASSET, { imageManipulator: failing, readBytes: vi.fn() }).catch((e: unknown) => e)) as MediaUploadError;
    expect(err).toBeInstanceOf(MediaUploadError);
    expect(err.code).toBe('MEDIA_CONVERSION_FAILED');

    const device = fakeDevice({ uri: HEIC_ASSET.uri, length: 10 }, () => 10);
    const unreadable = vi.fn(async () => Promise.reject(new Error('gone')));
    const err2 = (await prepareMediaForUpload(HEIC_ASSET, { imageManipulator: device.current, readBytes: unreadable }).catch((e: unknown) => e)) as MediaUploadError;
    expect(err2.code).toBe('MEDIA_CONVERSION_FAILED');

    const err3 = (await prepareMediaForUpload(HEIC_ASSET, { imageManipulator: {}, readBytes: vi.fn() }).catch((e: unknown) => e)) as MediaUploadError;
    expect(err3.code).toBe('MEDIA_CONVERSION_FAILED');
  });

  it('with maxBytes, lowers the quality, then the size, until the photo fits', async () => {
    // 48 MP photo: quality 0.9 gives 14 MB, 0.6 still 11 MB; a quarter-smaller width fits.
    const device = fakeDevice({ uri: HEIC_ASSET.uri, length: 20_000_000 }, (q, w) => (w ? 6_000_000 : Math.round(q * 18_000_000)));
    const out = await prepareMediaForUpload(HEIC_ASSET, { imageManipulator: device.current, readBytes: device.readBytes, maxBytes: 10_485_760 });
    expect((out.bytes as Uint8Array).byteLength).toBe(6_000_000);
    expect(device.calls.map((c) => [c.compress, c.width])).toEqual([
      [0.9, undefined],
      [0.8, undefined],
      [0.7, undefined],
      [0.6, undefined],
      [0.6, 3024],
    ]);
  });

  it('with maxBytes, re-saves an oversized JPEG too, and throws MEDIA_TOO_LARGE when it never fits', async () => {
    const device = fakeDevice({ uri: 'file:///DCIM/big.jpg', length: 30_000_000 }, () => 20_000_000);
    const err = (await prepareMediaForUpload(
      { uri: 'file:///DCIM/big.jpg', mimeType: 'image/jpeg', width: 8000 },
      { imageManipulator: device.current, readBytes: device.readBytes, maxBytes: 1_000_000 },
    ).catch((e: unknown) => e)) as MediaUploadError;
    expect(err.code).toBe('MEDIA_TOO_LARGE');
    expect(device.calls).toHaveLength(6);
  });

  it('without maxBytes, leaves an oversized photo as it is for the API to refuse', async () => {
    const device = fakeDevice({ uri: 'file:///DCIM/big.jpg', length: 30_000_000 }, () => 1);
    const out = await prepareMediaForUpload({ uri: 'file:///DCIM/big.jpg', mimeType: 'image/jpeg' }, { imageManipulator: device.current, readBytes: device.readBytes });
    expect(out.converted).toBe(false);
    expect(device.calls).toEqual([]);
  });

  it('never re-saves above the quality asked for, and resizes at the lowest quality reached', async () => {
    const device = fakeDevice({ uri: HEIC_ASSET.uri, length: 20_000_000 }, (q, w) => (w ? 1_000 : 20_000_000));
    await prepareMediaForUpload(HEIC_ASSET, { imageManipulator: device.current, readBytes: device.readBytes, quality: 0.5, maxBytes: 10_000 });
    expect(device.calls.map((c) => [c.compress, c.width])).toEqual([
      [0.5, undefined],
      [0.5, 3024],
    ]);
    expect(Math.max(...device.calls.map((c) => c.compress ?? 1))).toBeLessThanOrEqual(0.5);
  });

  it('with maxBytes and no known width, tries the qualities and then throws MEDIA_TOO_LARGE', async () => {
    const device = fakeDevice({ uri: 'file:///DCIM/a.jpg', length: 30_000_000 }, () => 20_000_000);
    const err = (await prepareMediaForUpload(
      { uri: 'file:///DCIM/a.jpg', mimeType: 'image/jpeg' },
      { imageManipulator: { manipulateAsync: async (uri, _a, o) => { device.calls.push({ uri, compress: o?.compress, width: undefined, format: o?.format as string | undefined }); return { uri: 'file:///cache/x.jpg' }; } }, readBytes: async () => new Uint8Array(20) , maxBytes: 10 },
    ).catch((e: unknown) => e)) as MediaUploadError;
    expect(err.code).toBe('MEDIA_TOO_LARGE');
    expect(device.calls).toHaveLength(3);
  });

  it('without a media type, takes it from the extension, else sends application/octet-stream', async () => {
    for (const [uri, type] of [
      ['file:///DCIM/a.png', 'image/png'],
      ['file:///DCIM/a.WEBP', 'image/webp'],
      ['file:///DCIM/a.gif', 'image/gif'],
      ['file:///DCIM/a.jpeg', 'image/jpeg'],
      ['file:///DCIM/a.bmp', 'application/octet-stream'],
      ['content://media/external/images/7', 'application/octet-stream'],
    ] as const) {
      const device = fakeDevice({ uri, length: 10 }, () => 1);
      const out = await prepareMediaForUpload({ uri }, { imageManipulator: device.current, readBytes: device.readBytes });
      expect(out.contentType).toBe(type);
    }
  });

  it('converts a HEIC photo labelled as JPEG, recognised by its first bytes', async () => {
    const heicBytes = new Uint8Array(64);
    heicBytes.set([0, 0, 0, 0x18, ...[...'ftypheic'].map((c) => c.charCodeAt(0))], 0);
    const device = fakeDevice({ uri: 'file:///DCIM/IMG_9.jpg', length: 1 }, () => 50);
    const readBytes = vi.fn(async (uri: string) => (uri === 'file:///DCIM/IMG_9.jpg' ? heicBytes : device.readBytes(uri)));
    const out = await prepareMediaForUpload(
      { uri: 'file:///DCIM/IMG_9.jpg', mimeType: 'image/jpeg', fileName: 'IMG_9.jpg' },
      { imageManipulator: device.current, readBytes },
    );
    expect(out.converted).toBe(true);
    expect(out.contentType).toBe('image/jpeg');
  });

  it('keeps a file name that is not valid percent-encoding as it is', async () => {
    const device = fakeDevice({ uri: 'file:///DCIM/100%.png', length: 10 }, () => 1);
    const out = await prepareMediaForUpload({ uri: 'file:///DCIM/100%.png' }, { imageManipulator: device.current, readBytes: device.readBytes });
    expect(out.fileName).toBe('100%.png');
  });

  it('reads a file through fetch by default, and reports a failed read as MEDIA_CONVERSION_FAILED', async () => {
    const original = globalThis.fetch;
    try {
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a]);
      globalThis.fetch = vi.fn(async () => new Response(png, { status: 200 })) as typeof fetch;
      const out = await prepareMediaForUpload({ uri: 'file:///DCIM/a.png' }, { imageManipulator: {} });
      expect(out.bytes).toBeInstanceOf(ArrayBuffer);
      expect([...new Uint8Array(out.bytes as ArrayBuffer)]).toEqual([...png]);
      globalThis.fetch = vi.fn(async () => new Response(null, { status: 404 })) as typeof fetch;
      const err = (await prepareMediaForUpload({ uri: 'file:///DCIM/a.png' }, { imageManipulator: {} }).catch((e: unknown) => e)) as MediaUploadError;
      expect(err.code).toBe('MEDIA_CONVERSION_FAILED');
    } finally {
      globalThis.fetch = original;
    }
  });

  it('falls back to reading a Blob when arrayBuffer() throws, or is missing, as on older React Native', async () => {
    const original = globalThis.fetch;
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
    // Older React Native: arrayBuffer() reads the body as a Blob, then throws; the same response cannot be read again.
    const olderResponse = () => {
      let used = false;
      const read = () => {
        if (used) return Promise.reject(new TypeError('Already read'));
        used = true;
        return Promise.resolve(new Blob([png], { type: 'image/png' }));
      };
      return {
        ok: true,
        status: 200,
        blob: read,
        arrayBuffer: () => read().then(() => Promise.reject(new Error('FileReader.readAsArrayBuffer is not implemented'))),
      };
    };
    try {
      const failing = vi.fn(async () => olderResponse());
      globalThis.fetch = failing as unknown as typeof fetch;
      const out = await prepareMediaForUpload({ uri: 'file:///DCIM/a.png' }, { imageManipulator: {} });
      expect(out.bytes).toBeInstanceOf(Blob);
      expect(new Uint8Array(await (out.bytes as Blob).arrayBuffer())).toEqual(png);
      expect(out.contentType).toBe('image/png');
      expect(failing).toHaveBeenCalledTimes(2);

      const blobOnly = vi.fn(async () => ({ ok: true, status: 200, blob: async () => new Blob([png], { type: 'image/png' }) }));
      globalThis.fetch = blobOnly as unknown as typeof fetch;
      const out2 = await prepareMediaForUpload({ uri: 'file:///DCIM/a.png' }, { imageManipulator: {} });
      expect(out2.bytes).toBeInstanceOf(Blob);
      expect(mediaByteLength(out2.bytes)).toBe(png.length);
      expect(blobOnly).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('an Android content:// pick with no media type and no extension takes its type from its bytes', async () => {
    const magic: Record<string, number[]> = {
      'image/jpeg': [0xff, 0xd8, 0xff, 0xe0],
      'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      'image/gif': [...'GIF89a'].map((c) => c.charCodeAt(0)),
      'image/webp': [...'RIFF\0\0\0\0WEBP'].map((c) => c.charCodeAt(0)),
    };
    for (const [type, bytes] of Object.entries(magic)) {
      const file = new Uint8Array(32);
      file.set(bytes);
      const out = await prepareMediaForUpload({ uri: 'content://media/external/images/42' }, { imageManipulator: {}, readBytes: async () => file });
      expect(out.contentType).toBe(type);
    }
    const unknown = await prepareMediaForUpload({ uri: 'content://media/external/images/43' }, { imageManipulator: {}, readBytes: async () => new Uint8Array(32) });
    expect(unknown.contentType).toBe('application/octet-stream');
  });

  it('the bytes win over the picker: a JPEG named .HEIC is not converted, and a JPEG labelled image/png is sent as image/jpeg', async () => {
    const jpeg = new Uint8Array(32);
    jpeg.set([0xff, 0xd8, 0xff, 0xe0]);
    const device = fakeDevice({ uri: 'file:///DCIM/IMG_1.HEIC', length: 1 }, () => 1);
    const named = await prepareMediaForUpload(
      { uri: 'file:///DCIM/IMG_1.HEIC', mimeType: 'image/heic', fileName: 'IMG_1.HEIC' },
      { imageManipulator: device.current, readBytes: async () => jpeg },
    );
    expect(named).toMatchObject({ converted: false, contentType: 'image/jpeg' });
    expect(device.calls).toEqual([]);
    const labelled = await prepareMediaForUpload({ uri: 'file:///DCIM/a.png', mimeType: 'image/png' }, { imageManipulator: {}, readBytes: async () => jpeg });
    expect(labelled.contentType).toBe('image/jpeg');
  });

  it('converts a HEIC read as a Blob whose slices have no arrayBuffer, read with FileReader', async () => {
    const heic = new Uint8Array(32);
    heic.set([0, 0, 0, 0x18, ...[...'ftypheic'].map((c) => c.charCodeAt(0))]);
    const inner = new Blob([heic]);
    const rnBlob = new Blob([heic]);
    Object.defineProperty(rnBlob, 'slice', { value: (from?: number, to?: number) => ({ _inner: inner.slice(from, to) }) });
    const realReader = globalThis.FileReader;
    class FakeReader {
      result: ArrayBuffer | null = null;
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
      const device = fakeDevice({ uri: 'file:///DCIM/IMG_7.jpg', length: 1 }, () => 40);
      const readBytes = vi.fn(async (uri: string) => (uri === 'file:///DCIM/IMG_7.jpg' ? rnBlob : device.readBytes(uri)));
      const out = await prepareMediaForUpload({ uri: 'file:///DCIM/IMG_7.jpg', mimeType: 'image/jpeg' }, { imageManipulator: device.current, readBytes });
      expect(out.converted).toBe(true);
    } finally {
      globalThis.FileReader = realReader;
    }
  });

  it('a manipulator that throws partway through the size ladder is MEDIA_CONVERSION_FAILED', async () => {
    let n = 0;
    const flaky: ExpoImageManipulatorModule = {
      manipulateAsync: async () => {
        n += 1;
        if (n === 3) throw new Error('out of memory');
        return { uri: `file:///cache/${n}.jpg` };
      },
    };
    const err = (await prepareMediaForUpload(HEIC_ASSET, {
      imageManipulator: flaky,
      readBytes: async (uri) => (uri === HEIC_ASSET.uri ? new Uint8Array(10) : new Uint8Array(5_000)),
      maxBytes: 100,
    }).catch((e: unknown) => e)) as MediaUploadError;
    expect(err).toBeInstanceOf(MediaUploadError);
    expect(err.code).toBe('MEDIA_CONVERSION_FAILED');
  });

  it('releases the rendered image and the context after each save', async () => {
    const released: string[] = [];
    const module: ExpoImageManipulatorModule = {
      ImageManipulator: {
        manipulate: () => {
          const context = {
            resize: () => context,
            renderAsync: async () => ({
              saveAsync: async () => ({ uri: 'file:///cache/c.jpg' }),
              release: () => released.push('image'),
            }),
            release: () => released.push('context'),
          };
          return context;
        },
      },
    };
    await prepareMediaForUpload(HEIC_ASSET, { imageManipulator: module, readBytes: async () => new Uint8Array(20) });
    expect(released).toEqual(['image', 'context']);
  });

  it('refuses a quality outside (0, 1] and a maxBytes that is not positive', async () => {
    for (const quality of [0, -0.5, 1.5, Number.NaN]) {
      await expect(prepareMediaForUpload(HEIC_ASSET, { imageManipulator: {}, quality })).rejects.toBeInstanceOf(RangeError);
    }
    for (const maxBytes of [0, -1, Number.NaN]) {
      await expect(prepareMediaForUpload(HEIC_ASSET, { imageManipulator: {}, maxBytes })).rejects.toBeInstanceOf(RangeError);
    }
  });

  it('accepts an ArrayBuffer from readBytes for the converted file', async () => {
    const device = fakeDevice({ uri: HEIC_ASSET.uri, length: 10 }, () => 10);
    const readBytes = async (uri: string) => (uri === HEIC_ASSET.uri ? new Uint8Array(10) : new ArrayBuffer(321));
    const out = await prepareMediaForUpload(HEIC_ASSET, { imageManipulator: device.current, readBytes });
    expect(mediaByteLength(out.bytes)).toBe(321);
  });
});

describe('prepareMediaForUpload: test-adequacy cases', () => {
  it('the picker media type wins over the extension, normalised, when the bytes show no format', async () => {
    for (const [asset, type] of [
      [{ uri: 'file:///DCIM/a.jpg', mimeType: 'image/png' }, 'image/png'],
      [{ uri: 'file:///DCIM/a.gif', mimeType: 'IMAGE/PNG; x=1' }, 'image/png'],
      [{ uri: 'file:///DCIM/a.webp', mimeType: '' }, 'image/webp'],
    ] as const) {
      const device = fakeDevice({ uri: asset.uri, length: 10 }, () => 1);
      const out = await prepareMediaForUpload(asset, { imageManipulator: device.current, readBytes: device.readBytes });
      expect(out.contentType, asset.mimeType).toBe(type);
      expect(out.converted).toBe(false);
    }
  });

  it('after converting at a quality on the ladder, does not convert at that quality again', async () => {
    for (const [quality, expected] of [
      [0.8, [0.8, 0.7, 0.6]],
      [0.7, [0.7, 0.6]],
    ] as const) {
      const device = fakeDevice({ uri: HEIC_ASSET.uri, length: 10 }, (compress) => (compress <= 0.6 ? 100 : 1_000));
      const out = await prepareMediaForUpload(HEIC_ASSET, { imageManipulator: device.current, readBytes: device.readBytes, quality, maxBytes: 500 });
      expect(device.calls.map((c) => c.compress), String(quality)).toEqual(expected);
      expect(mediaByteLength(out.bytes)).toBe(100);
    }
  });

  it('each resize step is three quarters of the one before, at the lowest quality reached', async () => {
    const device = fakeDevice({ uri: HEIC_ASSET.uri, length: 10 }, () => 1_000);
    const err = (await prepareMediaForUpload(HEIC_ASSET, {
      imageManipulator: device.current,
      readBytes: device.readBytes,
      maxBytes: 500,
    }).catch((e: unknown) => e)) as MediaUploadError;
    expect(err.code).toBe('MEDIA_TOO_LARGE');
    const resized = device.calls.filter((c) => c.width !== undefined);
    expect(resized.map((c) => c.width)).toEqual([3024, 2268, 1701]);
    expect(resized.map((c) => c.compress)).toEqual([0.6, 0.6, 0.6]);
  });

  it('when the fallback read fetches the file again and that fetch fails, the read is MEDIA_CONVERSION_FAILED', async () => {
    const original = globalThis.fetch;
    try {
      const first = { ok: true, status: 200, arrayBuffer: async () => Promise.reject(new Error('not implemented')), blob: async () => new Blob([]) };
      const fetchFn = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce({ ok: false, status: 404 });
      globalThis.fetch = fetchFn as unknown as typeof fetch;
      const err = (await prepareMediaForUpload({ uri: 'file:///DCIM/a.png' }, { imageManipulator: {} }).catch((e: unknown) => e)) as MediaUploadError;
      expect(err).toBeInstanceOf(MediaUploadError);
      expect(err.code).toBe('MEDIA_CONVERSION_FAILED');
      expect((err.cause as Error).message).toBe('HTTP 404');
      expect(fetchFn).toHaveBeenCalledTimes(2);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('prepareMediaForUpload: photos over the pixel limit', () => {
  const big = (width: number | undefined, height: number | undefined) => ({
    uri: 'file:///DCIM/big.jpg', mimeType: 'image/jpeg', fileName: 'big.jpg', width, height,
  });

  it('makes a photo over 65 megapixels smaller with no option set, with either manipulator API', async () => {
    for (const api of ['current', 'legacy'] as const) {
      const device = fakeDevice({ uri: 'file:///DCIM/big.jpg', length: 45_000_000 }, () => 3_000_000);
      const out = await prepareMediaForUpload(big(16320, 12240), { imageManipulator: device[api], readBytes: device.readBytes });
      expect(device.calls).toEqual([{ uri: 'file:///DCIM/big.jpg', compress: 0.9, width: 4096, format: 'jpeg' }]);
      expect(out).toMatchObject({ converted: true, contentType: 'image/jpeg', fileName: 'big.jpg', width: 4096 });
    }
  });

  it('leaves a photo at exactly the limit as it is, and shrinks one a row over it', async () => {
    const at = fakeDevice({ uri: 'file:///DCIM/big.jpg', length: 100 }, () => 50);
    expect((await prepareMediaForUpload(big(10_000, 6_500), { imageManipulator: at.current, readBytes: at.readBytes })).converted).toBe(false);
    expect(at.calls).toEqual([]);
    const over = fakeDevice({ uri: 'file:///DCIM/big.jpg', length: 100 }, () => 50);
    expect((await prepareMediaForUpload(big(10_000, 6_501), { imageManipulator: over.current, readBytes: over.readBytes })).converted).toBe(true);
  });

  it('fits the longest edge of a portrait photo, and of a strip over the side limit', async () => {
    const portrait = fakeDevice({ uri: 'file:///DCIM/big.jpg', length: 100 }, () => 50);
    await prepareMediaForUpload(big(12_240, 16_320), { imageManipulator: portrait.current, readBytes: portrait.readBytes });
    expect(portrait.calls.map((c) => c.width)).toEqual([3072]);
    const strip = fakeDevice({ uri: 'file:///DCIM/big.jpg', length: 100 }, () => 50);
    await prepareMediaForUpload(big(40_000, 1_000), { imageManipulator: strip.current, readBytes: strip.readBytes });
    expect(strip.calls.map((c) => c.width)).toEqual([4096]);
  });

  it('converts a HEIC photo over the limit once, already smaller', async () => {
    const device = fakeDevice({ uri: HEIC_ASSET.uri, length: 100 }, () => 50);
    await prepareMediaForUpload({ ...HEIC_ASSET, width: 12_240, height: 9_180 }, { imageManipulator: device.current, readBytes: device.readBytes });
    expect(device.calls.map((c) => c.width)).toEqual([4096]);
  });

  it('with no size from the picker, checks the size of the converted HEIC and converts again when it is over', async () => {
    const files = new Map<string, Uint8Array>([[HEIC_ASSET.uri, new Uint8Array(10)]]);
    const widths: Array<number | undefined> = [];
    const imageManipulator: ExpoImageManipulatorModule = {
      manipulateAsync: async (_uri, actions) => {
        const width = (actions?.[0] as { resize?: { width?: number } } | undefined)?.resize?.width;
        widths.push(width);
        files.set('file:///out.jpg', new Uint8Array([0xff, 0xd8, 0xff]));
        return { uri: 'file:///out.jpg', width: width ?? 12_240, height: width ? Math.round(width * 0.75) : 9_180 };
      },
    };
    const out = await prepareMediaForUpload(
      { uri: HEIC_ASSET.uri, fileName: 'a.heic' },
      { imageManipulator, readBytes: async (uri) => files.get(uri) as Uint8Array },
    );
    expect(widths).toEqual([undefined, 4096]);
    expect(out.width).toBe(4096);
  });

  it('with maxBytes too, every later attempt stays within the limit', async () => {
    const device = fakeDevice({ uri: 'file:///DCIM/big.jpg', length: 45_000_000 }, (compress, width) => Math.round((width ?? 16_320) * compress * 1000));
    const out = await prepareMediaForUpload(big(16_320, 12_240), { imageManipulator: device.current, readBytes: device.readBytes, maxBytes: 2_000_000 });
    expect(mediaByteLength(out.bytes)).toBeLessThanOrEqual(2_000_000);
    expect(device.calls.map((c) => c.width)).toEqual([4096, 4096, 4096, 4096, 3072]);
  });

  it('leaves a photo of unknown size as it is', async () => {
    const device = fakeDevice({ uri: 'file:///DCIM/big.jpg', length: 100 }, () => 50);
    const out = await prepareMediaForUpload(big(undefined, undefined), { imageManipulator: device.current, readBytes: device.readBytes });
    expect(out.converted).toBe(false);
  });
});
