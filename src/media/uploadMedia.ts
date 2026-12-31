// ---------------------------------------------------------------------------
// Upload a public-media file: the two-step document upload, done the one way
// public media needs it.
//
// 1. `documents.uploadDocument` with the document type, the file's media type
//    and `size`, the exact byte length of the bytes this helper then sends.
//    The upload URL is signed for that type and length, so a different body
//    is refused by the storage service before anything is stored.
// 2. A PUT of exactly those bytes to `uploadUrl`, sending every header in
//    `requiredHeaders` as given.
//
// A HEIC or HEIF file is refused here, before any request, with the same code
// the API answers (`MEDIA_FORMAT_NOT_ACCEPTED`, `convertTo: 'image/jpeg'`).
// Convert it on the device first: `prepareMediaForUpload` does that in a React
// Native app.
//
// The client is typed structurally (the two methods used), so a `VectrosClient`
// from `@vectros-ai/sdk` 0.51.0 or later fits, and a test can pass a fake. No
// DOM, no React: runs in a browser, React Native or Node 18+.
// ---------------------------------------------------------------------------

import { errorCodeOf, extractErrorMessage, statusCodeOf } from '../lib/apiError';
import { MEDIA_CONVERT_TO, isHeicMedia, normalizeMediaType } from './mediaFormat';

/** The bytes of a media file: exactly what is sent, so `size` is their length. */
export type MediaBytes = Uint8Array | ArrayBuffer | Blob;

/** The upload response fields this helper reads. */
export interface MediaUploadResponse {
  readonly id?: string | undefined;
  readonly uploadUrl?: string | undefined;
  readonly requiredHeaders?: Readonly<Record<string, string>> | undefined;
  readonly requiredHeaderName?: string | undefined;
  readonly requiredHeaderValue?: string | undefined;
  readonly media?: DocumentMediaState | undefined;
}

/** The `media` object of a public-media document. `state` and `desired` are open strings: new values may be added. */
export interface DocumentMediaState {
  readonly state?: string | undefined;
  readonly desired?: string | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly url?: string | undefined;
  readonly rejectReason?: string | undefined;
  readonly takenDown?: string | undefined;
}

/** The upload request this helper sends: the fields it sets, plus any passed through `uploadFields`. */
export interface MediaUploadRequest {
  fileName: string;
  fileType?: string | undefined;
  size?: number | undefined;
  schemaId?: string | undefined;
  externalId?: string | undefined;
  payload?: Record<string, unknown> | undefined;
}

/** The part of a `VectrosClient` the media helpers call. */
export interface MediaClient {
  readonly documents: {
    uploadDocument(request: MediaUploadRequest, requestOptions?: { abortSignal?: AbortSignal }): PromiseLike<unknown>;
    getDocument(request: { id: string }, requestOptions?: { abortSignal?: AbortSignal }): PromiseLike<unknown>;
  };
}

export interface UploadMediaInput {
  /** The id of a document type declared with `fileProfile: PUBLIC_MEDIA`. */
  readonly schemaId: string;
  /** The file's bytes. Exactly these bytes are sent, and their length is declared as `size`. */
  readonly bytes: MediaBytes;
  /** The file's media type, for example `image/jpeg`. */
  readonly contentType: string;
  /** The file's name, kept with the document. */
  readonly fileName: string;
  readonly externalId?: string | undefined;
  /** The document's own fields, as declared by its type. */
  readonly payload?: Record<string, unknown> | undefined;
  /**
   * Other upload fields, passed to `uploadDocument` as given: for example `userId`, `scopes`, `folderId` or `upsert`. The fields
   * this helper sets (`schemaId`, `fileName`, `fileType`, `size`, `externalId`, `payload`) win over the same names here.
   */
  readonly uploadFields?: Readonly<Record<string, unknown>> | undefined;
  /** Cancels the upload. The abort reason is thrown as it is, not wrapped. */
  readonly signal?: AbortSignal | undefined;
  /** The `fetch` used for the PUT. Defaults to the global `fetch`. */
  readonly fetch?: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
}

export interface UploadedMedia {
  /** The document id. Set it on a record's `asset` field to attach the media. */
  readonly documentId: string;
  /**
   * The media URL, when the API returned it (it does from the upload on). It serves the media only once it is processed, set on
   * a record, and that record is public.
   */
  readonly url?: string | undefined;
  /** The media state right after the upload, normally `PROCESSING`. Read it again with `waitForMedia`. */
  readonly state?: string | undefined;
}

