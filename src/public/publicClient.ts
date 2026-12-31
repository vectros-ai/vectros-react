// ---------------------------------------------------------------------------
// createPublicClient — anonymous reads of an app context's public records, with a publishable app key.
//
// A publishable key (`pub_...`) is meant to ship in web pages and mobile apps: it reads only the public views of
// one app context and grants nothing else. This client binds that key once and exposes the three public reads
// (get, list by a lookup field, search) over the SDK's generated `public` sub-client, which sends no
// Authorization header.
//
// It refuses what does not belong on a public client:
//   - any credential that is not a publishable key (an `sk_`, `ssk_` or `st_` credential must never reach a page);
//   - a server key (`pubs_...`) without its server secret, a server key inside a browser page, a Web Worker or a
//     React Native app, and a server key whose baseUrl is not https: (plain http: only to localhost);
//   - the token secret of a browser key that requires tokens: signing stays on the app's server, and the client only
//     carries the visitor's token (`getToken`, `visitor`).
//
// Failed reads throw the SDK's errors unchanged; read them with `statusCodeOf` and `errorCodeOf` from this
// package (a 404 is the uniform "no such public record", a 429 carries Retry-After, a 503 carries an errorCode
// such as PUBLIC_ACCESS_NOT_ENABLED or the budget's).
// ---------------------------------------------------------------------------

import { VectrosClient, type Vectros } from '@vectros-ai/sdk';

import { errorCodeOf, statusCodeOf } from '../lib/apiError';
import { decodeJwtClaims } from '../lib/jwtClaims';

/** The production API. Pass `baseUrl` for another environment. */
export const DEFAULT_PUBLIC_BASE_URL = 'https://api.vectros.ai';

/** The header a server key's secret travels in. */
export const PUBLIC_SERVER_SECRET_HEADER = 'X-Vectros-Public-Server-Secret';

/** The header a visitor's token travels in, for a browser key that requires tokens. */
export const PUBLIC_TOKEN_HEADER = 'X-Vectros-Public-Token';

export interface PublicClientOptions {
  /** A publishable app key: `pub_...` (browser) or `pubs_...` (server, with `serverSecret`). */
  key: string;
  /** The API base URL. Defaults to {@link DEFAULT_PUBLIC_BASE_URL}. */
  baseUrl?: string;
  /** A server key's secret, returned when the key was issued, and again to a retry that repeats the same `Idempotency-Key`. Server-side code only. */
  serverSecret?: string;
  /**
   * For a browser key that requires tokens: returns the visitor's token, signed by your server. The client calls it before the first read
   * and again when the token has expired. Needs `visitor`.
   */
  getToken?: () => string | Promise<string>;
  /** The visitor the tokens are for: the `rk` your server puts in them. It keeps each visitor's cached answers apart. Needs `getToken`. */
  visitor?: string;
  /** A fetch implementation, for runtimes without a global one. */
  fetch?: typeof fetch;
  /** Retries on a 429 or 5xx answer (the SDK's default when omitted). */
  maxRetries?: number;
  /** Per-request timeout in seconds (the SDK's default when omitted). */
  timeoutInSeconds?: number;
}

/** One public record: only the fields its type publishes. */
export interface PublicRecord {
  publicId: string;
  type: string;
  fields: Record<string, unknown>;
  /**
   * When the record was first published: for a record-mode type, when it was created; for a projection type, when its public copy was
   * first written. It does not move when the record is edited; a record published again after being unpublished gets a new value.
   */
  publishedAt?: string;
  /** For a type that publishes a location at a coarser precision: each location field's precision. */
  geoPrecision?: Record<string, unknown>;
  /** On a search near a place: the distance from the place, in metres. */
  distanceMeters?: number;
  /**
   * On a search sent with `highlight: true`: for each searchable field of `fields` whose value is a string and holds a word of `q`, the matched
   * words as `[start, end]` pairs, in UTF-16 code units of the value as served, so `value.slice(start, end)` is the word. At most 50
   * per field; `{}` when no text field matched (a `hybrid` result found by meaning only).
   */
  highlights?: Record<string, Array<[number, number]>>;
}

export interface PublicRecordPage {
  data: PublicRecord[];
  /** Pass as `cursor` for the next page; null on the last. A page can be shorter than `limit` while this is set. */
  nextCursor: string | null;
}

export interface PublicSearchPage {
  data: PublicRecord[];
  hasMore: boolean;
  incompleteResults?: boolean;
}

