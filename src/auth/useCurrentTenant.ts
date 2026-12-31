// ---------------------------------------------------------------------------
// useCurrentTenant — current-tenant state.
//
// Memberships come from the provider's `getMemberships()` and the active
// tenant from its `getActiveTenant()`, surfaced here via
// CurrentTenantProvider. A tenant is identified by its `TenantId` (a UUID);
// the live/test distinction is each membership's `tenantKind`.
//
// **Switching** is a server-side operation: `setTenant(tenantId)` persists
// the choice server-side + refreshes the JWT via
// `authProvider.setActiveTenant()`, drops the Vectros API token cache, and
// refetches tenant-scoped queries. It's therefore async.
//
// **No-provider fallback:** for test ergonomics + render helpers that don't
// wrap CurrentTenantProvider, the hook returns inert defaults (no active
// tenant, empty memberships, no-op setTenant). Pages must treat `tenant ===
// null` as "not ready" and gate their data reads on it.
//
// **File-split convention:** Provider component lives in
// `./CurrentTenantProvider.tsx` (matches useAuth.ts + AuthProvider.tsx).
// ---------------------------------------------------------------------------

import { createContext, useContext } from 'react';

import type {
  AppContextSummary,
  LinkInvitationResult,
  ListAppContextsOptions,
  TenantId,
  TenantMembership,
  UserExistsResult,
} from './types';

/** Re-export so consumers can `import { TenantMembership } from '../auth/...'`. */
export type { TenantMembership } from './types';

/** The context value exposed to consumers. */
export interface CurrentTenantContextValue {
  /** The active tenant's id, or null while memberships load / when none exist. */
  readonly tenant: TenantId | null;
  /**
   * Switch the active tenant: persists server-side + refreshes the JWT, drops
   * the Vectros API token cache, and refetches tenant-scoped data. Async.
   */
  readonly setTenant: (tenantId: TenantId) => Promise<void>;
  /** All tenants the user belongs to (empty while loading / when none). */
  readonly memberships: ReadonlyArray<TenantMembership>;
  /** True during the initial memberships + active-tenant load. */
  readonly loading: boolean;
  /** The membership matching `tenant` (kind/name/role/partnerId), or null. */
  readonly activeMembership: TenantMembership | null;
  /**
   * Pass-through to the injected `tenancyProvider`'s method of the same name
   * (`[]`/`null`-safe when no tenancyProvider is wired) — surfaced here so
   * descendants (e.g. app-vectros-ai's `CurrentContextProvider`) that sit
   * below `CurrentTenantProvider` but need tenancy data don't have to thread
   * the tenancy adapter as a second, separate prop of their own.
   */
  readonly getActivePartnerUserId: () => Promise<string | null>;
  /**
   * The ID token, for a request you make to the Developer API on behalf of the
   * account on screen. Rejects with `AuthError('ACCOUNT_CHANGED')` when the
   * sign-in is on another account, is someone else's, or, for a member who isn't
   * the owner, is on the account's other tenant; the provider then moves to what
   * the sign-in names. An owner's token can name the account's other tenant, so
   * name the one you mean in the request. Null when there is no session.
   */
  readonly getAccountIdToken: () => Promise<string | null>;
  /** Pass-through to the injected `tenancyProvider`'s method of the same name. */
  readonly listAppContexts: (
    tenantId: TenantId,
    options?: ListAppContextsOptions,
  ) => Promise<ReadonlyArray<AppContextSummary>>;
  /** Pass-through to the injected `tenancyProvider`'s method of the same name (AcceptPage's signUp-vs-link pivot). */
  readonly checkUserExists: (email: string) => Promise<UserExistsResult>;
  /** Pass-through to the injected `tenancyProvider`'s method of the same name (AcceptPage's auto-link branch). */
  readonly linkInvitation: (inviteToken: string) => Promise<LinkInvitationResult>;
}

export const CurrentTenantContext = createContext<CurrentTenantContextValue | null>(null);

/**
 * Read the current tenant + memberships + setter.
 *
 * **No-provider fallback:** returns inert defaults (no active tenant, empty
 * memberships, no-op setTenant) when called outside a provider. Consumers must
 * gate tenant-scoped reads on `tenant !== null`.
 */
export function useCurrentTenant(): CurrentTenantContextValue {
  const ctx = useContext(CurrentTenantContext);
  if (ctx) return ctx;
  return {
    tenant: null,
    setTenant: async () => undefined,
    memberships: [],
    loading: false,
    activeMembership: null,
    getActivePartnerUserId: async () => null,
    getAccountIdToken: async () => null,
    listAppContexts: async () => [],
    checkUserExists: async () => ({ exists: false, isMe: false }),
    linkInvitation: async () => {
      throw new Error(
        'useCurrentTenant: linkInvitation called outside a CurrentTenantProvider (or one with no tenancyProvider).',
      );
    },
  };
}

/**
 * The active tenant id, guaranteed non-null — for tenant-scoped pages.
 *
 * Such pages render behind AppLayout's tenant gate, which doesn't mount the
 * routed page until a tenant is resolved (loading spinner first; a "no tenant"
 * notice if the user has zero memberships). So by the time a page calls this,
 * a tenant exists. Throwing on null is a loud guard against rendering a
 * tenant-scoped page outside that gate (a wiring bug) — far better than
 * silently minting a token for a null tenant.
 */
export function useActiveTenantId(): TenantId {
  const { tenant } = useCurrentTenant();
  if (tenant == null) {
    throw new Error(
      'useActiveTenantId: no active tenant. Tenant-scoped pages must render ' +
        'inside the AppLayout tenant gate (or, in tests, a CurrentTenantProvider ' +
        'seeded with initialTenant).',
    );
  }
  return tenant;
}
