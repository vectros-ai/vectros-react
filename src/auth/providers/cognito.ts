// ---------------------------------------------------------------------------
// CognitoAuthProvider — AWS Cognito implementation of AuthProviderAdapter.
//
// This entry point is the only part of the package that imports from
// `aws-amplify`. The rest sees only the interfaces from ../types.
//
// To use another identity provider, write a class implementing
// AuthProviderAdapter against its SDK and pass it to <AuthProvider>.
//
// Mapping notes for porting this pattern:
//   - Cognito requires the `custom:<key>` prefix for app-defined attributes.
//     The metadata-bag → custom-attribute translation is the most common
//     point of divergence across providers; isolate it here.
//   - Amplify's `nextStep.signInStep` enumeration is provider-specific
//     (see https://docs.amplify.aws/react/build-a-backend/auth/concepts/
//     usernames-and-passwords/sign-in/). The mapSignInStep() helper below
//     normalizes the known set onto our SignInResult union. Unknown step
//     values throw, which is intentional — silent fall-through on a new
//     Amplify version is a real-world security risk.
//   - amplifySignOut({ global: true }) invalidates refresh tokens across
//     ALL of the user's sessions. We default to global sign-out to defend
//     against stolen-refresh-token replay; forks with shared-device
//     flows may want to switch this to local-only. It needs an access token that
//     has not run out, and does not tell when it failed: see signOut().
// ---------------------------------------------------------------------------

import {
  confirmResetPassword,
  confirmSignIn as amplifyConfirmSignIn,
  confirmSignUp as amplifyConfirmSignUp,
  fetchAuthSession,
  fetchMFAPreference,
  fetchUserAttributes,
  getCurrentUser as amplifyGetCurrentUser,
  resendSignUpCode as amplifyResendSignUpCode,
  resetPassword,
  setUpTOTP as amplifySetUpTOTP,
  signIn as amplifySignIn,
  signOut as amplifySignOut,
  signUp as amplifySignUp,
  updateMFAPreference,
  updatePassword,
  verifyTOTPSetup,
} from 'aws-amplify/auth';

import { decodeJwt } from 'jose';

import { accountChangedError, actsElsewhere } from '../activeAccount';
import { personOf } from '../personOf';
import { AuthError } from '../errors';
import {
  assertMintedTenant,
  isForeignTenant,
  reportSessionTenant,
} from '../sessionTenant';
import type { PartnerApiResolvedScope } from '../vectrosApiTokenCache';
import { parseResolvedScope } from '../vectrosApiTokenCache';
import type {
  AppContextSummary,
  ListAppContextsOptions,
  AuthProviderAdapter,
  AuthUser,
  ChangePasswordInput,
  ConfirmForgotPasswordInput,
  ConfirmSignInInput,
  ConfirmSignUpInput,
  EmbeddedCredentialAuth,
  ForgotPasswordInput,
  MfaMethod,
  MfaStatus,
  SignInInput,
  SignInResult,
  LinkInvitationResult,
  SignUpInput,
  SignUpResult,
  TenantId,
  TenantMembership,
  TotpSetupDetails,
  UserExistsResult,
  VectrosTenancyProvider,
} from '../types';

// ---------------------------------------------------------------------------
// Memberships endpoint wire shape.
//
// Mirrors `GET {developerApiBase}/developer/memberships` one-to-one
// (the backend's own membership-response shape). The backend returns a BARE
// JSON array; every field is REQUIRED there, so the optional markers + the
// fallbacks in mapMembership() are defensive only (tolerate partial/legacy
// rows without dropping a membership the user really has).
// ---------------------------------------------------------------------------
interface MembershipWire {
  readonly tenantId: string;
  readonly tenantName?: string;
  readonly tenantKind?: 'live' | 'test';
  readonly role?: 'OWNER' | 'SUB_USER';
  readonly status?: 'ACTIVE' | 'PENDING' | 'SUSPENDED';
  readonly partnerId?: string;
}

// Wire shape of one row from `GET {developerApiBase}/developer/app-contexts`
// (a `{ data: [...], nextCursor }` page of AppContextResponse). Only the fields
// the switcher needs; all optional/defensive.
interface AppContextWire {
  readonly contextId?: string;
  readonly name?: string;
  readonly status?: string;
}

/** A minted Vectros API bearer. `tenantId` is the tenant it acts in, when the server names it. */
interface MintedToken {
  readonly token: string;
  readonly expiresAtMs: number;
  readonly resolvedScope: PartnerApiResolvedScope;
  readonly tenantId?: TenantId | undefined;
}

/** The `active_tenant` claim of an ID token, or null when it has none. */
function activeTenantOf(idToken: string): TenantId | null {
  try {
    // decodeJwt does NOT verify — intentional. This is our own session token,
    // already validated by Amplify; we only read a claim from it.
    const tenant = decodeJwt(idToken)['active_tenant'];
    return typeof tenant === 'string' && tenant.length > 0 ? tenant : null;
  } catch {
    // Malformed token (shouldn't happen for our own session).
    return null;
  }
}

/**
 * Ceiling on the pages of app-context data one listing will chase (100 per page).
 * It bounds a cursor that never goes null; a successful drain spends one further
 * request confirming exhaustion, so it is not a bound on the requests made.
 */
const CONTEXT_MAX_PAGES = 50;

