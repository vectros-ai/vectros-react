// ---------------------------------------------------------------------------
// Vectros API token cache — module-local, in-memory, per (tenant, context).
//
// A reference app authenticates to the Vectros API (/v1/*) with a short-lived
// st_* bearer scoped to ONE tenant and ONE AppContext. This module caches those
// bearers and hands them to the axios request interceptor (non-React code that
// can't call `useAuth()`).
//
// **Why a (tenant, context) key.** The st_* token carries both a `tenant_id`
// and a `context_id` claim; data calls resolve to (tenant, context)
// from the token, unspoofably. An app that only varies the tenant passes no
// contextId, so its bearers key on tenant alone. An app with a context
// switcher mints a distinct bearer per contextId, so the cache holds one slot
// per (tenant, context) pair. Keeping the contextId optional makes the tenant-
// only callers (and their minters) work unchanged.
//
// **Provider-agnostic by injection.** The cache does NOT know how a bearer is
// minted — that's Vectros-specific (the developer API's scoped-token
// endpoint) and lives in the swappable auth provider. The host app injects a
// `PartnerApiTokenMinter` (wired to `CognitoAuthProvider.mintPartnerApiToken`);
// a fork wires its own. This keeps every `/developer/*` call inside the swap
// point so the reference apps stay forkable. Tests inject a mock minter directly.
//
// Refresh strategy: re-mint when the cached token is within REFRESH_BEFORE_MS of
// expiry. Cheap — with the minter's ~15-min TTL that's ~one mint per 14 minutes
// per (tenant, context) per browser session.
//
// Concurrent-mint coalescing: multiple
// concurrent callers for the SAME (tenant, context) during the refresh window
// share a single in-flight Promise instead of each starting their own mint. The
// in-flight slot is cleared in a finally block so a failed mint can be retried.
//
// Clear-during-mint defense: a monotonically-incrementing
// `cacheGeneration` counter is captured when a mint starts and re-checked before
// the result is written. If a logout (or any path through
// `clearVectrosApiTokenCache`) bumps the generation while a mint is in flight,
// the result is THROWN AWAY rather than landing in the cache where the
// next-logged-in identity could read it. The counter is global (not per-slot) on
// purpose: one logout invalidates EVERY slot — the underlying Cognito session is
// shared. A context switch also calls clear(), so a stale-context bearer can
// never survive into the new context.
//
// **The identity-override axis (`POST /v1/auth/token/assume`).** A (tenant,
// context) bearer's `identity.<namespace>` (e.g. `scope:org`) picks ONE default
// value — for a caller admitted to more than one (a multi-org practitioner
// switching which org a new record is placed under), a DIFFERENT bearer is
// needed per active value. Rather than a second minting path, the cache layers
// on top of the existing (tenant, context) slot: an override request first
// resolves the BASE bearer for that slot (via the ordinary minter, sharing its
// cache entry with every other caller of that slot), then exchanges it for an
// assumed bearer via the injected `PartnerApiTokenAssumer` — the SDK client
// method for `POST /v1/auth/token/assume`. The assumed bearer gets its OWN
// cache slot, keyed by (tenant, context, namespace, value), so switching back
// and forth between two orgs re-uses both cached bearers instead of
// re-exchanging every time. Same refresh/coalescing/generation-counter
// machinery as the base path — see `getVectrosApiToken`'s override branch.
//
// Named `*Override`/`*Assumer` rather than `*Switch(er)` deliberately — to
// match the endpoint, `POST /v1/auth/token/assume`, whose entitlement is
// checked against a single requested value at a time, never inferred from
// broader read/write reach.
// ---------------------------------------------------------------------------

import { accountChangedError, isAccountChanged } from './activeAccount';
import { AuthError } from './errors';
import { assertMintedTenant } from './sessionTenant';
import type { TenantId } from './types';

