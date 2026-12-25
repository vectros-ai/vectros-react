// ---------------------------------------------------------------------------
// assertEmbeddedAuth / assertHostedAuth — narrow useAuth()'s loose
// AuthContextValue to a specific facet, with a REAL runtime check backing
// the narrowing (not a bare `as` cast).
//
// An app that always uses one provider shape (for example, embedded sign-in
// with CognitoAuthProvider) can call these once around `useAuth()` and get
// fully typed, non-optional methods. Unlike a cast, the check runs: if the
// app is later wired to a provider of the other shape, the first component
// that calls the wrapped hook fails at once with a clear message, instead of
// a `TypeError: ... is not a function` at some later call.
// ---------------------------------------------------------------------------

import type { AuthContextValue } from './context';
import type { EmbeddedCredentialAuth, HostedRedirectAuth } from './types';

/**
 * Assert that `value` (a `useAuth()` result) comes from a provider
 * implementing {@link EmbeddedCredentialAuth}, narrowing the type
 * accordingly. Throws immediately, with a clear diagnostic, if it doesn't —
 * e.g. the app's `<AuthProvider>` was wired with a hosted-redirect provider
 * (like `Auth0AuthProvider`) instead of an embedded one (like
 * `CognitoAuthProvider`).
 *
 * Intended use: an app that always uses one embedded-credential provider
 * calls this once, in its own local `useAuth()` wrapper, so every other call
 * site in the app stays fully typed with no optional-chaining:
 *
 * ```ts
 * export function useAuth(): AuthContextValue & EmbeddedCredentialAuth {
 *   const value = useAuthBase();
 *   assertEmbeddedAuth(value);
 *   return value;
 * }
 * ```
 */
export function assertEmbeddedAuth(
  value: AuthContextValue,
): asserts value is AuthContextValue & EmbeddedCredentialAuth {
  if (typeof value.signIn !== 'function') {
    throw new Error(
      'assertEmbeddedAuth: the configured AuthProvider does not implement EmbeddedCredentialAuth ' +
        '(no signIn method present). This usually means <AuthProvider> was wired with a ' +
        'hosted-redirect provider (e.g. Auth0AuthProvider) but the app code assumes an ' +
        'embedded-credential one (e.g. CognitoAuthProvider) — check the provider constructed in the entry file of your app.',
    );
  }
}

/**
 * Assert that `value` (a `useAuth()` result) comes from a provider
 * implementing {@link HostedRedirectAuth}, narrowing the type accordingly.
 * The hosted-redirect counterpart to {@link assertEmbeddedAuth} — see its
 * doc for the full rationale.
 */
export function assertHostedAuth(
  value: AuthContextValue,
): asserts value is AuthContextValue & HostedRedirectAuth {
  if (typeof value.signInWithRedirect !== 'function') {
    throw new Error(
      'assertHostedAuth: the configured AuthProvider does not implement HostedRedirectAuth ' +
        '(no signInWithRedirect method present). This usually means <AuthProvider> was wired with ' +
        'an embedded-credential provider (e.g. CognitoAuthProvider) but the app code assumes a ' +
        'hosted-redirect one (e.g. Auth0AuthProvider) — check the provider constructed in the entry file of your app.',
    );
  }
}