// ---------------------------------------------------------------------------
// Error mapping — translate Amplify error names to AuthError codes so the
// rest of the app can pattern-match on provider-agnostic codes.
//
// IMPORTANT: NotAuthorizedException ("Incorrect username or password.") and
// UserNotFoundException both map to INVALID_CREDENTIALS — collapsing them
// is a deliberate user-enumeration defense.
// ---------------------------------------------------------------------------

function mapAmplifyError(e: unknown): Error {
  // Pass through anything already normalized (don't re-wrap).
  if (e instanceof AuthError) return e;

  if (!(e instanceof Error)) {
    return new AuthError('UNKNOWN', 'An unexpected error occurred.');
  }

  switch (e.name) {
    case 'NotAuthorizedException':
    case 'UserNotFoundException':
      return new AuthError('INVALID_CREDENTIALS', e.message);
    case 'UserNotConfirmedException':
      return new AuthError('USER_NOT_CONFIRMED', e.message);
    case 'CodeMismatchException':
      return new AuthError('CODE_MISMATCH', e.message);
    case 'ExpiredCodeException':
      return new AuthError('EXPIRED_CODE', e.message);
    case 'InvalidPasswordException':
      return new AuthError('PASSWORD_POLICY_VIOLATION', e.message);
    case 'UsernameExistsException':
      return new AuthError('USER_ALREADY_EXISTS', e.message);
    case 'LimitExceededException':
    case 'TooManyRequestsException':
    case 'TooManyFailedAttemptsException':
      return new AuthError('LIMIT_EXCEEDED', e.message);
    case 'NetworkError':
      return new AuthError('NETWORK_ERROR', e.message);
    default:
      return new AuthError('UNKNOWN', e.message);
  }
}

/**
 * Wraps an Amplify call so any thrown error is mapped to AuthError before
 * propagating. Keeps each adapter method tight + ensures we never leak
 * Amplify-specific error names to consumers.
 */
async function tryAmplify<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw mapAmplifyError(e);
  }
}

/**
 * Whether a signIn error reflects a LINGERING LOCAL SESSION rather than bad
 * input — either a user is still "signed in" locally, or the stored token was
 * revoked out-of-band (e.g. a global sign-out in a sibling app on the same user
 * pool). Both wedge a fresh login until the stale session is cleared. Detected
 * from the RAW Amplify error (before mapping): the name is reliable for the
 * already-authenticated case; the revoked case shares `NotAuthorizedException`
 * with bad credentials, so it's distinguished by message.
 */
function isLingeringSessionError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e.name === 'UserAlreadyAuthenticatedException') return true;
  // The revoked case shares NotAuthorizedException with bad credentials, so it's
  // distinguished by message. This keys on Amplify's English string — if that
  // ever changes, the self-heal simply stops engaging (a lingering session keeps
  // wedging login); it never misclassifies a failure as success.
  return e.name === 'NotAuthorizedException' && /revoked/i.test(e.message);
}

/** How long a sign-in waits for the sign-out or the sign-in before it. */
const PENDING_SIGN_OUT_WAIT_MS = 10_000;

/**
 * How long after the answer of a sign-out the next sign-in is made. Cognito seems to revoke by whole
 * second: a session created later in the second of a global sign-out is revoked too, and for good,
 * so neither another read nor a refresh helps. That is inferred from its answers, not documented.
 */
const AFTER_SIGN_OUT_MS = 1_000;

/**
 * The errors of a user read that mean the session is over, or that there is none (as when
 * Amplify is not configured): reading again does not help.
 */
const SIGNED_OUT_ERRORS: ReadonlySet<string> = new Set([
  'UserUnAuthenticatedException',
  'NotAuthorizedException',
  'TokenRevokedException',
  'TokenRefreshException',
  'UserNotFoundException',
  'PasswordResetRequiredException',
  'UserNotConfirmedException',
  'RefreshTokenReuseException',
  'AuthUserPoolException',
  'AuthTokenConfigException',
]);

function isSignedOutError(e: unknown): boolean {
  return e instanceof Error && SIGNED_OUT_ERRORS.has(e.name);
}

/**
 * Map a Cognito/Amplify MFA-type string onto our normalized {@link MfaMethod},
 * or null for anything we don't model. Amplify v6 emits `'TOTP' | 'SMS' | 'EMAIL'`
 * from fetchMFAPreference(); the explicit allow-list means a future Amplify
 * addition is ignored rather than leaking an unknown string into the UI.
 */
function mapCognitoMfaType(type: string): MfaMethod | null {
  switch (type) {
    case 'TOTP':
      return 'TOTP';
    case 'SMS':
      return 'SMS';
    case 'EMAIL':
      return 'EMAIL';
    default:
      return null;
  }
}

/**
 * Deployment-specific configuration the Cognito provider needs, injected by the
 * host app rather than hard-coded in the library (so a fork points it at its own
 * deployment).
 *
 * - `developerApiBase` — base URL of the Cognito-gated developer API the provider
 *   calls to resolve memberships and mint Vectros API tokens
 *   (e.g. `https://api.vectros.ai`).
 * - `productName` — human-facing product name used as the TOTP issuer label shown
 *   in authenticator apps (e.g. "Vectros Admin").
 *
 * The Cognito user-pool / client IDs are configured separately by the host app via
 * `Amplify.configure(...)`; the provider reads them from Amplify's ambient config,
 * so they are not part of this object.
 */
export interface CognitoAuthProviderConfig {
  readonly developerApiBase: string;
  readonly productName: string;
}