/**
 * A token's resolved `allowedActions` + `identity` — the plaintext facets a UI
 * permission gate needs, resolved SERVER-SIDE rather than decoded client-side
 * from the token's own compressed `scope` claim. `useScopeGate` reads this
 * directly. `identity` uses the PUBLIC key spelling (`userId`, plus
 * `scope:<namespace>` keys) — never the internal `partnerUserId` form.
 */
export interface PartnerApiResolvedScope {
  readonly allowedActions: ReadonlyArray<string>;
  readonly identity: Readonly<Record<string, string>>;
}

const EMPTY_RESOLVED_SCOPE: PartnerApiResolvedScope = { allowedActions: [], identity: {} };

/**
 * Normalizes a mint/exchange/assume response's `resolvedScope` field
 * (`{allowedActions: string[], identity: Record<string,string>}`) into a
 * well-typed {@link PartnerApiResolvedScope}. Shared by every provider
 * (`auth0.ts`, `cognito.ts`) parsing the SAME backend field — kept here, once,
 * rather than duplicated per provider so a wire-shape defensiveness bug can't
 * drift between them (see `useScopeGate.ts`'s file header for the drift risk
 * this design specifically closes).
 *
 * Defensive against a missing/malformed field (an older backend, a test
 * fixture, a fork's own minter that hasn't wired this yet): never throws,
 * falls back to an empty scope rather than reject the whole mint over one
 * secondary field.
 */
export function parseResolvedScope(raw: unknown): PartnerApiResolvedScope {
  if (raw == null || typeof raw !== 'object') return EMPTY_RESOLVED_SCOPE;
  const obj = raw as { allowedActions?: unknown; identity?: unknown };

  const allowedActions = Array.isArray(obj.allowedActions)
    ? obj.allowedActions.filter((a): a is string => typeof a === 'string')
    : [];

  let identity: Record<string, string> = {};
  if (obj.identity != null && typeof obj.identity === 'object' && !Array.isArray(obj.identity)) {
    identity = {};
    for (const [k, v] of Object.entries(obj.identity as Record<string, unknown>)) {
      if (typeof v === 'string') identity[k] = v;
    }
  }

  return { allowedActions, identity };
}

/**
 * Which single-value identity namespace to activate on the returned bearer, and
 * which value — the `POST /v1/auth/token/assume` request shape, e.g.
 * `{ namespace: 'scope:org', value: 'orgB' }`. Optional third argument to
 * {@link getVectrosApiToken}; omit for the base (tenant, context) bearer.
 */
export interface VectrosIdentityOverride {
  /** Canonical `scope:<namespace>` form, matching the API's own grammar. */
  readonly namespace: string;
  readonly value: string;
}

/**
 * How long before expiry to proactively re-mint. With a ~900s mint TTL and
 * REFRESH_BEFORE_MS=60s, the cache hands out a valid token until ~840s after
 * mint, then mints a fresh one on the next call.
 */
const REFRESH_BEFORE_MS = 60_000;

/**
 * How long to wait before ONE shared retry of a failed mint, still within the
 * SAME in-flight promise (see the retry block in {@link getVectrosApiToken}).
 *
 * A token exchange for an identity that was JUST
 * activated (e.g. the moment `RequireAuth` renders the authenticated shell,
 * right after a successful invite-accept) can still 403 on its very next
 * exchange — a backend-side race/staleness right after
 * activation. Several DIFFERENT UI
 * consumers (nav items' own `ScopeGate`s, etc.) each call `getVectrosApiToken`
 * independently around the same moment; without a shared retry, EACH one
 * would race its own fresh mint, so one failure wouldn't stop several more
 * identical failures a beat later.
 * Keeping the retry INSIDE this same in-flight promise (rather than, say,
 * each caller retrying on its own after catching a rejection) means any
 * caller arriving during the delay/retry window JOINS this one attempt
 * instead of starting an independent one of its own — collapsing several
 * racing failures into one shared recovery.
 */
