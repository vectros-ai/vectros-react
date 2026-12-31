// ---------------------------------------------------------------------------
// <AuthProvider> on the real Cognito provider, or an app's own version of it:
// reads that fail now and then, a first read that is answered late, and providers
// that add something of their own.
// ---------------------------------------------------------------------------

import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('aws-amplify/auth', () => ({
  signIn: vi.fn(),
  signOut: vi.fn(),
  confirmSignIn: vi.fn(),
  confirmResetPassword: vi.fn(),
  confirmSignUp: vi.fn(),
  fetchAuthSession: vi.fn(),
  fetchMFAPreference: vi.fn(),
  fetchUserAttributes: vi.fn(),
  getCurrentUser: vi.fn(),
  resendSignUpCode: vi.fn(),
  resetPassword: vi.fn(),
  setUpTOTP: vi.fn(),
  signUp: vi.fn(),
  updateMFAPreference: vi.fn(),
  updatePassword: vi.fn(),
  verifyTOTPSetup: vi.fn(),
}));

vi.mock('./vectrosApiTokenCache', async (original) => {
  const cache = await original<typeof TokenCache>();
  return { ...cache, clearVectrosApiTokenCache: vi.fn(cache.clearVectrosApiTokenCache) };
});

import * as amplify from 'aws-amplify/auth';

import { AuthError, AuthProvider, useAuth } from '.';
import type { AuthProviderAdapter, AuthUser, SignInResult } from '.';
import { makeMockAuthProvider } from '../test/mockAuthProvider';
import { CognitoAuthProvider } from './providers/cognito';
import { clearVectrosApiTokenCache } from './vectrosApiTokenCache';
import type * as TokenCache from './vectrosApiTokenCache';

const named = (name: string): Error => Object.assign(new Error(name), { name });
const CREDS = { email: 'alice@example.com', password: 'pw' };
const CONFIG = { developerApiBase: 'https://api.test', productName: 'Test' };
const ALICE = { sub: 'sub-1', email: 'alice@example.com' };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(amplify.getCurrentUser).mockResolvedValue({ userId: 'sub-1', username: 'sub-1' });
  vi.mocked(amplify.fetchUserAttributes).mockResolvedValue(ALICE);
  vi.mocked(amplify.signIn).mockResolvedValue({ isSignedIn: true, nextStep: { signInStep: 'DONE' } } as never);
});

function open(provider = new CognitoAuthProvider(CONFIG)) {
  const wrapper = ({ children }: { children: ReactNode }) => <AuthProvider provider={provider}>{children}</AuthProvider>;
  return renderHook(() => useAuth(), { wrapper }).result;
}
async function opened(provider?: CognitoAuthProvider) {
  const result = open(provider);
  await waitFor(() => expect(result.current.loading).toBe(false));
  return result;
}

describe('a read that fails', () => {
  it('is not taken for a success when another read works right after it', async () => {
    vi.mocked(amplify.getCurrentUser).mockRejectedValueOnce(named('UserUnAuthenticatedException'));
    const result = await opened();
    vi.mocked(amplify.fetchUserAttributes)
      .mockRejectedValueOnce(named('TooManyRequestsException'))
      .mockResolvedValueOnce(ALICE)
      .mockRejectedValueOnce(named('TooManyRequestsException'));
    let answer: SignInResult | undefined;
    await act(async () => void (answer = await result.current.signIn!(CREDS)));
    expect(answer).toEqual({ kind: 'COMPLETE', accountRead: 'FAILED' });
  });

  it('is tried once per call, so that a limit on requests is not made worse', async () => {
    vi.mocked(amplify.fetchUserAttributes).mockRejectedValue(named('TooManyRequestsException'));
    await opened();
    expect(amplify.fetchUserAttributes).toHaveBeenCalledTimes(1);
  });
});

