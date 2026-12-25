// ---------------------------------------------------------------------------
// The signed-in session acts in ONE membership, and that choice is shared: a
// switch in another tab or on another device moves this tab's session too, at
// its next token refresh. The server takes the account (for a team member also
// the tenant) from the session, not from the request. So before an answer is
// used, it is checked against the tenant the page asked for; a mismatch is
// refused and reported here, and CurrentTenantProvider then shows the tenant
// the session really is in.
// ---------------------------------------------------------------------------

import { AuthError } from './errors';
import type { TenantId, TenantMembership } from './types';

const listeners = new Set<() => void>();

/** Say that the session may have moved to another tenant. Listeners look for themselves. */
export function reportSessionTenant(): void {
  for (const listener of [...listeners]) listener();
}

/** Be told of each {@link reportSessionTenant}. Returns the unsubscribe function. */
export function onSessionTenantReported(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The session acts in another tenant than the page asked for. Asking again changes nothing. */
export class SessionTenantMismatchError extends AuthError {
  constructor() {
    super('UNKNOWN', 'Your session is now in another tenant. The request was not made for this one.');
    Object.setPrototypeOf(this, SessionTenantMismatchError.prototype);
  }
}

/** Whether a token was minted for another tenant. An answer that names no tenant is accepted. */
export function isForeignTenant(requested: TenantId, minted: TenantId | undefined): boolean {
  return minted !== undefined && minted !== requested;
}

/** Refuse a token that was minted for another tenant than `requested`. */
export function assertMintedTenant(requested: TenantId, minted: TenantId | undefined): void {
  if (!isForeignTenant(requested, minted)) return;
  reportSessionTenant();
  throw new SessionTenantMismatchError();
}

/**
 * Refuse a developer API request for `tenantId` when the ID token it would carry
 * acts in another ACCOUNT. Those routes take only `live` or `test` from the
 * request, so the token decides whose. The token may name the other tenant of
 * the same account: an owner reaches both.
 *
 * `sessionTenant` is the token's `active_tenant` claim. A token without one, and
 * memberships that name no account, are accepted.
 */
export function assertSessionAccount(
  sessionTenant: TenantId | null,
  tenantId: TenantId,
  memberships: ReadonlyArray<TenantMembership>,
): void {
  if (!sessionTenant || sessionTenant === tenantId) return;
  const accountOf = (id: TenantId): string | undefined => memberships.find((m) => m.tenantId === id)?.partnerId;
  const requested = accountOf(tenantId);
  const session = accountOf(sessionTenant);
  if (!requested || session === '' || session === requested) return;
  reportSessionTenant();
  throw new SessionTenantMismatchError();
}
