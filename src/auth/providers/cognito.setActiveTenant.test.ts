// ---------------------------------------------------------------------------
// CognitoAuthProvider.setActiveTenant — error mapping.
//
// A 409 means the caller's membership in the requested tenant is not active.
// It must normalize to `AuthError('MEMBERSHIP_INACTIVE')`, so an app can say
// so, instead of the generic `UNKNOWN` every other refusal maps to. The server's
// response body must not reach the 409's message.
// ---------------------------------------------------------------------------

import { createIntl } from 'react-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the aws-amplify/auth surface the provider imports. Only
// fetchAuthSession matters here; the rest are inert stubs so the module loads.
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

import { fetchAuthSession } from 'aws-amplify/auth';

import { baseMessagesEn } from '../../core';
import { authErrorToMessage } from '../errorMessages';
import { AuthError } from '../errors';
import { CognitoAuthProvider } from './cognito';

const mockSession = vi.mocked(fetchAuthSession);

function respond(status: number, body: string): void {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status })));
}

function switchTenant(): Promise<void> {
  return new CognitoAuthProvider({
    developerApiBase: 'https://api.test',
    productName: 'Test',
  }).setActiveTenant('t2');
}

describe('CognitoAuthProvider.setActiveTenant — error mapping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.mockResolvedValue({ tokens: { idToken: { toString: () => 'id.jwt.token' } } } as never);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('maps 409 to MEMBERSHIP_INACTIVE, without the response body, and does not refresh', async () => {
    respond(409, '{"message":"raw server text"}');
    const err = await switchTenant().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect((err as AuthError).code).toBe('MEMBERSHIP_INACTIVE');
    expect((err as AuthError).message).not.toMatch(/409|raw server text/);
    expect(mockSession).not.toHaveBeenCalledWith({ forceRefresh: true });
  });

  it.each([403, 404, 500])('keeps %i as UNKNOWN', async (status) => {
    respond(status, '{}');
    await expect(switchTenant()).rejects.toMatchObject({ code: 'UNKNOWN' });
  });

  it('has a message in the base catalog', () => {
    const intl = createIntl({ locale: 'en', messages: { ...baseMessagesEn } });
    expect(authErrorToMessage(intl, new AuthError('MEMBERSHIP_INACTIVE', 'x'))).toMatch(/not active/);
  });
});