export interface PublicListOptions {
  /** Exactly one lookup field the type publishes, and the value to list by, for example `{ city: 'Lisbon' }`. */
  by: Record<string, string | number | boolean>;
  /** Page size, 1 to 40 (the API's default is 20). */
  limit?: number;
  /** The `nextCursor` of the previous page. */
  cursor?: string;
}

export interface PublicNear {
  lat: number | string;
  lon: number | string;
  /** Whole metres, 1 to 200000. */
  radius: number;
}

/**
 * A range filter on a filterable `number`, `date`, `instant`, or (in `text` search) `string` or `enum` field. `from` and `to` are sent as
 * `filter.<field>.from` and `filter.<field>.to` (both inclusive; either alone is open on the other side; a range with no bound and no `ne`
 * throws a `RangeError` rather than search unfiltered). `gt` and `lt` are bounds that
 * leave their own value out, sent as `filter.<field>.gt` and `filter.<field>.lt`, in place of `from` and `to` (sending `from` with `gt`, or
 * `to` with `lt`, throws a `RangeError`); on a `date` field `gt` starts the day after its day and `lt` ends the day before. A filterable
 * `string` or `enum` field takes a range in `text` search only, its values compared by Unicode code point; a string bound is 1 to 128
 * characters and may contain letters and digits of any alphabet, `_`, `.` and `-` (not first); a value with spaces or other characters
 * cannot be used as a bound, and nor can one that reads as a number (a zero-padded code
 * such as `02134` included, and `inf` or `nan`), a date (`YYYY-MM-DD`), an IPv4 address or `true`/`false` (the server refuses it; bounds are compared
 * in their composed Unicode form, NFC). `ne` leaves one value out of the range, sent as `filter.<field>.ne`. A number bound is a plain
 * decimal in its shortest form, at most 15 digits before and 15 after the point: a `number` that would print otherwise (`1e21`,
 * `0.1 + 0.2`) throws a `RangeError`, so round it first. A date bound is a calendar day, `YYYY-MM-DD`, in UTC (`to` includes the whole
 * day). An `instant` bound is a moment in UTC to the millisecond, `YYYY-MM-DDTHH:MM:SS.sssZ`; both bounds are inclusive, so a whole day
 * runs from its first millisecond to its last, `T23:59:59.999Z`. In JavaScript, `new Date().toISOString()` gives a moment in this spelling,
 * and `new Date('2026-11-20T00:00:00.000Z').toISOString()` is the first moment of 20 November UTC; the last is `2026-11-20T23:59:59.999Z`.
 * If the type sets `publicView.cacheSeconds` above 0, the edge cache keeps the answer to an identical search for up to that long. A page
 * flagged `incompleteResults` is cached only if it has results and is flagged because more than 2,000 index entries match. A bound that
 * changes on every request, such as the current millisecond, makes every search different, so it never hits the cache. Round such a bound,
 * for example to the start of the hour.
 */
export interface PublicRange {
  from?: string | number;
  to?: string | number;
  gt?: string | number;
  lt?: string | number;
  ne?: string | number | boolean;
  in?: never;
  nin?: never;
}

/**
 * A set filter on a filterable `string`, `enum`, `number` or `instant` field, sent as `filter.<field>.in=a,b`: a result matches any value in the set.
 * 1 to 25 values; the client sorts them and drops duplicates (the server takes one spelling only): by value when every value is a plain
 * decimal in its shortest form (no leading or trailing zero, no plus sign, no `-0`), otherwise in character-code order. A value cannot be empty or contain a comma; a number value follows the same rule as a
 * {@link PublicRange} bound. Either rule broken throws a `RangeError` before any request.
 */
export interface PublicSet {
  in: ReadonlyArray<string> | ReadonlyArray<number>;
  nin?: never;
  ne?: never;
  from?: never;
  to?: never;
  gt?: never;
  lt?: never;
}

/**
 * An exclusion filter: `{ ne: value }` is sent as `filter.<field>.ne` and leaves out the records whose value is `value`, on a filterable
 * `string`, `enum`, `number`, `instant` or `boolean` field; `{ nin: [a, b] }` is sent as `filter.<field>.nin` and leaves out the records
 * whose value is any of them, on a filterable `string`, `enum`, `number` or `instant` field, under the rules of a {@link PublicSet}
 * (the client sorts the values and drops duplicates). A record with no value for the field is kept. Not on a `date` or `array` field.
 */
export type PublicExclusion =
  | { ne: string | number | boolean; nin?: never; in?: never; from?: never; to?: never; gt?: never; lt?: never }
  | { nin: ReadonlyArray<string> | ReadonlyArray<number>; ne?: never; in?: never; from?: never; to?: never; gt?: never; lt?: never };