/**
 * Concrete AuthProviderAdapter backed by AWS Cognito via aws-amplify v6.
 * Implements the full embedded-credential auth surface (Cognito has no
 * hosted-redirect option this reference impl uses) PLUS Vectros's own
 * multi-tenant developer-portal model — see `types.ts`'s file-header note on
 * why those are separate interfaces rather than one flat contract.
 */
export class CognitoAuthProvider
  implements AuthProviderAdapter, EmbeddedCredentialAuth, VectrosTenancyProvider
{
  /**
   * Deployment-specific configuration injected by the host app — see
   * {@link CognitoAuthProviderConfig}. To swap Cognito for another provider in a
   * fork, implement {@link AuthProviderAdapter} directly instead of constructing
   * this class.
   */
  constructor(private readonly config: CognitoAuthProviderConfig) {}

  /**
   * Memoized memberships, used only to resolve a tenantId → its env mode for
   * {@link mintPartnerApiToken}. Stable for a session (a tenant's env mode
   * doesn't change); cleared on signOut so a new identity never reads the
   * previous user's mapping.
   */
  private cachedMemberships: ReadonlyArray<TenantMembership> | null = null;
  private cachedMembershipsOf: string | null = null;

  /**
   * The sign-outs and sign-ins not answered yet, which the next sign-in waits for. Settles with
   * them and never rejects.
   */
  private pending: Promise<unknown> | null = null;

  /** The last sign-out and the time after it in which no sign-in is made. Never rejects. */
  private signInHeldBack: Promise<unknown> | null = null;

  /** Counts the sign-ins and sign-outs begun: a sign-in answered after a newer one is not wanted. */
  private attempts = 0;

  /** Forgotten when a sign-in begins: it says nothing about the user who signs in. */
  private accountRead: 'FAILED' | 'SIGNED_OUT' | null = null;

  /** Null for every failure, as the contract requires; {@link lastAccountRead} tells them apart. */
  async getCurrentUser(): Promise<AuthUser | null> {
    let user: AuthUser | null = null;
    let outcome: 'FAILED' | 'SIGNED_OUT' | null;
    try {
      // Throws if no session exists.
      await amplifyGetCurrentUser();
      user = this.attributesToUser(await fetchUserAttributes());
      outcome = user ? null : 'FAILED';
    } catch (e) {
      outcome = isSignedOutError(e) ? 'SIGNED_OUT' : 'FAILED';
    }
    this.accountRead = outcome;
    return user;
  }

  lastAccountRead(): 'FAILED' | 'SIGNED_OUT' | null {
    return this.accountRead;
  }

  async signIn(input: SignInInput): Promise<SignInResult> {
    const credentials = {
      username: input.email.toLowerCase(),
      password: input.password,
    };
    this.accountRead = null;
    const attempt = ++this.attempts;
    await this.signInAllowed(attempt);
    try {
      return await this.send(attempt, amplifySignIn(credentials));
    } catch (e) {
      // A lingering local session (already signed in, or a revoked/stale token
      // from a global sign-out in a sibling app on the same user pool) wedges a
      // fresh login. Clear it and retry once so the user can always sign back in
      // rather than getting stuck. Any other error maps + propagates as usual.
      if (!isLingeringSessionError(e)) throw mapAmplifyError(e);
      await this.endThisSession(); // best effort
      await this.signInAllowed(attempt);
      return tryAmplify(() => this.send(attempt, amplifySignIn(credentials)));
    }
  }

  /** Waits until neither a sign-out nor an older sign-in can end or replace the session of this one. */
  private async signInAllowed(attempt: number): Promise<void> {
    const checkWanted = (): void => {
      if (attempt !== this.attempts) throw accountChangedError();
    };
    await this.pendingAnswered();
    // Before the next wait too: a sign-out begun meanwhile is waited for there, without a limit.
    checkWanted();
    await this.signInHeldBack;
    checkWanted();
  }

  /**
   * The answer to a sign-in, or to its code. The library stores the session before it answers. So a
   * sign-in that is no longer wanted by then ends its session, and only that one, before the next
   * sign-in is sent.
   */
  private async send(attempt: number, request: Promise<{ nextStep: SignInNextStep }>): Promise<SignInResult> {
    const wanted = request.then(
      async ({ nextStep }) => {
        if (attempt === this.attempts) return nextStep;
        if (nextStep.signInStep === 'DONE') await amplifySignOut().catch(() => undefined);
        throw accountChangedError();
      },
      (e: unknown) => {
        throw attempt === this.attempts ? e : accountChangedError();
      },
    );
    this.holdNextSignIn(wanted);
    return this.mapSignInStep(await wanted);
  }

  private holdNextSignIn(request: Promise<unknown>): Promise<unknown> {
    const settled = Promise.allSettled([this.pending, request]);
    this.pending = settled;
    void settled.then(() => {
      if (this.pending === settled) this.pending = null;
    });
    return settled;
  }

  async confirmSignIn(input: ConfirmSignInInput): Promise<SignInResult> {
    this.accountRead = null;
    return tryAmplify(() =>
      this.send(this.attempts, amplifyConfirmSignIn({ challengeResponse: input.challengeResponse })),
    );
  }

  async signUp(input: SignUpInput): Promise<SignUpResult> {
    const userAttributes: Record<string, string> = {
      email: input.email.toLowerCase(),
      given_name: input.firstName,
      family_name: input.lastName,
    };
    // Translate provider-agnostic metadata to Cognito's custom-attribute
    // namespace. Cognito requires the `custom:` prefix for any attribute
    // not in its standard OIDC set (email, given_name, etc.).
    if (input.metadata) {
      for (const [key, value] of Object.entries(input.metadata)) {
        userAttributes[`custom:${key}`] = value;
      }
    }
    const result = await tryAmplify(() =>
      amplifySignUp({
        username: input.email.toLowerCase(),
        password: input.password,
        options: { userAttributes },
      }),
    );
    if (result.nextStep.signUpStep === 'DONE') {
      return { kind: 'COMPLETE' };
    }
    return { kind: 'CONFIRMATION_REQUIRED', method: 'CODE' };
  }

  async confirmSignUp(input: ConfirmSignUpInput): Promise<void> {
    await tryAmplify(() =>
      amplifyConfirmSignUp({
        username: input.email.toLowerCase(),
        confirmationCode: input.code,
      }),
    );
  }

  async resendSignUpCode(input: { email: string }): Promise<void> {
    await tryAmplify(() =>
      amplifyResendSignUpCode({
        username: input.email.toLowerCase(),
      }),
    );
  }

  async forgotPassword(input: ForgotPasswordInput): Promise<void> {
    await tryAmplify(() => resetPassword({ username: input.email.toLowerCase() }));
  }

  async confirmForgotPassword(input: ConfirmForgotPasswordInput): Promise<void> {
    await tryAmplify(() =>
      confirmResetPassword({
        username: input.email.toLowerCase(),
        confirmationCode: input.code,
        newPassword: input.newPassword,
      }),
    );
  }

  async changePassword(input: ChangePasswordInput): Promise<void> {
    await tryAmplify(() =>
      updatePassword({
        oldPassword: input.oldPassword,
        newPassword: input.newPassword,
      }),
    );
  }

  /**
   * When the server cannot be reached, the user is signed out on this device, and may stay signed in
   * on other devices.
   */
  async signOut(): Promise<void> {
    this.attempts += 1;
    // Drop the per-session memberships memo so the next identity doesn't read
    // the previous user's tenantId→env mapping in mintPartnerApiToken.
    this.cachedMemberships = null;
    const signingOut = tryAmplify(() => this.endAllSessions());
    this.signInHeldBack = this.holdNextSignIn(signingOut).then(
      () => new Promise((resolve) => setTimeout(resolve, AFTER_SIGN_OUT_MS)),
    );
    await signingOut;
  }

  /**
   * Global sign-out invalidates refresh tokens across all of the user's sessions. See module header
   * for the threat-model rationale. The library sends the access token as it is stored, and one that
   * has run out ends nothing. So renew it first, which asks nobody while it is still good. If that
   * fails, the global sign-out would fail too: end this session with its refresh token instead.
   */
  private async endAllSessions(): Promise<void> {
    try {
      await fetchAuthSession();
    } catch {
      await amplifySignOut();
      return;
    }
    await amplifySignOut({ global: true });
  }

  /** Ends only the session stored here: the user's sign-ins elsewhere stay. Never rejects. */
  private async endThisSession(): Promise<void> {
    this.cachedMemberships = null;
    await this.holdNextSignIn(tryAmplify(() => amplifySignOut()));
  }

  /**
   * Waits for a sign-out that is still running: when it is answered it deletes whatever
   * session is stored, so it would end a sign-in made meanwhile. And for an older sign-in, whose
   * session would replace it. It knows only those of this provider, not those of another tab.
   * Gives up after a while, and the sign-in is then not made.
   */
  private async pendingAnswered(): Promise<void> {
    if (!this.pending) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new AuthError('NETWORK_ERROR', 'An earlier sign-in or sign-out was not answered in time, so this sign-in was not made.')),
        PENDING_SIGN_OUT_WAIT_MS,
      );
    });
    try {
      await Promise.race([this.pending, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async getIdToken(): Promise<string | null> {
    const { tokens } = await tryAmplify(() => fetchAuthSession());
    return tokens?.idToken?.toString() ?? null;
  }

  // ------------------------------------------------------------------------
  // Multi-tenancy. The Cognito reference implementation:
  //   - active tenant lives in the `active_tenant` JWT claim (Pre-Token
  //     Generation Lambda);
  //   - switching POSTs the developer API + force-refreshes the session so
  //     the next request carries the updated claim;
  //   - memberships come from the developer-API memberships endpoint.
  // ------------------------------------------------------------------------

  async getMemberships(): Promise<ReadonlyArray<TenantMembership>> {
    const idToken = await this.getIdToken();
    return idToken ? this.fetchMemberships(idToken) : [];
  }

  private async fetchMemberships(idToken: string): Promise<ReadonlyArray<TenantMembership>> {
    const resp = await fetch(`${this.config.developerApiBase}/developer/memberships`, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!resp.ok) {
      // No session / no memberships → empty list, never throw (contract).
      if (resp.status === 401 || resp.status === 403 || resp.status === 404) return [];
      const body = await resp.text().catch(() => '');
      throw new AuthError('UNKNOWN', `Failed to load memberships: ${resp.status} ${body}`);
    }
    // Backend returns a BARE array; tolerate a { memberships: [...] } envelope
    // defensively. Typed as unknown to sidestep Array.isArray's flaky union
    // narrowing over a readonly-array member.
    const json: unknown = await resp.json().catch(() => null);
    let rows: ReadonlyArray<MembershipWire> = [];
    if (Array.isArray(json)) {
      rows = json as ReadonlyArray<MembershipWire>;
    } else if (json && typeof json === 'object') {
      const envelope = (json as { memberships?: unknown }).memberships;
      if (Array.isArray(envelope)) rows = envelope as ReadonlyArray<MembershipWire>;
    }
    return rows.map((r) => this.mapMembership(r));
  }

  async getActiveTenant(): Promise<TenantId | null> {
    const idToken = await this.getIdToken();
    return idToken ? activeTenantOf(idToken) : null;
  }

  async getActivePartnerUserId(): Promise<string | null> {
    const idToken = await this.getIdToken();
    if (!idToken) return null;
    try {
      // decodeJwt does NOT verify — intentional, same as getActiveTenant: this
      // is our own session token (already validated by Amplify); we only read a
      // claim. `active_partner_user_id` is injected by the Pre-Token Generation
      // Lambda for the active membership and follows tenant switches.
      const claims = decodeJwt(idToken);
      const id = claims['active_partner_user_id'];
      return typeof id === 'string' && id.length > 0 ? id : null;
    } catch {
      // Malformed token (shouldn't happen for our own session) — return null
      // rather than throw (contract parity with getActiveTenant).
      return null;
    }
  }

  async setActiveTenant(tenantId: TenantId): Promise<void> {
    const idToken = await this.getIdToken();
    if (!idToken) {
      throw new AuthError('INVALID_CREDENTIALS', 'Not authenticated — cannot switch tenant.');
    }
    const previous = activeTenantOf(idToken);
    const resp = await this.postActiveTenant(idToken, tenantId);
    if (resp.status === 409) {
      // The membership exists but is not active, so the server won't switch to it.
      throw new AuthError('MEMBERSHIP_INACTIVE', 'The membership in that tenant is not active, so you cannot switch to it.');
    }
    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      throw new AuthError('UNKNOWN', `Failed to switch active tenant: ${resp.status} ${body}`);
    }
    // `requiresJwtRefresh` only says whether the stored choice changed. It is false
    // when an earlier switch was stored but its refresh failed, or when the tenant was
    // chosen on another device: this session's token can still name another tenant.
    const { requiresJwtRefresh: stored } = (await resp.json().catch(() => ({}))) as {
      readonly requiresJwtRefresh?: boolean;
    };
    try {
      // Re-mint tokens so the next request carries the new active_tenant /
      // active_partner_user_id claims the Pre-Token Lambda injects.
      await tryAmplify(() => fetchAuthSession({ forceRefresh: true }));
      if ((await this.getActiveTenant()) !== tenantId) {
        throw new AuthError('UNKNOWN', 'Failed to switch active tenant: the refreshed session does not name it.');
      }
    } catch (e) {
      // The app stays on the tenant it had, so the stored choice must go back too, or
      // the next routine renewal moves the session. Only a choice this call made is undone.
      // A session that names a third tenant took a newer choice, which stands.
      const now = await this.getActiveTenant().catch(() => null);
      if (stored && previous && previous !== tenantId && (!now || now === previous)) {
        await this.postActiveTenant(idToken, previous).catch(() => undefined);
      }
      throw e;
    }
  }

  private postActiveTenant(idToken: string, tenantId: TenantId): Promise<Response> {
    return fetch(`${this.config.developerApiBase}/developer/active-tenant`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenantId }),
    });
  }

  async checkUserExists(email: string): Promise<UserExistsResult> {
    const target = email.toLowerCase();
    // If there's a session we KNOW that identity exists; compare it to the
    // target to drive AcceptPage's auto-link vs. wrong-identity branches.
    const current = await this.getCurrentUser();
    if (current) {
      const isMe = current.email.toLowerCase() === target;
      // When signed in as someone else we can't (client-side, without leaking
      // user-enumeration) prove whether the TARGET exists — but AcceptPage's
      // "different identity" branch only needs isMe=false, so report exists=isMe.
      return { exists: isMe, isMe };
    }
    // No active session. Proving whether `email` already has an identity needs
    // a privileged Cognito lookup (AdminGetUser) that's unsafe to expose to the
    // browser. So report not-exists, and an accept-invitation page takes the signUp
    // path; if the user DOES exist, signUp surfaces the provider's
    // UsernameExists error.
    return { exists: false, isMe: false };
  }

  async linkInvitation(inviteToken: string): Promise<LinkInvitationResult> {
    const idToken = await this.getIdToken();
    if (!idToken) {
      throw new AuthError(
        'INVALID_CREDENTIALS',
        'Not authenticated — sign in before linking an invitation.',
      );
    }
    const resp = await fetch(`${this.config.developerApiBase}/developer/link-invitation`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
      // Backend body field is snake_case `invite_token`.
      body: JSON.stringify({ invite_token: inviteToken }),
    });
    if (!resp.ok) {
      // The backend returns a single uniform 400 for every unusable-invite
      // case (bad/expired token, email mismatch, already-a-member) — no
      // probing channel. Surface its message.
      const body = await resp.text().catch(() => '');
      throw new AuthError('UNKNOWN', `Failed to link invitation: ${resp.status} ${body}`);
    }
    const data = (await resp.json()) as {
      readonly tenantId: string;
      readonly partnerUserId: string;
      readonly role?: 'OWNER' | 'SUB_USER';
      readonly alreadyActive?: boolean;
    };
    return {
      tenantId: data.tenantId,
      partnerUserId: data.partnerUserId,
      role: data.role ?? 'SUB_USER',
      alreadyActive: data.alreadyActive ?? false,
    };
  }

  /**
   * Mint a short-lived Vectros API bearer (st_*) scoped to `tenantId`. An
   * app authenticates to the Vectros API (/v1/*) with THIS, not the
   * Cognito id token. Returns the token + its expiry (epoch ms).
   *
   * NOT part of AuthProviderAdapter: this is the Vectros-specific API
   * bridge (it mints via the developer API's scoped-token endpoint, whose
   * `tenant=live|test` param is derived from the tenant's membership kind).
   * The host app wires it into the token cache via setPartnerApiTokenMinter; a
   * fork swaps the provider + wires its own minter. Keeping the
   * /developer/* call HERE (not in the shared cache) keeps the reference apps
   * forkable.
   *
   * `contextId` (optional): when supplied, the mint requests a token whose
   * `context_id` claim is that AppContext (for a context switcher). The server validates the caller's access to it and 404s
   * uniformly otherwise (the per-context mint). Omitted →
   * tenant-default context.
   *
   * The server mints for the tenant the SESSION acts in, which a switch in
   * another tab or on another device can have moved. When the ID token or the
   * answer names another tenant than `tenantId`, the session is refreshed once (its claim may
   * only be out of date) and asked again; a second mismatch rejects.
   */
  async mintPartnerApiToken(
    tenantId: TenantId,
    contextId?: string,
  ): Promise<MintedToken> {
    let idToken = await this.getIdToken();
    if (!idToken) {
      throw new AuthError('INVALID_CREDENTIALS', 'Not authenticated — cannot mint a Vectros API token.');
    }
    const kind = await this.resolveTenantKind(idToken, tenantId);
    // It may only be out of date: renew it once, then it has to match.
    const renewed = await this.isOnAnotherAccount(idToken, tenantId);
    if (renewed) {
      const claim = activeTenantOf(idToken);
      idToken = (await this.renewIdToken()) ?? idToken;
      if (activeTenantOf(idToken) === claim) throw accountChangedError();
      await this.assertSameAccount(idToken, tenantId);
    }
    let minted = await this.requestScopedToken(idToken, kind, contextId);
    if (!renewed && isForeignTenant(tenantId, minted.tenantId)) {
      const again = await this.renewIdToken();
      if (again) minted = await this.requestScopedToken(again, kind, contextId);
    }
    assertMintedTenant(tenantId, minted.tenantId);
    return minted;
  }

  private async renewIdToken(): Promise<string | null> {
    const { tokens } = await tryAmplify(() => fetchAuthSession({ forceRefresh: true }));
    return tokens?.idToken?.toString() ?? null;
  }

  private async requestScopedToken(
    idToken: string,
    kind: 'live' | 'test',
    contextId?: string,
  ): Promise<MintedToken> {
    const contextParam = contextId ? `&context=${encodeURIComponent(contextId)}` : '';
    const url =
      `${this.config.developerApiBase}/developer/scoped-token` +
      `?tenant=${encodeURIComponent(kind)}&ttl=900${contextParam}`;
    const resp = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      // A session that moved is often refused outright: its new tenant may not have this context.
      reportSessionTenant();
      throw new AuthError('UNKNOWN', `Vectros API token mint failed: ${resp.status} ${body}`);
    }
    const { token, expiresAt, resolvedScope, tenantId } = (await resp.json()) as {
      readonly token: string;
      readonly expiresAt: number;
      // The tenant the token acts in. Older servers don't send it.
      readonly tenantId?: TenantId;
      // The token's resolved allowedActions/identity, parsed via parseResolvedScope.
      readonly resolvedScope?: unknown;
    };
    return {
      token,
      expiresAtMs: expiresAt * 1000, // backend returns epoch seconds
      resolvedScope: parseResolvedScope(resolvedScope),
      tenantId,
    };
  }

  /**
   * List the app contexts the OWNER can reach in `tenantId`. Reads the
   * OWNER-gated developer-API enumeration (`GET /developer/app-contexts?tenant=
   * <live|test>`) — NOT the Vectros data API, whose `listAppContexts` confines a
   * context-scoped token to its own context (so it can't enumerate siblings).
   * The `tenant` kind is derived from the membership, mirroring the scoped-token
   * mint. Paginates fully; returns [] on no-session / not-an-owner (403/404).
   * Rejects when the session acts in another account than `tenantId`'s: the
   * listing would be that account's.
   *
   * `options.onlyMine` adds `mine=true`, which narrows the enumeration to the
   * contexts the caller holds an active access profile in (their provisioned
   * contexts) instead of the full tenant set — the data-plane switcher's view.
   */
  async listAppContexts(
    tenantId: TenantId,
    options?: ListAppContextsOptions,
  ): Promise<ReadonlyArray<AppContextSummary>> {
    const idToken = await this.getIdToken();
    if (!idToken) return [];
    await this.assertSameAccount(idToken, tenantId);
    const kind = await this.resolveTenantKind(idToken, tenantId);

    const out: AppContextSummary[] = [];
    let startFrom: string | undefined;
    // Page until the cursor goes null — never on a short or empty page, which is
    // normal here because filtering is applied per page after that page's cursor
    // is captured. `<=`, so the last iteration is a terminal PROBE rather than a
    // page of data: a full page still carries a live cursor (the server sets one
    // whenever it stops on `limit`, being unable to know the next read is empty),
    // so a listing of exactly CONTEXT_MAX_PAGES × 100 would otherwise be fetched
    // in full and then discarded. On exhausting the allowance we THROW: handing
    // back a partial enumeration silently is the failure a drain exists to
    // prevent, and this list feeds a context switcher, where a missing entry
    // reads as "you don't have access" rather than as an error.
    for (let page = 0; page <= CONTEXT_MAX_PAGES; page++) {
      const qs = new URLSearchParams({ tenant: kind, limit: '100' });
      if (options?.onlyMine) qs.set('mine', 'true');
      if (startFrom) qs.set('startFrom', startFrom);
      const resp = await fetch(
        `${this.config.developerApiBase}/developer/app-contexts?${qs.toString()}`,
        { headers: { Authorization: `Bearer ${idToken}` } },
      );
      if (!resp.ok) {
        // No session / not an owner / nothing configured → empty, never throw.
        // That answer is only correct on the FIRST page, where it means "there is
        // nothing here for you". Mid-drain the same status means the listing was
        // interrupted, and returning the pages already read would be the silent
        // truncation this loop is built to avoid — so it throws instead.
        if (resp.status === 401 || resp.status === 403 || resp.status === 404) {
          if (startFrom === undefined) return out;
          throw new AuthError(
            'UNKNOWN',
            `Failed to list app contexts: ${resp.status} part-way through the listing ` +
              `(${out.length} read). Refusing to return a partial result.`,
          );
        }
        const body = await resp.text().catch(() => '');
        throw new AuthError('UNKNOWN', `Failed to list app contexts: ${resp.status} ${body}`);
      }
      const json = (await resp.json().catch(() => null)) as {
        readonly data?: ReadonlyArray<AppContextWire>;
        readonly nextCursor?: string | null;
      } | null;
      for (const r of json?.data ?? []) {
        if (r.contextId) {
          out.push({
            contextId: r.contextId,
            name: r.name && r.name.length > 0 ? r.name : r.contextId,
            ...(r.status ? { status: r.status } : {}),
          });
        }
      }
      const next = json?.nextCursor ?? null;
      if (!next) return out;
      startFrom = next;
    }
    // Both numbers, because they describe different incidents: "5000 read over
    // 51 requests" is a listing genuinely larger than the ceiling, "0 read over
    // 51 requests" is a cursor that never resolves.
    throw new AuthError(
      'UNKNOWN',
      `Failed to list app contexts: still not exhausted after ${CONTEXT_MAX_PAGES + 1} ` +
        `requests (${out.length} read). Refusing to return a partial result.`,
    );
  }

  // ------------------------------------------------------------------------
  // Multi-factor auth — TOTP enrollment + management. All Amplify
  // MFA calls live here so the rest of the app sees only the adapter contract.
  // ------------------------------------------------------------------------

  async getMfaStatus(): Promise<MfaStatus> {
    return tryAmplify(async () => {
      const pref = await fetchMFAPreference();
      const enabled = (pref.enabled ?? [])
        .map((m) => mapCognitoMfaType(m))
        .filter((m): m is MfaMethod => m !== null);
      const preferred = pref.preferred ? mapCognitoMfaType(pref.preferred) : null;
      return { enabled, preferred };
    });
  }

  async setUpTotp(): Promise<TotpSetupDetails> {
    return tryAmplify(async () => {
      const details = await amplifySetUpTOTP();
      // accountName is what shows in the authenticator-app entry; use the
      // signed-in email so a user with several accounts can tell them apart.
      const current = await this.getCurrentUser();
      const accountName = current?.email ?? this.config.productName;
      const uri = details.getSetupUri(this.config.productName, accountName);
      return { secret: details.sharedSecret, otpauthUri: uri.toString() };
    });
  }

  async verifyTotpSetup(code: string): Promise<void> {
    await tryAmplify(async () => {
      // Prove possession of the secret, THEN make TOTP the preferred method —
      // verifyTOTPSetup alone registers the device but doesn't enable MFA.
      await verifyTOTPSetup({ code });
      await updateMFAPreference({ totp: 'PREFERRED' });
    });
  }

  async disableTotp(): Promise<void> {
    await tryAmplify(() => updateMFAPreference({ totp: 'DISABLED' }));
  }

  // ------------------------------------------------------------------------
  // Private mapping helpers — keep all Amplify-specific knowledge isolated.
  // ------------------------------------------------------------------------

  /**
   * Refuse a request for `tenantId` when `idToken`, the token it is about to
   * carry, is on another account: the server would answer for that one.
   */
  private async assertSameAccount(idToken: string, tenantId: TenantId): Promise<void> {
    if (await this.isOnAnotherAccount(idToken, tenantId)) throw accountChangedError();
  }

  private async isOnAnotherAccount(idToken: string, tenantId: TenantId): Promise<boolean> {
    const claim = activeTenantOf(idToken);
    if (!claim || claim === tenantId) return false;
    // The role decides here, and ownership can be transferred: read it now.
    this.cachedMemberships = null;
    return actsElsewhere(await this.membershipsNaming(idToken, claim, tenantId), claim, tenantId);
  }

  /**
   * The memoized memberships of the person `idToken` belongs to, read again when
   * they don't name every one of `ids`: a membership can be new.
   */
  private async membershipsNaming(
    idToken: string,
    ...ids: ReadonlyArray<TenantId>
  ): Promise<ReadonlyArray<TenantMembership>> {
    const person = personOf(idToken);
    if (this.cachedMembershipsOf !== person) this.cachedMemberships = null;
    const known = this.cachedMemberships ?? [];
    if (ids.every((id) => known.some((m) => m.tenantId === id))) return known;
    const list = await this.fetchMemberships(idToken);
    // An empty answer means the session could not be read, not that nothing is left.
    if (list.length === 0) return known;
    this.cachedMemberships = list;
    this.cachedMembershipsOf = person;
    return list;
  }

  /**
   * Resolve a tenantId to its env mode ('live'|'test') for the scoped-token
   * mint. Fails when the tenant isn't among the memberships: a guess could be the
   * wrong one, and a page that shows Test would then read and write live data.
   */
  private async resolveTenantKind(idToken: string, tenantId: TenantId): Promise<'live' | 'test'> {
    const memberships = await this.membershipsNaming(idToken, tenantId);
    const match = memberships.find((m) => m.tenantId === tenantId);
    if (!match) throw new AuthError('UNKNOWN', `Tenant ${tenantId} is not in the signed-in user's memberships.`);
    return match.tenantKind === 'test' ? 'test' : 'live';
  }

  /** Map a memberships-endpoint row onto our normalized TenantMembership. */
  private mapMembership(r: MembershipWire): TenantMembership {
    return {
      tenantId: r.tenantId,
      // Fallbacks are defensive only — the backend supplies all fields. Name
      // falls back to the id; kind/role/status to the safe defaults the
      // backend itself uses for legacy/oddity rows.
      tenantName: r.tenantName ?? r.tenantId,
      tenantKind: r.tenantKind ?? 'live',
      role: r.role ?? 'SUB_USER',
      status: r.status ?? 'ACTIVE',
      partnerId: r.partnerId ?? '',
    };
  }

  private attributesToUser(attrs: Readonly<Record<string, string | undefined>>): AuthUser | null {
    const email = attrs['email'];
    const sub = attrs['sub'];
    if (!email || !sub) return null;
    return {
      sub,
      email,
      firstName: attrs['given_name'] ?? null,
      lastName: attrs['family_name'] ?? null,
    };
  }

  /**
   * Maps Amplify's `signInStep` string onto our SignInResult union. Unknown
   * step values throw `AuthError('UNKNOWN', detailed message)` — silent
   * fall-through on a new Amplify version is a real-world security risk
   * (an unrecognized challenge that we treated as "done" would let a half-
   * authenticated session proceed).
   *
   * Using AuthError (rather than a raw Error) keeps the contract consistent:
   * pages dispatch on `error.code`, and the diagnostic message survives in
   * `error.message` for developer debugging.
   */
  private mapSignInStep(nextStep: SignInNextStep): SignInResult {
    switch (nextStep.signInStep) {
      case 'DONE':
        return { kind: 'COMPLETE' };
      case 'CONFIRM_SIGN_UP':
        return { kind: 'CONFIRMATION_REQUIRED' };
      case 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED':
        return { kind: 'NEW_PASSWORD_REQUIRED' };
      case 'CONFIRM_SIGN_IN_WITH_TOTP_CODE':
        return { kind: 'MFA_REQUIRED', methods: ['TOTP'] };
      case 'CONFIRM_SIGN_IN_WITH_SMS_CODE':
        return { kind: 'MFA_REQUIRED', methods: ['SMS'] };
      case 'CONFIRM_SIGN_IN_WITH_EMAIL_CODE':
        return { kind: 'MFA_REQUIRED', methods: ['EMAIL'] };
      case 'CONTINUE_SIGN_IN_WITH_MFA_SELECTION': {
        // Prefer the REAL list Amplify surfaces (avoids a hardcoded
        // ['TOTP','SMS']); fall back to the common pool config only
        // if the SDK didn't populate it on this step.
        const methods = (nextStep.allowedMFATypes ?? [])
          .map((m) => mapCognitoMfaType(m))
          .filter((m): m is MfaMethod => m !== null);
        return { kind: 'MFA_REQUIRED', methods: methods.length > 0 ? methods : ['TOTP', 'SMS'] };
      }
      case 'CONTINUE_SIGN_IN_WITH_TOTP_SETUP': {
        // Forced enrollment at login (pool REQUIRED, no device). The setup
        // details ride on the challenge — the UI renders the wizard inline and
        // completes via confirmSignIn. (Does not occur under OPTIONAL config.)
        const details = nextStep.totpSetupDetails;
        if (details) {
          return {
            kind: 'TOTP_SETUP_REQUIRED',
            setup: {
              secret: details.sharedSecret,
              otpauthUri: details.getSetupUri(this.config.productName).toString(),
            },
          };
        }
        // Missing details (shouldn't happen) — degrade to a TOTP code prompt.
        return { kind: 'MFA_REQUIRED', methods: ['TOTP'] };
      }
      default:
        throw new AuthError(
          'UNKNOWN',
          `CognitoAuthProvider: unrecognized sign-in step "${nextStep.signInStep}". ` +
            `This may indicate an Amplify version update introduced a new ` +
            `challenge type; map it explicitly in mapSignInStep().`,
        );
    }
  }
}

/**
 * Structural shape of the bits of Amplify's `nextStep` that mapSignInStep reads.
 * Amplify's own type is a per-step discriminated union; this captures the
 * common `signInStep` plus the two optional payloads we consume, so the helper
 * can read them without leaking Amplify's types past this file.
 */
interface SignInNextStep {
  readonly signInStep: string;
  readonly allowedMFATypes?: readonly string[];
  readonly totpSetupDetails?: {
    readonly sharedSecret: string;
    readonly getSetupUri: (appName: string, accountName?: string) => URL;
  };
}
