// ---------------------------------------------------------------------------
// An account switched in another tab or app, seen from this one.
//
// The sign-in is shared, so after the next token renewal it names the new
// account while the screen still shows the old one. The real Cognito provider,
// token cache, CurrentTenantProvider and AppLayout run together here; only
// Amplify and the network are stood in for. Each part passes its own tests
// without showing that the refusal, the move and the message fit together.
// ---------------------------------------------------------------------------

import { QueryClient, QueryClientProvider, useMutation, useQuery } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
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

import {
  fetchAuthSession,
  fetchMFAPreference,
  fetchUserAttributes,
  getCurrentUser,
  setUpTOTP,
  signIn as amplifySignIn,
  signOut as amplifySignOut,
  updateMFAPreference,
  updatePassword,
  verifyTOTPSetup,
} from 'aws-amplify/auth';

import { AppLayout } from '../components/AppLayout';
import { baseMessagesEn } from '../core';
import { IntlProvider } from '../i18n/IntlProvider';
import { useInferenceStream } from '../inference';
import { AuthProvider } from './AuthProvider';
import type { AuthContextValue } from './context';
import { useAuth } from './useAuth';
import { CurrentTenantProvider } from './CurrentTenantProvider';
import { CognitoAuthProvider } from './providers/cognito';
import { useCurrentTenant } from './useCurrentTenant';
import type { CurrentTenantContextValue } from './useCurrentTenant';
import {
  __resetVectrosApiTokenCacheForTest,
  getVectrosApiToken,
  setPartnerApiTokenMinter,
} from './vectrosApiTokenCache';

const REFUSED = baseMessagesEn['auth.errors.ACCOUNT_CHANGED']!;

const row = (tenantId: string, tenantKind: string, partnerId: string, name: string): object => ({
  tenantId,
  tenantName: name,
  tenantKind,
  partnerId,
  role: 'OWNER',
  status: 'ACTIVE',
});
const ALL = [
  row('live-a', 'live', 'p-a', 'Alpha (Live)'),
  row('test-a', 'test', 'p-a', 'Alpha (Test)'),
  row('live-b', 'live', 'p-b', 'Beta (Live)'),
  row('test-b', 'test', 'p-b', 'Beta (Test)'),
];

let claim: string | null; // the tenant the shared sign-in names
let stored: string; // the server's stored choice, which a forced refresh picks up
let person: string;
let renewal: number; // makes each renewed token a different string
let memberships: object[];
let sent: string[]; // every request for account data or a data token, with the account it acts on
let saved: string[]; // what reached the data API, by bearer
let holdMint: Promise<void> | null;
let settingsDown: boolean;
let tenancy: CurrentTenantContextValue;
let auth: AuthContextValue;
let queryClient: QueryClient;

const part = (value: object): string =>
  btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const idToken = (): string =>
  `${part({ alg: 'none' })}.${part({ sub: person, n: renewal, ...(claim ? { active_tenant: claim } : {}) })}.x`;
const claimIn = (init?: RequestInit): string => {
  const token = new Headers(init?.headers).get('Authorization')!.replace('Bearer ', '');
  return (JSON.parse(atob(token.split('.')[1]!)) as { active_tenant?: string }).active_tenant ?? 'none';
};

const accountsIn = (rows: object[]): number =>
  new Set(rows.map((r) => (r as { partnerId: string }).partnerId)).size;
let refusedByServer: number;

function network(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const json = (body: unknown): Response => new Response(JSON.stringify(body));
  if (url.pathname === '/developer/memberships') return Promise.resolve(json(memberships));
  if (url.pathname === '/developer/active-tenant') {
    const next = (JSON.parse(init!.body as string) as { tenantId: string }).tenantId;
    const changed = stored !== next;
    stored = next;
    return Promise.resolve(json({ tenantId: next, requiresJwtRefresh: changed }));
  }
  const as = claimIn(init);
  if (as === 'none' && accountsIn(memberships) > 1) {
    // The server can't tell which account is meant.
    refusedByServer += 1;
    return Promise.resolve(new Response(JSON.stringify({ errorCode: 'SESSION_REFRESH_REQUIRED' }), { status: 503 }));
  }
  sent.push(`${url.pathname} ${url.searchParams.get('tenant')} as ${as}`);
  if (url.pathname === '/developer/app-contexts') return Promise.resolve(json({ data: [], nextCursor: null }));
  return (holdMint ?? Promise.resolve()).then(() =>
    json({
      token: `st-${as}-${url.searchParams.get('tenant')}`,
      expiresAt: Math.floor(Date.now() / 1000) + 900,
      resolvedScope: { allowedActions: [], identity: {} },
    }),
  );
}

/** Another tab switched the account, and this one's sign-in was renewed. */
function switchElsewhere(to: string): void {
  stored = to;
  claim = to;
  renewal += 1;
}

const mounts = vi.fn();
const failedReads = vi.fn();

