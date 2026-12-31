// ---------------------------------------------------------------------------
// <AuthProvider> — the React component that owns auth state and exposes it
// via context. Wraps any AuthProviderAdapter implementation, so the UI tree
// stays identity-provider-agnostic.
//
// Pattern:
//   - The app creates ONE adapter and passes it to <AuthProvider provider={...}>.
//   - Tests pass an inline mock satisfying AuthProviderAdapter.
//   - Consumers (a sign-in page, RequireAuth, etc.) call
//     `useAuth()` and operate against the normalized DTOs in ./types.ts.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { AuthContext } from './context';
import type { AuthContextValue } from './context';
import { ForgetUserContext, RefreshUserContext } from './accountFollow';
import { accountChangedError } from './activeAccount';
import { personOf } from './personOf';
import { clearVectrosApiTokenCache } from './vectrosApiTokenCache';
import type {
  AccountReadResult,
  AuthProviderAdapter,
  AuthUser,
  ChangePasswordInput,
  ConfirmForgotPasswordInput,
  ConfirmSignInInput,
  ConfirmSignUpInput,
  EmbeddedCredentialAuth,
  ForgotPasswordInput,
  HostedRedirectAuth,
  SignInInput,
  SignInResult,
  SignUpInput,
  SignUpResult,
} from './types';

/**
 * What `<AuthProvider>` actually accepts: the required core, PLUS either or
 * both of the embedded/hosted extension interfaces, each as an optional
 * facet detected at runtime (see `hasEmbedded`/`hasHosted` below) — never
 * both required, never neither meaningful. A concrete provider's real type
 * (e.g. `CognitoAuthProvider`, which implements core + embedded) narrows this
 * structurally; nothing here forces it to implement facets it doesn't have.
 */
type AnyAuthProvider = AuthProviderAdapter &
  Partial<EmbeddedCredentialAuth> &
  Partial<HostedRedirectAuth>;

export interface AuthProviderProps {
  /** The concrete identity-provider adapter (Cognito / Auth0 / mock / etc.). */
  readonly provider: AnyAuthProvider;
  readonly children: ReactNode;
}