/** Why a media upload did not complete. `code` is the API's `errorCode` when it gave one. */
export class MediaUploadError extends Error {
  /**
   * A stable code: the API's `errorCode`, or one of this package's own: `MEDIA_FORMAT_NOT_ACCEPTED` (a HEIC or HEIF file),
   * `MEDIA_UPLOAD_FAILED` (the file is empty, or the request or the PUT did not complete), and `MEDIA_CONVERSION_FAILED` and
   * `MEDIA_TOO_LARGE` (from `prepareMediaForUpload`).
   */
  readonly code: string;
  /** The HTTP status, when a request answered with one. */
  readonly status?: number | undefined;
  /** For `MEDIA_FORMAT_NOT_ACCEPTED` from the API: the media types the document type accepts. Absent on the local HEIC refusal. */
  readonly acceptedTypes?: readonly string[] | undefined;
  /**
   * For `MEDIA_FORMAT_NOT_ACCEPTED` on a HEIC or HEIF file: the media type to convert it to. From the API, it is set only when
   * the document type accepts JPEG. The refusal this package makes before any request does not know the type's formats, so it
   * always suggests `image/jpeg`; a type that does not accept JPEG still refuses the converted file.
   */
  readonly convertTo?: string | undefined;
  override readonly cause?: unknown;

  constructor(
    code: string,
    message: string,
    details: {
      status?: number | undefined;
      acceptedTypes?: readonly string[] | undefined;
      convertTo?: string | undefined;
      cause?: unknown;
    } = {},
  ) {
    super(message);
    this.name = 'MediaUploadError';
    this.code = code;
    this.status = details.status;
    this.acceptedTypes = details.acceptedTypes;
    this.convertTo = details.convertTo;
    if (details.cause !== undefined) this.cause = details.cause;
  }
}

/** The message of the refusal for a HEIC or HEIF file. */
export const HEIC_REFUSAL_MESSAGE =
  'This file is a HEIC or HEIF photo, which public media does not accept. Convert it to JPEG and upload it again.';

/** The byte length of a media file, which is what `size` declares. */
export function mediaByteLength(bytes: MediaBytes): number {
  if (ArrayBuffer.isView(bytes) || isArrayBuffer(bytes)) return bytes.byteLength;
  return bytes.size;
}

// Checked by tag as well as by class, so a buffer made in another realm (a test DOM, a worker) is still recognised.
function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]';
}

/**
 * The first bytes of a file: of bytes in memory, or of a Blob, read with `Blob.arrayBuffer()` or, where a Blob has none (React
 * Native), with `FileReader`. Undefined when they cannot be read.
 */
export async function mediaHead(bytes: MediaBytes, length = 64): Promise<Uint8Array | undefined> {
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, Math.min(length, bytes.byteLength));
  if (isArrayBuffer(bytes)) return new Uint8Array(bytes, 0, Math.min(length, bytes.byteLength));
  try {
    const slice = bytes.slice(0, length);
    if (typeof slice.arrayBuffer === 'function') return new Uint8Array(await slice.arrayBuffer());
    if (typeof FileReader === 'function') return new Uint8Array(await readWithFileReader(slice));
    return undefined;
  } catch {
    return undefined;
  }
}

function readWithFileReader(blob: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error('The file could not be read.'));
    reader.readAsArrayBuffer(blob);
  });
}

/** True for the byte types the helpers accept: a Uint8Array (or other typed-array view), an ArrayBuffer or a Blob. */
function isMediaBytes(value: unknown): value is MediaBytes {
  if (ArrayBuffer.isView(value) || isArrayBuffer(value)) return true;
  return typeof Blob === 'function' && value instanceof Blob;
}

/** The headers the PUT must send: `requiredHeaders` when the response has it, else the older single pair plus the type. */
export function mediaPutHeaders(response: MediaUploadResponse, contentType: string): Record<string, string> {
  if (response.requiredHeaders && typeof response.requiredHeaders === 'object') {
    return { ...response.requiredHeaders };
  }
  const headers: Record<string, string> = { 'Content-Type': contentType };
  if (response.requiredHeaderName && response.requiredHeaderValue !== undefined) {
    headers[response.requiredHeaderName] = response.requiredHeaderValue;
  }
  return headers;
}

function stringList(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((v) => typeof v === 'string') ? (value as string[]) : undefined;
}

function fromApiError(err: unknown): MediaUploadError {
  const status = statusCodeOf(err);
  const body = typeof err === 'object' && err !== null && 'body' in err ? (err as { body?: unknown }).body : undefined;
  const extras = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const fallback =
    status === undefined
      ? 'The upload could not be started. Check the connection and try again.'
      : `The upload was refused (HTTP ${status}).`;
  return new MediaUploadError(errorCodeOf(err) ?? 'MEDIA_UPLOAD_FAILED', extractErrorMessage(err) ?? fallback, {
    status,
    acceptedTypes: stringList(extras.acceptedTypes),
    convertTo: typeof extras.convertTo === 'string' ? extras.convertTo : undefined,
    cause: err,
  });
}

