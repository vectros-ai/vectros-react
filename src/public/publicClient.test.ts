// ---------------------------------------------------------------------------
// createPublicClient tests — the real SDK client over a recording fetch: what goes on the wire (the key as `k`,
// no Authorization header, the list field as a query parameter, near.* as plain decimals, the server secret header),
// the refusals of credentials that do not belong on a public client, paging, and error pass-through.
// ---------------------------------------------------------------------------

import { describe, expect, it, vi } from 'vitest';

import { createPublicClient, formatCoordinate, PUBLIC_SERVER_SECRET_HEADER, PUBLIC_TOKEN_HEADER, type PublicExclusion, type PublicRange, type PublicSet } from './publicClient';
import { errorCodeOf, statusCodeOf } from '../lib/apiError';
import setOrderVectors from './set-order-vectors.json';

interface Call { url: URL; headers: Record<string, string> }

function recorder(answers: Array<{ status?: number; body: unknown }>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  let i = 0;
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k.toLowerCase()] = v; });
    calls.push({ url: new URL(String(input instanceof Request ? input.url : input)), headers });
    const a = answers[Math.min(i++, answers.length - 1)] as { status?: number; body: unknown };
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetch: f, calls };
}

/** Run `fn` as on a server: no `window` or `document` (the test environment is a browser one). */
async function onServer<T>(fn: () => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const saved = { window: Object.getOwnPropertyDescriptor(g, 'window'), document: Object.getOwnPropertyDescriptor(g, 'document') };
  Object.defineProperty(g, 'window', { value: undefined, configurable: true, writable: true });
  Object.defineProperty(g, 'document', { value: undefined, configurable: true, writable: true });
  try {
    return await fn();
  } finally {
    for (const [k, d] of Object.entries(saved)) if (d) Object.defineProperty(g, k, d);
  }
}

const REC = { publicId: 'p1', type: 'event', fields: { title: 'Beach cleanup' }, publishedAt: '2026-11-14T00:00:00Z' };

describe('createPublicClient: refusals', () => {
  it('refuses an API key or token, naming why', () => {
    for (const key of ['sk_live_abc', 'ssk_test_abc', 'st_abc']) {
      expect(() => createPublicClient({ key })).toThrow(/never an API key or token/);
    }
  });
  it('refuses an empty or unknown key, a server key without its secret, and a secret on a browser key', () => {
    expect(() => createPublicClient({ key: '' })).toThrow(/publishable key/);
    expect(() => createPublicClient({ key: 'abc' })).toThrow(/publishable key/);
    expect(() => createPublicClient({ key: 'pubs_abc' })).toThrow(/needs its serverSecret|must stay on your server/);
    expect(() => createPublicClient({ key: 'pub_abc', serverSecret: 's' })).toThrow(/belongs to a server key/);
  });
  it('refuses a server key in a React Native app and in a Web Worker', async () => {
    await onServer(async () => {
      const g = globalThis as Record<string, unknown>;
      const nav = Object.getOwnPropertyDescriptor(g, 'navigator');
      Object.defineProperty(g, 'navigator', { value: { product: 'ReactNative' }, configurable: true, writable: true });
      try {
        expect(() => createPublicClient({ key: 'pubs_abc', serverSecret: 's' })).toThrow(/web page or an app/);
      } finally {
        if (nav) Object.defineProperty(g, 'navigator', nav);
      }
      g.importScripts = () => undefined;
      try {
        expect(() => createPublicClient({ key: 'pubs_abc', serverSecret: 's' })).toThrow(/web page or an app/);
      } finally {
        delete g.importScripts;
      }
    });
  });

  it('refuses a server key inside a browser page (this test environment is one), and accepts it on a server', async () => {
    expect(() => createPublicClient({ key: 'pubs_abc', serverSecret: 's' })).toThrow(/must stay on your server/);
    await onServer(async () => {
      expect(() => createPublicClient({ key: 'pubs_abc', serverSecret: 's' })).not.toThrow();
      expect(() => createPublicClient({ key: 'pubs_abc' })).toThrow(/needs its serverSecret/);
    });
  });

  it('sends a server secret only to an https: baseUrl, or plain http: on this machine', async () => {
    await onServer(async () => {
      const make = (baseUrl: string) => () => createPublicClient({ key: 'pubs_abc', serverSecret: 's', baseUrl });
      expect(make('https://api.example.test')).not.toThrow();
      expect(make('http://localhost:8080')).not.toThrow();
      expect(make('http://127.0.0.1:3000/')).not.toThrow();
      expect(make('http://[::1]:3000')).not.toThrow();
      expect(make('http://api.example.test')).toThrow(/only to an https: baseUrl/);
      expect(make('http://localhost.example.test')).toThrow(/only to an https: baseUrl/);
      expect(make('ftp://api.example.test')).toThrow(/only to an https: baseUrl/);
      expect(make('not a url')).toThrow(/not a URL/);
    });
    // a browser key carries no secret, so any baseUrl is its owner's choice
    expect(() => createPublicClient({ key: 'pub_abc', baseUrl: 'http://api.example.test' })).not.toThrow();
  });
});