export function AuthProvider({ provider, children }: AuthProviderProps): React.JSX.Element {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [userReadFailed, setUserReadFailed] = useState(false);
  // The first read says nothing about a sign-in made while it ran: `signIns` counts the
  // accepted ones, `signInTries` those begun.
  const signIns = useRef(0);
  const signInTries = useRef(0);

  // Someone else can sign in without a sign-out first. A data token of the last user
  // must not serve them: the account can be the same, so its tenant says nothing.
  const lastSub = useRef<string | null>(null);
  const shownSub = useRef<string | null>(null);
  shownSub.current = user?.sub ?? null;
  const showUser = useCallback((next: AuthUser | null): void => {
    if (next) {
      if (lastSub.current && next.sub !== lastSub.current) clearVectrosApiTokenCache();
      lastSub.current = next.sub;
    }
    setUserReadFailed(false);
    setUser(next);
  }, []);

  // For a sign-in changed in another tab. `getCurrentUser` answers null for a failed
  // read as well as for no session, so a null must not sign the user out on screen.
  const signOuts = useRef(0);
  const rereadUser = useCallback(async (): Promise<AuthUser | null> => {
    const before = [signIns.current, signOuts.current];
    const current = await provider.getCurrentUser();
    // Not null: a caller could take that for a failed read, and sign the new user out.
    if (signIns.current !== before[0]) throw accountChangedError();
    if (!current || signOuts.current !== before[1]) return null;
    showUser(current);
    return current;
  }, [provider, showUser]);

  // `getCurrentUser` decides who the user is, and `lastAccountRead` says why it answered null.
  const readUser = useCallback(async (): Promise<AccountReadResult> => {
    const current = await provider.getCurrentUser();
    const accountRead = current ? null : provider.lastAccountRead?.();
    return { user: current, ...(accountRead ? { accountRead } : {}) };
  }, [provider]);
  const reloadUser = useCallback(async (): Promise<AccountReadResult> => {
    const before = [signIns.current, signOuts.current];
    const read = await readUser();
    // Signed out while it was read, or signed in anew: that sign-in reads the user itself.
    if (signOuts.current !== before[1]) return { user: null, accountRead: 'SIGNED_OUT' };
    if (signIns.current !== before[0]) return read;
    if (read.accountRead !== 'FAILED') showUser(read.user);
    return read;
  }, [readUser, showUser]);
  // Reads the user of a sign-in just accepted. An answer that comes after a newer sign-in or
  // a sign-out shows nothing.
  const readNewUser = useCallback(async (): Promise<AccountReadResult> => {
    signIns.current += 1;
    const before = [signIns.current, signOuts.current];
    const read = await readUser();
    if (signOuts.current !== before[1]) return { user: null, accountRead: 'SIGNED_OUT' };
    if (signIns.current !== before[0]) return read;
    showUser(read.user);
    if (read.accountRead === 'FAILED') setUserReadFailed(true);
    return read;
  }, [readUser, showUser]);
  // An accepted sign-in stays COMPLETE whatever the read after it does, so an app that
  // does not look at `accountRead` sees what it always saw: nobody signed in.
  const readAfterSignIn = useCallback(
    async (result: SignInResult & { kind: 'COMPLETE' }): Promise<SignInResult> => {
      const { accountRead } = await readNewUser();
      return accountRead ? { ...result, accountRead } : result;
    },
    [readNewUser],
  );

  // Initial session probe on mount. The cancelled flag prevents a stale
  // setState if the component unmounts mid-flight (e.g. provider hot-swap).
  useEffect(() => {
    let cancelled = false;
    const before = [signIns.current, signOuts.current];
    const triesBefore = signInTries.current;
    void (async (): Promise<void> => {
      try {
        const { user: current, accountRead } = await readUser();
        if (cancelled || signIns.current !== before[0] || signOuts.current !== before[1]) return;
        showUser(current);
        if (accountRead === 'FAILED' && signInTries.current === triesBefore) setUserReadFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [readUser, showUser]);

  const forgetUser = useCallback((): void => {
    // Clear the Vectros-API token cache (+ bump its generation counter, so
    // any in-flight mint that hasn't resolved yet is discarded — see
    // vectrosApiTokenCache.ts module comment for the cross-identity-leak
    // threat model). Calling this here means EVERY sign-out path —
    // explicit user click, session-expiry redirect, etc. — gets the same
    // cleanup, not just the one wired into AppLayout's menu.
    clearVectrosApiTokenCache();
    signOuts.current += 1;
    showUser(null);
  }, [showUser]);
  const signOut = useCallback(async (): Promise<void> => {
    setUserReadFailed(false);
    const before = signIns.current;
    await provider.signOut();
    // Answered after someone signed in anew: they are not the one who signed out.
    if (signIns.current === before) forgetUser();
  }, [provider, forgetUser]);
  const getIdToken = useCallback((): Promise<string | null> => provider.getIdToken(), [provider]);

  // ---------------------------------------------------------------------
  // Embedded-credential facet — present only when the concrete provider
  // implements it (checked once via a stable capability probe: `signIn` is
  // EmbeddedCredentialAuth's entry point, so its presence stands in for the
  // whole interface — a provider either implements the full embedded shape
  // or none of it, per types.ts's file-header note).
  // ---------------------------------------------------------------------
  const hasEmbedded = typeof provider.signIn === 'function';

  const signIn = useCallback(
    async (input: SignInInput): Promise<SignInResult> => {
      signInTries.current += 1;
      setUserReadFailed(false);
      const result = await provider.signIn!(input);
      return result.kind === 'COMPLETE' ? readAfterSignIn(result) : result;
    },
    [provider, readAfterSignIn],
  );
  const confirmSignIn = useCallback(
    async (input: ConfirmSignInInput): Promise<SignInResult> => {
      const result = await provider.confirmSignIn!(input);
      return result.kind === 'COMPLETE' ? readAfterSignIn(result) : result;
    },
    [provider, readAfterSignIn],
  );
  const signUp = useCallback(
    (input: SignUpInput): Promise<SignUpResult> => provider.signUp!(input),
    [provider],
  );
  const confirmSignUp = useCallback(
    (input: ConfirmSignUpInput): Promise<void> => provider.confirmSignUp!(input),
    [provider],
  );
  const resendSignUpCode = useCallback(
    (input: { readonly email: string }): Promise<void> => provider.resendSignUpCode!(input),
    [provider],
  );
  const forgotPassword = useCallback(
    (input: ForgotPasswordInput): Promise<void> => provider.forgotPassword!(input),
    [provider],
  );
  const confirmForgotPassword = useCallback(
    (input: ConfirmForgotPasswordInput): Promise<void> => provider.confirmForgotPassword!(input),
    [provider],
  );
  // These act on whoever is signed in now, and that can be someone who signed in from
  // another tab: refuse then, and show them instead. A token that can't be read as a
  // JWT says nothing.
  const asShownUser = useCallback(
    async <T,>(call: () => Promise<T>): Promise<T> => {
      const person = personOf(await provider.getIdToken());
      if (person && shownSub.current && person !== shownSub.current) {
        void rereadUser().catch(() => undefined);
        throw accountChangedError();
      }
      return call();
    },
    [provider, rereadUser],
  );
  const changePassword = useCallback(
    (input: ChangePasswordInput): Promise<void> => asShownUser(() => provider.changePassword!(input)),
    [provider, asShownUser],
  );
  const getMfaStatus = useCallback(() => asShownUser(() => provider.getMfaStatus!()), [provider, asShownUser]);
  const setUpTotp = useCallback(() => asShownUser(() => provider.setUpTotp!()), [provider, asShownUser]);
  const verifyTotpSetup = useCallback(
    (code: string): Promise<void> => asShownUser(() => provider.verifyTotpSetup!(code)),
    [provider, asShownUser],
  );
  const disableTotp = useCallback(
    (): Promise<void> => asShownUser(() => provider.disableTotp!()),
    [provider, asShownUser],
  );

  // ---------------------------------------------------------------------
  // Hosted-redirect facet — present only when the concrete provider
  // implements it. `signInWithRedirect` is HostedRedirectAuth's entry point,
  // standing in for the whole interface.
  // ---------------------------------------------------------------------
  const hasHosted = typeof provider.signInWithRedirect === 'function';

  const signInWithRedirect = useCallback(
    (options?: { readonly returnTo?: string }): Promise<void> =>
      provider.signInWithRedirect!(options),
    [provider],
  );
  const handleRedirectCallback = useCallback(async (): Promise<void> => {
    await provider.handleRedirectCallback!();
    // Unlike embedded's signIn/confirmSignIn, there's no SignInResult to
    // branch on here — the redirect either produced a session or threw.
    // Read unconditionally; getCurrentUser stays null if it didn't.
    await readNewUser();
  }, [provider, readNewUser]);
  const acceptInvite = useCallback(
    (inviteToken: string): Promise<void> => provider.acceptInvite!(inviteToken),
    [provider],
  );

  const value = useMemo<AuthContextValue>(() => {
    const core = { user, loading, isAuthenticated: user !== null, signOut, getIdToken, reloadUser, userReadFailed };
    const embedded = hasEmbedded
      ? {
          signIn,
          confirmSignIn,
          signUp,
          confirmSignUp,
          resendSignUpCode,
          forgotPassword,
          confirmForgotPassword,
          changePassword,
          getMfaStatus,
          setUpTotp,
          verifyTotpSetup,
          disableTotp,
        }
      : {};
    const hosted = hasHosted ? { signInWithRedirect, handleRedirectCallback, acceptInvite } : {};
    return { ...core, ...embedded, ...hosted };
  }, [
    user,
    loading,
    signOut,
    getIdToken,
    reloadUser,
    userReadFailed,
    hasEmbedded,
    signIn,
    confirmSignIn,
    signUp,
    confirmSignUp,
    resendSignUpCode,
    forgotPassword,
    confirmForgotPassword,
    changePassword,
    getMfaStatus,
    setUpTotp,
    verifyTotpSetup,
    disableTotp,
    hasHosted,
    signInWithRedirect,
    handleRedirectCallback,
    acceptInvite,
  ]);

  return (
    <AuthContext.Provider value={value}>
      <RefreshUserContext.Provider value={rereadUser}>
        <ForgetUserContext.Provider value={forgetUser}>{children}</ForgetUserContext.Provider>
      </RefreshUserContext.Provider>
    </AuthContext.Provider>
  );
}