export interface PublicSearchOptions {
  /**
   * The text to search for, at most 512 characters and 32 words (a word is a run of letters and digits: any other character separates words). It is optional with `near`, with `sortBy`, with at least one filter or with `publishedAfter`/`publishedBefore`. With `near`,
   * results come nearest first. With `sortBy`, they come in that field's order. With a filter, they come in a fixed order, the same on
   * every page, while at most 2,000 index entries match and no search limit stops the search. A blank `q` is not sent.
   */
  q?: string;
  /** `text`, `semantic` or `hybrid`: one the type offers. With `sortBy` it is `text`. */
  mode?: 'text' | 'semantic' | 'hybrid';
  /**
   * How the words of `q` match in a `text` or `hybrid` search: `'or'` (any word, the default), `'and'` (every word) or `'phrase'` (the
   * words in order). Needs `q`; not on a `semantic` search.
   */
  textMode?: 'or' | 'and' | 'phrase';
  /** With `textMode: 'phrase'` only: how many positions apart the words may be, 0 to 10 (default 0, adjacent). */
  slop?: number;
  /**
   * `'en'` (the default) leaves common English words such as "and" and "the" out of an `'or'` or `'and'` match; `'none'` keeps every
   * word. Needs `q`; not with `'phrase'`, which always keeps every word.
   */
  stopwords?: 'en' | 'none';
  /**
   * `true` also matches other forms of the words of `q` (`dog` finds `dogs`), in records indexed with a stemmed copy; `false` matches
   * them as written. Left out, a `text` search stems and a `hybrid` one does not. Needs `q`; not on a `semantic` search (name the
   * `mode`: when it is left out and the type's first mode is `semantic`, the refusal comes after the request is counted toward the
   * key's rate limit).
   */
  stemming?: boolean;
  /**
   * `true` adds `highlights` to each result: where the words of `q` appear in its public text fields, matched as the search matched
   * them. Needs `q`; not on a `semantic` search (name the `mode`, as for `stemming`).
   */
  highlight?: boolean;
  /**
   * On a `semantic` or `hybrid` search: the lowest semantic similarity a result may have, 0.15 (the default) to 1, with at most 2 decimal
   * places (for example `0.25`; a computed value such as `0.1 + 0.2` is refused). It can only raise the floor. Needs `q`; not with `sortBy`.
   */
  minSimilarity?: number;
  /**
   * On a `hybrid` search: how much of the keyword match is kept, as the lowest fraction (0 to 1, default 0.3) of the best keyword match's
   * relevance, with at most 2 decimal places (for example `0.25`). Below 0.3 it keeps more keyword matches (0 keeps every one), above it
   * fewer, and it can change the order of the results. Needs `q`; not with `sortBy`.
   */
  minTextRelevance?: number;
  /**
   * Only records published at or after this instant. A `Date`, or a string in a spelling the route takes:
   * `YYYY-MM-DDTHH:MM:SS.sssZ` (what `Date.prototype.toISOString()` returns) or, on a whole second, `YYYY-MM-DDTHH:MM:SSZ` (how a
   * result's `publishedAt` is spelled on a whole second, so a served value can be sent back as is). Inclusive. Works with or without
   * `q`; with no `q` it filters a listing of the type's records in no meaningful order, of which at most the first 240 can be paged.
   * A type not prepared for it answers `400` `PUBLIC_SEARCH_WINDOW_NOT_READY`.
   */
  publishedAfter?: Date | string;
  /** Only records published at or before this instant; the same spelling and rules as {@link PublicSearchOptions.publishedAfter}. */
  publishedBefore?: Date | string;
  near?: PublicNear;
  /**
   * `'include'` keeps the records with no location in a search near a place, beside those within the radius: they keep their place in
   * the usual order and carry no `distanceMeters`. Needs `near` and `q`.
   */
  unlocated?: 'include';
  /**
   * Filters on fields the type marks filterable: a value is sent as `filter.<field>` (at most 128 characters); a {@link PublicRange} as
   * `filter.<field>.from`, `.gt`, `.to` and `.lt`, with `filter.<field>.ne` when it also has `ne`; a {@link PublicSet} as `filter.<field>.in`; a
   * {@link PublicExclusion} as `filter.<field>.ne` or `filter.<field>.nin` (at most five range, set or exclusion fields per search, and at
   * most 100 filter values in all: each value, range bound and `ne` counts as one, and so does each value of a set).
   */
  filters?: Record<string, string | number | boolean | PublicRange | PublicSet | PublicExclusion>;
  /**
   * The id of a filterable `number`, `date` or `instant` field the type publishes; results come in that field's order, records without a
   * value last. At most 2,000 matches are put in order. If more match, or a search limit stops the search, the page carries
   * `incompleteResults: true`.
   */
  sortBy?: string;
  /** `'asc'` (the default) or `'desc'`. Needs `sortBy`. */
  order?: 'asc' | 'desc';
  /** How many results to skip, 0 to 200. For the next page, add the number of results you received to this value. */
  offset?: number;
  /** Page size, 1 to 40. */
  limit?: number;
}

