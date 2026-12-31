// ---------------------------------------------------------------------------
// CurrentTenantProvider tests — identity-driven membership loading.
//
// The provider sits ABOVE the router in every reference app, so it does NOT
// remount when a user navigates from the login page into the app after signing
// in. Its membership load must therefore key on the signed-in identity and
// re-run on every identity change (sign-in, sign-out, account swap) — a
// mount-only load would capture the pre-sign-in (no-session) state and never
// refresh, leaving the active tenant null and every scope-gated surface hidden
// until a full page reload.
//
// These tests exercise the provider directly (QueryClientProvider + AuthProvider
// + a mock adapter) so the contract is guarded in the package that owns it, not
// only via the consuming apps' integration tests.
// ---------------------------------------------------------------------------

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuthProvider } from './AuthProvider';
import { AuthError } from './errors';
import { CurrentTenantProvider } from './CurrentTenantProvider';
import { useCurrentTenant } from './useCurrentTenant';
import { useAuth } from './useAuth';
import { __resetVectrosApiTokenCacheForTest } from './vectrosApiTokenCache';
import type { AuthUser, TenantMembership } from './types';
import { makeMockAuthProvider } from '../test/mockAuthProvider';
import type { FullMockProvider } from '../test/mockAuthProvider';

const ALICE: AuthUser = { sub: 'sub-alice', email: 'alice@example.com', firstName: 'Alice', lastName: 'Smith' };
const BOB: AuthUser = { sub: 'sub-bob', email: 'bob@example.com', firstName: 'Bob', lastName: 'Jones' };

const ACME: TenantMembership = {
  tenantId: 'tnt_acme',
  tenantName: 'Acme',
  tenantKind: 'live',
  role: 'OWNER',
  status: 'ACTIVE',
  partnerId: 'p_acme',
};
const GLOBEX: TenantMembership = {
  tenantId: 'tnt_globex',
  tenantName: 'Globex',
  tenantKind: 'live',
  role: 'OWNER',
  status: 'ACTIVE',
  partnerId: 'p_globex',
};

function wrapper(adapter: FullMockProvider) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={queryClient}>
      <AuthProvider provider={adapter}>
        <CurrentTenantProvider tenancyProvider={adapter}>{children}</CurrentTenantProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}