describe('a provider of the app, built on the Cognito one', () => {
  it('keeps its own error from getCurrentUser', async () => {
    const own = new AuthError('UNKNOWN', 'not allowed here');
    class Own extends CognitoAuthProvider {
      calls = 0;
      override async getCurrentUser(): Promise<AuthUser | null> {
        this.calls += 1;
        if (this.calls === 1) return null;
        throw own;
      }
    }
    const result = await opened(new Own(CONFIG));
    await act(async () => expect(result.current.signIn!(CREDS)).rejects.toBe(own));
  });

  it('can turn someone away, as before', async () => {
    class Own extends CognitoAuthProvider {
      override async getCurrentUser(): Promise<AuthUser | null> {
        await super.getCurrentUser();
        return null;
      }
    }
    const result = await opened(new Own(CONFIG));
    await act(async () => expect(await result.current.signIn!(CREDS)).toEqual({ kind: 'COMPLETE' }));
    expect(result.current).toMatchObject({ user: null, userReadFailed: false });
  });

  it('that answers without asking the Cognito one gets no reason from an earlier read', async () => {
    let allowed = true;
    class Own extends CognitoAuthProvider {
      override async getCurrentUser(): Promise<AuthUser | null> {
        return allowed ? super.getCurrentUser() : null;
      }
    }
    vi.mocked(amplify.getCurrentUser).mockRejectedValueOnce(named('UserUnAuthenticatedException'));
    const result = await opened(new Own(CONFIG));
    allowed = false;
    await act(async () => expect(await result.current.signIn!(CREDS)).toEqual({ kind: 'COMPLETE' }));
  });

  it('keeps what it adds to the sign-in result', async () => {
    class Own extends CognitoAuthProvider {
      override async signIn(): Promise<SignInResult> {
        return { kind: 'COMPLETE', isNewUser: true } as SignInResult;
      }
    }
    const result = await opened(new Own(CONFIG));
    await act(async () => expect(await result.current.signIn!(CREDS)).toMatchObject({ isNewUser: true }));
  });
});

describe('a first read answered after a sign-in', () => {
  it.each([
    ['another user', (settle: Settle) => settle.resolve({ sub: 'sub-0', email: 'bob@example.com' })],
    ['a session that has ended', (settle: Settle) => settle.reject(named('NotAuthorizedException'))],
    ['a failed read', (settle: Settle) => settle.reject(named('NetworkError'))],
  ])('%s: the user who signed in stays', async (_, answerLate) => {
    const settle = {} as Settle;
    vi.mocked(amplify.fetchUserAttributes).mockImplementationOnce(
      () => new Promise((resolve, reject) => Object.assign(settle, { resolve, reject })),
    );
    const result = open();
    await waitFor(() => expect(settle.resolve).toBeDefined());
    await act(async () => void (await result.current.signIn!(CREDS)));
    await act(async () => answerLate(settle));
    expect(result.current).toMatchObject({ user: ALICE, loading: false, userReadFailed: false });
  });
});

it('a first read answered after a sign-out does not bring the user back', async () => {
  let answer!: (attributes: typeof ALICE) => void;
  vi.mocked(amplify.fetchUserAttributes).mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  const result = open();
  await waitFor(() => expect(answer).toBeDefined());
  await act(async () => void (await result.current.signOut()));
  await act(async () => answer(ALICE));
  expect(result.current).toMatchObject({ user: null, loading: false });
});

it('a reload answered after a new sign-in does not take the new user off the screen', async () => {
  vi.mocked(amplify.fetchUserAttributes).mockRejectedValueOnce(named('NetworkError'));
  const result = await opened();
  let refuse!: (e: unknown) => void;
  vi.mocked(amplify.fetchUserAttributes).mockImplementationOnce(() => new Promise((_, reject) => (refuse = reject)));
  const reload = result.current.reloadUser!();
  await waitFor(() => expect(refuse).toBeDefined());
  await act(async () => void (await result.current.signIn!(CREDS)));
  await act(async () => {
    refuse(named('NotAuthorizedException'));
    await reload;
  });
  expect(result.current.user).toMatchObject(ALICE);
});

interface Settle {
  resolve: (attributes: typeof ALICE) => void;
  reject: (e: unknown) => void;
}