/** Per-call options. */
export interface PublicRequestOptions {
  abortSignal?: AbortSignal;
}

export interface PublicClient {
  /** Which app context and API this client reads, and for which visitor: part of every cache key the hooks use. */
  readonly id: string;
  /** One public record by its public id. A missing, unpublished or foreign record is the same 404. */
  get(type: string, publicId: string, options?: PublicRequestOptions): Promise<PublicRecord>;
  /** One page of a type's public records, listed by one published lookup field. */
  list(type: string, options: PublicListOptions, requestOptions?: PublicRequestOptions): Promise<PublicRecordPage>;
  /** Every public record matching `options.by`, page after page, until the last. */
  listAll(type: string, options: Omit<PublicListOptions, 'cursor'>, requestOptions?: PublicRequestOptions): AsyncIterable<PublicRecord>;
  /** A search of a type's public records (the modes the type offers), optionally near a place, with filters, or ordered by a field. */
  search(type: string, options: PublicSearchOptions, requestOptions?: PublicRequestOptions): Promise<PublicSearchPage>;
}

const NOT_PUBLISHABLE = /^(sk|ssk|st)_/;

/** True in code that ships to visitors: a browser page, a Web Worker, or a React Native app. */
function isClientRuntime(): boolean {
  const g = globalThis as { window?: unknown; document?: unknown; navigator?: { product?: string }; importScripts?: unknown };
  if (typeof g.window !== 'undefined' && typeof g.document !== 'undefined') return true;
  if (g.navigator?.product === 'ReactNative') return true;
  return typeof g.importScripts === 'function';
}

/**
 * A window bound as the route spells it: a `Date` as `toISOString()` gives it; a string as given, for the server to judge. An invalid
 * `Date` is refused here, before any request, with its own message (not `toISOString()`'s "Invalid time value").
 */
function instantParam(value: Date | string): string {
  if (typeof value === 'string') return value;
  if (Number.isNaN(value.getTime())) throw new RangeError('publishedAfter and publishedBefore must be valid dates.');
  return value.toISOString();
}

/** A coordinate as the API wants it: a plain decimal with at most 6 decimal places, never exponent notation. */
export function formatCoordinate(value: number | string): string {
  if (typeof value === 'string') {
    if (!/^-?\d+(\.\d{1,6})?$/.test(value)) throw new RangeError('A coordinate string is a plain decimal with at most 6 decimal places.');
    return value;
  }
  if (!Number.isFinite(value)) throw new RangeError('A coordinate must be a finite number.');
  const fixed = value.toFixed(6).replace(/\.?0+$/, '');
  return fixed === '-0' ? '0' : fixed;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A server secret travels only over https; plain http only to this machine (local development). */
function assertSecretTransport(baseUrl: string): void {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError(`baseUrl is not a URL: ${baseUrl}`);
  }
  if (url.protocol === 'https:') return;
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return;
  throw new TypeError('A server key sends its secret only to an https: baseUrl (plain http: only to localhost).');
}

const TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Waits for the token, or ends with the signal's reason when the read is aborted first. The token request goes on: other reads may wait for it. */
function unlessAborted(token: Promise<string>, signal: AbortSignal | undefined): Promise<string> {
  if (!signal) return token;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason ?? new Error('aborted'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    void token.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/**
 * Runs each read with the visitor's token. Reads that start together share one token request, and the token is kept until the API says that
 * it has expired; then one new token is asked for and the read is tried once more. Every other failure goes to the caller.
 *
 * A token that names another visitor is never sent. That is a guard against mixing visitors (somebody else signed in meanwhile), so that no
 * answer is cached under the wrong one. It does not check the signature: only the API can say whether a token is genuine.
 */
function tokenReads(
  getToken: () => string | Promise<string>,
  visitor: string,
): <T>(read: (headers: Record<string, string>) => Promise<T>, signal?: AbortSignal) => Promise<T> {
  let current: Promise<string> | undefined;
  const request = (): Promise<string> => {
    const asked = (async () => {
      const token: unknown = await getToken();
      const rk = typeof token === 'string' && TOKEN_SHAPE.test(token) ? decodeJwtClaims(token)?.rk : undefined;
      // the value itself stays out of the message: it can be an error page, or somebody's token
      if (typeof rk !== 'string') throw new TypeError('getToken did not return a token.');
      if (rk !== visitor) throw new Error('getToken returned a token for another visitor. Create a new client when the visitor changes.');
      return token as string;
    })();
    current = asked;
    // a failed request is not kept: the next read asks again
    asked.catch(() => {
      if (current === asked) current = undefined;
    });
    return asked;
  };
  return async (read, signal) => {
    const used = current ?? request();
    const token = await unlessAborted(used, signal);
    try {
      return await read({ [PUBLIC_TOKEN_HEADER]: token });
    } catch (err) {
      if (statusCodeOf(err) !== 403 || errorCodeOf(err) !== 'PUBLIC_TOKEN_EXPIRED') throw err;
    }
    // another read may have asked for the new token already
    const next = current !== undefined && current !== used ? current : request();
    return read({ [PUBLIC_TOKEN_HEADER]: await unlessAborted(next, signal) });
  };
}

function toRecord(r: Vectros.PublicRecordResponse): PublicRecord {
  return {
    publicId: r.publicId ?? '',
    type: r.type ?? '',
    fields: (r.fields ?? {}) as Record<string, unknown>,
    ...(r.publishedAt !== undefined ? { publishedAt: r.publishedAt } : {}),
    ...(r.geoPrecision !== undefined ? { geoPrecision: r.geoPrecision } : {}),
    ...(r.distanceMeters !== undefined ? { distanceMeters: r.distanceMeters } : {}),
    // read through a cast: the generated response type of an older SDK does not name it
    ...((r as { highlights?: Record<string, Array<[number, number]>> }).highlights !== undefined
      ? { highlights: (r as { highlights?: Record<string, Array<[number, number]>> }).highlights }
      : {}),
  };
}

/**
 * Create a client for anonymous public reads, bound to one publishable key.
 *
 * ```ts
 * const pub = createPublicClient({ key: 'pub_...' });
 * const event = await pub.get('event', publicId);
 * const page = await pub.list('event', { by: { city: 'Lisbon' }, limit: 20 });
 * const near = await pub.search('event', { near: { lat: 38.72, lon: -9.14, radius: 2000 } });
 * ```
 */
export function createPublicClient(options: PublicClientOptions): PublicClient {
  const { key } = options;
  if (typeof key !== 'string' || key.length === 0) throw new TypeError('createPublicClient needs a publishable key (pub_... or pubs_...).');
  if (NOT_PUBLISHABLE.test(key)) {
    throw new TypeError(
      'createPublicClient takes a publishable key (pub_... or pubs_...), never an API key or token: those grant access to ' +
        'private data and must not be shipped to a page or an app.',
    );
  }
  const serverKey = key.startsWith('pubs_');
  if (!serverKey && !key.startsWith('pub_')) throw new TypeError('createPublicClient needs a publishable key (pub_... or pubs_...).');
  if (serverKey && !options.serverSecret) {
    throw new TypeError('A server key (pubs_...) needs its serverSecret; for a web page or an app, issue a browser key (pub_...).');
  }
  if (!serverKey && options.serverSecret) throw new TypeError('serverSecret belongs to a server key (pubs_...), not a browser key.');
  if (serverKey && isClientRuntime()) {
    throw new TypeError('A server key and its secret must stay on your server; in a web page or an app, use a browser key (pub_...).');
  }
  if ('tokenSecret' in options) {
    throw new TypeError('createPublicClient does not take a token secret: keep it on your server, sign the tokens there, and pass getToken.');
  }
  const { getToken, visitor } = options;
  if (serverKey && (getToken !== undefined || visitor !== undefined)) {
    throw new TypeError('getToken and visitor belong to a browser key (pub_...), not a server key.');
  }
  if ((getToken === undefined) !== (visitor === undefined)) throw new TypeError('getToken and visitor go together: pass both or neither.');
  if (getToken !== undefined && typeof getToken !== 'function') throw new TypeError('getToken is a function that returns the token.');
  if (visitor !== undefined && (typeof visitor !== 'string' || visitor === '')) throw new TypeError("visitor is the token's rk, a string that is not empty.");
  const baseUrl = (options.baseUrl ?? DEFAULT_PUBLIC_BASE_URL).replace(/\/+$/, '');
  if (serverKey) assertSecretTransport(baseUrl);

  const sdk = new VectrosClient({
    environment: baseUrl,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.timeoutInSeconds !== undefined ? { timeoutInSeconds: options.timeoutInSeconds } : {}),
    ...(options.serverSecret ? { headers: { [PUBLIC_SERVER_SECRET_HEADER]: options.serverSecret } } : {}),
  });
  const reads = (sdk as { public?: VectrosClient['public'] }).public;
  if (!reads) throw new Error('createPublicClient needs @vectros-ai/sdk 0.50.0 or later (the anonymous public reads).');

  const withToken: <T>(read: (headers: Record<string, string> | undefined) => Promise<T>, signal?: AbortSignal) => Promise<T> =
    getToken !== undefined && visitor !== undefined ? tokenReads(getToken, visitor) : (read) => read(undefined);

  const list: PublicClient['list'] = async (type, listOptions, requestOptions) => {
    const entries = Object.entries(listOptions.by ?? {});
    if (entries.length !== 1) throw new TypeError('list takes exactly one lookup field in `by`, for example { city: "Lisbon" }.');
    const [field, value] = entries[0] as [string, string | number | boolean];
    if (field === 'k' || field === 'limit' || field === 'cursor') throw new TypeError(`'${field}' cannot be a list field.`);
    const page = await withToken((headers) => reads.listPublicRecords(
      { type, k: key, ...(listOptions.limit !== undefined ? { limit: listOptions.limit } : {}), ...(listOptions.cursor ? { cursor: listOptions.cursor } : {}) },
      {
        queryParams: { [field]: String(value) },
        ...(headers ? { headers } : {}),
        ...(requestOptions?.abortSignal ? { abortSignal: requestOptions.abortSignal } : {}),
      },
    ), requestOptions?.abortSignal);
    return { data: (page.data ?? []).map(toRecord), nextCursor: page.nextCursor ?? null };
  };

  return {
    id: visitor === undefined ? `${baseUrl}|${key}` : `${baseUrl}|${key}|${visitor}`,
    async get(type, publicId, requestOptions) {
      const r = await withToken((headers) => reads.getPublicRecord(
        { type, publicId, k: key },
        { ...(headers ? { headers } : {}), ...(requestOptions?.abortSignal ? { abortSignal: requestOptions.abortSignal } : {}) },
      ), requestOptions?.abortSignal);
      return toRecord(r);
    },
    list,
    async *listAll(type, listOptions, requestOptions) {
      let cursor: string | undefined;
      for (;;) {
        const page = await list(type, { ...listOptions, ...(cursor ? { cursor } : {}) }, requestOptions);
        yield* page.data;
        if (!page.nextCursor) return;
        cursor = page.nextCursor;
      }
    },
    async search(type, searchOptions, requestOptions) {
      // a non-boolean (a string copied from a URL, null) would otherwise be sent by its truthiness: 'false' as true
      if (searchOptions.stemming !== undefined && typeof searchOptions.stemming !== 'boolean') {
        throw new TypeError('stemming is true or false.');
      }
      if (searchOptions.highlight !== undefined && typeof searchOptions.highlight !== 'boolean') {
        throw new TypeError('highlight is true or false.');
      }
      const near = searchOptions.near;
      const page = await withToken((headers) => reads.searchPublicRecords(
        {
          type,
          k: key,
          // a blank q is not sent: with filters it is a filter-only search, and the server refuses a q that is sent but empty
          ...(searchOptions.q !== undefined && searchOptions.q.trim() !== '' ? { q: searchOptions.q } : {}),
          ...(searchOptions.mode !== undefined ? { mode: searchOptions.mode } : {}),
          ...(searchOptions.offset !== undefined ? { offset: searchOptions.offset } : {}),
          ...(searchOptions.limit !== undefined ? { limit: searchOptions.limit } : {}),
          ...(near
            ? { 'near.lat': formatCoordinate(near.lat), 'near.lon': formatCoordinate(near.lon), 'near.radius': near.radius }
            : {}),
        },
        {
          ...(headers ? { headers } : {}),
          ...(requestOptions?.abortSignal ? { abortSignal: requestOptions.abortSignal } : {}),
          // `sortBy`, `order`, `textMode`, `slop`, `stopwords`, `stemming`, `highlight`, `minSimilarity`, `minTextRelevance`, `publishedAfter`, `publishedBefore` and `unlocated`
          // ride the raw query parameters, as the filters do: the generated request type of an older SDK does not name them
          ...(searchOptions.filters || searchOptions.sortBy !== undefined || searchOptions.order !== undefined
            || searchOptions.textMode !== undefined || searchOptions.slop !== undefined || searchOptions.stopwords !== undefined
            || searchOptions.stemming !== undefined || searchOptions.highlight !== undefined
            || searchOptions.minSimilarity !== undefined || searchOptions.minTextRelevance !== undefined
            || searchOptions.publishedAfter !== undefined || searchOptions.publishedBefore !== undefined
            || searchOptions.unlocated !== undefined
            ? {
                queryParams: {
                  ...(searchOptions.filters
                    ? Object.fromEntries(Object.entries(searchOptions.filters).flatMap(([f, v]) => filterParams(f, v)))
                    : {}),
                  ...(searchOptions.sortBy !== undefined ? { sortBy: searchOptions.sortBy } : {}),
                  ...(searchOptions.order !== undefined ? { order: searchOptions.order } : {}),
                  ...(searchOptions.textMode !== undefined ? { textMode: searchOptions.textMode } : {}),
                  ...(searchOptions.slop !== undefined ? { slop: String(searchOptions.slop) } : {}),
                  ...(searchOptions.stopwords !== undefined ? { stopwords: searchOptions.stopwords } : {}),
                  ...(searchOptions.stemming !== undefined ? { stemming: String(searchOptions.stemming) } : {}),
                  ...(searchOptions.highlight !== undefined ? { highlight: String(searchOptions.highlight) } : {}),
                  ...(searchOptions.minSimilarity !== undefined ? { minSimilarity: String(searchOptions.minSimilarity) } : {}),
                  ...(searchOptions.minTextRelevance !== undefined ? { minTextRelevance: String(searchOptions.minTextRelevance) } : {}),
                  ...(searchOptions.publishedAfter !== undefined ? { publishedAfter: instantParam(searchOptions.publishedAfter) } : {}),
                  ...(searchOptions.publishedBefore !== undefined ? { publishedBefore: instantParam(searchOptions.publishedBefore) } : {}),
                  ...(searchOptions.unlocated !== undefined ? { unlocated: searchOptions.unlocated } : {}),
                },
              }
            : {}),
        },
      ), requestOptions?.abortSignal);
      return { data: (page.data ?? []).map(toRecord), hasMore: page.hasMore ?? false, ...(page.incompleteResults !== undefined ? { incompleteResults: page.incompleteResults } : {}) };
    },
  };
}

const RANGE_NUMBER = /^-?(0|[1-9]\d{0,14})(\.\d{0,14}[1-9])?$/;

/** A range bound as sent: a string as given (the server checks it); a number only when it prints as the plain decimal the server takes. */
function rangeBound(field: string, v: string | number): string {
  if (typeof v === 'string') return v;
  const s = String(v);
  if (!Number.isFinite(v) || !RANGE_NUMBER.test(s)) {
    throw new RangeError(`The range bound ${s} of ${field} does not print as a plain decimal with at most 15 digits on each side of the point; round it first.`);
  }
  return s;
}

/**
 * A set's one spelling: unique values in ascending order. The order reads the values, as the server does: by value when every value is a
 * plain decimal (so `[9, 10]` on a field of codes is `9,10`), otherwise in UTF-16 code-unit order (the server's `String.compareTo`).
 */
function setParam(field: string, values: ReadonlyArray<string> | ReadonlyArray<number>): string {
  const list = Array.from(values as ReadonlyArray<string | number>).map((v) => {
    if (typeof v === 'number') {
      const s = String(v);
      if (!Number.isFinite(v) || !RANGE_NUMBER.test(s)) {
        throw new RangeError(`The set value ${s} of ${field} does not print as a plain decimal with at most 15 digits on each side of the point; round it first.`);
      }
      return s;
    }
    return v;
  });
  const unique = Array.from(new Set(list));
  if (unique.length === 0 || unique.length > 25) throw new RangeError(`The set on ${field} holds 1 to 25 values.`);
  for (const s of unique) {
    if (s === '' || s.includes(',') || s.length > 128 || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)) {
      throw new RangeError(`A value in the set on ${field} is empty, longer than 128 characters, holds a comma or a lone surrogate.`);
    }
  }
  const byValue = unique.every((s) => RANGE_NUMBER.test(s) && s !== '-0');
  return (byValue ? unique.sort(compareDecimal) : unique.sort()).join(',');
}