const SHARED_MINT_RETRY_DELAY_MS = 1500;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Mints a Vectros API bearer scoped to `tenantId` and (optionally) `contextId`,
 * returning the raw token + its expiry (epoch ms). When `contextId` is omitted
 * the mint targets the caller's default/derived context (what an app without a context switcher wants);
 * when supplied, the minted token's `context_id` claim is that context (the
 * data-plane context switcher). The Vectros reference impl is
 * `CognitoAuthProvider.mintPartnerApiToken`; a fork supplies its own. Injected
 * via {@link setPartnerApiTokenMinter}.
 *
 * `resolvedScope` is OPTIONAL on this type — a fork's own minter that
 * doesn't supply it still compiles and still mints working bearers;
 * {@link getVectrosResolvedScope} then resolves to `null`. The providers in
 * this package (Cognito, Auth0, Expo) always supply it.
 *
 * `tenantId` is OPTIONAL too: the tenant the token really acts in, when the
 * server says so. A token for another tenant than the one asked for is refused
 * and never cached.
 */
export type PartnerApiTokenMinter = (
  tenantId: TenantId,
  contextId?: string,
) => Promise<{
  readonly token: string;
  readonly expiresAtMs: number;
  readonly resolvedScope?: PartnerApiResolvedScope;
  readonly tenantId?: TenantId | undefined;
}>;

/**
 * Exchanges an already-minted Vectros API bearer for one with a single
 * identity namespace assumed to a different admitted value — the SDK client
 * method for `POST /v1/auth/token/assume`. `bearer` is the BASE (tenant,
 * context) token this cache already holds; the Vectros reference impl calls
 * the endpoint with that bearer as `Authorization`. A fork supplies its own.
 * Injected via {@link setPartnerApiTokenAssumer}. `resolvedScope` is optional
 * for the same reason as {@link PartnerApiTokenMinter}'s own — see its doc.
 */
export type PartnerApiTokenAssumer = (
  bearer: string,
  override: VectrosIdentityOverride,
) => Promise<{
  readonly token: string;
  readonly expiresAtMs: number;
  readonly resolvedScope?: PartnerApiResolvedScope;
}>;

// ---- Module-local state (intentionally not reactive — the axios interceptor
//      reads + writes these on demand). Keyed by a composite (tenant, context[,
//      namespace, value]) string; see slotKey(). ----

const cachedTokens = new Map<string, string>();
/** Expiry as epoch-ms. Absent = no token. */
const cachedExpiriesMs = new Map<string, number>();
/**
 * Resolved allowedActions/identity for the same slot, set alongside
 * `cachedTokens`/`cachedExpiriesMs` on every successful mint and cleared
 * together with them — see {@link getVectrosResolvedScope}. Never read on its
 * own without going through `getVectrosApiToken` first, so it can never be
 * stale relative to the token it describes.
 */
const cachedResolvedScopes = new Map<string, PartnerApiResolvedScope>();
const inFlightMints = new Map<string, Promise<string>>();
/**
 * Per slot: until when (epoch ms) the server's rate limit holds. After a mint is refused with `LIMIT_EXCEEDED` carrying
 * `retryAfterSeconds`, every call for that slot is refused LOCALLY until then, so callers that retry do not each send another request
 * (each one would count against the same limit). Capped at {@link MAX_LIMIT_COOLDOWN_MS}; cleared by a successful mint and by
 * {@link clearVectrosApiTokenCache}.
 */
const limitedUntilMs = new Map<string, number>();
/** The longest a server's `Retry-After` is honoured locally (the token exchange's longest window is an hour). */
const MAX_LIMIT_COOLDOWN_MS = 60 * 60 * 1000;
let cacheGeneration = 0;
/** The generation that began because the account changed, if the last clear was for that reason. */
let accountChangeGeneration: number | null = null;
let minter: PartnerApiTokenMinter | null = null;
let assumer: PartnerApiTokenAssumer | null = null;

