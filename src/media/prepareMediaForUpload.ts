// ---------------------------------------------------------------------------
// Prepare a picked or captured photo for a public-media upload in a React
// Native (Expo) app.
//
// iPhone photos are often HEIC, which public media does not accept. This
// helper re-saves a HEIC or HEIF photo as JPEG on the device, then reads the
// bytes that will be sent, so `uploadMedia` declares `size` from the file that
// is actually uploaded, not from the original.
//
// The app passes its own `expo-image-manipulator` module in, as it passes its
// Expo modules to the Expo sign-in provider; this package imports no Expo
// package. Both the current `ImageManipulator.manipulate(...)` API and the
// older `manipulateAsync` are supported.
// ---------------------------------------------------------------------------

import { MEDIA_CONVERT_TO, isHeicMedia, mediaTypeFromFileName, normalizeMediaType, sniffMediaType } from './mediaFormat';
import { MediaUploadError, mediaByteLength, mediaHead, type MediaBytes } from './uploadMedia';

/** The fields of an `expo-image-picker` asset (or a camera result) this helper reads. */
export interface PickedMediaAsset {
  readonly uri: string;
  readonly mimeType?: string | null | undefined;
  readonly fileName?: string | null | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

interface SavedImage {
  readonly uri: string;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

// The module's own types use a string enum for the format (`SaveFormat`, whose JPEG value is 'jpeg') and mutable arrays.
// These shapes use method syntax and a loose format so the real module, imported as a namespace, is assignable to them.

/** The current `expo-image-manipulator` API (Expo SDK 52 and later). */
// The context and the rendered image are native objects that hold the decoded pixels; both expose `release()`, which this
// helper calls once the file is saved, so a run of re-saves does not keep several decoded photos in memory.
interface ManipulatorContext {
  resize(size: { width?: number | null; height?: number | null }): ManipulatorContext;
  renderAsync(): Promise<{ saveAsync(options?: { format?: unknown; compress?: number }): Promise<SavedImage>; release?(): void }>;
  release?(): void;
}

/** The part of the `expo-image-manipulator` module this helper calls: either API. */
export interface ExpoImageManipulatorModule {
  readonly ImageManipulator?: { manipulate(uri: string): ManipulatorContext } | undefined;
  manipulateAsync?(uri: string, actions?: unknown[], saveOptions?: { format?: unknown; compress?: number }): Promise<SavedImage>;
}

export interface PrepareMediaOptions {
  /** The app's `expo-image-manipulator` module (its namespace import, `* as ImageManipulator`). */
  readonly imageManipulator: ExpoImageManipulatorModule;
  /** Reads a file URI into bytes. Defaults to `fetch(uri)` and `blob()`. */
  readonly readBytes?: ((uri: string) => Promise<MediaBytes>) | undefined;
  /** JPEG quality of a conversion, 0 to 1. Default 0.9. */
  readonly quality?: number | undefined;
  /**
   * Opt-in: the largest file to upload, in bytes, normally the document type's `maxBytes`. A larger photo is re-saved as JPEG at
   * a lower quality (never above `quality`), then at a smaller size, until it fits; if it never fits, `MEDIA_TOO_LARGE` is thrown.
   * Re-saving as JPEG drops transparency and keeps only the first frame of an animation. Without it, the file is left as it is
   * and an oversized upload is refused by the API.
   */
  readonly maxBytes?: number | undefined;
}

/** A file ready for `uploadMedia`. */
export interface PreparedMedia {
  readonly bytes: MediaBytes;
  readonly contentType: string;
  readonly fileName: string;
  /** True when the photo was re-saved as JPEG on the device. */
  readonly converted: boolean;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

const QUALITY_STEPS = [0.8, 0.7, 0.6];
const RESIZE_QUALITY = 0.8;
const SCALE_STEP = 0.75;
const MAX_SCALE_STEPS = 3;

// Reads the file into an ArrayBuffer, so its first bytes can always be checked. A file of public media is at most 10 MiB.
// Where a response has no arrayBuffer(), a Blob is returned instead.
// Reads a local file through fetch. React Native before about 0.73 has a Response.arrayBuffer() that throws (its FileReader
// has no readAsArrayBuffer), and it reads the body before throwing, so the fallback fetches the file again and reads it as
// a Blob.
async function defaultReadBytes(uri: string): Promise<MediaBytes> {
  const response = await fetch(uri);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (typeof response.arrayBuffer === 'function') {
    try {
      return await response.arrayBuffer();
    } catch {
      const again = await fetch(uri);
      if (!again.ok) throw new Error(`HTTP ${again.status}`);
      return again.blob();
    }
  }
  return response.blob();
}

function jpegName(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return `${dot > 0 ? fileName.slice(0, dot) : fileName}.jpg`;
}

function baseName(asset: PickedMediaAsset): string {
  if (asset.fileName) return asset.fileName;
  const last = (asset.uri.split(/[?#]/)[0] ?? '').split('/').pop();
  if (!last) return 'photo';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

async function saveAsJpeg(
  module: ExpoImageManipulatorModule,
  uri: string,
  compress: number,
  width?: number,
): Promise<SavedImage> {
  if (module.ImageManipulator) {
    let context = module.ImageManipulator.manipulate(uri);
    if (width !== undefined) context = context.resize({ width });
    const image = await context.renderAsync();
    try {
      return await image.saveAsync({ format: 'jpeg', compress });
    } finally {
      image.release?.();
      context.release?.();
    }
  }
  if (module.manipulateAsync) {
    return module.manipulateAsync(uri, width !== undefined ? [{ resize: { width } }] : [], { format: 'jpeg', compress });
  }
  throw new Error('imageManipulator has neither ImageManipulator.manipulate nor manipulateAsync');
}

/**
 * Turn a picked or captured photo into the exact file to upload: a HEIC or HEIF photo is re-saved as JPEG on the device; any
 * other photo is read as it is. The file's first bytes decide its format where they show one, so a HEIC photo labelled as JPEG
 * is converted, and a JPEG that kept a `.heic` name is not. Throws `MediaUploadError` with `MEDIA_CONVERSION_FAILED` when the
 * conversion or the read fails, so a HEIC file is never uploaded by mistake.
 */
export async function prepareMediaForUpload(asset: PickedMediaAsset, options: PrepareMediaOptions): Promise<PreparedMedia> {
  const readBytes = options.readBytes ?? defaultReadBytes;
  const quality = options.quality ?? 0.9;
  if (!(quality > 0 && quality <= 1)) throw new RangeError('prepareMediaForUpload: quality must be above 0 and at most 1.');
  if (options.maxBytes !== undefined && !(options.maxBytes > 0)) {
    throw new RangeError('prepareMediaForUpload: maxBytes must be a positive number of bytes.');
  }
  const name = baseName(asset);

  const convert = async (compress: number, width?: number): Promise<PreparedMedia> => {
    let saved: SavedImage;
    let bytes: MediaBytes;
    try {
      saved = await saveAsJpeg(options.imageManipulator, asset.uri, compress, width);
      bytes = await readBytes(saved.uri);
    } catch (err) {
      throw new MediaUploadError(
        'MEDIA_CONVERSION_FAILED',
        'The photo could not be converted to JPEG on this device. Choose another photo or try again.',
        { cause: err },
      );
    }
    return {
      bytes,
      contentType: MEDIA_CONVERT_TO,
      fileName: jpegName(name),
      converted: true,
      width: saved.width,
      height: saved.height,
    };
  };

  let original: MediaBytes;
  try {
    original = await readBytes(asset.uri);
  } catch (err) {
    throw new MediaUploadError('MEDIA_CONVERSION_FAILED', 'The photo could not be read on this device. Choose another photo or try again.', {
      cause: err,
    });
  }
  const head = await mediaHead(original);

  let prepared: PreparedMedia;
  if (isHeicMedia({ contentType: asset.mimeType, fileName: asset.fileName ?? asset.uri, head })) {
    prepared = await convert(quality);
  } else {
    // The bytes decide the type where they show one; then the picker's media type; then the extension; failing all three,
    // it is sent as application/octet-stream, and the API decides whether to accept it.
    const contentType =
      sniffMediaType(head) ||
      normalizeMediaType(asset.mimeType) ||
      mediaTypeFromFileName(asset.fileName ?? asset.uri) ||
      'application/octet-stream';
    prepared = { bytes: original, contentType, fileName: name, converted: false, width: asset.width, height: asset.height };
  }

  const maxBytes = options.maxBytes;
  if (maxBytes === undefined || mediaByteLength(prepared.bytes) <= maxBytes) return prepared;

  // Re-save at qualities below the one already used (or asked for), then at smaller sizes at the lowest quality reached.
  const alreadyAtQuality = prepared.converted;
  let lowest = quality;
  for (const step of QUALITY_STEPS) {
    if (step > quality || (alreadyAtQuality && step === quality)) continue;
    lowest = step;
    prepared = await convert(step);
    if (mediaByteLength(prepared.bytes) <= maxBytes) return prepared;
  }
  const resizeQuality = Math.min(RESIZE_QUALITY, lowest);
  let width = prepared.width ?? asset.width;
  for (let i = 0; i < MAX_SCALE_STEPS && width !== undefined; i++) {
    width = Math.round(width * SCALE_STEP);
    prepared = await convert(resizeQuality, width);
    if (mediaByteLength(prepared.bytes) <= maxBytes) return prepared;
  }
  throw new MediaUploadError('MEDIA_TOO_LARGE', `The photo is still larger than ${maxBytes} bytes after it was made smaller. Choose a smaller photo.`);
}
