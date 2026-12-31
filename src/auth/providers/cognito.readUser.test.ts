// ---------------------------------------------------------------------------
// CognitoAuthProvider: "nobody is signed in" and "the user could not be read"
// are two answers, and a sign-out still running does not end the next sign-in.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

import * as amplify from 'aws-amplify/auth';

import { CognitoAuthProvider } from './cognito';

const named = (name: string): Error => Object.assign(new Error(name), { name });
const CREDS = { email: 'alice@example.com', password: 'pw' };
const DONE = { isSignedIn: true, nextStep: { signInStep: 'DONE' } };

let provider: CognitoAuthProvider;
beforeEach(() => {
  vi.resetAllMocks();
  provider = new CognitoAuthProvider({ developerApiBase: 'https://api.test', productName: 'Test' });
  vi.mocked(amplify.getCurrentUser).mockResolvedValue({ userId: 'sub-1', username: 'sub-1' });
  vi.mocked(amplify.signIn).mockResolvedValue(DONE as never);
});
afterEach(() => vi.useRealTimers());

describe('reading the user', () => {
  it('has no reason to give for a user who was read', async () => {
    vi.mocked(amplify.fetchUserAttributes).mockResolvedValue({ sub: 'sub-1', email: 'alice@example.com' });
    await expect(provider.getCurrentUser()).resolves.toMatchObject({ sub: 'sub-1' });
    expect(provider.lastAccountRead()).toBeNull();
  });

  it.each(['NetworkError', 'TooManyRequestsException', 'InternalErrorException'])('%s is a failed read', async (name) => {
    vi.mocked(amplify.fetchUserAttributes).mockRejectedValue(named(name));
    await expect(provider.getCurrentUser()).resolves.toBeNull();
    expect(provider.lastAccountRead()).toBe('FAILED');
  });

  it('a failed token refresh is a failed read too', async () => {
    vi.mocked(amplify.getCurrentUser).mockRejectedValue(named('NetworkError'));
    await expect(provider.getCurrentUser()).resolves.toBeNull();
    expect(provider.lastAccountRead()).toBe('FAILED');
  });

  it.each([
    'UserUnAuthenticatedException',
    'NotAuthorizedException',
    'TokenRevokedException',
    'TokenRefreshException',
    'UserNotFoundException',
    'PasswordResetRequiredException',
    'UserNotConfirmedException',
    'RefreshTokenReuseException',
  ])('%s means nobody is signed in', async (name) => {
    vi.mocked(amplify.fetchUserAttributes).mockRejectedValue(named(name));
    await expect(provider.getCurrentUser()).resolves.toBeNull();
    expect(provider.lastAccountRead()).toBe('SIGNED_OUT');
  });

  it('a user without an email is a failed read', async () => {
    vi.mocked(amplify.fetchUserAttributes).mockResolvedValue({ sub: 'sub-1' });
    await expect(provider.getCurrentUser()).resolves.toBeNull();
    expect(provider.lastAccountRead()).toBe('FAILED');
  });

  it('checkUserExists still answers when the user could not be read', async () => {
    vi.mocked(amplify.fetchUserAttributes).mockRejectedValue(named('NetworkError'));
    await expect(provider.checkUserExists('alice@example.com')).resolves.toEqual({ exists: false, isMe: false });
  });
});