function Page(): React.JSX.Element {
  tenancy = useCurrentTenant();
  auth = useAuth();
  useEffect(() => void mounts(), []);
  const tenant = tenancy.tenant!;
  const read = useQuery({ queryKey: ['rows', tenant], queryFn: () => getVectrosApiToken(tenant) });
  // A key that names no tenant: whatever it holds must go with the account.
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => (settingsDown ? Promise.reject(new Error('down')) : Promise.resolve(tenant)),
  });
  const save = useMutation({
    mutationFn: async () => {
      saved.push(await getVectrosApiToken(tenant));
    },
  });
  const saveInContext = useMutation({
    mutationFn: async () => {
      saved.push(await getVectrosApiToken(tenant, 'ctx-new'));
    },
  });
  const ask = useInferenceStream();
  return (
    <>
      <button
        onClick={() =>
          ask.run(async () => {
            saved.push(await getVectrosApiToken(tenant));
            return (async function* () {})();
          })
        }
      >
        Ask
      </button>
      <h1>{`Account: ${tenant}`}</h1>
      <p>{`Rows: ${read.data ?? ''}`}</p>
      {read.isError && void failedReads()}
      <p>{`Settings: ${settings.data ?? 'none'}`}</p>
      <input aria-label="Draft" />
      <button onClick={() => save.mutate()}>Save</button>
      <button onClick={() => saveInContext.mutate()}>Save in a new context</button>
      {saveInContext.isError && <p>Save failed</p>}
    </>
  );
}

async function open(first = 'Rows: st-live-a-live'): Promise<void> {
  const provider = new CognitoAuthProvider({ developerApiBase: 'https://api.test', productName: 'Test' });
  setPartnerApiTokenMinter((tenantId, contextId) => provider.mintPartnerApiToken(tenantId, contextId));
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider messagesByLocale={{ en: baseMessagesEn }}>
        <AuthProvider provider={provider}>
          <MemoryRouter>
            <CurrentTenantProvider tenancyProvider={provider}>
              <Routes>
                <Route element={<AppLayout brandName="Test" navItems={[]} />}>
                  <Route path="/" element={<Page />} />
                </Route>
              </Routes>
            </CurrentTenantProvider>
          </MemoryRouter>
        </AuthProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await screen.findByText(first);
}

beforeEach(() => {
  claim = 'live-a';
  stored = 'live-a';
  person = 'sub-p';
  renewal = 0;
  refusedByServer = 0;
  memberships = ALL;
  sent = [];
  saved = [];
  holdMint = null;
  settingsDown = false;
  mounts.mockClear();
  failedReads.mockClear();
  vi.stubGlobal('fetch', vi.fn(network));
  vi.mocked(fetchAuthSession).mockImplementation((async (options?: { forceRefresh?: boolean }) => {
    if (options?.forceRefresh) {
      claim = stored;
      renewal += 1;
    }
    const token = idToken();
    return { tokens: { idToken: { toString: () => token } } };
  }) as never);
  vi.mocked(getCurrentUser).mockImplementation((async () => ({ userId: person, username: person })) as never);
  vi.mocked(fetchUserAttributes).mockImplementation((async () => ({
    sub: person,
    email: `${person}@example.com`,
  })) as never);
});

afterEach(() => {
  __resetVectrosApiTokenCacheForTest();
  vi.unstubAllGlobals();
});

const click = (name: string): Promise<void> => userEvent.click(screen.getByRole('button', { name }));

