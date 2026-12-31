// ---------------------------------------------------------------------------
// AuthError — provider-agnostic error type thrown by AuthProviderAdapter
// implementations.
//
// The abstraction depends on every concrete provider (CognitoAuthProvider,
// Auth0AuthProvider, etc.) translating its SDK's error vocabulary into this
// normalized form. Otherwise, every page consuming useAuth() would have to
// know which provider is underneath — defeating the abstraction.
//
// The code set deliberately covers the GENERAL cases — invalid credentials,
// pending confirmation, rate-limit, etc. — but is open to extension. Forks
// adding new providers may extend the AuthErrorCode union (carefully,
// since downstream consumers will only handle codes they know about).
// ---------------------------------------------------------------------------

/**
 * Normalized error codes shared across auth providers. Consumers
 * (LoginPage, ConfirmPage, etc.) pattern-match on these codes to show the
 * right user-facing message.
 *
 * IMPORTANT: `INVALID_CREDENTIALS` deliberately collapses both
 * "wrong password" and "user does not exist" — leaking the distinction
 * enables user-enumeration attacks. Provider adapters should map both
 * underlying errors to this code.
 */
export type AuthErrorCode =
  | 'INVALID_CREDENTIALS'
  | 'USER_NOT_CONFIRMED'
  | 'CODE_MISMATCH'
  | 'EXPIRED_CODE'
  | 'PASSWORD_POLICY_VIOLATION'
  | 'LIMIT_EXCEEDED'
  | 'NETWORK_ERROR'
  /**
   * The IdP rejected the login itself because the account's email isn't
   * verified yet (a hosted-redirect-provider case — Auth0's standard
   * behavior for a database connection with "Requires Email Verification"
   * on: the login attempt right after signup fails with no token ever
   * reaching this app). Deliberately separate from `USER_NOT_CONFIRMED`,
   * which is Cognito-shaped ("enter the code we emailed you") — this one's
   * remedy is "click the link in your email, then come back and sign in
   * again," not a code-entry step.
   */
  | 'EMAIL_NOT_VERIFIED'
  /**
   * signUp rejected because an identity for that email already exists with
   * this IdP (Cognito's `UsernameExistsException`). Distinct from
   * `INVALID_CREDENTIALS`: that code deliberately collapses "wrong
   * password" and "no such user" to defend against sign-IN enumeration,
   * but a sign-UP collision on the caller's OWN just-typed email isn't the
   * same risk — the caller already knows the email exists, they just typed
   * it. The remedy is "sign in instead," not "try a different password."
   */
  | 'USER_ALREADY_EXISTS'
  /**
   * `setActiveTenant` was refused because the caller's membership in that
   * tenant is not active (for example, suspended). Retrying does not help
   * until the membership is restored.
   */
  | 'MEMBERSHIP_INACTIVE'
  /**
   * A request was not completed because the signed-in account changed: the user
   * moved to another account, someone else signed in, or a member who isn't the
   * owner moved between live and test. `CurrentTenantProvider` moves to what the
   * sign-in names. Also a sign-in overtaken by a newer sign-in or by a sign-out;
   * it may have been sent already.
   */
  | 'ACCOUNT_CHANGED'
  | 'UNKNOWN';

/**
 * Concrete error subclass used everywhere in the auth layer. The `message`
 * field preserves the underlying provider's text (useful for diagnostics +
 * for codes like PASSWORD_POLICY_VIOLATION where the specific rule that
 * failed is in the message); the `code` field is what pages dispatch on.
 */
export class AuthError extends Error {
  override readonly name = 'AuthError';

  constructor(
    public readonly code: AuthErrorCode,
    message: string,
    /**
     * For `LIMIT_EXCEEDED` from the token exchange: how many seconds the server
     * asked the caller to wait (its `Retry-After` header) before trying again.
     * Undefined when the server sent none or the error is not a rate limit.
     */
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    // Ensure prototype is preserved across the constructor boundary in
    // ES5-down-compiled environments. Harmless on ES2022+; defensive.
    Object.setPrototypeOf(this, AuthError.prototype);
  }
}

/** Type guard. Useful at error boundaries: `if (isAuthError(e)) ...`. */
export function isAuthError(e: unknown): e is AuthError {
  return e instanceof AuthError;
}
