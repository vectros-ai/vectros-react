// Sign-out on the real sign-in library; only the network is a stand-in. The library sends the stored
// access token as it is and does not tell when the service refused it, so a mock of it would hide both.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Amplify } from 'aws-amplify';

import { CognitoAuthProvider } from './cognito';

const CLIENT = 'testclientid';
const PREFIX = `CognitoIdentityServiceProvider.${CLIENT}`;
const HOUR = 3600;

const b64 = (o: object): string => btoa(JSON.stringify(o)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
const jwt = (name: string, seconds: number): string => {
  const now = Math.floor(Date.now() / 1000);
  return `${b64({ alg: 'RS256' })}.${b64({ sub: 'sub-1', 'cognito:username': 'sub-1', name, origin_jti: 'o', iat: now, exp: now + seconds })}.sig`;
};
const nameIn = (token: string): string => (JSON.parse(atob(token.split('.')[1]!)) as { name: string }).name;

/** A stored session, as the library writes it. */
function storeSession(accessTokenEndsIn: number): void {
  localStorage.setItem(`${PREFIX}.LastAuthUser`, 'sub-1');
  localStorage.setItem(`${PREFIX}.sub-1.accessToken`, jwt('stored', accessTokenEndsIn));
  localStorage.setItem(`${PREFIX}.sub-1.idToken`, jwt('stored', accessTokenEndsIn));
  localStorage.setItem(`${PREFIX}.sub-1.refreshToken`, 'refresh-1');
  localStorage.setItem(`${PREFIX}.sub-1.clockDrift`, '0');
}
const storedTokens = (): string[] => Object.keys(localStorage).filter((k) => k.endsWith('Token'));

const answer = (status: number, body: object): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/x-amz-json-1.1' } });
const signedIn = (name: string): Response =>
  answer(200, { AuthenticationResult: { AccessToken: jwt(name, HOUR), IdToken: jwt(name, HOUR), RefreshToken: `refresh-${name}`, ExpiresIn: HOUR, TokenType: 'Bearer' } });
const refused = (): Response => answer(400, { __type: 'NotAuthorizedException', message: 'Refresh Token has been revoked' });

let provider: CognitoAuthProvider;
let calls: Array<{ op: string; body: Record<string, string> }>;
let renew: () => Response | Promise<Response>;
/** Whether the user's sign-ins elsewhere have been ended: only a token still good does it. */
let othersEnded: boolean;
const ops = (): string[] => calls.map(({ op }) => op);

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  Amplify.configure({ Auth: { Cognito: { userPoolId: 'us-east-1_TESTPOOL', userPoolClientId: CLIENT } } });
  provider = new CognitoAuthProvider({ developerApiBase: 'https://api.example.com', productName: 'Test' });
  calls = [];
  othersEnded = false;
  renew = () => signedIn('renewed');
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
    const op = (new Headers(init.headers).get('x-amz-target') ?? '').split('.').pop()!;
    const body = JSON.parse(init.body as string) as Record<string, string>;
    calls.push({ op, body });
    if (op === 'GetTokensFromRefreshToken') return renew();
    if (op === 'InitiateAuth') return signedIn('new');
    if (op === 'GlobalSignOut') {
      const { exp } = JSON.parse(atob(body['AccessToken']!.split('.')[1]!)) as { exp: number };
      if (exp * 1000 <= Date.now()) return answer(400, { __type: 'NotAuthorizedException', message: 'Access Token has expired' });
      othersEnded = true;
    }
    return answer(200, {});
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function signOut(): Promise<void> {
  const done = provider.signOut();
  await vi.advanceTimersByTimeAsync(60_000);
  await done;
}

describe('signOut ends every sign-in of the user', () => {
  it('recently used: with the stored token, and no renewal', async () => {
    storeSession(HOUR);
    await signOut();
    expect(ops()).toEqual(['GlobalSignOut']);
    expect(othersEnded).toBe(true);
    expect(storedTokens()).toEqual([]);
  });

  it('idle until the access token ran out: with a renewed one', async () => {
    storeSession(-HOUR);
    await signOut();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.op).toBe('GlobalSignOut');
    expect(nameIn(calls[1]!.body['AccessToken']!)).toBe('renewed');
    expect(othersEnded).toBe(true);
    expect(storedTokens()).toEqual([]);
  });

  it('a sign-in begun meanwhile waits for the renewal too', async () => {
    storeSession(-HOUR);
    let release!: (r: Response) => void;
    renew = () => new Promise((resolve) => (release = resolve));
    const signingOut = provider.signOut();
    const signingIn = provider.signIn({ email: 'b@example.com', password: 'pw' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toHaveLength(1);
    release(refused());
    await vi.advanceTimersByTimeAsync(500);
    await signingOut;
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(signingIn).resolves.toEqual({ kind: 'COMPLETE' });
    expect(ops()).toEqual(['GetTokensFromRefreshToken', 'InitiateAuth']);
  });
});

describe('signOut signs the user out here, also when it cannot end the others', () => {
  it('the refresh token is no longer valid', async () => {
    storeSession(-HOUR);
    renew = refused;
    await signOut();
    expect(othersEnded).toBe(false);
    expect(storedTokens()).toEqual([]);
  });

  it.each([
    ['the service fails', () => answer(500, {})],
    ['the request is dropped', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('the renewal fails for a passing reason (%s): this session is ended at the service too', async (_, failed) => {
    storeSession(-HOUR);
    renew = failed;
    await signOut();
    // The library has stopped trying: nothing more is sent, and nothing is stored again.
    const sent = calls.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(calls).toHaveLength(sent);
    expect(calls.at(-1)).toMatchObject({ op: 'RevokeToken', body: { Token: 'refresh-1' } });
    expect(ops()).not.toContain('GlobalSignOut');
    expect(othersEnded).toBe(false);
    expect(storedTokens()).toEqual([]);
  });

  it.each([['the session has run out', -HOUR], ['the session is still good', HOUR]])('no network, and %s', async (_, endsIn) => {
    storeSession(endsIn);
    vi.mocked(fetch).mockRejectedValue(new TypeError('Failed to fetch'));
    await signOut();
    expect(othersEnded).toBe(false);
    expect(storedTokens()).toEqual([]);
  });

  it('nobody is signed in: nothing is sent', async () => {
    await signOut();
    expect(calls).toEqual([]);
  });
});

describe('a sign-in that finds an old session here', () => {
  it.each([['still good', HOUR], ['run out', -HOUR]])('ends only that one (%s), not the sign-ins elsewhere', async (_, endsIn) => {
    storeSession(endsIn);
    const signingIn = provider.signIn({ email: 'a@example.com', password: 'pw' });
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(signingIn).resolves.toEqual({ kind: 'COMPLETE' });
    expect(ops().filter((op) => op !== 'GetTokensFromRefreshToken')).toEqual(['RevokeToken', 'InitiateAuth']);
    expect(othersEnded).toBe(false);
    expect(localStorage.getItem(`${PREFIX}.sub-1.refreshToken`)).toBeNull();
  });
});