// The service here revokes by whole second, as Cognito's answers suggest it does: a global sign-out
// also ends the sessions created later in the same second, for good, and none created in a later one.
describe('a sign-in directly after a sign-out', () => {
  const ALICE = { sub: 'sub-1', email: 'alice@example.com' };
  const second = (): number => Math.floor(Date.now() / 1000);
  let stored: number | null; // the second the stored session was created in
  let revokedIn: number;
  let signIns: number[];
  const create = async (): Promise<never> => {
    stored = second();
    return DONE as never;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.100Z'));
    stored = second() - 60;
    revokedIn = 0;
    signIns = [];
    vi.mocked(amplify.signIn).mockImplementation(async () => {
      signIns.push(Date.now());
      if (stored !== null) throw named('UserAlreadyAuthenticatedException');
      return create();
    });
    vi.mocked(amplify.confirmSignIn).mockImplementation(create);
    vi.mocked(amplify.signOut).mockImplementation(async (options) => {
      if (options?.global) revokedIn = second();
      stored = null;
    });
    vi.mocked(amplify.fetchUserAttributes).mockImplementation(async () => {
      if (stored === null) throw named('UserUnAuthenticatedException');
      if (stored <= revokedIn) throw named('NotAuthorizedException');
      return ALICE;
    });
  });

  /** Lets time pass until the call is answered. */
  async function done<T>(call: Promise<T>): Promise<T> {
    call.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    return call;
  }
  const expectSignedIn = async (): Promise<void> => {
    await expect(provider.getCurrentUser()).resolves.toMatchObject(ALICE);
    expect(provider.lastAccountRead()).toBeNull();
  };

  it('is made in a later second, once', async () => {
    await provider.signOut();
    await expect(done(provider.signIn(CREDS))).resolves.toEqual({ kind: 'COMPLETE' });
    await expectSignedIn();
    expect(signIns).toHaveLength(1);
    expect(amplify.signOut).toHaveBeenCalledTimes(1);
  });

  it('waits only for what is left of that second', async () => {
    await provider.signOut();
    await vi.advanceTimersByTimeAsync(700);
    const begun = Date.now();
    await done(provider.signIn(CREDS));
    expect(signIns[0]! - begun).toBe(300);
  });

  it('counts from the answer of the sign-out, not from its start', async () => {
    const asUsual = vi.mocked(amplify.signOut).getMockImplementation()!;
    vi.mocked(amplify.signOut).mockImplementation(async (options) => {
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      return asUsual(options);
    });
    void provider.signOut();
    await done(provider.signIn(CREDS));
    await expectSignedIn();
  });

  it('needs no wait after the sign-out it makes itself: that one ends only the lingering session', async () => {
    await expect(done(provider.signIn(CREDS))).resolves.toEqual({ kind: 'COMPLETE' });
    await expectSignedIn();
    expect(signIns).toHaveLength(2);
    expect(signIns[1]! - signIns[0]!).toBeLessThan(1_000);
    expect(amplify.signOut).toHaveBeenCalledExactlyOnceWith();
  });

  it('is not made when a sign-out begins during the wait', async () => {
    await provider.signOut();
    const signingIn = provider.signIn(CREDS);
    const refused = expect(signingIn).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    await vi.advanceTimersByTimeAsync(500);
    await provider.signOut();
    await vi.advanceTimersByTimeAsync(5_000);
    await refused;
    expect(signIns).toHaveLength(0);
    await done(provider.signIn(CREDS));
    await expectSignedIn();
  });

  it('is made also when the sign-out failed', async () => {
    vi.mocked(amplify.signOut).mockRejectedValue(named('NetworkError'));
    stored = null;
    await expect(provider.signOut()).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await expect(done(provider.signIn(CREDS))).resolves.toEqual({ kind: 'COMPLETE' });
  });

  it('that asks for a verification code says so, and the code signs in', async () => {
    vi.mocked(amplify.signIn).mockResolvedValue({
      isSignedIn: false,
      nextStep: { signInStep: 'CONFIRM_SIGN_IN_WITH_TOTP_CODE' },
    } as never);
    await provider.signOut();
    await expect(done(provider.signIn(CREDS))).resolves.toEqual({ kind: 'MFA_REQUIRED', methods: ['TOTP'] });
    await provider.confirmSignIn({ challengeResponse: '123456' });
    await expectSignedIn();
  });

  it('whose session is lost all the same is not repeated: the session has ended', async () => {
    await provider.signOut();
    revokedIn = second() + 3_600;
    await expect(done(provider.signIn(CREDS))).resolves.toEqual({ kind: 'COMPLETE' });
    await expect(provider.getCurrentUser()).resolves.toBeNull();
    expect(provider.lastAccountRead()).toBe('SIGNED_OUT');
    expect(signIns).toHaveLength(1);
    expect(amplify.fetchUserAttributes).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['NotAuthorizedException', 'INVALID_CREDENTIALS'],
    ['TooManyRequestsException', 'LIMIT_EXCEEDED'],
    ['NetworkError', 'NETWORK_ERROR'],
  ])('refused with %s is not repeated', async (name, code) => {
    await provider.signOut();
    vi.mocked(amplify.signIn).mockRejectedValue(named(name));
    await expect(done(provider.signIn(CREDS))).rejects.toMatchObject({ code });
    expect(amplify.signIn).toHaveBeenCalledTimes(1);
  });

  it('without a sign-out before it does not wait, and makes no other request', async () => {
    stored = null;
    await expect(provider.signIn(CREDS)).resolves.toEqual({ kind: 'COMPLETE' });
    await expectSignedIn();
    expect(signIns).toHaveLength(1);
    expect(amplify.getCurrentUser).toHaveBeenCalledTimes(1);
    expect(amplify.fetchUserAttributes).toHaveBeenCalledTimes(1);
    expect(amplify.fetchAuthSession).not.toHaveBeenCalled();
    expect(amplify.signOut).not.toHaveBeenCalled();
  });
});

