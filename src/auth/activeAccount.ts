// ---------------------------------------------------------------------------
// Which account the sign-in is on, compared with the account a request is for.
//
// The Developer API acts on the account the ID token names (`active_tenant`),
// and tabs and apps on one origin share the sign-in: a switch made elsewhere
// reaches this one with the next token renewal. A request made for the account
// on screen must then be refused, or it would read and write in the other one.
//
// An account has a live and a test tenant that share a `partnerId`, so a move
// between those two is no change of account. An owner can still ask for a token of
// either; a member can't, so for a member such a request is refused too.
//
// Internal to the auth module: not exported from the barrel. No imports beyond
// the error type, so the headless entry stays headless.
// ---------------------------------------------------------------------------

import { AuthError } from './errors';
import type { TenantId, TenantMembership } from './types';

/** The error of a request refused because the sign-in is on another account, and of an overtaken sign-in. */
export function accountChangedError(): AuthError {
  return new AuthError(
    'ACCOUNT_CHANGED',
    'The request was not completed because the signed-in account changed.',
  );
}

/** Whether `e`, or the error it was raised for, is that refusal. */
export function isAccountChanged(e: unknown): boolean {
  let current: unknown = e;
  // Bounded: a `cause` chain can be circular.
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current instanceof AuthError && current.code === 'ACCOUNT_CHANGED') return true;
    current = current.cause;
  }
  return false;
}

/**
 * Whether a sign-in that names `claim` is on another account than `tenantId`.
 * A sign-in that names no tenant is on no OTHER account: the server refuses it
 * for a user in several accounts, and any other user has only one. A tenant
 * missing from the memberships can't be shown to be the same account, so it
 * counts as another; two listed tenants with no `partnerId` prove nothing.
 */
export function isOtherAccount(
  memberships: ReadonlyArray<TenantMembership>,
  claim: TenantId | null,
  tenantId: TenantId,
): boolean {
  if (!claim || claim === tenantId) return false;
  const signedIn = memberships.find((m) => m.tenantId === claim);
  const requested = memberships.find((m) => m.tenantId === tenantId);
  if (!signedIn || !requested) return true;
  if (!signedIn.partnerId || !requested.partnerId) return false;
  return signedIn.partnerId !== requested.partnerId;
}

/** Whether both tenants are listed for one and the same account. Unlike `!isOtherAccount`, it needs a `partnerId` to say so. */
export function isSameAccount(memberships: ReadonlyArray<TenantMembership>, a: TenantId, b: TenantId): boolean {
  if (a === b) return true;
  const account = (id: TenantId): string => memberships.find((m) => m.tenantId === id)?.partnerId ?? '';
  return account(a) !== '' && account(a) === account(b);
}

/**
 * Whether a data token asked for `tenantId` with this sign-in would act somewhere
 * else. That is so in another account, and for a member who isn't an owner also in
 * the account's other tenant: the server gives a member a token for the tenant the
 * sign-in names, whichever one is asked for.
 */
export function actsElsewhere(
  memberships: ReadonlyArray<TenantMembership>,
  claim: TenantId | null,
  tenantId: TenantId,
): boolean {
  if (!claim || claim === tenantId) return false;
  if (isOtherAccount(memberships, claim, tenantId)) return true;
  return memberships.find((m) => m.tenantId === claim)?.role !== 'OWNER';
}
