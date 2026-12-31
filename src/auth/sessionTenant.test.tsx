// ---------------------------------------------------------------------------
// The tenant is switched somewhere else (another tab, another device) while this
// tab shows one.
//
// The real Cognito provider, token cache and CurrentTenantProvider run against a
// stand-in for the sign-in service and the developer API that follows their
// rules: one stored choice per person, stamped into the ID token at each
// refresh; an owner's token is minted for the live or test tenant of the
// SESSION's account, a team member's for the session's tenant, whatever was
// asked for. The answer names the tenant the token acts in.
// ---------------------------------------------------------------------------

import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('aws-amplify/auth', () => ({
  signIn: vi.fn(),
  signOut: vi.fn(),
  confirmSignIn: vi.fn(),
  confirmResetPassword: vi.fn(),
  confirmSignUp: vi.fn(),
  fetchAuthSession: vi.fn(),
  fetchMFAPreference: vi.fn(),
  fetchUserAttributes: vi.fn(),
  getCurrentUser: vi.fn(),
  resendSignUpCode: vi.fn(),
  resetPassword: vi.fn(),
  setUpTOTP: vi.fn(),
  signUp: vi.fn(),
  updateMFAPreference: vi.fn(),
  updatePassword: vi.fn(),
  verifyTOTPSetup: vi.fn(),
}));

import { fetchAuthSession } from 'aws-amplify/auth';

import { AuthProvider } from './AuthProvider';
import { CurrentTenantProvider } from './CurrentTenantProvider';
import { CognitoAuthProvider } from './providers/cognito';
import type { TenantMembership } from './types';
import { useAuth } from './useAuth';
import { useCurrentTenant } from './useCurrentTenant';
import {
  __resetVectrosApiTokenCacheForTest,
  clearVectrosApiTokenCache,
  getVectrosApiToken,
  setPartnerApiTokenMinter,
} from './vectrosApiTokenCache';

const row = (tenantId: string, role: 'OWNER' | 'SUB_USER'): TenantMembership => ({
  tenantId,
  tenantName: tenantId,
  tenantKind: tenantId.startsWith('live') ? 'live' : 'test',
  role,
  status: 'ACTIVE',
  partnerId: `account-${tenantId.slice(-1)}`,
});

let rows: TenantMembership[];
/** The stored choice. A switch in another tab changes it. */
let stored: string;
/** The claim in this tab's ID token. */
let claim: string | null;
let namesTenant: boolean; // false: an older server
let refuseMemberships: number; // this many calls answer 403
let holdMint: Promise<void> | null;
let calls: string[];

const part = (value: object): string => btoa(JSON.stringify(value)).replace(/=+$/, '');
const idToken = (): string =>
  `${part({ alg: 'none' })}.${part({ sub: 'sub-p', ...(claim ? { active_tenant: claim } : {}) })}.x`;
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });

async function server(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const bearer = new Headers(init?.headers).get('Authorization')!.replace('Bearer ', '');
  const session = (JSON.parse(atob(bearer.split('.')[1]!)) as { active_tenant?: string }).active_tenant;
  const active = rows.find((r) => r.tenantId === session)!;
  calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
  if (url.pathname.endsWith('/memberships')) {
    if (refuseMemberships > 0) {
      refuseMemberships -= 1;
      return json({}, 403);
    }
    return json(rows);
  }
  if (url.pathname.endsWith('/active-tenant')) {
    stored = (JSON.parse(init!.body as string) as { tenantId: string }).tenantId;
    return json({ tenantId: stored, requiresJwtRefresh: claim !== stored });
  }
  const acts =
    active.role === 'OWNER' ? `${url.searchParams.get('tenant')}-${active.tenantId.slice(-1)}` : active.tenantId;
  if (url.pathname.endsWith('/app-contexts')) {
    return json({ data: [{ contextId: `context of ${acts}` }], nextCursor: null });
  }
  const answer = json({
    token: `st-${acts}`,
    expiresAt: Math.floor(Date.now() / 1000) + 900,
    resolvedScope: { allowedActions: ['*'], identity: {} },
    ...(namesTenant ? { tenantId: acts } : {}),
  });
  if (holdMint) await holdMint;
  return answer;
}

/** The person switches in another tab: the shared session carries the new claim at once. */
function switchInAnotherTab(tenantId: string): void {
  stored = tenantId;
  claim = tenantId;
}

const forcedRefreshes = (): number =>
  vi.mocked(fetchAuthSession).mock.calls.filter(([options]) => options?.forceRefresh).length;
const count = (path: string): number => calls.filter((c) => c.endsWith(path)).length;

