// ---------------------------------------------------------------------------
// CurrentTenantProvider — context provider for useCurrentTenant.
//
// Loads the real membership set + active tenant from the auth adapter (via
// useAuth, so it stays provider-agnostic) and owns the tenant-switch
// orchestration. The hook is in useCurrentTenant.ts.
//
// Sits inside <AuthProvider> (needs useAuth) AND <QueryClientProvider> (needs
// the query client to refetch tenant-scoped data on switch).
// ---------------------------------------------------------------------------

import { Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { ForgetUserContext, RefreshUserContext, RefusedWriteContext } from './accountFollow';
import type { RefusedWrite } from './accountFollow';
import { accountChangedError, actsElsewhere, isAccountChanged, isOtherAccount, isSameAccount } from './activeAccount';
import { AuthError, isAuthError } from './errors';
import { personOf } from './personOf';
import { useAuth } from './useAuth';
import { onSessionTenantReported } from './sessionTenant';
import {
  clearVectrosApiTokenCache,
  dropTokensForAccountChange,
  setAccountGuard,
} from './vectrosApiTokenCache';
import { CurrentTenantContext } from './useCurrentTenant';
import type { CurrentTenantContextValue } from './useCurrentTenant';
import type {
  AppContextSummary,
  ListAppContextsOptions,
  TenantId,
  TenantMembership,
  VectrosTenancyProvider,
} from './types';

/** Whether the server lets the user act through this membership. Like the
 *  server, it ignores the status's case and takes a missing one as usable: a
 *  custom `VectrosTenancyProvider` may pass its backend's value through. */
function isUsable(m: TenantMembership): boolean {
  const status = (m.status as string | null | undefined)?.toUpperCase();
  return !status || status === 'ACTIVE' || status === 'PENDING';
}

/**
 * A real mount always supplies `tenancyProvider`; omitting it is a wiring
 * bug, not a supported degrade mode (see `CurrentTenantProviderProps.tenancyProvider`
 * doc). Every code path below that degrades in its absence — the load effect
 * and the three read-only pass-throughs below, which their own
 * `VectrosTenancyProvider` contract documents as "MUST NOT throw" even on a
 * real no-session case — routes through this ONE warning so the signal is
 * consistent and easy to grep for, rather than each path inventing its own
 * message (or, worse, staying silent). `setTenant`/`linkInvitation` do NOT
 * use this: those are mutating actions with no documented no-throw
 * requirement, so they throw instead — a caller attempting a write should
 * see a hard failure, not a silent no-op.
 */
function warnNoTenancyProvider(action: string): void {
  console.warn(
    `CurrentTenantProvider: ${action} called with no tenancyProvider supplied — returning an ` +
      'empty/no-op result. This is very likely a wiring bug (a real mount forgot to pass ' +
      'tenancyProvider), not a legitimate empty state — see CurrentTenantProviderProps.tenancyProvider.',
  );
}

/** How long after a missing ID token or user to look again, before showing nobody. */
const SECOND_LOOK_MS = 1000;

/** The list just read, or the one held when it says the same: a new array makes every
 *  consumer that depends on it start again. */
function keepIfSame(next: ReadonlyArray<TenantMembership>) {
  return (held: ReadonlyArray<TenantMembership>): ReadonlyArray<TenantMembership> =>
    JSON.stringify(held) === JSON.stringify(next) ? held : next;
}

export interface CurrentTenantProviderProps {
  readonly children: ReactNode;
  /**
   * The Vectros multi-tenant developer-portal adapter (a `CognitoAuthProvider`
   * instance, or anything else implementing `VectrosTenancyProvider`) — the
   * SAME object passed to `<AuthProvider provider={...}>` above it, typed to
   * its tenancy facet specifically. NOT read through `useAuth()`: multi-
   * tenancy is Vectros's own model, structurally inapplicable to a BYO-IdP
   * provider, so it isn't part of the generic auth context at all — see
   * `types.ts`'s `VectrosTenancyProvider` doc. Omit only when every consumer
   * below is seeded (tests/Storybook via `initialMemberships`); a real mount
   * with no `tenancyProvider` and no seed never resolves a tenant.
   */
  readonly tenancyProvider?: VectrosTenancyProvider;
  /**
   * Test/Storybook seed: when provided, the provider uses these memberships
   * (and `initialTenant`) directly and SKIPS the tenancyProvider-driven async
   * load entirely (`tenancyProvider` is then unused). Lets render helpers
   * exercise tenant-scoped pages without scripting getMemberships/getActiveTenant.
   */
  readonly initialMemberships?: ReadonlyArray<TenantMembership>;
  /** Test/Storybook seed for the active tenant id. */
  readonly initialTenant?: TenantId;
}

export function CurrentTenantProvider({
  children,
  tenancyProvider,
  initialMemberships,
  initialTenant,
}: CurrentTenantProviderProps): React.JSX.Element {
  const { user, getIdToken: readIdToken } = useAuth();
  const refreshUser = useContext(RefreshUserContext);
  const forgetUser = useContext(ForgetUserContext);
  const queryClient = useQueryClient();

  const seeded = initialMemberships !== undefined;
  const [memberships, setMemberships] = useState<ReadonlyArray<TenantMembership>>(
    initialMemberships ?? [],
  );
  const [tenant, setTenantState] = useState<TenantId | null>(initialTenant ?? null);
  // Loading only when we actually have to fetch (not when seeded for tests).
  const [loading, setLoading] = useState<boolean>(!seeded);

  // Identity of the signed-in user; the membership load keys on this so it
  // RE-RUNS when the user signs in (see the effect below).
  const userSub = user?.sub ?? null;
  const userSubRef = useRef(userSub);
  userSubRef.current = userSub;

  // Whether this sign-in has given an ID token. Only then does a missing one mean that
  // nobody is signed in: an adapter may never give one.
  const sawIdToken = useRef(false);
  const getIdToken = useCallback(async (): Promise<string | null> => {
    const token = await readIdToken();
    if (token) sawIdToken.current = true;
    return token;
  }, [readIdToken]);
  useEffect(() => {
    sawIdToken.current = false;
    if (!seeded && tenancyProvider && userSub) void getIdToken().catch(() => undefined);
  }, [seeded, tenancyProvider, userSub, getIdToken]);

  // The account on screen, readable from callbacks that outlive a render.
  const tenantRef = useRef(tenant);
  tenantRef.current = tenant;
  const membershipsRef = useRef(memberships);
  membershipsRef.current = memberships;
  // Bumped when the account on screen is replaced by one chosen elsewhere: the
  // children remount, so nothing they hold for the old account carries over.
  const [accountEpoch, setAccountEpoch] = useState(0);
  // Switches under way, and switches begun: one that starts and ends while something
  // else waits must be noticed too.
  const switching = useRef(0);
  const switchesBegun = useRef(0);
  const following = useRef(false);
  const followWhenSwitched = useRef(false);
  const lookAgain = useRef<() => void>(() => undefined);
  const switchBack = useRef<(to: TenantId) => Promise<void>>(async () => undefined);
  const leftBehind = useRef<TenantId | null>(null);
  const goingBack = useRef<Promise<void> | null>(null);

  // Show another tenant without starting the pages again, then refetch. The refetch waits for the
  // pages to render with the new tenant (children's effects run before this one): any
  // sooner, it would run each page's old query, for the tenant left.
  const [moves, setMoves] = useState(0);
  useEffect(() => {
    if (moves > 0) void queryClient.invalidateQueries();
  }, [moves, queryClient]);
  const showTenant = useCallback((next: TenantId): void => {
    tenantRef.current = next;
    setTenantState(next);
    setMoves((n) => n + 1);
  }, []);

  // The person the sign-in belongs to, when that isn't the user on screen; else null.
  // A token that can't be read as a JWT says nothing.
  const otherPerson = useCallback((idToken: string | null): string | null => {
    const person = personOf(idToken);
    return person && userSubRef.current && person !== userSubRef.current ? person : null;
  }, []);

  // Load memberships + the active tenant from the auth adapter, and RE-LOAD
  // whenever the signed-in identity changes. Skipped when seeded (tests).
  //
  // Keying on the user's identity — not just the first mount — is essential:
  // this provider sits ABOVE the router, so it does NOT remount when the user
  // navigates from the login page into the app after signing in. A mount-only
  // load would run exactly once, BEFORE sign-in when there is no session, read
  // an empty membership set, and never run again — leaving the active tenant
  // null and every scope-gated surface (the entire sidebar nav) hidden until a
  // full page reload. Re-running on the identity change resolves the tenant the
  // moment the user signs in, so the menu renders correctly on the first login.
  useEffect(() => {
    if (seeded) return;
    if (!tenancyProvider) {
      // No tenancy adapter wired and nothing seeded — this mount can never
      // resolve a tenant. Warn once per effect run rather than fail silently.
      warnNoTenancyProvider('the membership load');
      setMemberships([]);
      setTenantState(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    let begun = switchesBegun.current;
    setLoading(true);
    void (async (): Promise<void> => {
      try {
        const [list, active] = await Promise.all([
          tenancyProvider.getMemberships(),
          tenancyProvider.getActiveTenant(),
        ]);
        if (cancelled) return;
        setMemberships(list);
        // Prefer the active_tenant claim when it names a real membership;
        // otherwise default to the first membership the server lets the user act in,
        // else the first one (or null if none).
        const resolved =
          active && list.some((m) => m.tenantId === active) ? active : ((list.find(isUsable) ?? list[0])?.tenantId ?? null);
        // The user was removed from the account the sign-in names: bring it back to the one
        // shown instead first, or everything the pages read at the start would be refused.
        // As in `followAccount`: once, and not if anything else was chosen meanwhile. This
        // load can start again when the user has been read, and then waits for the same one.
        const shownInstead = list.find((m) => m.tenantId === resolved);
        if (active && active !== resolved && shownInstead && isUsable(shownInstead)) {
          try {
            const token = await getIdToken();
            const claim = await tenancyProvider.getActiveTenant();
            if (cancelled) return;
            const still = claim === active && !otherPerson(token) && switchesBegun.current === begun;
            if (still && leftBehind.current !== active) {
              leftBehind.current = active;
              begun = switchesBegun.current += 1;
              switching.current += 1;
              goingBack.current = tenancyProvider.setActiveTenant(shownInstead.tenantId).finally(() => {
                goingBack.current = null;
                switching.current -= 1;
                lookAgain.current();
              });
            }
            await goingBack.current;
          } catch {
            // Go on without it: requests stay refused.
          }
          if (cancelled) return;
        }
        // A switch made during this load is newer than the claim read here.
        if (switchesBegun.current !== begun && list.some((m) => m.tenantId === tenantRef.current)) return;
        // Someone signed in over the last user: queries read again before this answer were
        // for the tenant that was on screen.
        if (resolved && tenantRef.current && tenantRef.current !== resolved) showTenant(resolved);
        else setTenantState(resolved);
      } catch {
        // getMemberships swallows no-session as []; any other failure leaves
        // the user with no active tenant (pages show their empty/error state).
        if (!cancelled) {
          setMemberships([]);
          setTenantState(null);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [seeded, userSub, tenancyProvider, showTenant, getIdToken, otherPerson]);

  // Nothing the last user read may be served to the next one. The provider sits above
  // the login page, so signing out does not remount it. Someone can also sign in over
  // the last user: the pages then start again too, unless `showOtherAccount` has already
  // replaced everything for them.
  const lastSub = useRef(userSub);
  const replacedFor = useRef<string | null>(null);
  useEffect(() => {
    const last = lastSub.current;
    lastSub.current = userSub;
    if (last && last !== userSub) leftBehind.current = null;
    const replaced = replacedFor.current;
    replacedFor.current = null;
    if (!last || last === userSub || (userSub && replaced === userSub)) return;
    queryClient.getQueryCache().clear();
    if (userSub) setAccountEpoch((n) => n + 1);
  }, [userSub, queryClient]);

  // Put another account on screen, whoever chose it. Nothing of the one left may stay: a
  // page can hold its data in a form, or under a query key that names no tenant. Refuse
  // whatever still waits for its bearer, then replace everything at once. Only the query
  // cache is emptied: a change under way must still be able to report its outcome.
  const showOtherAccount = useCallback(
    (next: TenantId | null): void => {
      dropTokensForAccountChange();
      queryClient.getQueryCache().clear();
      tenantRef.current = next;
      setTenantState(next);
      setAccountEpoch((n) => n + 1);
    },
    [queryClient],
  );

  // The account was switched in another tab or app: move to the one the user is
  // signed in to. Called when a request was refused, which is when it is noticed.
  const followAccount = useCallback(async (): Promise<void> => {
    if (!tenancyProvider || following.current) return;
    if (switching.current > 0) {
      // Our own switch renews the token before it changes the screen. Look again after it.
      followWhenSwitched.current = true;
      return;
    }
    following.current = true;
    const begun = switchesBegun.current;
    // A switch that began meanwhile decides for itself. It can also fail: look again.
    const overtaken = (): boolean => {
      if (switchesBegun.current === begun) return false;
      followWhenSwitched.current = true;
      return true;
    };
    try {
      const token = await getIdToken();
      const [claim, list] = await Promise.all([
        tenancyProvider.getActiveTenant(),
        // Another person takes the screen also when their accounts can't be read.
        tenancyProvider.getMemberships().catch((e: unknown) => {
          if (otherPerson(token)) return [];
          throw e;
        }),
      ]);
      const shown = tenantRef.current;
      if (overtaken()) return;
      const person = otherPerson(token);
      // A person in one account can have a sign-in that names no tenant.
      const named = claim ?? (person ? (list.find(isUsable)?.tenantId ?? null) : null);
      const target = list.some((m) => m.tenantId === named) ? named : null;
      if (!person && !shown) return;
      if (!person && !target) {
        // Nothing to move to: requests stay refused. If the user was removed from the
        // account the sign-in names, bring it back to the one on screen. Once for each
        // such account, so that it can't go round in a loop.
        const back = list.find((m) => m.tenantId === shown);
        if (!claim || !back || !isUsable(back) || leftBehind.current === claim) return;
        // The list took a while: another tab may have chosen meanwhile.
        if ((await tenancyProvider.getActiveTenant()) !== claim || overtaken()) return;
        leftBehind.current = claim;
        setMemberships(keepIfSame(list));
        await switchBack.current(back.tenantId);
        return;
      }
      if (!person && shown && target && isSameAccount(list, target, shown)) {
        // The same account after all (its other tenant was not in our list yet, or the
        // user has become its owner), or the refused request came from a page of an
        // account already left.
        setMemberships(keepIfSame(list));
        if (!actsElsewhere(list, target, shown)) return;
        // A member's requests all go to the tenant the sign-in names: show that one.
        dropTokensForAccountChange();
        showTenant(target);
        return;
      }
      // The shell shows who is signed in. If that can't be read, show nobody: the page is
      // still the last person's.
      if (person) {
        let now = await refreshUser();
        if (!now) {
          await new Promise((resolve) => setTimeout(resolve, SECOND_LOOK_MS));
          now = await refreshUser();
          if (!now && otherPerson(token)) forgetUser();
        }
        if (now?.sub !== person) return;
        // The user on screen is replaced now, so what the last one had must go, also when
        // a switch began meanwhile: it is refused, as it would move the new user's sign-in.
        replacedFor.current = person;
      } else if (!personOf(token)) {
        await refreshUser().catch(() => null);
      }
      if (!person && overtaken()) return;
      setMemberships(keepIfSame(list));
      showOtherAccount(target);
    } catch {
      // Could not read the new account. Requests stay refused, and the next one tries again.
    } finally {
      following.current = false;
      lookAgain.current();
    }
  }, [tenancyProvider, getIdToken, otherPerson, refreshUser, forgetUser, showOtherAccount, showTenant]);

  // Someone else can sign in from another tab, or the user sign out there. Without this,
  // the last user's data would stay on screen until the next request.
  useEffect(() => {
    // React Native has no document.
    if (seeded || !tenancyProvider || typeof document === 'undefined') return;
    let stopped = false;
    const check = async (): Promise<void> => {
      const shown = userSubRef.current;
      if (document.visibilityState !== 'visible' || !shown) return;
      let token = await getIdToken();
      if (!token && sawIdToken.current) {
        // Another tab may be signing in: its tokens are stored a moment after the user.
        await new Promise((resolve) => setTimeout(resolve, SECOND_LOOK_MS));
        token = await getIdToken();
        if (!token && !stopped && userSubRef.current === shown) forgetUser();
      }
      if (!stopped && otherPerson(token)) await followAccount();
    };
    // A failed read says nothing about who is signed in.
    const onVisible = (): void => void check().catch(() => undefined);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [seeded, tenancyProvider, getIdToken, otherPerson, followAccount, forgetUser]);

  lookAgain.current = () => {
    if (!followWhenSwitched.current || switching.current > 0 || following.current) return;
    followWhenSwitched.current = false;
    void followAccount();
  };

  // The sign-in's token, refused when it is another person's or would act somewhere
  // else than in `forTenant`. `getIdToken` and `getActiveTenant` are read apart, so the token
  // counts only when the claim is the same before and after. The tokens themselves can't be
  // compared: an adapter may give a new one each time.
  const checkedIdToken = useCallback(
    async (forTenant: TenantId): Promise<string | null> => {
      if (!tenancyProvider) return getIdToken();
      for (let attempt = 0; attempt < 3; attempt++) {
        const claim = await tenancyProvider.getActiveTenant();
        const token = await getIdToken();
        if (!token) return null;
        if ((await tenancyProvider.getActiveTenant()) !== claim) continue;
        if (otherPerson(token) || actsElsewhere(membershipsRef.current, claim, forTenant)) {
          throw accountChangedError();
        }
        return token;
      }
      throw accountChangedError();
    },
    [tenancyProvider, getIdToken, otherPerson],
  );

  const getAccountIdToken = useCallback(async (): Promise<string | null> => {
    if (seeded) return getIdToken();
    try {
      if (tenant) return await checkedIdToken(tenant);
      const token = await getIdToken();
      if (otherPerson(token)) throw accountChangedError();
      return token;
    } catch (e) {
      if (isAccountChanged(e)) void followAccount();
      throw e;
    }
  }, [seeded, tenant, getIdToken, checkedIdToken, otherPerson, followAccount]);

  useEffect(() => {
    if (seeded || !tenancyProvider) return;
    return setAccountGuard({
      check: async (forTenant) => {
        const token = await checkedIdToken(forTenant);
        // Signed out in another tab: a bearer still cached here must not be used. An
        // adapter that never gives an ID token (its minter needs none) says nothing.
        if (!token && sawIdToken.current) {
          throw new AuthError('INVALID_CREDENTIALS', 'Not authenticated — cannot mint a Vectros API token.');
        }
      },
      onRefused: () => void followAccount(),
    });
  }, [seeded, tenancyProvider, checkedIdToken, followAccount]);

  // A refusal found in the server's answer, or by an app's own check (sessionTenant.ts).
  useEffect(() => {
    if (seeded || !tenancyProvider) return;
    return onSessionTenantReported(() => void followAccount());
  }, [seeded, tenancyProvider, followAccount]);

  // A refused read is simply read again for the new account. A refused CHANGE has to
  // be told: its page is replaced, so its own error message goes with it. Held for the
  // person it happened to, and for no one who signs in after them.
  const [refusedFor, setRefusedFor] = useState<{ readonly sub: string | null } | null>(null);
  const beginAction = useCallback((): (() => void) => {
    const sub = userSubRef.current;
    return () => setRefusedFor({ sub });
  }, []);
  useEffect(() => {
    const refusals = new WeakMap<object, () => void>();
    return queryClient.getMutationCache().subscribe((event) => {
      if (event.type !== 'updated') return;
      if (event.action.type === 'pending') refusals.set(event.mutation, beginAction());
      if (event.action.type === 'error' && isAccountChanged(event.action.error)) refusals.get(event.mutation)?.();
    });
  }, [queryClient, beginAction]);
  useEffect(() => {
    setRefusedFor((held) => (held && held.sub !== userSub ? null : held));
  }, [userSub]);
  const refusedWrite = useMemo<RefusedWrite>(
    () => ({
      refused: refusedFor !== null && refusedFor.sub === userSub,
      dismiss: () => setRefusedFor(null),
      begin: beginAction,
    }),
    [refusedFor, userSub, beginAction],
  );

  const switchTo = useCallback(
    async (next: TenantId): Promise<void> => {
      if (!tenancyProvider) {
        throw new Error('CurrentTenantProvider: cannot switch tenant — no tenancyProvider supplied.');
      }
      // Persist + refresh the JWT FIRST so the next Vectros API token mint (and any
      // developer-API call) resolves under the new tenant, THEN drop the
      // per-tenant token cache, switch locally, and refetch scoped data.
      switching.current += 1;
      switchesBegun.current += 1;
      try {
        const chosenBy = userSubRef.current;
        if (otherPerson(await getIdToken()) || (chosenBy && userSubRef.current !== chosenBy)) {
          // It would move the other person's sign-in.
          followWhenSwitched.current = true;
          throw accountChangedError();
        }
        await tenancyProvider.setActiveTenant(next);
        const shown = tenantRef.current;
        if (shown && isOtherAccount(membershipsRef.current, next, shown)) {
          showOtherAccount(next);
          return;
        }
        clearVectrosApiTokenCache();
        showTenant(next);
      } catch (e) {
        if (isAuthError(e) && e.code === 'MEMBERSHIP_INACTIVE' && !seeded) {
          // The membership stopped being active since the list was loaded. Read the list
          // again, so it shows that; the refusal still reaches the caller at once.
          const forUser = userSubRef.current;
          void tenancyProvider
            .getMemberships()
            .then((list) => {
              // An empty answer means the session could not be read, not that nothing is left.
              if (userSubRef.current === forUser && list.length > 0) setMemberships(keepIfSame(list));
            })
            .catch(() => undefined);
        }
        throw e;
      } finally {
        switching.current -= 1;
        lookAgain.current();
      }
    },
    [seeded, tenancyProvider, getIdToken, otherPerson, showOtherAccount, showTenant],
  );
  switchBack.current = switchTo;
  const setTenant = useCallback(
    (next: TenantId): Promise<void> => {
      setRefusedFor(null);
      return switchTo(next);
    },
    [switchTo],
  );

  // Pass-throughs surfaced to descendants (e.g. app-vectros-ai's
  // CurrentContextProvider) that need the tenancy adapter but sit below this
  // provider, not above it — reading them from useCurrentTenant() rather than
  // threading tenancyProvider as a second prop everywhere it's needed.
  // getActivePartnerUserId defaults to null / listAppContexts to [] / checkUserExists
  // to "not found" when no tenancyProvider is wired, matching each method's own
  // documented "MUST NOT throw" contract — but still warns (warnNoTenancyProvider),
  // since the ONLY way this branch is reached is a missing tenancyProvider, never a
  // legitimate no-session case (that comes back from the real adapter call below,
  // not from this ternary) — so the warning is never a false alarm.
  const getActivePartnerUserId = useCallback(() => {
    if (!tenancyProvider) {
      warnNoTenancyProvider('getActivePartnerUserId');
      return Promise.resolve(null);
    }
    return tenancyProvider.getActivePartnerUserId();
  }, [tenancyProvider]);
  const listAppContexts = useCallback(
    (tenantId: TenantId, options?: ListAppContextsOptions): Promise<ReadonlyArray<AppContextSummary>> => {
      if (!tenancyProvider?.listAppContexts) {
        if (!tenancyProvider) warnNoTenancyProvider('listAppContexts');
        return Promise.resolve([]);
      }
      return tenancyProvider
        .listAppContexts(tenantId, options)
        .then(async (list) => {
          // The list is the signed-in person's own.
          if (otherPerson(await getIdToken())) throw accountChangedError();
          return list;
        })
        .catch((e: unknown) => {
          if (isAccountChanged(e)) void followAccount();
          throw e;
        });
    },
    [tenancyProvider, getIdToken, otherPerson, followAccount],
  );
  const checkUserExists = useCallback(
    (email: string) => {
      if (!tenancyProvider) {
        warnNoTenancyProvider('checkUserExists');
        return Promise.resolve({ exists: false, isMe: false });
      }
      return tenancyProvider.checkUserExists(email);
    },
    [tenancyProvider],
  );
  // Unlike the three read-only pass-throughs above, linkInvitation is a
  // mutating action with no "MUST NOT throw" contract — it throws on a
  // missing tenancyProvider rather than silently no-op'ing. Declared `async`
  // (not a plain arrow returning a throw) so that throw becomes a REJECTED
  // PROMISE, matching setTenant below and this function's own
  // `Promise<LinkInvitationResult>` return type — a bare synchronous throw
  // here would escape a caller's `.catch()` instead of being caught by it.
  const linkInvitation = useCallback(
    async (inviteToken: string) => {
      if (!tenancyProvider) {
        throw new Error('CurrentTenantProvider: cannot link an invitation — no tenancyProvider supplied.');
      }
      return tenancyProvider.linkInvitation(inviteToken);
    },
    [tenancyProvider],
  );

  const value = useMemo<CurrentTenantContextValue>(
    () => ({
      tenant,
      setTenant,
      memberships,
      loading,
      activeMembership: memberships.find((m) => m.tenantId === tenant) ?? null,
      getActivePartnerUserId,
      getAccountIdToken,
      listAppContexts,
      checkUserExists,
      linkInvitation,
    }),
    [
      tenant,
      setTenant,
      memberships,
      loading,
      getActivePartnerUserId,
      getAccountIdToken,
      listAppContexts,
      checkUserExists,
      linkInvitation,
    ],
  );

  return (
    <CurrentTenantContext.Provider value={value}>
      <RefusedWriteContext.Provider value={refusedWrite}>
        <Fragment key={accountEpoch}>{children}</Fragment>
      </RefusedWriteContext.Provider>
    </CurrentTenantContext.Provider>
  );
}