describe('an account switched in another tab', () => {
  it.each([
    ['a token cached before the switch', 'Save'],
    ['no token yet', 'Save in a new context'],
    ['a question to the assistant', 'Ask'],
  ])('refuses a change, sends nothing, moves and says so: %s', async (_, button) => {
    await open();
    sent = [];
    switchElsewhere('live-b');
    await click(button);

    expect(await screen.findByRole('heading', { name: 'Account: live-b' })).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent(REFUSED);
    expect(saved).toEqual([]);
    // The only requests are the new account's own reads.
    await screen.findByText('Rows: st-live-b-live');
    expect(new Set(sent)).toEqual(new Set(['/developer/scoped-token live as live-b']));

    // And a change made there goes to that account.
    await click('Save');
    await waitFor(() => expect(saved).toEqual(['st-live-b-live']));
  });

  it('the message can be closed', async () => {
    await open();
    switchElsewhere('live-b');
    await click('Save');
    await screen.findByRole('alert');
    await userEvent.click(screen.getByRole('button', { name: /close/i }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('throws a refused read away without a message, and keeps nothing of the old account', async () => {
    await open();
    await userEvent.type(screen.getByLabelText('Draft'), 'for account A');
    switchElsewhere('live-b');
    await act(async () => {
      await queryClient.invalidateQueries();
    });

    expect(await screen.findByText('Rows: st-live-b-live')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Draft')).toHaveValue('');
    expect(queryClient.getQueryCache().getAll().map((q) => q.queryKey)).toEqual([
      ['rows', 'live-b'],
      ['settings'],
    ]);
  });

  it('refuses the list of app contexts and the ID token for the account on screen', async () => {
    await open();
    sent = [];
    switchElsewhere('live-b');
    const { listAppContexts, getAccountIdToken } = tenancy; // held by the old page
    await act(async () => {
      await expect(listAppContexts('live-a')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
      await expect(getAccountIdToken()).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    });
    expect(sent.filter((s) => s.includes('app-contexts'))).toEqual([]);

    // Once the screen has moved, what the old page still holds stays refused.
    await screen.findByRole('heading', { name: 'Account: live-b' });
    await expect(getAccountIdToken()).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    await expect(getVectrosApiToken('live-a')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    await expect(tenancy.getAccountIdToken()).resolves.toBe(idToken());
  });

  it('a change still waiting for its token when the screen moves is refused and told', async () => {
    await open();
    let release!: () => void;
    holdMint = new Promise((resolve) => (release = resolve));
    await click('Save in a new context'); // its token is being minted for account A
    await waitFor(() => expect(sent).toHaveLength(2));
    holdMint = null;
    switchElsewhere('live-b');
    await act(async () => {
      await queryClient.invalidateQueries(); // a read notices the switch first
    });
    await screen.findByRole('heading', { name: 'Account: live-b' });
    await act(async () => release());

    expect(await screen.findByRole('alert')).toHaveTextContent(REFUSED);
    expect(saved).toEqual([]);
  });

  it('noticed by the list of app contexts alone moves the screen too', async () => {
    await open();
    switchElsewhere('live-b');
    await act(async () => {
      await expect(tenancy.listAppContexts('live-a')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    });
    expect(await screen.findByRole('heading', { name: 'Account: live-b' })).toBeInTheDocument();
  });

  it('that change waited while another person signed in: they are not told of it', async () => {
    await open();
    let release!: () => void;
    holdMint = new Promise((resolve) => (release = resolve));
    await click('Save in a new context');
    await waitFor(() => expect(sent).toHaveLength(2));
    holdMint = null;
    person = 'sub-q';
    memberships = [ALL[2]!, ALL[3]!];
    switchElsewhere('live-b');
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await screen.findByText('Rows: st-live-b-live');
    await act(async () => release());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(saved).toEqual([]);
  });

  it('a late refusal for the account left keeps the same list of memberships', async () => {
    await open();
    switchElsewhere('live-b');
    await click('Save');
    await screen.findByText('Rows: st-live-b-live');
    const held = tenancy.memberships;
    const reads = (): number => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/memberships')).length;
    const before = reads();
    await act(async () => {
      await expect(getVectrosApiToken('live-a', 'late')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    });
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(tenancy.memberships).toBe(held);
  });

  it('several refusals at once move the screen once', async () => {
    await open();
    mounts.mockClear();
    const before = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/memberships')).length;
    switchElsewhere('live-b');
    await act(async () => {
      await Promise.allSettled([
        getVectrosApiToken('live-a'),
        getVectrosApiToken('live-a', 'c1'),
        getVectrosApiToken('live-a', 'c2'),
        tenancy.getAccountIdToken(),
      ]);
    });
    await screen.findByText('Rows: st-live-b-live');
    expect(new Set(sent.filter((s) => s.endsWith('live-b')))).toHaveLength(1);
    expect(sent.filter((s) => s.endsWith('live-b'))).toHaveLength(1);
    expect(mounts).toHaveBeenCalledTimes(1);
    // The memberships are read once to move, and at most once for each token asked for: no loop.
    const lists = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/memberships'));
    expect(lists.length).toBeLessThanOrEqual(before + 4);
  });

  it('another person signed in: their account shows, and the first one\'s refusal does not', async () => {
    await open();
    person = 'sub-q';
    memberships = [ALL[2]!, ALL[3]!];
    switchElsewhere('live-b');
    await click('Save');

    await screen.findByText('Rows: st-live-b-live');
    expect(saved).toEqual([]);
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    await click(baseMessagesEn['layout.userMenuLabel']!);
    expect(await screen.findByText('sub-q@example.com')).toBeInTheDocument();
  });

  describe('the sign-in names an account the user was removed from', () => {
    const choices = (): number =>
      vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/active-tenant')).length;
    const pause = (): Promise<void> => act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));

    it('it goes back to the account on screen, which keeps its unsaved input', async () => {
      await open();
      await userEvent.type(screen.getByLabelText('Draft'), 'for account A');
      memberships = [ALL[0]!, ALL[1]!];
      switchElsewhere('live-gone');
      await click('Save');
      await screen.findByRole('alert');
      expect(saved).toEqual([]);
      await waitFor(() => expect(claim).toBe('live-a'));
      await pause();
      expect(screen.getByLabelText('Draft')).toHaveValue('for account A');
      expect(choices()).toBe(1);
      expect(tenancy.memberships).toHaveLength(2); // the account they left is not offered

      await click('Save');
      await waitFor(() => expect(saved).toEqual(['st-live-a-live']));
    });

    it.each([
      ['the user is read first', 0, 0],
      ['the memberships are read before the user', 30, 0],
      ['the user is read while it goes back', 30, 60],
    ])('already when the app opens, %s: it goes back before anything is asked for', async (_, userMs, choiceMs) => {
      const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
      memberships = [ALL[0]!, ALL[1]!];
      switchElsewhere('live-gone');
      vi.mocked(getCurrentUser).mockImplementation((async () => {
        await wait(userMs);
        return { userId: person, username: person };
      }) as never);
      vi.mocked(fetch).mockImplementation((async (url: string, init?: RequestInit) => {
        if (url.endsWith('/active-tenant')) await wait(choiceMs);
        return network(url, init);
      }) as never);
      await open();
      expect(failedReads).not.toHaveBeenCalled(); // no page had to ask twice
      expect(claim).toBe('live-a');
      expect(choices()).toBe(1);
      expect(new Set(sent)).toEqual(new Set(['/developer/scoped-token live as live-a']));
    });

    it('already when the app opens, and it cannot go back: it opens, tries once, and requests stay refused', async () => {
      memberships = [ALL[0]!, ALL[1]!];
      switchElsewhere('live-gone');
      vi.mocked(fetch).mockImplementation(((url: string, init?: RequestInit) =>
        url.endsWith('/active-tenant') ? Promise.reject(new Error('down')) : network(url, init)) as never);
      await open('Account: live-a');
      await click('Save');
      await pause();
      expect(choices()).toBe(1);
      expect(sent).toEqual([]);
      expect(saved).toEqual([]);
    });

    it.each([
      ['the only account left is suspended', () => [{ ...ALL[0]!, status: 'SUSPENDED' }], 'live-gone'],
      ['the account the sign-in names is suspended, not gone', () => [ALL[0]!, { ...ALL[2]!, status: 'SUSPENDED' }], 'live-b'],
    ])('when the app opens and %s: the choice is left alone', async (_, list, named) => {
      memberships = list();
      switchElsewhere(named);
      await open(named === 'live-b' ? 'Account: live-b' : 'Account: live-a');
      await pause();
      expect(choices()).toBe(0);
    });

    it('another tab chooses while the list is read: that choice stays', async () => {
      memberships = [ALL[0]!, ALL[1]!, ALL[2]!];
      await open();
      switchElsewhere('live-gone');
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let asked = false;
      vi.mocked(fetch).mockImplementation((async (url: string, init?: RequestInit) => {
        if (url.endsWith('/memberships')) {
          asked = true;
          await held;
        }
        return network(url, init);
      }) as never);
      await click('Save');
      await waitFor(() => expect(asked).toBe(true));
      switchElsewhere('live-b');
      await act(async () => release());
      await pause();
      expect(choices()).toBe(0);
      expect(claim).toBe('live-b');
      await click('Save');
      expect(await screen.findByRole('heading', { name: 'Account: live-b' })).toBeInTheDocument();
      expect(saved).toEqual([]);
    });

    it('it cannot go back: requests stay refused, and it is tried once only', async () => {
      await open();
      sent = [];
      memberships = [ALL[0]!, ALL[1]!];
      switchElsewhere('live-gone');
      vi.mocked(fetch).mockImplementation(((url: string, init?: RequestInit) =>
        url.endsWith('/active-tenant') ? Promise.reject(new Error('down')) : network(url, init)) as never);
      await click('Save');
      await screen.findByRole('alert');
      await pause();
      await click('Save');
      await pause();
      expect(choices()).toBe(1);
      expect(screen.getByRole('heading', { name: 'Account: live-a' })).toBeInTheDocument();
      expect(sent).toEqual([]);
      expect(saved).toEqual([]);
    });

    it.each([
      ['the list is empty', () => []],
      ['the account on screen is suspended', () => [{ ...ALL[0]!, status: 'SUSPENDED' }]],
      ['the account on screen is gone too', () => [ALL[2]!, ALL[3]!]],
    ])('%s: the choice is left alone', async (_, list) => {
      await open();
      memberships = list();
      switchElsewhere('live-gone');
      await click('Save');
      await screen.findByRole('alert');
      await pause();
      expect(choices()).toBe(0);
      expect(saved).toEqual([]);
    });
  });

  it('the memberships cannot be read: nothing is sent, and the next request tries the move again', async () => {
    await open();
    sent = [];
    switchElsewhere('live-b');
    vi.mocked(fetch).mockImplementation(((url: string, init?: RequestInit) =>
      url.endsWith('/memberships') ? Promise.resolve(new Response('', { status: 500 })) : network(url, init)) as never);
    await click('Save');
    await screen.findByRole('alert');
    expect(sent).toEqual([]);

    vi.mocked(fetch).mockImplementation(network as never);
    await click('Save');
    expect(await screen.findByRole('heading', { name: 'Account: live-b' })).toBeInTheDocument();
    expect(saved).toEqual([]);
  });
});

describe('no change of account', () => {
  it.each([
    ['the sign-in moves to the test tenant of the same account', 'test-a'],
    ['the sign-in names no tenant (the server decides)', null],
  ])('%s: requests go out and the page stays', async (_, to) => {
    if (!to) memberships = [ALL[0]!, ALL[1]!]; // in several accounts, the server refuses
    await open();
    mounts.mockClear();
    await userEvent.type(screen.getByLabelText('Draft'), 'kept');
    claim = to;
    renewal += 1;
    await click('Save');
    await click('Save in a new context');
    await waitFor(() => expect(saved).toEqual(['st-live-a-live', `st-${to ?? 'none'}-live`]));
    await act(async () => {
      await expect(tenancy.getAccountIdToken()).resolves.toBe(idToken());
      await expect(tenancy.listAppContexts('live-a')).resolves.toEqual([]);
    });
    expect(screen.getByRole('heading', { name: 'Account: live-a' })).toBeInTheDocument();
    expect(screen.getByLabelText('Draft')).toHaveValue('kept');
    expect(mounts).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a tenant added to the account since the page opened is no other account', async () => {
    memberships = [ALL[0]!];
    await open();
    mounts.mockClear();
    memberships = [ALL[0]!, ALL[1]!];
    switchElsewhere('test-a');
    await click('Save in a new context');
    await waitFor(() => expect(tenancy.memberships).toHaveLength(2));
    await click('Save');
    await waitFor(() => expect(saved).not.toHaveLength(0));
    expect(screen.getByRole('heading', { name: 'Account: live-a' })).toBeInTheDocument();
    expect(mounts).not.toHaveBeenCalled();
  });

  it('a live/test switch made here works', async () => {
    await open();
    await screen.findByText('Settings: live-a');
    mounts.mockClear();
    await userEvent.type(screen.getByLabelText('Draft'), 'kept');
    await act(async () => {
      await tenancy.setTenant('test-a');
    });
    expect(await screen.findByText('Rows: st-test-a-test')).toBeInTheDocument();
    // Under a key that names no tenant, the page reads for the tenant now on screen.
    expect(await screen.findByText('Settings: test-a')).toBeInTheDocument();
    expect(screen.getByLabelText('Draft')).toHaveValue('kept');
    expect(mounts).not.toHaveBeenCalled();
    await click('Save');
    await waitFor(() => expect(saved).toEqual(['st-test-a-test']));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('a switch made here', () => {
  it('to another account keeps nothing of the old one, even when the new one cannot be read', async () => {
    await open();
    await screen.findByText('Settings: live-a');
    await userEvent.type(screen.getByLabelText('Draft'), 'for account A');
    settingsDown = true;
    await act(async () => {
      await tenancy.setTenant('live-b');
    });
    expect(await screen.findByText('Rows: st-live-b-live')).toBeInTheDocument();
    expect(screen.getByText('Settings: none')).toBeInTheDocument();
    expect(screen.getByLabelText('Draft')).toHaveValue('');
  });

  it('to another account works, without the message', async () => {
    await open();
    await act(async () => {
      await tenancy.setTenant('live-b');
    });
    expect(await screen.findByText('Rows: st-live-b-live')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('closes the message of a change refused before it', async () => {
    await open();
    switchElsewhere('live-b');
    await click('Save');
    await screen.findByRole('alert');
    await act(async () => {
      await tenancy.setTenant('live-a');
    });
    await screen.findByText('Rows: st-live-a-live');
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('to the account another tab already chose renews the sign-in, although the server saw no change', async () => {
    await open();
    stored = 'live-b'; // chosen elsewhere; this tab's token still names account A
    await act(async () => {
      await tenancy.setTenant('live-b');
    });
    expect(claim).toBe('live-b');
    expect(await screen.findByText('Rows: st-live-b-live')).toBeInTheDocument();
  });

  it('that does not reach the sign-in is refused, and the page stays', async () => {
    await open();
    vi.mocked(fetchAuthSession).mockImplementation((async () => {
      const token = idToken(); // the renewal keeps naming account A
      return { tokens: { idToken: { toString: () => token } } };
    }) as never);
    await act(async () => {
      await expect(tenancy.setTenant('live-b')).rejects.toMatchObject({ code: 'UNKNOWN' });
    });
    expect(screen.getByRole('heading', { name: 'Account: live-a' })).toBeInTheDocument();
    expect(sent.filter((s) => s.includes('live-b'))).toEqual([]);
  });
});

// The server gives a member who is no owner a token for the tenant their sign-in names,
// whichever one is asked for. So for them live and test are kept apart like two accounts.
describe('a member of both the live and the test tenant', () => {
  beforeEach(() => {
    memberships = [ALL[0]!, ALL[1]!].map((m) => ({ ...m, role: 'SUB_USER' }));
  });

  it.each([
    ['a token cached before the switch', 'Save'],
    ['no token yet', 'Save in a new context'],
  ])('switched to test in another tab: a change made for live is not sent: %s', async (_, button) => {
    await open();
    sent = [];
    mounts.mockClear();
    switchElsewhere('test-a');
    await click(button);

    expect(await screen.findByRole('heading', { name: 'Account: test-a' })).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent(REFUSED);
    expect(saved).toEqual([]);
    await screen.findByText('Rows: st-test-a-test');
    expect(new Set(sent)).toEqual(new Set(['/developer/scoped-token test as test-a']));
    expect(mounts).not.toHaveBeenCalled();

    await click('Save');
    await waitFor(() => expect(saved).toEqual(['st-test-a-test']));
  });

  it('switches to test here: the pages read test, without the message', async () => {
    await open();
    await act(async () => {
      await tenancy.setTenant('test-a');
    });
    expect(await screen.findByText('Rows: st-test-a-test')).toBeInTheDocument();
    expect(await screen.findByText('Settings: test-a')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('ownership transferred while the page is open', () => {
  const asMember = (rows: object[]): object[] => rows.map((m) => ({ ...m, role: 'SUB_USER' }));

  it('from the user: a request goes to the tenant the sign-in names, on a page that shows it', async () => {
    await open();
    memberships = asMember(ALL);
    claim = stored = 'test-a'; // fine for an owner: the page showed live
    renewal += 1;
    await click('Save in a new context');
    expect(await screen.findByRole('heading', { name: 'Account: test-a' })).toBeInTheDocument();
    expect(saved).toEqual([]);
  });

  it('to the user: a refused request works the next time', async () => {
    memberships = asMember(ALL);
    await open();
    memberships = ALL;
    claim = 'test-a';
    renewal += 1;
    await click('Save');
    await screen.findByRole('alert');
    await waitFor(() => expect(tenancy.memberships[0]!.role).toBe('OWNER'));
    await click('Save');
    await waitFor(() => expect(saved).toEqual(['st-live-a-live']));
    expect(screen.getByRole('heading', { name: 'Account: live-a' })).toBeInTheDocument();
  });
});

describe('an adapter that gives a new ID token on every call', () => {
  it('is not refused', async () => {
    await open();
    vi.mocked(fetchAuthSession).mockImplementation((async () => {
      renewal += 1;
      const token = idToken();
      return { tokens: { idToken: { toString: () => token } } };
    }) as never);
    await click('Save');
    await waitFor(() => expect(saved).toHaveLength(1));
  });
});

describe('another person signed in, in the same account', () => {
  const signInElsewhere = (): void => {
    person = 'sub-q';
    renewal += 1;
  };

  it.each(['Save', 'Save in a new context'])('%s is not sent, and the page starts again for them', async (button) => {
    await open();
    await userEvent.type(screen.getByLabelText('Draft'), 'by P');
    signInElsewhere();
    await click(button);
    await waitFor(() => expect(auth.user?.sub).toBe('sub-q'));
    expect(await screen.findByText('Rows: st-live-a-live')).toBeInTheDocument();
    expect(screen.getByLabelText('Draft')).toHaveValue('');
    expect(saved).toEqual([]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a switch does not move their sign-in', async () => {
    await open();
    signInElsewhere();
    await act(async () => {
      await expect(tenancy.setTenant('live-b')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    });
    expect(stored).toBe('live-a');
    await waitFor(() => expect(auth.user?.sub).toBe('sub-q'));
  });

  it('a switch begun while they are read leaves nothing of the first one', async () => {
    await open();
    await userEvent.type(screen.getByLabelText('Draft'), 'by P');
    signInElsewhere();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(getCurrentUser).mockClear();
    vi.mocked(getCurrentUser).mockImplementation((async () => {
      await held;
      return { userId: person, username: person };
    }) as never);
    await click('Save');
    await waitFor(() => expect(getCurrentUser).toHaveBeenCalled());
    await act(async () => {
      await expect(tenancy.setTenant('live-b')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    });
    sent = [];
    await act(async () => release());
    await waitFor(() => expect(auth.user?.sub).toBe('sub-q'));
    await waitFor(() => expect(screen.getByLabelText('Draft')).toHaveValue(''));
    await waitFor(() => expect(sent).toContain('/developer/scoped-token live as live-a'));
    expect(stored).toBe('live-a');
    expect(saved).toEqual([]);
  });

  it('a switch refused while their memberships are read does not keep the first one on screen', async () => {
    await open();
    signInElsewhere();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const reading = vi.fn();
    vi.mocked(fetch).mockImplementation(((url: string, init?: RequestInit) => {
      if (!url.endsWith('/memberships')) return network(url, init);
      reading();
      return held.then(() => network(url, init));
    }) as never);
    await click('Save');
    await waitFor(() => expect(reading).toHaveBeenCalled());
    await act(async () => {
      await expect(tenancy.setTenant('live-b')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    });
    await act(async () => release());
    await waitFor(() => expect(auth.user?.sub).toBe('sub-q'));
    expect(stored).toBe('live-a');
    expect(saved).toEqual([]);
  });

  it('a switch they are put on screen during is refused', async () => {
    await open();
    vi.mocked(amplifySignIn).mockResolvedValue({ isSignedIn: true, nextStep: { signInStep: 'DONE' } } as never);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const asUsual = vi.mocked(fetchAuthSession).getMockImplementation()!;
    // The switch asks for the token, and gets it only once the other person is on screen.
    vi.mocked(fetchAuthSession).mockImplementationOnce((async () => {
      await held;
      return asUsual();
    }) as never);
    let switched!: Promise<unknown>;
    act(() => {
      switched = tenancy.setTenant('live-b').catch((e: unknown) => e);
    });
    signInElsewhere();
    await act(async () => {
      await auth.signIn!({ email: 'q@example.com', password: 'pw' });
    });
    await waitFor(() => expect(auth.user?.sub).toBe('sub-q'));
    await act(async () => release());
    await expect(switched).resolves.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    expect(stored).toBe('live-a');
  });

  it('here, on the other tenant: a key that names no tenant holds nothing of the first one\'s', async () => {
    await open();
    signInElsewhere();
    claim = 'test-a';
    vi.mocked(amplifySignIn).mockResolvedValue({ isSignedIn: true, nextStep: { signInStep: 'DONE' } } as never);
    await act(async () => {
      await auth.signIn!({ email: 'q@example.com', password: 'pw' });
    });
    expect(await screen.findByText('Settings: test-a')).toBeInTheDocument();
  });

  it('whose sign-in names no tenant is shown their own account', async () => {
    await open();
    signInElsewhere();
    claim = null;
    memberships = [ALL[2]!];
    await click('Save');
    expect(await screen.findByRole('heading', { name: 'Account: live-b' })).toBeInTheDocument();
    expect(auth.user?.sub).toBe('sub-q');
    expect(saved).toEqual([]);
  });

  it('here, over the first one and without a sign-out: no token and no data of the first one is left', async () => {
    await open();
    queryClient.setQueryData(['held'], 'read by P');
    await userEvent.type(screen.getByLabelText('Draft'), 'typed by P');
    signInElsewhere();
    sent = [];
    vi.mocked(amplifySignIn).mockResolvedValue({ isSignedIn: true, nextStep: { signInStep: 'DONE' } } as never);
    await act(async () => {
      await auth.signIn!({ email: 'q@example.com', password: 'pw' });
    });
    expect(auth.user?.sub).toBe('sub-q');
    await waitFor(() => expect(sent).toContain('/developer/scoped-token live as live-a'));
    expect(queryClient.getQueryData(['held'])).toBeUndefined();
    expect(screen.getByLabelText('Draft')).toHaveValue('');
  });

  it('their list of app contexts is not given to the first one', async () => {
    await open();
    signInElsewhere();
    await act(async () => {
      await expect(tenancy.listAppContexts('live-a')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    });
  });

  it('who cannot be read at first: they are read again a moment later', async () => {
    await open();
    signInElsewhere();
    vi.mocked(getCurrentUser).mockRejectedValueOnce(new Error('down'));
    await click('Save');
    await waitFor(() => expect(auth.user?.sub).toBe('sub-q'), { timeout: 4000 });
    expect(saved).toEqual([]);
  });

  it.each([
    ['their late read does not replace them', false],
    ['nor are they signed out when the next read fails', true],
  ])('while a third one signs in here: %s', async (_, nextFails) => {
    await open();
    signInElsewhere();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(fetchUserAttributes).mockClear();
    vi.mocked(fetchUserAttributes).mockImplementationOnce((async () => {
      await held;
      return { sub: 'sub-q', email: 'q@example.com' };
    }) as never);
    await click('Save');
    await waitFor(() => expect(fetchUserAttributes).toHaveBeenCalled());
    person = 'sub-r';
    renewal += 1;
    vi.mocked(amplifySignIn).mockResolvedValue({ isSignedIn: true, nextStep: { signInStep: 'DONE' } } as never);
    await act(async () => {
      await auth.signIn!({ email: 'r@example.com', password: 'pw' });
    });
    expect(auth.user?.sub).toBe('sub-r');
    if (nextFails) vi.mocked(fetchUserAttributes).mockRejectedValue(new Error('down'));
    const users: (string | undefined)[] = [];
    await act(async () => release());
    users.push(auth.user?.sub);
    for (let i = 0; i < 15; i++) {
      await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 100))));
      users.push(auth.user?.sub);
    }
    expect(new Set(users)).toEqual(new Set(['sub-r']));
  });

  it('who cannot be read at all: the first one is off the screen, and no session is ended', async () => {
    vi.mocked(amplifySignOut).mockClear();
    await open();
    queryClient.setQueryData(['held'], 'read by P');
    signInElsewhere();
    vi.mocked(getCurrentUser).mockRejectedValue(new Error('down'));
    await click('Save');
    await waitFor(() => expect(auth.user).toBeNull(), { timeout: 4000 });
    expect(queryClient.getQueryData(['held'])).toBeUndefined();
    expect(saved).toEqual([]);
    expect(amplifySignOut).not.toHaveBeenCalled();
  });
});

describe('signed out', () => {
  it('here while the person of another tab is read: stays signed out', async () => {
    await open();
    person = 'sub-q';
    renewal += 1;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(getCurrentUser).mockImplementation((async () => {
      await held;
      return { userId: person, username: person };
    }) as never);
    vi.mocked(getCurrentUser).mockClear();
    await click('Save');
    await waitFor(() => expect(getCurrentUser).toHaveBeenCalled());
    await act(async () => {
      await auth.signOut();
      release();
    });
    expect(auth.user).toBeNull();
  });

  it('in another tab: a token still cached here is not used', async () => {
    await open();
    vi.mocked(fetchAuthSession).mockResolvedValue({} as never);
    await expect(getVectrosApiToken('live-a')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  });

  it('here: nothing read by the last user stays cached', async () => {
    await open();
    await screen.findByText('Settings: live-a');
    vi.mocked(fetchAuthSession).mockResolvedValue({} as never);
    await act(async () => {
      await auth.signOut();
    });
    // The page of this test stays after sign-out and reads again, for no tenant.
    expect(queryClient.getQueryCache().getAll().map((q) => q.state.data)).not.toContain('live-a');
  });
});

describe('a tenant the memberships do not list', () => {
  it('gets no token, in place of one for live', async () => {
    memberships = [ALL[0]!, ALL[1]!];
    await open();
    claim = null; // a sign-in that names no tenant passes the account check
    renewal += 1;
    sent = [];
    await expect(getVectrosApiToken('test-new')).rejects.toThrow("Tenant test-new is not in the signed-in user's memberships.");
    expect(sent).toEqual([]);

    memberships = [ALL[0]!, ALL[1]!, { ...ALL[1]!, tenantId: 'test-new' }];
    await expect(getVectrosApiToken('test-new', 'ctx')).resolves.toBe('st-none-test');
  });
});

describe('a switch elsewhere noticed during one made here', () => {
  it('does not override it, and is looked at again after it', async () => {
    await open();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(fetch).mockImplementation(((url: string, init?: RequestInit) =>
      url.endsWith('/active-tenant') ? held.then(() => network(url, init)) : network(url, init)) as never);
    let done!: Promise<void>;
    act(() => {
      done = tenancy.setTenant('test-b');
    });
    switchElsewhere('live-b');
    await act(async () => {
      await expect(getVectrosApiToken('live-a')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    });
    expect(screen.getByRole('heading', { name: 'Account: live-a' })).toBeInTheDocument();
    await act(async () => {
      release();
      await done;
    });
    expect(await screen.findByText('Rows: st-test-b-test')).toBeInTheDocument();
  });
});

// The server can hold another choice than the page shows. A routine renewal then moves
// the sign-in there. The page must follow before anything is read or saved for it.
describe('the stored choice and the page have come apart', () => {
  /** The next renewal of the sign-in, which nobody asked for. */
  const renew = (): void => {
    claim = stored;
    renewal += 1;
  };
  const withoutRefresh = (): void => {
    vi.mocked(fetchAuthSession).mockImplementation((async (options?: { forceRefresh?: boolean }) => {
      if (options?.forceRefresh) throw new Error('refresh failed');
      const token = idToken();
      return { tokens: { idToken: { toString: () => token } } };
    }) as never);
  };
  /** Fail the nth POST of a switch, after or before the server stored it. */
  const failPost = (nth: number, how: { readonly stored: boolean }): void => {
    let posts = 0;
    vi.mocked(fetch).mockImplementation(((url: string, init?: RequestInit) => {
      if (!url.endsWith('/active-tenant') || ++posts !== nth) return network(url, init);
      if (how.stored) void network(url, init);
      return Promise.reject(new Error('no answer'));
    }) as never);
  };
  const refusedSwitch = (): Promise<void> =>
    act(async () => {
      await expect(tenancy.setTenant('live-b')).rejects.toThrow();
    });

  it.each([
    ['the choice was changed on another device', async () => void (stored = 'live-b')],
    [
      'the POST of a switch got no answer',
      async () => {
        failPost(1, { stored: true });
        await refusedSwitch();
      },
    ],
    [
      'the old choice could not be put back after a failed switch',
      async () => {
        withoutRefresh();
        failPost(2, { stored: false });
        await refusedSwitch();
      },
    ],
    [
      'a switch failed for a sign-in that named no tenant',
      async () => {
        claim = null;
        renewal += 1;
        withoutRefresh();
        await refusedSwitch();
      },
    ],
  ])('%s: after the renewal the page follows, and nothing is saved', async (_, comeApart) => {
    await open();
    await comeApart();
    expect(stored).toBe('live-b');
    expect(screen.getByRole('heading', { name: 'Account: live-a' })).toBeInTheDocument();
    sent = [];
    renew();
    await click('Save');

    await screen.findByText('Rows: st-live-b-live');
    expect(await screen.findByRole('alert')).toHaveTextContent(REFUSED);
    expect(saved).toEqual([]);
    expect(new Set(sent)).toEqual(new Set(['/developer/scoped-token live as live-b']));
  });

  it('a sign-in that names no tenant, for a person in several: left to the server, which refuses', async () => {
    await open();
    stored = 'live-b';
    claim = null;
    renewal += 1;
    refusedByServer = 0;
    await click('Save in a new context');
    expect(await screen.findByText('Save failed', undefined, { timeout: 4000 })).toBeInTheDocument();
    expect(refusedByServer).toBeGreaterThan(0);
    expect(saved).toEqual([]);
    expect(screen.getByRole('heading', { name: 'Account: live-a' })).toBeInTheDocument();

    // Once the sign-in names its tenant again, the page follows it.
    renew();
    await click('Save');
    expect(await screen.findByRole('heading', { name: 'Account: live-b' })).toBeInTheDocument();
    expect(saved).toEqual([]);
  });
});

describe('password and two-factor calls after another person signed in elsewhere', () => {
  it.each([
    ['getMfaStatus', () => auth.getMfaStatus!(), fetchMFAPreference],
    ['setUpTotp', () => auth.setUpTotp!(), setUpTOTP],
    ['verifyTotpSetup', () => auth.verifyTotpSetup!('123456'), verifyTOTPSetup],
    ['disableTotp', () => auth.disableTotp!(), updateMFAPreference],
    ['changePassword', () => auth.changePassword!({ oldPassword: 'a', newPassword: 'b' }), updatePassword],
  ])('%s is refused, never reaches their sign-in, and shows them', async (_, call, reaches) => {
    vi.mocked(reaches).mockClear();
    await open();
    person = 'sub-q';
    renewal += 1;
    await act(async () => {
      await expect(call()).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    });
    expect(reaches).not.toHaveBeenCalled();
    await waitFor(() => expect(auth.user?.sub).toBe('sub-q'));
  });

  it.each([
    ['the same person', () => undefined],
    [
      'a token that is no JWT',
      () => vi.mocked(fetchAuthSession).mockResolvedValue({ tokens: { idToken: { toString: () => 'opaque' } } } as never),
    ],
  ])('%s: the call goes through', async (_, arrange) => {
    vi.mocked(updatePassword).mockClear();
    vi.mocked(updatePassword).mockResolvedValue(undefined as never);
    await open();
    arrange();
    await auth.changePassword!({ oldPassword: 'a', newPassword: 'b' });
    expect(updatePassword).toHaveBeenCalledTimes(1);
  });
});

describe('this tab comes to the front', () => {
  it('nobody is signed in: the user and what they read are gone here, and no other session is ended', async () => {
    vi.mocked(amplifySignOut).mockClear();
    await open();
    queryClient.setQueryData(['held'], 'read by P');
    vi.mocked(fetchAuthSession).mockResolvedValue({ tokens: undefined } as never);
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(auth.user).toBeNull(), { timeout: 4000 });
    await waitFor(() => expect(queryClient.getQueryData(['held'])).toBeUndefined());
    expect(amplifySignOut).not.toHaveBeenCalled();
  });

  it('someone else signs in during the second look: they are shown, not the sign-in page', async () => {
    await open();
    let looks = 0;
    vi.mocked(fetchAuthSession).mockImplementation((async () => {
      if (++looks === 1) {
        person = 'sub-q';
        return { tokens: undefined };
      }
      const token = idToken();
      return { tokens: { idToken: { toString: () => token } } };
    }) as never);
    const users: (string | undefined)[] = [];
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => {
      users.push(auth.user?.sub);
      expect(auth.user?.sub).toBe('sub-q');
    }, { timeout: 4000 });
    expect(users).not.toContain(undefined);
  });

  it('a tab that is not visible does nothing', async () => {
    await open();
    person = 'sub-q';
    vi.mocked(fetchAuthSession).mockClear();
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
    state.mockRestore();
    expect(fetchAuthSession).not.toHaveBeenCalled();
    expect(auth.user?.sub).toBe('sub-p');
  });

  it('an adapter that never gave an ID token: nobody is taken off the screen', async () => {
    vi.mocked(fetchAuthSession).mockResolvedValue({ tokens: undefined } as never);
    const provider = new CognitoAuthProvider({ developerApiBase: 'https://api.test', productName: 'Test' });
    vi.spyOn(provider, 'getMemberships').mockResolvedValue(ALL as never);
    vi.spyOn(provider, 'getActiveTenant').mockResolvedValue('live-a');
    function Who(): React.JSX.Element {
      return <p>{`User: ${useAuth().user?.sub ?? 'none'}`}</p>;
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AuthProvider provider={provider}>
          <CurrentTenantProvider tenancyProvider={provider}>
            <Who />
          </CurrentTenantProvider>
        </AuthProvider>
      </QueryClientProvider>,
    );
    await screen.findByText('User: sub-p');
    document.dispatchEvent(new Event('visibilitychange'));
    await act(() => new Promise((resolve) => setTimeout(resolve, 1300)));
    expect(screen.getByText('User: sub-p')).toBeInTheDocument();
  });
});