beforeEach(() => {
  rows = [row('live-a', 'OWNER'), row('test-a', 'OWNER')];
  namesTenant = true;
  refuseMemberships = 0;
  holdMint = null;
  calls = [];
  switchInAnotherTab('live-a');
  vi.mocked(fetchAuthSession).mockReset().mockImplementation((async (options?: { forceRefresh?: boolean }) => {
    if (options?.forceRefresh) claim = stored;
    const token = idToken();
    return { tokens: { idToken: { toString: () => token } } };
  }) as never);
  vi.stubGlobal('fetch', vi.fn(server));
});

afterEach(() => {
  __resetVectrosApiTokenCacheForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeProvider(): CognitoAuthProvider {
  const provider = new CognitoAuthProvider({ developerApiBase: 'https://api.test', productName: 'Test' });
  vi.spyOn(provider, 'getCurrentUser').mockResolvedValue({
    sub: 'sub-p',
    email: 'pat@example.com',
    firstName: null,
    lastName: null,
  });
  setPartnerApiTokenMinter((tenantId, contextId) => provider.mintPartnerApiToken(tenantId, contextId));
  return provider;
}

/** A tab with one page open that reads with a token for the tenant shown. */
async function openTab() {
  const provider = makeProvider();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>
      <AuthProvider provider={provider}>
        <CurrentTenantProvider tenancyProvider={provider}>{children}</CurrentTenantProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
  const { result } = renderHook(
    () => {
      const current = useCurrentTenant();
      const { signOut } = useAuth();
      const page = useQuery({
        queryKey: ['page', current.tenant],
        queryFn: () => getVectrosApiToken(current.tenant!),
        enabled: current.tenant !== null,
      });
      return { ...current, page, signOut };
    },
    { wrapper },
  );
  await waitFor(() => expect(result.current.page.data).toBe(`st-${stored}`));
  return result;
}

/** What the page would do after its token ran out. Returns the token it got, or 'refused'. */
async function readAgain(tab: Awaited<ReturnType<typeof openTab>>): Promise<string> {
  clearVectrosApiTokenCache();
  return act(async () => {
    const page = await tab.current.page.refetch();
    return page.isError ? 'refused' : page.data!;
  });
}

describe('a switch in another tab', () => {
  const TEAM_MEMBER = [row('live-a', 'SUB_USER'), row('test-a', 'SUB_USER')];
  const TWO_ACCOUNTS = [row('live-a', 'OWNER'), row('test-a', 'OWNER'), row('live-b', 'OWNER')];
  const OWNER_AND_GUEST = [row('live-a', 'OWNER'), row('test-a', 'OWNER'), row('live-b', 'SUB_USER')];

  it.each([
    ['a team member, live to test', TEAM_MEMBER, 'test-a'],
    ['an owner of two accounts', TWO_ACCOUNTS, 'live-b'],
    ['an owner who is a guest elsewhere', OWNER_AND_GUEST, 'live-b'],
  ])('%s: this tab shows the tenant the session is in, with its data', async (_, memberships, to) => {
    rows = memberships;
    const tab = await openTab();
    switchInAnotherTab(to);
    await readAgain(tab);

    await waitFor(() => expect(tab.current.tenant).toBe(to));
    await waitFor(() => expect(tab.current.page.data).toBe(`st-${to}`));
    // Following stores nothing, so the other tab is left alone.
    expect(count('/active-tenant')).toBe(0);
    expect(forcedRefreshes()).toBe(1);
  });

  it('a token for the tenant left is never handed out', async () => {
    rows = TEAM_MEMBER;
    await openTab();
    clearVectrosApiTokenCache();
    switchInAnotherTab('test-a');
    await expect(getVectrosApiToken('live-a')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
  });

  it('an owner moving between live and test of one account: this tab stays, and keeps working', async () => {
    const tab = await openTab();
    switchInAnotherTab('test-a');

    expect(await readAgain(tab)).toBe('st-live-a');
    expect(tab.current.tenant).toBe('live-a');
    expect(forcedRefreshes()).toBe(0);
  });

  it('memberships that name no account: the page still moves', async () => {
    rows = [row('live-a', 'OWNER'), row('live-b', 'OWNER')].map((r) => ({ ...r, partnerId: '' }));
    const tab = await openTab();
    switchInAnotherTab('live-b');
    await readAgain(tab);
    await waitFor(() => expect(tab.current.tenant).toBe('live-b'));
  });

  it('signing out while the page is moving: nothing of the session left comes back', async () => {
    rows = TEAM_MEMBER;
    const tab = await openTab();
    switchInAnotherTab('test-a');
    let release!: () => void;
    const until = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(fetch).mockImplementation(((input: string, init?: RequestInit) =>
      input.endsWith('/memberships') ? until.then(() => server(input, init)) : server(input, init)) as never);
    clearVectrosApiTokenCache();
    // Not awaited: the refusal itself waits for the memberships that are held.
    act(() => void getVectrosApiToken('live-a').catch(() => undefined));
    vi.mocked(fetchAuthSession).mockResolvedValue({ tokens: undefined } as never);
    await act(() => tab.current.signOut());
    await act(async () => release());
    expect(tab.current.tenant).toBeNull();
  });

  it('an owner whose live/test choice moved stays even when some other mint is refused', async () => {
    const tab = await openTab();
    switchInAnotherTab('test-a');
    vi.mocked(fetch).mockImplementation(((input: string, init?: RequestInit) =>
      input.includes('context=gone') ? Promise.resolve(json({}, 404)) : server(input, init)) as never);
    await act(async () => void (await getVectrosApiToken('live-a', 'gone').catch(() => undefined)));

    expect(tab.current.tenant).toBe('live-a');
    expect(await readAgain(tab)).toBe('st-live-a');
  });

  it('a request on its way at the switch is refused, not kept', async () => {
    rows = TEAM_MEMBER;
    const tab = await openTab();
    clearVectrosApiTokenCache();
    let release!: () => void;
    holdMint = new Promise((resolve) => (release = resolve));
    // The ID token already names the other tenant when the request is made.
    switchInAnotherTab('test-a');
    const late = getVectrosApiToken('live-a').catch((e: Error) => e);
    await act(async () => {
      release();
      holdMint = null;
      await late;
    });
    expect(await late).toBeInstanceOf(Error);
    await waitFor(() => expect(tab.current.tenant).toBe('test-a'));
    await waitFor(() => expect(tab.current.page.data).toBe('st-test-a'));
  });

  it('a mint refused outright in the new tenant moves the page too', async () => {
    rows = TEAM_MEMBER;
    const tab = await openTab();
    switchInAnotherTab('test-a');
    vi.mocked(fetch).mockImplementation(((input: string, init?: RequestInit) =>
      input.includes('tenant=live') ? Promise.resolve(json({}, 404)) : server(input, init)) as never);
    clearVectrosApiTokenCache();
    await act(async () => void (await getVectrosApiToken('live-a').catch(() => undefined)));
    await waitFor(() => expect(tab.current.tenant).toBe('test-a'));
  });

  it('switching back here afterwards works, and there is no echo', async () => {
    rows = TEAM_MEMBER;
    const tab = await openTab();
    switchInAnotherTab('test-a');
    await readAgain(tab);
    await waitFor(() => expect(tab.current.tenant).toBe('test-a'));
    await act(() => tab.current.setTenant('live-a'));

    expect(tab.current.tenant).toBe('live-a');
    await waitFor(() => expect(tab.current.page.data).toBe('st-live-a'));
    expect(await readAgain(tab)).toBe('st-live-a');
    expect(tab.current.tenant).toBe('live-a');
    expect(count('/active-tenant')).toBe(1);
  });

  it('when the memberships cannot be read, the page stays, and the next attempt moves it', async () => {
    rows = TEAM_MEMBER;
    const tab = await openTab();
    switchInAnotherTab('test-a');
    refuseMemberships = Infinity;
    expect(await readAgain(tab)).toBe('refused');
    expect(tab.current.tenant).toBe('live-a');

    refuseMemberships = 0;
    await readAgain(tab);
    await waitFor(() => expect(tab.current.tenant).toBe('test-a'));
  });
});

describe('a switch in another tab that meets a switch chosen here', () => {
  const THREE = ['live-a', 'test-a', 'live-b'].map((id) => row(id, 'SUB_USER'));

  /** Hold the answers on this path until the returned function is called. */
  function hold(path: string, answer = server): () => void {
    let release!: () => void;
    const until = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(fetch).mockImplementation(((input: string, init?: RequestInit) =>
      input.endsWith(path) ? until.then(() => answer(input, init)) : server(input, init)) as never);
    return release;
  }

  it('the switch here fails while the tab was following: the tab still gets to the session\'s tenant', async () => {
    rows = THREE;
    const tab = await openTab();
    switchInAnotherTab('test-a');
    const release = hold('/memberships');
    clearVectrosApiTokenCache();
    act(() => void getVectrosApiToken('live-a').catch(() => undefined));
    vi.spyOn(CognitoAuthProvider.prototype, 'setActiveTenant').mockRejectedValue(new Error('refused'));
    await act(async () => void (await tab.current.setTenant('live-b').catch(() => undefined)));
    await act(async () => release());
    await waitFor(() => expect(tab.current.tenant).toBe('test-a'));
    await waitFor(() => expect(tab.current.page.data).toBe('st-test-a'));
  });

  it('a refusal while the switch here is under way does not move the page, and later moves are followed', async () => {
    rows = THREE;
    const tab = await openTab();
    switchInAnotherTab('test-a');
    const release = hold('/active-tenant');
    clearVectrosApiTokenCache();
    let done!: Promise<void>;
    act(() => void (done = tab.current.setTenant('live-b')));
    await act(async () => void (await getVectrosApiToken('live-a').catch(() => undefined)));
    expect(tab.current.tenant).toBe('live-a');
    await act(async () => {
      release();
      await done;
    });
    await waitFor(() => expect(tab.current.page.data).toBe('st-live-b'));

    switchInAnotherTab('test-a');
    await readAgain(tab);
    await waitFor(() => expect(tab.current.tenant).toBe('test-a'));
  });
});

describe('mintPartnerApiToken', () => {
  it('an ID token that is only out of date is refreshed once, and the mint goes on', async () => {
    rows = [row('live-a', 'SUB_USER'), row('test-a', 'SUB_USER')];
    stored = 'test-a'; // chosen on another device; this ID token still names live
    const provider = makeProvider();
    await expect(provider.mintPartnerApiToken('test-a')).resolves.toMatchObject({ token: 'st-test-a' });
    expect(forcedRefreshes()).toBe(1);
  });

  it('a mismatch that stays is refused after one refresh, before any request, with no later retry', async () => {
    rows = [row('live-a', 'SUB_USER'), row('test-a', 'SUB_USER')];
    makeProvider();
    vi.useFakeTimers();
    try {
      const refused = expect(getVectrosApiToken('test-a')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
      await vi.advanceTimersByTimeAsync(5000);
      await refused;
    } finally {
      vi.useRealTimers();
    }
    expect(forcedRefreshes()).toBe(1);
    expect(count('/scoped-token')).toBe(0);
  });

  it('accepts an answer that names no tenant (an older server)', async () => {
    namesTenant = false;
    await expect(makeProvider().mintPartnerApiToken('test-a')).resolves.toMatchObject({ token: 'st-test-a' });
  });

  it('one refused memberships call is not kept: no token then, and the right one after', async () => {
    const provider = makeProvider();
    refuseMemberships = 1;
    await expect(provider.mintPartnerApiToken('test-a')).rejects.toThrow(/memberships/);
    expect(count('/scoped-token')).toBe(0);
    await expect(provider.mintPartnerApiToken('test-a')).resolves.toMatchObject({ token: 'st-test-a' });
  });

  it('refuses a tenant that is not among the memberships', async () => {
    await expect(makeProvider().mintPartnerApiToken('live-z')).rejects.toThrow(/memberships/);
    expect(count('/scoped-token')).toBe(0);
  });

  it('finds a tenant joined since the memberships were read', async () => {
    const provider = makeProvider();
    await provider.mintPartnerApiToken('live-a');
    rows = [...rows, row('test-c', 'SUB_USER')];
    switchInAnotherTab('test-c');
    await expect(provider.mintPartnerApiToken('test-c')).resolves.toMatchObject({ token: 'st-test-c' });
  });
});

describe('listAppContexts', () => {
  const ids = async (p: CognitoAuthProvider, t: string): Promise<string[]> =>
    (await p.listAppContexts(t)).map((c) => c.contextId);

  it('lists both tenants of the session\'s account', async () => {
    const provider = makeProvider();
    expect(await ids(provider, 'live-a')).toEqual(['context of live-a']);
    expect(await ids(provider, 'test-a')).toEqual(['context of test-a']);
  });

  it('refuses another account\'s tenant instead of listing the session\'s own under its name', async () => {
    rows = [...rows, row('live-b', 'OWNER')];
    await expect(makeProvider().listAppContexts('live-b')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    expect(count('/app-contexts')).toBe(0);
  });

  it('works for a session without the claim', async () => {
    claim = null;
    vi.mocked(fetch).mockImplementation(((input: string) =>
      Promise.resolve(
        input.endsWith('/memberships') ? json(rows) : json({ data: [{ contextId: 'one' }], nextCursor: null }),
      )) as never);
    expect(await ids(makeProvider(), 'live-a')).toEqual(['one']);
  });
});