it('a sign-out ends userReadFailed when it starts, and also when it fails', async () => {
  vi.mocked(amplify.fetchUserAttributes).mockRejectedValue(named('NetworkError'));
  vi.mocked(amplify.signOut).mockRejectedValue(named('NetworkError'));
  const result = await opened();
  expect(result.current.userReadFailed).toBe(true);
  await act(async () => expect(result.current.signOut()).rejects.toMatchObject({ code: 'NETWORK_ERROR' }));
  expect(result.current.userReadFailed).toBe(false);
});

it.each(['AuthUserPoolException', 'AuthTokenConfigException'])('%s: an app that is not set up gets its form', async (name) => {
  vi.mocked(amplify.getCurrentUser).mockRejectedValue(named(name));
  const result = await opened();
  expect(result.current).toMatchObject({ user: null, userReadFailed: false });
});

it("a sign-in answered after a newer one has begun loads nothing: the user and the session are the newer one's", async () => {
  let stored: string | null = null;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  vi.mocked(amplify.getCurrentUser).mockImplementation(async () => {
    if (!stored) throw named('UserUnAuthenticatedException');
    return { userId: stored, username: stored };
  });
  vi.mocked(amplify.fetchUserAttributes).mockImplementation(async () => ({ sub: stored!, email: stored! }));
  vi.mocked(amplify.signIn).mockImplementation(async ({ username }) => {
    if (stored) throw named('UserAlreadyAuthenticatedException');
    if (username === 'a@example.com') await held;
    stored = username;
    return { isSignedIn: true, nextStep: { signInStep: 'DONE' } } as never;
  });
  vi.mocked(amplify.signOut).mockImplementation(async () => void (stored = null));
  const result = await opened();
  await act(async () => {
    const a = expect(result.current.signIn!({ ...CREDS, email: 'a@example.com' })).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const b = result.current.signIn!({ ...CREDS, email: 'b@example.com' });
    release();
    await a;
    await b;
  });
  expect(amplify.fetchUserAttributes).toHaveBeenCalledTimes(1);
  expect(result.current.user?.email).toBe('b@example.com');
  expect(stored).toBe('b@example.com');
});