describe('a sign-in while a sign-out is running', () => {
  it('waits for every sign-out that is still running', async () => {
    const answers: Array<() => void> = [];
    vi.mocked(amplify.signOut).mockImplementation(() => new Promise<void>((resolve) => answers.push(resolve)));
    void provider.signOut();
    void provider.signOut();
    const signingIn = provider.signIn(CREDS);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!();
    await new Promise((r) => setTimeout(r, 20));
    expect(amplify.signIn).not.toHaveBeenCalled();
    answers[0]!();
    await expect(signingIn).resolves.toEqual({ kind: 'COMPLETE' });
  });

  it('is made after a sign-out that failed, and does not wait without one', async () => {
    vi.mocked(amplify.signOut).mockRejectedValue(named('NetworkError'));
    const signingOut = provider.signOut();
    const signingIn = provider.signIn(CREDS);
    await expect(signingOut).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await expect(signingIn).resolves.toEqual({ kind: 'COMPLETE' });
    await expect(provider.signIn(CREDS)).resolves.toEqual({ kind: 'COMPLETE' });
  });

  it('is not made when the sign-out is not answered in time; the next try waits again', async () => {
    vi.useFakeTimers();
    let answer!: () => void;
    vi.mocked(amplify.signOut).mockImplementation(() => new Promise<void>((resolve) => (answer = resolve)));
    void provider.signOut();
    const refused = expect(provider.signIn(CREDS)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await vi.advanceTimersByTimeAsync(10_000);
    await refused;
    const next = provider.signIn(CREDS);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(amplify.signIn).not.toHaveBeenCalled();
    answer();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(next).resolves.toEqual({ kind: 'COMPLETE' });
    expect(amplify.signIn).toHaveBeenCalledTimes(1);
  });

  it('the clearing of a lingering session does not wait for itself', async () => {
    vi.mocked(amplify.signIn).mockRejectedValueOnce(named('UserAlreadyAuthenticatedException'));
    vi.mocked(amplify.signOut).mockResolvedValue(undefined);
    await expect(provider.signIn(CREDS)).resolves.toEqual({ kind: 'COMPLETE' });
    expect(amplify.signOut).toHaveBeenCalledTimes(1);
  });
});

// The library stores a session BEFORE its signIn answers. Of two sign-ins at once, the page could
// therefore show one person while the requests go out as the other.
describe('two sign-ins do not overlap', () => {
  const A = { email: 'a@example.com', password: 'pw' };
  const B = { email: 'b@example.com', password: 'pw' };
  const CODE = { isSignedIn: false, nextStep: { signInStep: 'CONFIRM_SIGN_IN_WITH_TOTP_CODE' } };
  let stored: string | null;
  let calls: string[];
  let held: Record<string, Promise<void> | undefined>;

  const accept = async (username: string): Promise<never> => {
    await held[username];
    stored = username;
    await Promise.resolve();
    return DONE as never;
  };
  const hold = (username: string): (() => Promise<void>) => {
    let release!: () => void;
    held[username] = new Promise((resolve) => (release = resolve));
    return async () => {
      release();
      await vi.advanceTimersByTimeAsync(0);
    };
  };
  /** How the call ended, once it has. */
  const watch = (call: Promise<unknown>): { outcome?: unknown } => {
    const seen: { outcome?: unknown } = {};
    call.then(
      (result) => (seen.outcome = result),
      (e: { code?: string }) => (seen.outcome = e.code),
    );
    return seen;
  };
  const expectOnlyB = async (): Promise<void> => {
    expect(stored).toBe(B.email);
    await expect(provider.getCurrentUser()).resolves.toMatchObject({ email: B.email });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    stored = null;
    calls = [];
    held = {};
    vi.mocked(amplify.signIn).mockImplementation(async ({ username }) => {
      calls.push(`sign-in ${username}`);
      if (stored) throw named('UserAlreadyAuthenticatedException');
      return accept(username);
    });
    vi.mocked(amplify.signOut).mockImplementation(async (options) => {
      calls.push(`${options?.global ? 'global ' : ''}sign-out of ${stored}`);
      stored = null;
    });
    vi.mocked(amplify.fetchUserAttributes).mockImplementation(async () => {
      if (!stored) throw named('UserUnAuthenticatedException');
      return { sub: stored, email: stored };
    });
  });

  /** A's first sign-in is on its way. */
  async function first() {
    const release = hold(A.email);
    const a = watch(provider.signIn(A));
    await vi.advanceTimersByTimeAsync(100);
    return { a, release };
  }
  /** A's second one, after the sign-out for a session left behind. */
  async function second() {
    stored = 'old@example.com';
    const release = hold(A.email);
    const a = watch(provider.signIn(A));
    await vi.advanceTimersByTimeAsync(1_100);
    expect(calls).toEqual([`sign-in ${A.email}`, 'sign-out of old@example.com', `sign-in ${A.email}`]);
    return { a, release };
  }

  describe.each([
    ['first', first],
    ['second', second],
  ])('during the %s sign-in of A', (_, begin) => {
    it('a sign-out: nobody is signed in, and nothing stays stored', async () => {
      const { a, release } = await begin();
      await provider.signOut();
      await release();
      expect(a.outcome).toBe('ACCOUNT_CHANGED');
      expect(stored).toBeNull();
      expect(calls.at(-1)).toBe(`sign-out of ${A.email}`);
    });

    it("B signs in, and A is answered late: the stored session is B's", async () => {
      const { a, release } = await begin();
      calls = [];
      const b = watch(provider.signIn(B));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toEqual([]);
      await release();
      expect(a.outcome).toBe('ACCOUNT_CHANGED');
      expect(b.outcome).toEqual({ kind: 'COMPLETE' });
      // Only A's own session is ended, and before B's sign-in is sent.
      expect(calls).toEqual([`sign-out of ${A.email}`, `sign-in ${B.email}`]);
      await expectOnlyB();
    });

    it('A never answers: B is refused after the limit, and the next try works once A is answered', async () => {
      const { release } = await begin();
      calls = [];
      const b = watch(provider.signIn(B));
      await vi.advanceTimersByTimeAsync(9_900);
      expect(b.outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(100);
      expect(b.outcome).toBe('NETWORK_ERROR');
      expect(calls).toEqual([]);
      await release();
      expect(stored).toBeNull();
      await provider.signIn(B);
      await expectOnlyB();
    });
  });

  it('a sign-out during it, and then B signs in: B still waits for A', async () => {
    const { release } = await first();
    await provider.signOut();
    calls = [];
    const b = watch(provider.signIn(B));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(calls).toEqual([]);
    await release();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(b.outcome).toEqual({ kind: 'COMPLETE' });
    await expectOnlyB();
  });

  it('B waits for A, and a sign-out begun meanwhile is not answered: B is refused once A is answered', async () => {
    const { release } = await first();
    const b = watch(provider.signIn(B));
    await vi.advanceTimersByTimeAsync(0);
    calls = [];
    vi.mocked(amplify.signOut).mockImplementationOnce(() => new Promise(() => undefined));
    watch(provider.signOut());
    await vi.advanceTimersByTimeAsync(100);
    expect(b.outcome).toBeUndefined();
    await release();
    expect(b.outcome).toBe('ACCOUNT_CHANGED');
    expect(calls).toEqual([`sign-out of ${A.email}`]);
  });

  it('A is refused after B has begun: B signs in', async () => {
    let refuse!: () => void;
    vi.mocked(amplify.signIn).mockImplementationOnce(
      () => new Promise((_, reject) => (refuse = () => reject(named('UserAlreadyAuthenticatedException')))),
    );
    const a = watch(provider.signIn(A));
    await vi.advanceTimersByTimeAsync(0);
    const b = watch(provider.signIn(B));
    refuse();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(a.outcome).toBe('ACCOUNT_CHANGED');
    expect(b.outcome).toEqual({ kind: 'COMPLETE' });
    expect(calls).toEqual([`sign-in ${B.email}`]);
  });

  it("B begins while A's left-behind session is cleared: A is not signed in after that", async () => {
    stored = 'old@example.com';
    vi.mocked(amplify.signOut).mockImplementationOnce(async () => {
      calls.push(`sign-out of ${stored}`);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      stored = null;
    });
    const a = watch(provider.signIn(A));
    await vi.advanceTimersByTimeAsync(500);
    const b = watch(provider.signIn(B));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(a.outcome).toBe('ACCOUNT_CHANGED');
    expect(b.outcome).toEqual({ kind: 'COMPLETE' });
    expect(calls).toEqual([`sign-in ${A.email}`, 'sign-out of old@example.com', `sign-in ${B.email}`]);
  });

  it("A's verification code is answered after B has begun: the stored session is B's", async () => {
    vi.mocked(amplify.signIn).mockResolvedValueOnce(CODE as never);
    vi.mocked(amplify.confirmSignIn).mockImplementation(() => accept(A.email));
    await provider.signIn(A);
    const release = hold(A.email);
    const a = watch(provider.confirmSignIn({ challengeResponse: '123456' }));
    await vi.advanceTimersByTimeAsync(100);
    const b = watch(provider.signIn(B));
    await vi.advanceTimersByTimeAsync(100);
    await release();
    expect(a.outcome).toBe('ACCOUNT_CHANGED');
    expect(b.outcome).toEqual({ kind: 'COMPLETE' });
    await expectOnlyB();
  });

  it('a normal sign-in makes one request and does not wait', async () => {
    await expect(provider.signIn(B)).resolves.toEqual({ kind: 'COMPLETE' });
    await expectOnlyB();
    expect(calls).toEqual([`sign-in ${B.email}`]);
  });
});