/** Read the provider + auth together so a test can drive sign-in/out and observe tenant state. */
function renderProvider(adapter: FullMockProvider) {
  return renderHook(() => ({ tenant: useCurrentTenant(), auth: useAuth() }), {
    wrapper: wrapper(adapter),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  __resetVectrosApiTokenCacheForTest();
});

describe('CurrentTenantProvider identity-driven load', () => {
  it('reloads memberships + active tenant when the user signs in AFTER mount (first-login regression)', async () => {
    // Mounts with no session (the provider is above the router → no remount on
    // the login→app navigation). A mount-only load would leave tenant null here
    // even after sign-in; the identity-keyed load must resolve it with no reload.
    let signedIn = false;
    const adapter = makeMockAuthProvider({
      getCurrentUser: vi.fn().mockImplementation(async () => (signedIn ? ALICE : null)),
      signIn: vi.fn().mockImplementation(async () => {
        signedIn = true;
        return { kind: 'COMPLETE' as const };
      }),
      getMemberships: vi.fn().mockImplementation(async () => (signedIn ? [ACME, GLOBEX] : [])),
      getActiveTenant: vi.fn().mockImplementation(async () => (signedIn ? 'tnt_acme' : null)),
    });
    const { result } = renderProvider(adapter);

    await waitFor(() => expect(result.current.tenant.loading).toBe(false));
    expect(result.current.tenant.tenant).toBeNull();

    await act(async () => {
      await result.current.auth.signIn!({ email: ALICE.email, password: 'pw' });
    });

    await waitFor(() => expect(result.current.tenant.tenant).toBe('tnt_acme'));
    expect(result.current.tenant.memberships).toHaveLength(2);
  });

  it('clears memberships + active tenant when the user signs out', async () => {
    // Signed in at mount; signing out must drop the prior identity's tenant so
    // it can never bleed into the next session.
    let signedIn = true;
    const adapter = makeMockAuthProvider({
      getCurrentUser: vi.fn().mockImplementation(async () => (signedIn ? ALICE : null)),
      signOut: vi.fn().mockImplementation(async () => {
        signedIn = false;
      }),
      getMemberships: vi.fn().mockImplementation(async () => (signedIn ? [ACME] : [])),
      getActiveTenant: vi.fn().mockImplementation(async () => (signedIn ? 'tnt_acme' : null)),
    });
    const { result } = renderProvider(adapter);

    await waitFor(() => expect(result.current.tenant.tenant).toBe('tnt_acme'));

    await act(async () => {
      await result.current.auth.signOut();
    });

    await waitFor(() => expect(result.current.tenant.tenant).toBeNull());
    expect(result.current.tenant.memberships).toEqual([]);
  });

  it('a switch made while the memberships load is not undone when the load ends', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const setActiveTenant = vi.fn().mockResolvedValue(undefined);
    const adapter = makeMockAuthProvider({
      getCurrentUser: vi.fn().mockResolvedValue(ALICE),
      getMemberships: vi.fn().mockImplementation(async () => {
        await held;
        return [ACME, GLOBEX];
      }),
      getActiveTenant: vi.fn().mockResolvedValue('tnt_acme'),
      setActiveTenant,
    });
    const { result } = renderProvider(adapter);
    await waitFor(() => expect(result.current.auth.user).not.toBeNull());
    await act(async () => {
      await result.current.tenant.setTenant('tnt_globex');
    });
    await act(async () => release());
    await waitFor(() => expect(result.current.tenant.loading).toBe(false));
    expect(result.current.tenant.memberships).toHaveLength(2);
    expect(result.current.tenant.tenant).toBe('tnt_globex');
  });

  it('a switch begun before the user is loaded is not refused', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const setActiveTenant = vi.fn().mockResolvedValue(undefined);
    const adapter = makeMockAuthProvider({
      getCurrentUser: vi.fn().mockResolvedValue(ALICE),
      getMemberships: vi.fn().mockResolvedValue([ACME, GLOBEX]),
      getActiveTenant: vi.fn().mockResolvedValue('tnt_acme'),
      getIdToken: vi.fn().mockImplementationOnce(async () => {
        await held;
        return null;
      }),
      setActiveTenant,
    });
    const { result } = renderProvider(adapter);
    let switched!: Promise<void>;
    act(() => {
      switched = result.current.tenant.setTenant('tnt_globex');
    });
    await waitFor(() => expect(result.current.auth.user).not.toBeNull());
    await act(async () => {
      release();
      await switched;
    });
    expect(setActiveTenant).toHaveBeenCalledWith('tnt_globex');
  });

  it('reloads for the new identity when the signed-in user changes (account swap)', async () => {
    // Alice at mount → Bob after a fresh sign-in. The tenant must follow the new
    // identity, not stick on Alice's.
    let current: AuthUser = ALICE;
    const adapter = makeMockAuthProvider({
      getCurrentUser: vi.fn().mockImplementation(async () => current),
      signIn: vi.fn().mockImplementation(async () => {
        current = BOB;
        return { kind: 'COMPLETE' as const };
      }),
      getMemberships: vi
        .fn()
        .mockImplementation(async () => (current.sub === 'sub-bob' ? [GLOBEX] : [ACME])),
      getActiveTenant: vi
        .fn()
        .mockImplementation(async () => (current.sub === 'sub-bob' ? 'tnt_globex' : 'tnt_acme')),
    });
    const { result } = renderProvider(adapter);

    await waitFor(() => expect(result.current.tenant.tenant).toBe('tnt_acme'));

    await act(async () => {
      await result.current.auth.signIn!({ email: BOB.email, password: 'pw' });
    });

    await waitFor(() => expect(result.current.tenant.tenant).toBe('tnt_globex'));
    expect(result.current.tenant.memberships).toEqual([GLOBEX]);
  });
});