describe('createPublicClient: the reads', () => {
  it('get sends the key as k, no Authorization header, to the default production API', async () => {
    const r = recorder([{ body: REC }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    const rec = await pub.get('event', 'p1');
    expect(pub.id).toBe('https://api.vectros.ai|pub_abc');
    expect(rec).toEqual(REC);
    const call = r.calls[0] as Call;
    expect(call.url.origin).toBe('https://api.vectros.ai');
    expect(call.url.pathname).toBe('/v1/public/records/event/p1');
    expect(call.url.searchParams.get('k')).toBe('pub_abc');
    expect(call.headers.authorization).toBeUndefined();
  });

  it('list sends the one lookup field as a query parameter and returns the cursor; listAll pages to the end', async () => {
    const r = recorder([
      { body: { data: [REC], nextCursor: 'c2' } },
      { body: { data: [], nextCursor: 'c3' } },
      { body: { data: [{ ...REC, publicId: 'p2' }], nextCursor: null } },
    ]);
    const pub = createPublicClient({ key: 'pub_abc', baseUrl: 'https://api.example.test/', fetch: r.fetch });
    const all: string[] = [];
    for await (const rec of pub.listAll('event', { by: { city: 'Lisbon' }, limit: 1 })) all.push(rec.publicId);
    expect(all).toEqual(['p1', 'p2']);
    expect(r.calls.map((c) => c.url.searchParams.get('cursor'))).toEqual([null, 'c2', 'c3']);
    for (const c of r.calls) {
      expect(c.url.origin).toBe('https://api.example.test');
      expect(c.url.searchParams.get('city')).toBe('Lisbon');
      expect(c.url.searchParams.get('limit')).toBe('1');
    }
  });

  it('list refuses zero or two fields in `by`, and a reserved name', async () => {
    const pub = createPublicClient({ key: 'pub_abc', fetch: recorder([{ body: {} }]).fetch });
    await expect(pub.list('event', { by: {} })).rejects.toThrow(/exactly one lookup field/);
    await expect(pub.list('event', { by: { a: 1, b: 2 } })).rejects.toThrow(/exactly one lookup field/);
    await expect(pub.list('event', { by: { k: 'x' } })).rejects.toThrow(/cannot be a list field/);
  });

  it('search sends near.* as plain decimals and keeps distances', async () => {
    const r = recorder([{ body: { data: [{ ...REC, distanceMeters: 330 }], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    const page = await pub.search('event', { q: 'beach', mode: 'text', near: { lat: 38.72230001, lon: -9.1393, radius: 2000 }, limit: 5 });
    expect(page).toEqual({ data: [{ ...REC, distanceMeters: 330 }], hasMore: false });
    const call = r.calls[0] as Call;
    const q = call.url.searchParams;
    expect(call.url.pathname).toBe('/v1/public/search');
    expect([q.get('type'), q.get('q'), q.get('mode'), q.get('near.lat'), q.get('near.lon'), q.get('near.radius'), q.get('limit')])
      .toEqual(['event', 'beach', 'text', '38.7223', '-9.1393', '2000', '5']);
  });

  it('search sends each filter as filter.<field>', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: 'beach', filters: { city: 'Lisbon', free: true } });
    const q = (r.calls[0] as Call).url.searchParams;
    expect([q.get('filter.city'), q.get('filter.free')]).toEqual(['Lisbon', 'true']);
  });

  it('search with a blank q sends no q parameter', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }, { body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: '', filters: { city: 'Lisbon' } });
    await pub.search('event', { q: '   ', filters: { city: 'Lisbon' } });
    for (const call of r.calls as Call[]) expect(call.url.searchParams.has('q')).toBe(false);
  });

  it('search with filters and no q sends no q parameter', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { filters: { city: 'Lisbon' } });
    const q = (r.calls[0] as Call).url.searchParams;
    expect([q.has('q'), q.get('filter.city')]).toEqual([false, 'Lisbon']);
  });

  it('search sends a range as filter.<field>.from and .to, and a one-sided range as one parameter', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: 'beach', filters: { price: { from: 10, to: 20.5 }, day: { to: '2026-01-31' }, city: 'Lisbon', open: { from: null, to: -0 } as unknown as PublicRange } });
    const q = (r.calls[0] as Call).url.searchParams;
    expect([q.get('filter.price.from'), q.get('filter.price.to'), q.get('filter.day.to'), q.get('filter.city')])
      .toEqual(['10', '20.5', '2026-01-31', 'Lisbon']);
    expect([q.has('filter.day.from'), q.has('filter.price'), q.has('filter.day'), q.has('filter.open.from')]).toEqual([false, false, false, false]);
    expect(q.get('filter.open.to')).toBe('0');
  });

  it('search sends an instant filter, a range and a set as the spelled moments, and sortBy and order as query parameters', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }, { body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    const first = new Date('2026-11-20T00:00:00.000Z').toISOString();
    await pub.search('event', {
      filters: {
        startsAt: { from: first, to: '2026-11-20T23:59:59.999Z' },
        endsAt: '2026-11-20T09:30:00.000Z',
        shifts: { in: ['2026-11-25T12:00:00.000Z', '2026-11-22T08:00:00.000Z'] },
      },
      sortBy: 'startsAt',
      order: 'desc',
    });
    const q = (r.calls[0] as Call).url.searchParams;
    expect([q.get('filter.startsAt.from'), q.get('filter.startsAt.to'), q.get('filter.endsAt'), q.get('filter.shifts.in')])
      .toEqual(['2026-11-20T00:00:00.000Z', '2026-11-20T23:59:59.999Z', '2026-11-20T09:30:00.000Z', '2026-11-22T08:00:00.000Z,2026-11-25T12:00:00.000Z']);
    expect([q.get('sortBy'), q.get('order'), q.has('q')]).toEqual(['startsAt', 'desc', false]);
    await pub.search('event', { q: 'beach', sortBy: 'price' });
    const plain = (r.calls[1] as Call).url.searchParams;
    expect([plain.get('sortBy'), plain.has('order'), plain.get('q')]).toEqual(['price', false, 'beach']);
  });

  it('search sends textMode, slop and stopwords as query parameters, and none of them when they are not set', async () => {
    const r = recorder([
      { body: { data: [], hasMore: false } },
      { body: { data: [], hasMore: false } },
      { body: { data: [], hasMore: false } },
    ]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: 'rock and roll', textMode: 'phrase', slop: 2 });
    const phrase = (r.calls[0] as Call).url.searchParams;
    expect([phrase.get('q'), phrase.get('textMode'), phrase.get('slop'), phrase.has('stopwords')]).toEqual(['rock and roll', 'phrase', '2', false]);
    await pub.search('event', { q: 'beach and sea', textMode: 'and', stopwords: 'none' });
    const and = (r.calls[1] as Call).url.searchParams;
    expect([and.get('textMode'), and.get('stopwords'), and.has('slop')]).toEqual(['and', 'none', false]);
    await pub.search('event', { q: 'beach' });
    const plain = (r.calls[2] as Call).url.searchParams;
    expect([plain.has('textMode'), plain.has('slop'), plain.has('stopwords')]).toEqual([false, false, false]);
  });

  it('search sends stemming as true or false, and no stemming when it is not set', async () => {
    const r = recorder([
      { body: { data: [], hasMore: false } },
      { body: { data: [], hasMore: false } },
      { body: { data: [], hasMore: false } },
    ]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: 'dog', mode: 'hybrid', stemming: true });
    const on = (r.calls[0] as Call).url.searchParams;
    expect([on.get('q'), on.get('mode'), on.getAll('stemming')]).toEqual(['dog', 'hybrid', ['true']]);
    await pub.search('event', { q: 'dogs', mode: 'text', stemming: false });
    expect((r.calls[1] as Call).url.searchParams.getAll('stemming')).toEqual(['false']);
    await pub.search('event', { q: 'dog' });
    expect((r.calls[2] as Call).url.searchParams.has('stemming')).toBe(false);
  });

  it('search sends stemming beside the other raw options, and none when only the others are set', async () => {
    const r = recorder([
      { body: { data: [], hasMore: false } },
      { body: { data: [], hasMore: false } },
    ]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: 'dog', stopwords: 'none', textMode: 'and', stemming: true });
    const both = (r.calls[0] as Call).url.searchParams;
    expect([both.get('stopwords'), both.get('textMode'), both.get('stemming')]).toEqual(['none', 'and', 'true']);
    await pub.search('event', { q: 'dog', stopwords: 'none' });
    const others = (r.calls[1] as Call).url.searchParams;
    expect([others.get('stopwords'), others.has('stemming')]).toEqual(['none', false]);
  });

  it('search refuses a stemming that is not a boolean before any request, rather than sending it by truthiness', async () => {
    const r = recorder([]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    for (const bad of ['false', 'true', 1, 0, null]) {
      await expect(pub.search('event', { q: 'dog', stemming: bad as unknown as boolean })).rejects.toThrow(TypeError);
    }
    expect(r.calls).toEqual([]);
  });

  it('search sends highlight as true or false, and no highlight when it is not set', async () => {
    const r = recorder([
      { body: { data: [], hasMore: false } },
      { body: { data: [], hasMore: false } },
      { body: { data: [], hasMore: false } },
    ]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: 'beach', highlight: true });
    expect((r.calls[0] as Call).url.searchParams.getAll('highlight')).toEqual(['true']);
    await pub.search('event', { q: 'beach', highlight: false, stemming: true });
    const both = (r.calls[1] as Call).url.searchParams;
    expect([both.getAll('highlight'), both.get('stemming')]).toEqual([['false'], 'true']);
    await pub.search('event', { q: 'beach' });
    expect((r.calls[2] as Call).url.searchParams.has('highlight')).toBe(false);
  });

  it('search refuses a highlight that is not a boolean before any request, rather than sending it by truthiness', async () => {
    const r = recorder([]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    for (const bad of ['false', 'true', 1, 0, null]) {
      await expect(pub.search('event', { q: 'beach', highlight: bad as unknown as boolean })).rejects.toThrow(TypeError);
    }
    expect(r.calls).toEqual([]);
  });

  it('search returns each result\'s highlights as served, and none when the server sends none', async () => {
    const highlights = { title: [[2, 7]] };
    const r = recorder([
      { body: { data: [{ ...REC, highlights }, { ...REC, highlights: {} }, REC], hasMore: false } },
    ]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    const page = await pub.search('event', { q: 'beach', highlight: true });
    expect(page.data[0]?.highlights).toEqual(highlights);
    expect(page.data[1]?.highlights).toEqual({});
    expect(page.data[2] && 'highlights' in page.data[2]).toBe(false);
  });

  it('search sends minSimilarity and minTextRelevance as query parameters, and neither when they are not set', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }, { body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: 'the sea', mode: 'hybrid', minSimilarity: 0.5, minTextRelevance: 0.25 });
    const set = (r.calls[0] as Call).url.searchParams;
    expect([set.get('minSimilarity'), set.get('minTextRelevance')]).toEqual(['0.5', '0.25']);
    await pub.search('event', { q: 'the sea' });
    const plain = (r.calls[1] as Call).url.searchParams;
    expect([plain.has('minSimilarity'), plain.has('minTextRelevance')]).toEqual([false, false]);
  });

  it('search sends publishedAfter and publishedBefore in the route\'s one instant spelling, from a Date or a string, and neither when unset', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }, { body: { data: [], hasMore: false } }, { body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { publishedAfter: new Date(Date.UTC(2026, 10, 20)), publishedBefore: '2026-11-20T23:59:59.999Z' });
    const set = (r.calls[0] as Call).url.searchParams;
    expect([set.get('publishedAfter'), set.get('publishedBefore')]).toEqual(['2026-11-20T00:00:00.000Z', '2026-11-20T23:59:59.999Z']);
    await pub.search('event', { q: 'beach', publishedBefore: 'yesterday' });
    expect((r.calls[1] as Call).url.searchParams.get('publishedBefore')).toBe('yesterday');
    await pub.search('event', { q: 'beach' });
    const plain = (r.calls[2] as Call).url.searchParams;
    expect([plain.has('publishedAfter'), plain.has('publishedBefore')]).toEqual([false, false]);
  });

  it('search refuses an invalid Date window bound before any request, and passes a whole-second string through', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await expect(pub.search('event', { publishedAfter: new Date('not a date') })).rejects.toThrow(RangeError);
    await expect(pub.search('event', { publishedBefore: new Date(Number.NaN) })).rejects.toThrow('must be valid dates');
    expect(r.calls.length).toBe(0);
    await pub.search('event', { publishedAfter: '2026-11-20T09:30:00Z' });
    expect((r.calls[0] as Call).url.searchParams.get('publishedAfter')).toBe('2026-11-20T09:30:00Z');
  });

  it('search sends a threshold of 0 and of 1 as "0" and "1"', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: 'the sea', mode: 'hybrid', minSimilarity: 1, minTextRelevance: 0 });
    const q = (r.calls[0] as Call).url.searchParams;
    expect([q.get('minSimilarity'), q.get('minTextRelevance')]).toEqual(['1', '0']);
  });

  it('search sends slop 0 as "0", and an out-of-range slop as given, for the server to refuse', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }, { body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: 'rock and roll', textMode: 'phrase', slop: 0 });
    expect((r.calls[0] as Call).url.searchParams.get('slop')).toBe('0');
    await pub.search('event', { q: 'rock and roll', textMode: 'phrase', slop: 11 });
    expect((r.calls[1] as Call).url.searchParams.get('slop')).toBe('11');
  });

  it('search without sortBy and order sends neither', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: 'beach', filters: { city: 'Lisbon' } });
    const q = (r.calls[0] as Call).url.searchParams;
    expect([q.has('sortBy'), q.has('order')]).toEqual([false, false]);
  });

  it('search refuses, before any request, a range with no bound and a number bound the server would refuse', async () => {
    const r = recorder([]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    for (const range of [{}, { from: undefined }, { to: null }] as unknown as PublicRange[]) {
      await expect(pub.search('event', { q: 'x', filters: { price: range } })).rejects.toThrow(RangeError);
    }
    for (const bad of [1e21, 1e-7, 0.1 + 0.2, Number.MAX_SAFE_INTEGER, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(pub.search('event', { q: 'x', filters: { price: { from: bad } } })).rejects.toThrow(RangeError);
    }
    expect(r.calls).toHaveLength(0);
  });

  it('search sends a set as one filter.<field>.in parameter, sorted and without duplicates', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: 'beach', filters: { city: { in: ['York', 'Leeds', 'York', 'Bath'] }, price: { in: [10, -2.5, 3] } } });
    const q = (r.calls[0] as Call).url.searchParams;
    expect([q.get('filter.city.in'), q.get('filter.price.in')]).toEqual(['Bath,Leeds,York', '-2.5,3,10']);
    expect([q.has('filter.city'), q.has('filter.price')]).toEqual([false, false]);
  });

  it('search sends an exclusion as filter.<field>.ne or filter.<field>.nin, the set sorted and without duplicates', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', {
      filters: { status: { ne: 'cancelled' }, seats: { ne: 3 }, free: { ne: true }, city: { nin: ['York', 'Leeds', 'York'] }, price: { nin: [10, -2.5] } },
    });
    const q = (r.calls[0] as Call).url.searchParams;
    expect([q.get('filter.status.ne'), q.get('filter.seats.ne'), q.get('filter.free.ne')]).toEqual(['cancelled', '3', 'true']);
    expect([q.get('filter.city.nin'), q.get('filter.price.nin')]).toEqual(['Leeds,York', '-2.5,10']);
    expect([q.has('filter.status'), q.has('filter.city'), q.has('q')]).toEqual([false, false, false]);
  });

  it('search sends exclusive bounds as filter.<field>.gt and .lt, a string range as given, and a range with ne as its bounds and ne', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', {
      q: 'beach',
      mode: 'text',
      filters: {
        price: { gt: 10, lt: 20.5 },
        seats: { from: 1, lt: 9, ne: 4 },
        postcode: { from: 'LS1', lt: 'LS3' },
        day: { gt: '2026-01-01' },
      },
    });
    const q = (r.calls[0] as Call).url.searchParams;
    expect([q.get('filter.price.gt'), q.get('filter.price.lt')]).toEqual(['10', '20.5']);
    expect([q.get('filter.seats.from'), q.get('filter.seats.lt'), q.get('filter.seats.ne')]).toEqual(['1', '9', '4']);
    expect([q.get('filter.postcode.from'), q.get('filter.postcode.lt')]).toEqual(['LS1', 'LS3']);
    expect(q.get('filter.day.gt')).toBe('2026-01-01');
    expect([q.has('filter.price.from'), q.has('filter.price.to'), q.has('filter.day.lt')]).toEqual([false, false, false]);
  });

  it('search sends a set of 25 values, and refuses an exclusive bound the server would refuse before any request', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    const values = Array.from({ length: 25 }, (_, i) => i + 1);
    await pub.search('event', { q: 'x', filters: { n: { in: values } } });
    expect((r.calls[0] as Call).url.searchParams.get('filter.n.in')).toBe(values.join(','));
    await expect(pub.search('event', { q: 'x', filters: { n: { gt: 1e21 } } })).rejects.toThrow(RangeError);
    await expect(pub.search('event', { q: 'x', filters: { n: { lt: 0.1 + 0.2 } } })).rejects.toThrow(RangeError);
    expect(r.calls).toHaveLength(1);
  });

  it('search refuses, before any request, a filter object that mixes a set, an exclusion or a range', async () => {
    const r = recorder([]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    const mixed = [{ from: 1, nin: [2] }, { from: 1, gt: 2 }, { to: 1, lt: 2 }, { gt: 1, in: [2] }, { in: ['a'], nin: ['b'] }, { ne: 'a', nin: ['b'] }, { to: 3, in: [1] }, { in: ['a'], ne: 'b' }];
    for (const f of mixed) {
      await expect(pub.search('event', { q: 'x', filters: { f: f as unknown as PublicSet } }), JSON.stringify(f)).rejects.toThrow(RangeError);
    }
    expect(r.calls).toHaveLength(0);
  });

  it('search refuses, before any request, a filter object with a key the client does not know, and treats a null bound as absent', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }, { body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    for (const f of [{ gte: 5, ne: 3 }, { form: 1 }, { from: 1, lte: 2 }]) {
      await expect(pub.search('event', { q: 'x', filters: { f: f as unknown as PublicRange } }), JSON.stringify(f)).rejects.toThrow(RangeError);
    }
    await expect(pub.search('event', { q: 'x', filters: { f: { nin: undefined, from: 1 } as unknown as PublicRange } })).resolves.toBeDefined();
    expect((r.calls[0] as Call).url.searchParams.get('filter.f.from')).toBe('1');
    await pub.search('event', { q: 'x', filters: { f: { from: null, gt: 1 } as unknown as PublicRange } });
    expect((r.calls[1] as Call).url.searchParams.get('filter.f.gt')).toBe('1');
    expect(r.calls).toHaveLength(2);
  });

  it('a key left undefined does not count as a second kind of filter', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: 'x', filters: { f: { nin: ['a'], ne: undefined } as unknown as PublicExclusion } });
    expect((r.calls[0] as Call).url.searchParams.get('filter.f.nin')).toBe('a');
  });

  it('search refuses, before any request, an exclusion the server cannot take', async () => {
    const r = recorder([]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    for (const ex of [{ ne: '' }, { ne: 1e21 }, { ne: 0.1 + 0.2 }, { ne: null }, { ne: undefined }, { ne: 'x'.repeat(129) }, { ne: '\uD800' }, { nin: [] }, { nin: ['a,b'] }, { nin: Array.from({ length: 26 }, (_, i) => `v${String(i).padStart(2, '0')}`) }] as unknown as PublicExclusion[]) {
      await expect(pub.search('event', { q: 'x', filters: { f: ex } }), JSON.stringify(ex)).rejects.toThrow(RangeError);
    }
    expect(r.calls).toHaveLength(0);
  });

  it('search sends unlocated beside near and q', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: 'beach', near: { lat: 38.7223, lon: -9.1393, radius: 5000 }, unlocated: 'include' });
    const q = (r.calls[0] as Call).url.searchParams;
    expect([q.get('unlocated'), q.get('near.radius'), q.get('q')]).toEqual(['include', '5000', 'beach']);
  });

  it('a set orders by value when every value is a plain decimal, whatever their JavaScript type, as the server does', async () => {
    const r = recorder([{ body: { data: [], hasMore: false } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    await pub.search('event', { q: 'x', filters: { zip: { in: ['10', '9'] }, code: { in: [10, 9, 9] }, word: { in: ['b', '10', 'a', '9'] }, accent: { in: ['z', 'é', 'e'] } } });
    const q = (r.calls[0] as Call).url.searchParams;
    expect([q.get('filter.zip.in'), q.get('filter.code.in'), q.get('filter.word.in'), q.get('filter.accent.in')]).toEqual(['9,10', '9,10', '10,9,a,b', 'e,z,é']);
  });

  it('a set is spelled exactly as the shared golden vectors say (the server tests read the same file)', async () => {
    const vectors = setOrderVectors as { cases: Array<{ values: string[]; canonical: string }> };
    expect(vectors.cases.length).toBeGreaterThan(10);
    for (const c of vectors.cases) {
      const r = recorder([{ body: { data: [], hasMore: false } }]);
      const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
      await pub.search('event', { q: 'x', filters: { f: { in: c.values } } });
      expect((r.calls[0] as Call).url.searchParams.get('filter.f.in'), JSON.stringify(c.values)).toBe(c.canonical);
    }
  });

  it('search refuses, before any request, a set the server cannot take', async () => {
    const r = recorder([]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch });
    const bad: PublicSet[] = [
      { in: [] }, { in: ['a,b'] }, { in: [''] }, { in: ['x'.repeat(129)] }, { in: Array.from({ length: 26 }, (_, i) => `v${String(i).padStart(2, '0')}`) },
      { in: [1e21] }, { in: ['\uD800'] },
    ];
    for (const set of bad) await expect(pub.search('event', { q: 'x', filters: { f: set } })).rejects.toThrow(RangeError);
    expect(r.calls).toHaveLength(0);
  });

  it('a server key sends its secret in the server-secret header', async () => {
    const r = recorder([{ body: REC }]);
    await onServer(async () => {
      const pub = createPublicClient({ key: 'pubs_abc', serverSecret: 'sec', fetch: r.fetch });
      await pub.get('event', 'p1');
    });
    expect((r.calls[0] as Call).headers[PUBLIC_SERVER_SECRET_HEADER.toLowerCase()]).toBe('sec');
  });

  it('a refusal surfaces as the SDK error, readable with statusCodeOf and errorCodeOf', async () => {
    const r = recorder([{ status: 503, body: { message: 'Public access is off', errorCode: 'PUBLIC_ACCESS_NOT_ENABLED' } }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch, maxRetries: 0 });
    const err = await pub.get('event', 'p1').catch((e: unknown) => e);
    expect(statusCodeOf(err)).toBe(503);
    expect(errorCodeOf(err)).toBe('PUBLIC_ACCESS_NOT_ENABLED');
  });
});