/**
 * Keeps cached bearers to the account the user is signed in to. A cached bearer
 * outlives a switch made in another tab or app, so each use of one is checked;
 * a mint is checked by the minter, on the very ID token it sends.
 * CurrentTenantProvider registers it. Internal: not exported from the barrel.
 */
export interface AccountGuard {
  /** Rejects with `ACCOUNT_CHANGED` when the sign-in no longer matches `tenantId`. */
  readonly check: (tenantId: TenantId) => Promise<void>;
  /** Called when a bearer was refused with `ACCOUNT_CHANGED`. */
  readonly onRefused: () => void;
}
let accountGuard: AccountGuard | null = null;

/** Register the guard. Returns the function that removes it. */
export function setAccountGuard(guard: AccountGuard): () => void {
  accountGuard = guard;
  return () => {
    if (accountGuard === guard) accountGuard = null;
  };
}

/** The error for a bearer dropped by a clear that happened while it was being prepared. */
function droppedError(): Error {
  // A change waiting on it must learn that it was not sent, and why.
  return accountChangeGeneration === cacheGeneration
    ? accountChangedError()
    : new Error('Session cleared during Vectros API token mint; discarding result.');
}

/**
 * Composite cache key for a (tenant, context[, namespace, value]) slot. The
 * `|` separator can't appear in a tenantId (`tnt_<uuid>`), a validated
 * contextId, or a validated namespace/value (the API's identifier grammar), so
 * the join is unambiguous. A missing contextId collapses to the tenant-only
 * slot key (`<tenantId>|`), which is what tenant-only callers use;
 * a missing override collapses to the plain (tenant, context) slot.
 */
function slotKey(tenantId: TenantId, contextId?: string, override?: VectrosIdentityOverride): string {
  const base = `${tenantId}|${contextId ?? ''}`;
  return override ? `${base}|${override.namespace}|${override.value}` : base;
}

/**
 * Register the function this cache uses to mint Vectros API bearers. Call once
 * at app boot (after the auth adapter exists). Tests can call this with a mock —
 * there is no DI framework gluing it together.
 */
export function setPartnerApiTokenMinter(source: PartnerApiTokenMinter): void {
  minter = source;
}

/**
 * Register the function this cache uses to exchange a bearer for an
 * identity-assumed one (`POST /v1/auth/token/assume`). Only required by apps
 * that actually pass an {@link VectrosIdentityOverride} to
 * {@link getVectrosApiToken} — omit it entirely for a tenant/context-only app
 * and the override branch is simply never reached.
 */
export function setPartnerApiTokenAssumer(source: PartnerApiTokenAssumer): void {
  assumer = source;
}

/**
 * Get a Vectros API st_* bearer for `(tenantId, contextId)`, minting a fresh one
 * if the cached value is absent or near expiry. `contextId` is optional — omit
 * it for the tenant-default context, supply it for a specific
 * app context. Returns the raw token string —
 * callers (the axios interceptor) attach it as `Authorization: Bearer`.
 *
 * `identityOverride` is optional — omit it for the plain (tenant, context)
 * bearer. Supply
 * `{ namespace, value }` to instead get a bearer with that namespace assumed
 * to that value (`POST /v1/auth/token/assume`, for a multi-org practitioner
 * choosing which org to act as) — this slot is cached SEPARATELY from the base
 * bearer (see the module comment), and resolving it first resolves the base
 * bearer via the ordinary minter, sharing that slot's own cache/coalescing.
 *
 * Concurrent callers for the SAME slot share one in-flight mint Promise;
 * different slots mint independently. See the module comment for the threat
 * model behind the generation counter.
 *
 * @throws if the minter (or, for an override, the assumer) isn't registered,
 *         or the mint/assume fails.
 */