/**
 * Two shortest plain decimals compared exactly, as the server's BigDecimal does: a double holds fewer digits than the 15 + 15 allowed,
 * so `Number()` would call `100000000000000.001` and `100000000000000.002` equal.
 */
function compareDecimal(a: string, b: string): number {
  const negA = a.startsWith('-');
  const negB = b.startsWith('-');
  if (negA !== negB) return negA ? -1 : 1;
  const [ai = '', af = ''] = (negA ? a.slice(1) : a).split('.');
  const [bi = '', bf = ''] = (negB ? b.slice(1) : b).split('.');
  let c = ai.length !== bi.length ? ai.length - bi.length : ai < bi ? -1 : ai > bi ? 1 : 0;
  if (c === 0) {
    const width = Math.max(af.length, bf.length);
    const x = af.padEnd(width, '0');
    const y = bf.padEnd(width, '0');
    c = x < y ? -1 : x > y ? 1 : 0;
  }
  return negA ? -c : c;
}

/** The keys a filter object may carry. */
const FILTER_KEYS = ['from', 'to', 'gt', 'lt', 'ne', 'in', 'nin'];

/**
 * The value of an exclusion as sent: a number in the one plain-decimal spelling the server takes, a boolean as `true` or `false`, a string
 * as given. A value the server cannot take (empty, over 128 characters, a lone surrogate, not a string, number or boolean) throws a
 * `RangeError` before any request.
 */