// The signal's reason, or, for a signal aborted without one, an Error named `AbortError` (a caller checking `err.name` matches it).
function abortReason(signal: AbortSignal | undefined): unknown {
  if (signal?.reason !== undefined) return signal.reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

/**
 * Upload one public-media file and return its document id and media URL.
 *
 * Refuses an empty file and a HEIC or HEIF file before any request. Every refusal from the API is thrown as a `MediaUploadError`
 * carrying the API's `errorCode`. A refused PUT is `MEDIA_UPLOAD_FAILED`: the document then stays waiting for its file and is
 * removed by the platform after a while, so upload again from the start. An abort throws the signal's reason.
 */
export async function uploadMedia(client: MediaClient, input: UploadMediaInput): Promise<UploadedMedia> {
  const { signal } = input;
  throwIfAborted(signal);
  if (!isMediaBytes(input.bytes)) {
    throw new TypeError('uploadMedia: bytes must be a Uint8Array, an ArrayBuffer or a Blob.');
  }
  const contentType = normalizeMediaType(input.contentType);
  const size = mediaByteLength(input.bytes);
  if (size === 0) {
    throw new MediaUploadError('MEDIA_UPLOAD_FAILED', 'The file is empty. Choose a file with content.');
  }
  if (isHeicMedia({ contentType, fileName: input.fileName, head: await mediaHead(input.bytes) })) {
    throw new MediaUploadError('MEDIA_FORMAT_NOT_ACCEPTED', HEIC_REFUSAL_MESSAGE, { convertTo: MEDIA_CONVERT_TO });
  }

  let response: MediaUploadResponse;
  try {
    const request: MediaUploadRequest = {
      ...(input.uploadFields ?? {}),
      schemaId: input.schemaId,
      fileName: input.fileName,
      fileType: contentType,
      size,
      ...(input.externalId !== undefined ? { externalId: input.externalId } : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
    };
    response = (await (signal
      ? client.documents.uploadDocument(request, { abortSignal: signal })
      : client.documents.uploadDocument(request))) as MediaUploadResponse;
  } catch (err) {
    throwIfAborted(signal);
    throw fromApiError(err);
  }
  if (!response?.id || !response.uploadUrl) {
    throw new MediaUploadError('MEDIA_UPLOAD_FAILED', 'The upload response carried no document id or upload URL.');
  }

  const doFetch = input.fetch ?? ((url: string, init: RequestInit) => globalThis.fetch(url, init));
  let put: Response;
  try {
    put = await doFetch(response.uploadUrl, {
      method: 'PUT',
      headers: mediaPutHeaders(response, contentType),
      body: input.bytes as BodyInit,
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    throwIfAborted(signal);
    throw new MediaUploadError('MEDIA_UPLOAD_FAILED', 'The media file could not be sent. Upload it again.', { cause: err });
  }
  if (!put.ok) {
    throw new MediaUploadError(
      'MEDIA_UPLOAD_FAILED',
      `The media file was refused by storage (HTTP ${put.status}). Upload it again from the start.`,
      { status: put.status },
    );
  }

  return { documentId: response.id, url: response.media?.url, state: response.media?.state };
}

/** The media states after which processing is over. */
const SETTLED_STATES = new Set(['READY', 'PUBLISHED', 'REJECTED']);

export interface WaitForMediaOptions {
  /** How long to keep checking, in milliseconds. Default 120000. */
  readonly timeoutMs?: number | undefined;
  /** The pause between checks, in milliseconds. Default 1000. */
  readonly intervalMs?: number | undefined;
  /** Stops waiting; the abort reason is thrown as it is. */
  readonly signal?: AbortSignal | undefined;
}

export interface MediaStatus {
  /**
   * True once the media is `READY`, `PUBLISHED` or `REJECTED`; false when the time ran out first, or when the document has no
   * `media` at all (it is not of a public-media type).
   */
  readonly settled: boolean;
  /** The last `media` object read, when there was one. */
  readonly media?: DocumentMediaState | undefined;
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(abortReason(signal));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Read a media document until its processing is over: `READY` (or `PUBLISHED`) means it can be set on a record; `REJECTED`
 * carries `rejectReason`. A state this version does not know is read as still processing. A failed read is thrown as the
 * client threw it; an abort throws the signal's reason, also during a read. The result is the state at the time of the last
 * read.
 */
export async function waitForMedia(client: MediaClient, documentId: string, options: WaitForMediaOptions = {}): Promise<MediaStatus> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const intervalMs = options.intervalMs ?? 1_000;
  const { signal } = options;
  const deadline = Date.now() + timeoutMs;
  let media: DocumentMediaState | undefined;
  for (;;) {
    throwIfAborted(signal);
    let doc: { media?: DocumentMediaState | undefined } | undefined;
    try {
      doc = (await (signal
        ? client.documents.getDocument({ id: documentId }, { abortSignal: signal })
        : client.documents.getDocument({ id: documentId }))) as { media?: DocumentMediaState | undefined } | undefined;
    } catch (err) {
      // A read the abort cut short throws the abort reason, not the client's error.
      throwIfAborted(signal);
      throw err;
    }
    media = doc?.media;
    if (!media) return { settled: false };
    if (media.state && SETTLED_STATES.has(media.state)) return { settled: true, media };
    if (Date.now() + intervalMs > deadline) return { settled: false, media };
    await pause(intervalMs, signal);
  }
}