export function getVectrosApiToken(
  tenantId: TenantId,
  contextId?: string,
  identityOverride?: VectrosIdentityOverride,
): Promise<string> {
  if (!tenantId) {
    return Promise.reject(new Error('getVectrosApiToken: a tenantId is required'));
  }

  const key = slotKey(tenantId, contextId, identityOverride);

  // Cache hit + still safely within the refresh-before-expiry window.
  const now = Date.now();
  const cachedToken = cachedTokens.get(key);
  if (cachedToken && (cachedExpiriesMs.get(key) ?? 0) > now + REFRESH_BEFORE_MS) {
    const guard = accountGuard;
    if (!guard) return Promise.resolve(cachedToken);
    const generation = cacheGeneration;
    return guard.check(tenantId).then(
      () => {
        if (cacheGeneration !== generation) throw droppedError();
        return cachedToken;
      },
      (e: unknown) => {
        if (isAccountChanged(e)) guard.onRefused();
        throw e;
      },
    );
  }

  // Join an in-flight mint for this slot if one is already running. The
  // synchronous Map.set below (before the IIFE yields at its first await)
  // ensures a second caller in the same microtask sees the populated slot.
  const inFlight = inFlightMints.get(key);
  if (inFlight) {
    return inFlight;
  }

  // The server said when to come back: refuse locally until then rather than send a request it will refuse too.
  const limitedUntil = limitedUntilMs.get(key);
  if (limitedUntil !== undefined) {
    if (limitedUntil > now) {
      const seconds = Math.ceil((limitedUntil - now) / 1000);
      return Promise.reject(
        new AuthError('LIMIT_EXCEEDED', `Token exchange is rate limited; retry after ${seconds} s.`, seconds),
      );
    }
    limitedUntilMs.delete(key);
  }

  // Capture the generation BEFORE the mint starts; if a clear bumps it while
  // the mint is in flight, the result is discarded (see module comment).
  const generationAtStart = cacheGeneration;

  /**
   * How to get a fresh token for THIS slot — the one thing that differs
   * between the base path and the override path. Not invoked until the IIFE
   * below actually starts (still synchronous up to here, so the in-flight
   * Map.set above happens before any await).
   */
  const fetchFresh = async (): Promise<{
    readonly token: string;
    readonly expiresAtMs: number;
    readonly resolvedScope?: PartnerApiResolvedScope;
  }> => {
    const fresh = await fetchUnchecked();
    // The sign-in can have become another person's before the minter read it.
    await accountGuard?.check(tenantId);
    return fresh;
  };
  const fetchUnchecked = async (): Promise<{
    readonly token: string;
    readonly expiresAtMs: number;
    readonly resolvedScope?: PartnerApiResolvedScope;
    readonly tenantId?: TenantId | undefined;
  }> => {
    if (!identityOverride) {
      if (!minter) {
        throw new Error(
          'vectrosApiTokenCache: Vectros API token minter not registered. ' +
            'Call setPartnerApiTokenMinter() at app boot before any Vectros API call.',
        );
      }
      return minter(tenantId, contextId);
    }
    if (!assumer) {
      throw new Error(
        'vectrosApiTokenCache: Vectros API token assumer not registered. ' +
          'Call setPartnerApiTokenAssumer() at app boot before requesting an identity override.',
      );
    }
    // Resolve the BASE (tenant, context) bearer first — a DIFFERENT cache slot
    // (no override), so this shares its cache entry and in-flight coalescing
    // with every other caller of the base token rather than minting a second one.
    return getVectrosApiToken(tenantId, contextId).then((baseBearer) => assumer!(baseBearer, identityOverride));
  };

  // The IIFE captures `mintPromise` in its finally block to release the
  // in-flight slot only if it still references THIS mint. The definite-
  // assignment assertion + `let` (vs const) shape is required for that
  // self-reference; ESLint's prefer-const is suppressed on the assignment.
  let mintPromise!: Promise<string>;
  // eslint-disable-next-line prefer-const
  mintPromise = (async (): Promise<string> => {
    // Unconditional yield BEFORE any work — load-bearing, not decorative.
    // Without it, a mint that rejects with NO other `await` before the throw
    // (the "minter not registered" case is the one that actually happens: a
    // gated component can render — and call this — before app boot's
    // setPartnerApiTokenMinter() has run) completes its entire try/finally
    // SYNCHRONOUSLY, within the same call that's still constructing this
    // IIFE — i.e. BEFORE the `mintPromise = ...` assignment below and the
    // `inFlightMints.set(key, mintPromise)` line after it have executed. The
    // finally's self-reference guard (`inFlightMints.get(key) === mintPromise`)
    // then compares against a not-yet-assigned `mintPromise`, always reads
    // false, and never deletes — so `inFlightMints.set` afterwards plants an
    // ALREADY-REJECTED, ALREADY-FINALLY-RAN promise that nothing will ever
    // clean up again. Every later caller for this slot joins that same dead
    // promise forever, even after a minter is registered. Yielding first
    // guarantees the assignment + the map-set below always complete before
    // this function's body can possibly reach its own finally.
    await Promise.resolve();
    try {
      let result: {
        readonly token: string;
        readonly expiresAtMs: number;
        readonly resolvedScope?: PartnerApiResolvedScope;
        readonly tenantId?: TenantId | undefined;
      };
      try {
        result = await fetchFresh();
      } catch (firstErr) {
        // Don't retry a "not configured yet" failure — a missing minter/
        // assumer registration doesn't clear itself on a ~1.5s timescale;
        // what actually recovers it is the NEXT independent call, once app
        // boot has caught up (see the "does NOT permanently poison the
        // slot" test). Retrying here would just cost time for no benefit.
        const stillUnconfigured = identityOverride ? !assumer : !minter;
        // Nor a rate-limit refusal: the server has said how long to wait, and
        // a retry 1.5 s later would only be refused again.
        const rateLimited = firstErr instanceof AuthError && firstErr.code === 'LIMIT_EXCEEDED';
        if (
          rateLimited &&
          cacheGeneration === generationAtStart &&
          typeof firstErr.retryAfterSeconds === 'number' &&
          firstErr.retryAfterSeconds > 0
        ) {
          limitedUntilMs.set(key, Date.now() + Math.min(firstErr.retryAfterSeconds * 1000, MAX_LIMIT_COOLDOWN_MS));
        }
        // Nor a refusal because the account changed: only moving to the new
        // account, which the guard's owner does, can clear it.
        if (isAccountChanged(firstErr)) {
          accountGuard?.onRefused();
          throw firstErr;
        }
        if (stillUnconfigured || rateLimited) throw firstErr;
        if (cacheGeneration !== generationAtStart) {
          throw accountChangeGeneration === cacheGeneration ? droppedError() : firstErr;
        }
        await delay(SHARED_MINT_RETRY_DELAY_MS);
        if (cacheGeneration !== generationAtStart) {
          throw accountChangeGeneration === cacheGeneration ? droppedError() : firstErr;
        }
        result = await fetchFresh();
      }
      const { token, expiresAtMs, resolvedScope } = result;

      // If clearVectrosApiTokenCache fired while this mint was in flight, the
      // identity/context it was minted for is no longer active. Throw the result
      // away rather than caching it for the next-logged-in user or context.
      if (cacheGeneration !== generationAtStart) {
        throw droppedError();
      }
      assertMintedTenant(tenantId, result.tenantId);

      cachedTokens.set(key, token);
      cachedExpiriesMs.set(key, expiresAtMs);
      limitedUntilMs.delete(key);
      // A minter that hasn't wired resolvedScope yet (see PartnerApiTokenMinter's
      // own doc) leaves this slot unset — getVectrosResolvedScope resolves that
      // to `null`, never a stale/mismatched one. That degraded state is
      // otherwise indistinguishable from a legitimately unprivileged session (a
      // real backend response with an empty allowedActions/identity looks the
      // same on this side) — warn so a mint that quietly stopped carrying
      // resolvedScope (e.g. a platform deploy landing after this frontend's,
      // before the field existed) shows up as a diagnosable signal instead of
      // silently blanking every gated surface with no clue why.
      if (resolvedScope) {
        cachedResolvedScopes.set(key, resolvedScope);
      } else {
        cachedResolvedScopes.delete(key);
        console.warn(
          'vectrosApiTokenCache: mint succeeded but the response carried no resolvedScope — ' +
            'useScopeGate will see an empty allowedActions/identity. Either the minter/backend ' +
            "hasn't been updated to supply it yet, or a deploy landed out of order.",
        );
      }
      return token;
    } finally {
      // Release the in-flight slot — but ONLY if it still references THIS mint.
      // clearVectrosApiTokenCache clears the map, and a subsequent caller (now
      // in a fresh session/context) may have already started + registered a new mint.
      if (inFlightMints.get(key) === mintPromise) {
        inFlightMints.delete(key);
      }
    }
  })();
  inFlightMints.set(key, mintPromise);
  return mintPromise;
}