function excludedValue(field: string, v: unknown): string {
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'number') {
    const s = String(v);
    if (!Number.isFinite(v) || !RANGE_NUMBER.test(s) || s === '-0') {
      throw new RangeError(`The excluded value ${s} of ${field} does not print as a plain decimal with at most 15 digits on each side of the point; round it first.`);
    }
    return s;
  }
  if (typeof v !== 'string' || v === '' || v.length > 128 || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(v)) {
    throw new RangeError(`The excluded value of ${field} is not a string of 1 to 128 characters, a number or a boolean.`);
  }
  return v;
}

/**
 * One filter as its query parameters: a value is `filter.<field>`; a range is `filter.<field>.from` or `.gt` and/or `filter.<field>.to` or
 * `.lt`, with `filter.<field>.ne` when it also leaves out one value; a set `filter.<field>.in`; an exclusion `filter.<field>.ne` or
 * `filter.<field>.nin`.
 */
function filterParams(
  field: string,
  value: string | number | boolean | PublicRange | PublicSet | PublicExclusion,
): Array<[string, string]> {
  if (typeof value === 'object' && value !== null) {
    // one kind of filter per field, except a range with ne: an object that mixes others, or names a key the client does not know (a
    // misspelt bound), would otherwise send less than it says and widen the answer. A bound, in or nin that is null or undefined is
    // absent; an ne that is null is refused (there is no null value to exclude).
    const v = value as Record<string, unknown>;
    const unknown = Object.keys(v).filter((k) => v[k] !== undefined && !FILTER_KEYS.includes(k));
    if (unknown.length > 0) throw new RangeError(`The filter on ${field} has keys the client does not know: ${unknown.join(', ')}.`);
    const ranged = ['from', 'to', 'gt', 'lt'].some((k) => v[k] != null);
    const kinds = ['in', 'nin'].filter((k) => v[k] != null).length + (ranged || v.ne !== undefined ? 1 : 0);
    if (kinds > 1) throw new RangeError(`The filter on ${field} mixes in, nin, ne and a range; send one of them (only a range and ne go together).`);
    if (v.from != null && v.gt != null) throw new RangeError(`The range on ${field} has both from and gt; send one.`);
    if (v.to != null && v.lt != null) throw new RangeError(`The range on ${field} has both to and lt; send one.`);
    if (v.in != null) return [[`filter.${field}.in`, setParam(field, (value as PublicSet).in)]];
    if (v.nin != null) return [[`filter.${field}.nin`, setParam(field, v.nin as ReadonlyArray<string> | ReadonlyArray<number>)]];
  }
  if (typeof value === 'object' && value !== null) {
    const r = value as PublicRange;
    const out: Array<[string, string]> = [];
    if (r.from != null) out.push([`filter.${field}.from`, rangeBound(field, r.from)]);
    if (r.gt != null) out.push([`filter.${field}.gt`, rangeBound(field, r.gt)]);
    if (r.to != null) out.push([`filter.${field}.to`, rangeBound(field, r.to)]);
    if (r.lt != null) out.push([`filter.${field}.lt`, rangeBound(field, r.lt)]);
    if (out.length === 0 && r.ne === undefined) throw new RangeError(`The range on ${field} has neither from nor to.`);
    if (r.ne !== undefined) out.push([`filter.${field}.ne`, excludedValue(field, r.ne)]);
    return out;
  }
  return [[`filter.${field}`, String(value)]];
}