describe('formatCoordinate', () => {
  it('writes at most 6 decimals, never exponent notation, and passes strings through', () => {
    expect(formatCoordinate(38.7223)).toBe('38.7223');
    expect(formatCoordinate(0.0000001)).toBe('0');
    expect(formatCoordinate(-0.0000001)).toBe('0');
    expect(formatCoordinate(10)).toBe('10');
    expect(formatCoordinate(-9.1234567)).toBe('-9.123457');
    expect(formatCoordinate('38.7')).toBe('38.7');
    for (const bad of ['1e-7', '38.1234567', 'abc', '']) expect(() => formatCoordinate(bad)).toThrow(RangeError);
    expect(() => formatCoordinate(Number.NaN)).toThrow(RangeError);
  });
});

describe('createPublicClient: a browser key that requires tokens', () => {
  const H = PUBLIC_TOKEN_HEADER.toLowerCase();
  const b64 = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const token = (rk: string, n = 1) => `${b64({ alg: 'HS256' })}.${b64({ exp: 1798000000 + n, rk })}.c2lnbmF0dXJl`;
  const refused = (errorCode: string) => ({ status: 403, body: { message: 'refused', errorCode } });
  const EXPIRED = refused('PUBLIC_TOKEN_EXPIRED');

  it('sends the visitor token with every kind of read, asks for it once, and names the visitor in its id', async () => {
    const page = { data: [REC], nextCursor: null };
    const r = recorder([{ body: REC }, { body: page }, { body: page }, { body: { data: [], hasMore: false } }]);
    const getToken = vi.fn(async () => token('ann'));
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch, visitor: 'ann', getToken });
    expect(getToken).not.toHaveBeenCalled();
    await pub.get('event', 'p1');
    await pub.list('event', { by: { city: 'Lisbon' } });
    for await (const rec of pub.listAll('event', { by: { city: 'Lisbon' } })) expect(rec.publicId).toBe('p1');
    await pub.search('event', { q: 'beach' });
    expect(r.calls.map((c) => c.headers[H])).toEqual(Array(4).fill(token('ann')));
    expect(r.calls[1]?.url.searchParams.get('city')).toBe('Lisbon');
    expect(r.calls.every((c) => c.headers.authorization === undefined)).toBe(true);
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(pub.id).toBe('https://api.vectros.ai|pub_abc|ann');
  });

  it('sends no token header without getToken', async () => {
    const r = recorder([{ body: REC }]);
    await createPublicClient({ key: 'pub_abc', fetch: r.fetch }).get('event', 'p1');
    expect(r.calls[0]?.headers[H]).toBeUndefined();
  });

  it('on PUBLIC_TOKEN_EXPIRED gets one new token, retries once, and keeps the new token', async () => {
    const r = recorder([EXPIRED, { body: REC }, { body: REC }]);
    let n = 0;
    const getToken = vi.fn(() => token('ann', ++n));
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch, visitor: 'ann', getToken });
    expect(await pub.get('event', 'p1')).toEqual(REC);
    await pub.get('event', 'p1');
    expect(r.calls.map((c) => c.headers[H])).toEqual([token('ann', 1), token('ann', 2), token('ann', 2)]);
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it('gives up after the one retry', async () => {
    const r = recorder([EXPIRED]);
    const getToken = vi.fn(() => token('ann'));
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch, visitor: 'ann', getToken });
    const err = await pub.get('event', 'p1').catch((e: unknown) => e);
    expect(errorCodeOf(err)).toBe('PUBLIC_TOKEN_EXPIRED');
    expect(r.calls).toHaveLength(2);
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it('hands any other token error to the caller, without a retry', async () => {
    for (const code of ['PUBLIC_TOKEN_REQUIRED', 'PUBLIC_TOKEN_INVALID', 'PUBLIC_TOKEN_TYPE_NOT_ALLOWED']) {
      const r = recorder([refused(code)]);
      const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch, visitor: 'ann', getToken: () => token('ann') });
      const err = await pub.search('event', { q: 'x' }).catch((e: unknown) => e);
      expect(statusCodeOf(err)).toBe(403);
      expect(errorCodeOf(err)).toBe(code);
      expect(r.calls).toHaveLength(1);
    }
  });

  it('reads at the same time share one token request, also when the token has expired', async () => {
    const seen: Array<string | null> = [];
    const f = (async (_: unknown, init?: RequestInit) => {
      const sent = new Headers(init?.headers).get(H);
      seen.push(sent);
      const a = sent === token('ann', 1) ? EXPIRED : { status: 200, body: REC };
      return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    let n = 0;
    const getToken = vi.fn(async () => token('ann', ++n));
    const pub = createPublicClient({ key: 'pub_abc', fetch: f, visitor: 'ann', getToken });
    await Promise.all([pub.get('event', 'p1'), pub.get('event', 'p2'), pub.get('event', 'p3')]);
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(seen).toHaveLength(6);
  });

  it('never sends a token for another visitor', async () => {
    const r = recorder([{ body: REC }]);
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch, visitor: 'ann', getToken: () => token('bob') });
    await expect(pub.get('event', 'p1')).rejects.toThrow(/another visitor/);
    expect(r.calls).toHaveLength(0);
  });

  it('refuses an answer that is no token before any request, without repeating it, and asks again on the next read', async () => {
    const bad: unknown[] = ['<html>SECRET-PAGE</html>', '', undefined, null, { token: 'SECRET-PAGE' }, 'SECRET.PAGE.x', `${token('ann')}\n`, `a.${b64({ exp: 1 })}.c`];
    const r = recorder([{ body: REC }]);
    const answers = [...bad, token('ann')];
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch, visitor: 'ann', getToken: () => answers.shift() as string });
    for (let i = 0; i < bad.length; i++) {
      const err = (await pub.get('event', 'p1').catch((e: unknown) => e)) as Error;
      expect(err.message).toBe('getToken did not return a token.');
    }
    expect(r.calls).toHaveLength(0);
    expect(await pub.get('event', 'p1')).toEqual(REC);
  });

  it('hands an error of getToken to the caller and asks again on the next read', async () => {
    const r = recorder([{ body: REC }]);
    const down = new Error('my server is down');
    const getToken = vi.fn().mockRejectedValueOnce(down).mockResolvedValue(token('ann'));
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch, visitor: 'ann', getToken });
    await expect(pub.get('event', 'p1')).rejects.toBe(down);
    expect(await pub.get('event', 'p1')).toEqual(REC);
  });

  it('an expired token is replaced on a list and a search too, with the same request', async () => {
    const page = { data: [REC], nextCursor: null };
    for (const [read, body] of [
      [(p: ReturnType<typeof createPublicClient>) => p.list('event', { by: { city: 'Lisbon' }, limit: 5 }), page],
      [(p: ReturnType<typeof createPublicClient>) => p.search('event', { q: 'beach', filters: { city: 'Lisbon' } }), { data: [REC], hasMore: false }],
    ] as const) {
      const r = recorder([EXPIRED, { body }]);
      let n = 0;
      const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch, visitor: 'ann', getToken: () => token('ann', ++n) });
      expect((await read(pub)).data).toEqual([REC]);
      expect(r.calls.map((c) => c.headers[H])).toEqual([token('ann', 1), token('ann', 2)]);
      expect(r.calls[1]?.url.href).toBe(r.calls[0]?.url.href);
    }
  });

  it('when getToken fails while the token is renewed, the caller gets that error and the next read asks again', async () => {
    const r = recorder([EXPIRED, { body: REC }]);
    const down = new Error('my server is down');
    const getToken = vi.fn().mockResolvedValueOnce(token('ann', 1)).mockRejectedValueOnce(down).mockResolvedValue(token('ann', 2));
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch, visitor: 'ann', getToken });
    await expect(pub.get('event', 'p1')).rejects.toBe(down);
    expect(r.calls).toHaveLength(1);
    expect(await pub.get('event', 'p1')).toEqual(REC);
    expect(r.calls[1]?.headers[H]).toBe(token('ann', 2));
  });

  it('an abort ends the wait for a token at once and sends nothing; a read that shares the token request goes on', async () => {
    const r = recorder([{ body: REC }]);
    let answer: (t: string) => void = () => {};
    const getToken = vi.fn(() => new Promise<string>((resolve) => { answer = resolve; }));
    const pub = createPublicClient({ key: 'pub_abc', fetch: r.fetch, visitor: 'ann', getToken });
    const stop = new AbortController();
    const aborted = pub.get('event', 'p1', { abortSignal: stop.signal });
    const other = pub.get('event', 'p2');
    stop.abort(new Error('left the page'));
    await expect(aborted).rejects.toThrow('left the page');
    await expect(pub.search('event', { q: 'x' }, { abortSignal: stop.signal })).rejects.toThrow('left the page');
    await expect(pub.list('event', { by: { city: 'Lisbon' } }, { abortSignal: stop.signal })).rejects.toThrow('left the page');
    expect(r.calls).toHaveLength(0);
    answer(token('ann'));
    expect(await other).toEqual(REC);
    expect(r.calls).toHaveLength(1);
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it('refuses at creation: one option without the other, a token secret, and either option on a server key', async () => {
    const getToken = () => token('ann');
    expect(() => createPublicClient({ key: 'pub_abc', getToken })).toThrow(/go together/);
    expect(() => createPublicClient({ key: 'pub_abc', visitor: 'ann' })).toThrow(/go together/);
    expect(() => createPublicClient({ key: 'pub_abc', visitor: '', getToken })).toThrow(/not empty/);
    expect(() => createPublicClient({ key: 'pub_abc', visitor: 'ann', getToken: 'x' as never })).toThrow(/is a function/);
    const withSecret = { key: 'pub_abc', visitor: 'ann', getToken, tokenSecret: 'SECRET' };
    expect(() => createPublicClient(withSecret)).toThrow(/does not take a token secret/);
    expect(() => createPublicClient(withSecret)).not.toThrow(/SECRET/);
    await onServer(async () => {
      expect(() => createPublicClient({ key: 'pubs_abc', serverSecret: 's', visitor: 'ann', getToken })).toThrow(/not a server key/);
    });
  });
});