describe('CurrentTenantProvider and memberships that are not active', () => {
  it('defaults to a membership the user can act in when no active tenant is known', async () => {
    const adapter = makeMockAuthProvider({
      getCurrentUser: vi.fn().mockResolvedValue(ALICE),
      getMemberships: vi.fn().mockResolvedValue([{ ...ACME, status: 'SUSPENDED' }, GLOBEX]),
      getActiveTenant: vi.fn().mockResolvedValue(null),
    });
    const { result } = renderProvider(adapter);
    await waitFor(() => expect(result.current.tenant.tenant).toBe('tnt_globex'));
  });

  it.each(['pending', undefined])('takes a membership whose status is %s as usable, as the server does', async (status) => {
    const first = { ...ACME, status } as unknown as typeof ACME;
    const adapter = makeMockAuthProvider({
      getCurrentUser: vi.fn().mockResolvedValue(ALICE),
      getMemberships: vi.fn().mockResolvedValue([first, GLOBEX]),
      getActiveTenant: vi.fn().mockResolvedValue(null),
    });
    const { result } = renderProvider(adapter);
    await waitFor(() => expect(result.current.tenant.tenant).toBe(ACME.tenantId));
  });

  it('reads the memberships again when a switch is refused because the membership is not active', async () => {
    const refusal = new AuthError('MEMBERSHIP_INACTIVE', 'not active');
    const adapter = makeMockAuthProvider({
      getCurrentUser: vi.fn().mockResolvedValue(ALICE),
      getMemberships: vi
        .fn()
        .mockResolvedValueOnce([ACME, GLOBEX])
        .mockResolvedValue([ACME, { ...GLOBEX, status: 'SUSPENDED' }]),
      getActiveTenant: vi.fn().mockResolvedValue('tnt_acme'),
      setActiveTenant: vi.fn().mockRejectedValue(refusal),
    });
    const { result } = renderProvider(adapter);
    await waitFor(() => expect(result.current.tenant.tenant).toBe('tnt_acme'));

    await act(async () => {
      await expect(result.current.tenant.setTenant('tnt_globex')).rejects.toBe(refusal);
    });

    await waitFor(() => expect(result.current.tenant.memberships[1]?.status).toBe('SUSPENDED'));
    expect(result.current.tenant.tenant).toBe('tnt_acme');
  });

  it('keeps the list when the second read answers empty (no readable session)', async () => {
    const adapter = makeMockAuthProvider({
      getCurrentUser: vi.fn().mockResolvedValue(ALICE),
      getMemberships: vi.fn().mockResolvedValue([ACME, GLOBEX]),
      getActiveTenant: vi.fn().mockResolvedValue('tnt_acme'),
      setActiveTenant: vi.fn().mockRejectedValue(new AuthError('MEMBERSHIP_INACTIVE', 'not active')),
    });
    const { result } = renderProvider(adapter);
    await waitFor(() => expect(result.current.tenant.tenant).toBe('tnt_acme'));
    vi.mocked(adapter.getMemberships).mockClear().mockResolvedValue([]);
    await act(async () => {
      await expect(result.current.tenant.setTenant('tnt_globex')).rejects.toThrow();
    });
    expect(adapter.getMemberships).toHaveBeenCalledTimes(1);
    expect(result.current.tenant.memberships).toHaveLength(2);
  });

  it('does not read them again after any other failure', async () => {
    const adapter = makeMockAuthProvider({
      getCurrentUser: vi.fn().mockResolvedValue(ALICE),
      getMemberships: vi.fn().mockResolvedValue([ACME, GLOBEX]),
      getActiveTenant: vi.fn().mockResolvedValue('tnt_acme'),
      setActiveTenant: vi.fn().mockRejectedValue(new Error('network')),
    });
    const { result } = renderProvider(adapter);
    await waitFor(() => expect(result.current.tenant.tenant).toBe('tnt_acme'));
    vi.mocked(adapter.getMemberships).mockClear();
    await act(async () => {
      await expect(result.current.tenant.setTenant('tnt_globex')).rejects.toThrow('network');
    });
    expect(adapter.getMemberships).not.toHaveBeenCalled();
  });
});