/**
 * Get the resolved `allowedActions`/`identity` for the SAME `(tenantId,
 * contextId, identityOverride)` slot {@link getVectrosApiToken} mints —
 * `useScopeGate`'s own source.
 *
 * Delegates entirely to {@link getVectrosApiToken} for the mint/cache-hit/
 * coalescing/retry/generation-defense machinery (never re-implemented here),
 * then reads the resolved-scope slot that {@link getVectrosApiToken}'s own
 * mint just populated (or already held, on a cache hit) — so this call sees
 * exactly the token it would have minted, never a mismatched one. Returns
 * `null` only when the minter/assumer that produced the cached token hasn't
 * wired `resolvedScope` yet (a fork mid-migration) — never on a genuine mint
 * failure, which rejects same as `getVectrosApiToken` does.
 */
export function getVectrosResolvedScope(
  tenantId: TenantId,
  contextId?: string,
  identityOverride?: VectrosIdentityOverride,
): Promise<PartnerApiResolvedScope | null> {
  const key = slotKey(tenantId, contextId, identityOverride);
  return getVectrosApiToken(tenantId, contextId, identityOverride).then(
    () => cachedResolvedScopes.get(key) ?? null,
  );
}

/**
 * Clear cached tokens for ALL slots, any in-flight mints, AND advance the cache
 * generation so any mint that started before this call discards its result
 * instead of writing it to the cache.
 *
 * The counter is global (not per-slot) on purpose: the underlying Cognito
 * session is shared, so a logout invalidates every slot. A tenant or context
 * switch also calls this, so a bearer for the previous tenant/context can never
 * survive the switch. Without the generation bump, "clear drops the Vectros API
 * tokens" would be a lie for the window between a mint's start and finish — a
 * real cross-identity/context token leak. The mint's try block re-checks the
 * generation before writing.
 */
export function clearVectrosApiTokenCache(): void {
  cacheGeneration += 1;
  cachedTokens.clear();
  cachedExpiriesMs.clear();
  cachedResolvedScopes.clear();
  inFlightMints.clear();
  limitedUntilMs.clear();
}

/**
 * {@link clearVectrosApiTokenCache}, because the account changed: a caller still
 * waiting for a bearer is refused with `ACCOUNT_CHANGED`. Internal.
 */
export function dropTokensForAccountChange(): void {
  clearVectrosApiTokenCache();
  accountChangeGeneration = cacheGeneration;
}

/**
 * Test-only helper. Resets module state to a clean slate (including
 * un-registering the minter). Exported from the barrel for consuming apps' test
 * suites; runtime-safe (clear-only — it drops cached bearers and the minter, so
 * the worst a misuse can do is force a re-mint, never fabricate or widen a token).
 */
export function __resetVectrosApiTokenCacheForTest(): void {
  clearVectrosApiTokenCache();
  minter = null;
  assumer = null;
  accountGuard = null;
}