// Only the Cognito provider makes a sign-in wait for the sign-out before it.
describe('a provider of the app, whose answers come in any order', () => {
  const user = (sub: string): AuthUser => ({ sub, email: `${sub}@example.com`, firstName: null, lastName: null });
  type Reason = 'FAILED' | 'SIGNED_OUT' | null;
  type Custom = ReturnType<typeof makeMockAuthProvider> &
    Pick<AuthProviderAdapter, 'lastAccountRead'> & { handleRedirectCallback: () => Promise<void> };

  /** Reads and sign-outs wait to be answered, in the order they were made. */
  async function custom() {
    const reads: Array<(user: AuthUser | null, reason?: Reason) => void> = [];
    const signOuts: Array<() => void> = [];
    let reason: Reason = null;
    const provider: Custom = {
      ...makeMockAuthProvider(),
      signIn: vi.fn().mockResolvedValue({ kind: 'COMPLETE' }),
      signInWithRedirect: vi.fn(),
      handleRedirectCallback: vi.fn().mockResolvedValue(undefined),
      getCurrentUser: vi.fn(
        () =>
          new Promise<AuthUser | null>((resolve) =>
            reads.push((answer, why = null) => {
              reason = why;
              resolve(answer);
            }),
          ),
      ),
      lastAccountRead: () => reason,
      signOut: vi.fn(() => new Promise<void>((resolve) => signOuts.push(resolve))),
    } as Custom;
    const wrapper = ({ children }: { children: ReactNode }) => <AuthProvider provider={provider}>{children}</AuthProvider>;
    const { result } = renderHook(() => useAuth(), { wrapper });
    await act(async () => reads[0]!(user('old')));
    expect(result.current.user?.sub).toBe('old');
    vi.mocked(clearVectrosApiTokenCache).mockClear();
    return { result, reads, signOuts, provider };
  }
  /** Begins a call. Its promise comes in an object, so that awaiting this does not await the call. */
  const started = async <T,>(call: () => Promise<T>): Promise<{ done: Promise<T> }> => {
    let done!: Promise<T>;
    await act(async () => {
      done = call();
      await new Promise((r) => setTimeout(r, 0));
    });
    return { done };
  };

  it('a sign-out answered after a new sign-in leaves the new user alone', async () => {
    const { result, reads, signOuts } = await custom();
    const signOut = await started(() => result.current.signOut());
    const signIn = await started(() => result.current.signIn!(CREDS));
    await act(async () => reads[1]!(user('new')));
    await signIn.done;
    vi.mocked(clearVectrosApiTokenCache).mockClear();
    await act(async () => {
      signOuts[0]!();
      await signOut.done;
    });
    expect(result.current.user?.sub).toBe('new');
    expect(clearVectrosApiTokenCache).not.toHaveBeenCalled();
  });

  it('nor does it when the new user is still being read', async () => {
    const { result, reads, signOuts } = await custom();
    const signOut = await started(() => result.current.signOut());
    const signIn = await started(() => result.current.signIn!(CREDS));
    await act(async () => {
      signOuts[0]!();
      await signOut.done;
    });
    await act(async () => {
      reads[1]!(user('new'));
      expect(await signIn.done).toEqual({ kind: 'COMPLETE' });
    });
    expect(result.current.user?.sub).toBe('new');
  });

  it('an ordinary sign-out clears the user and their tokens', async () => {
    const { result, signOuts } = await custom();
    const signOut = await started(() => result.current.signOut());
    await act(async () => {
      signOuts[0]!();
      await signOut.done;
    });
    expect(result.current.user).toBeNull();
    expect(clearVectrosApiTokenCache).toHaveBeenCalled();
  });

  it('the late read of someone who signed in elsewhere does not replace a newer user', async () => {
    const { result, reads, provider } = await custom();
    provider.getIdToken = vi.fn().mockResolvedValue(`x.${btoa(JSON.stringify({ sub: 'elsewhere' }))}.x`);
    await act(async () => {
      await expect(result.current.getMfaStatus!()).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    });
    const signIn = await started(() => result.current.signIn!(CREDS));
    await act(async () => {
      reads[2]!(user('new'));
      await signIn.done;
    });
    await act(async () => reads[1]!(user('elsewhere')));
    expect(result.current.user?.sub).toBe('new');
  });

  it.each(['signIn', 'handleRedirectCallback'] as const)('%s: its late read does not replace a newer user', async (step) => {
    for (const late of [[user('first')], [null, 'SIGNED_OUT'], [null, 'FAILED']] as Array<[AuthUser | null, Reason?]>) {
      const { result, reads } = await custom();
      const first = await started<unknown>(() => (step === 'signIn' ? result.current.signIn!(CREDS) : result.current.handleRedirectCallback!()));
      const second = await started(() => result.current.signIn!(CREDS));
      await act(async () => {
        reads[2]!(user('new'));
        await second.done;
      });
      await act(async () => {
        reads[1]!(...late);
        await first.done;
      });
      expect(result.current).toMatchObject({ user: { sub: 'new' }, userReadFailed: false });
    }
  });

  it.each(['signIn', 'handleRedirectCallback'] as const)('%s: someone who signed out while they were read stays signed out', async (step) => {
    const { result, reads, signOuts } = await custom();
    const signIn = await started<unknown>(() => (step === 'signIn' ? result.current.signIn!(CREDS) : result.current.handleRedirectCallback!()));
    const signOut = await started(() => result.current.signOut());
    await act(async () => {
      signOuts[0]!();
      await signOut.done;
      reads[1]!(user('new'));
      const answer = await signIn.done;
      if (step === 'signIn') expect(answer).toEqual({ kind: 'COMPLETE', accountRead: 'SIGNED_OUT' });
    });
    expect(result.current.user).toBeNull();
  });
});
