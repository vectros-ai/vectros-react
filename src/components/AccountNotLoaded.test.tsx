// ---------------------------------------------------------------------------
// The outcome of an accepted sign-in whose user could not be read: what useAuth
// reports, and the AccountNotLoaded screen.
// ---------------------------------------------------------------------------

import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { AuthError, AuthProvider, useAuth } from '../auth';
import type { AuthProviderAdapter, AuthUser, SignInResult } from '../auth';
import { makeMockAuthProvider } from '../test/mockAuthProvider';
import { TestIntlProvider } from '../test/intl';
import { AccountNotLoaded } from './AccountNotLoaded';

const alice: AuthUser = { sub: 'sub-1', email: 'alice@example.com', firstName: null, lastName: null };
const failure = new AuthError('NETWORK_ERROR', 'offline');
const CREDS = { email: 'alice@example.com', password: 'pw' };

type Provider = ReturnType<typeof makeMockAuthProvider> & Pick<AuthProviderAdapter, 'lastAccountRead'>;
type Answer = AuthUser | 'FAILED' | 'SIGNED_OUT' | null;

function mock(overrides: Partial<Provider> = {}): Provider {
  return {
    ...makeMockAuthProvider(),
    signIn: vi.fn().mockResolvedValue({ kind: 'COMPLETE' } satisfies SignInResult),
    confirmSignIn: vi.fn().mockResolvedValue({ kind: 'COMPLETE' } satisfies SignInResult),
    ...overrides,
  };
}

/** A provider whose reads end as `account.answer` says; null is someone the app turned away. */
function reading(account: { answer: Answer }, overrides: Partial<Provider> = {}): Provider {
  return mock({
    getCurrentUser: vi.fn(async () => (typeof account.answer === 'string' ? null : account.answer)),
    lastAccountRead: vi.fn(() => (typeof account.answer === 'string' ? account.answer : null)),
    ...overrides,
  });
}

async function auth(provider: Provider) {
  const wrapper = ({ children }: { children: ReactNode }) => <AuthProvider provider={provider}>{children}</AuthProvider>;
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.loading).toBe(false));
  return result;
}

describe('the sign-in result', () => {
  it.each(['signIn', 'confirmSignIn'] as const)('%s tells a failed read, a gone session and success apart', async (step) => {
    const account: { answer: Answer } = { answer: 'SIGNED_OUT' };
    const result = await auth(reading(account));
    const go = () =>
      step === 'signIn'
        ? result.current.signIn!(CREDS)
        : result.current.confirmSignIn!({ challengeResponse: '123456' });

    account.answer = 'FAILED';
    await act(async () => expect(await go()).toEqual({ kind: 'COMPLETE', accountRead: 'FAILED' }));
    expect(result.current.isAuthenticated).toBe(false);
    account.answer = 'SIGNED_OUT';
    await act(async () => expect(await go()).toEqual({ kind: 'COMPLETE', accountRead: 'SIGNED_OUT' }));
    expect(result.current.isAuthenticated).toBe(false);
    account.answer = alice;
    await act(async () => expect(await go()).toEqual({ kind: 'COMPLETE' }));
    expect(result.current.user).toEqual(alice);
  });

  it('is as before for a provider without lastAccountRead', async () => {
    const provider = mock();
    const result = await auth(provider);
    expect(result.current.userReadFailed).toBe(false);
    await act(async () => expect(await result.current.signIn!(CREDS)).toEqual({ kind: 'COMPLETE' }));
    expect(result.current.isAuthenticated).toBe(false);
    vi.mocked(provider.getCurrentUser).mockResolvedValue(alice);
    await act(async () => expect(await result.current.reloadUser!()).toEqual({ user: alice }));
    expect(result.current.user).toEqual(alice);
  });
});

describe('reloadUser', () => {
  it('keeps the user on screen when the read fails, and takes them off when the session has ended', async () => {
    const account: { answer: Answer } = { answer: alice };
    const result = await auth(reading(account));
    account.answer = 'FAILED';
    await act(async () => expect(await result.current.reloadUser!()).toEqual({ user: null, accountRead: 'FAILED' }));
    expect(result.current.user).toEqual(alice);
    account.answer = 'SIGNED_OUT';
    await act(async () => expect(await result.current.reloadUser!()).toEqual({ user: null, accountRead: 'SIGNED_OUT' }));
    expect(result.current.user).toBeNull();
  });

  it('does not show a user who signed out while they were read', async () => {
    let answer!: (user: AuthUser) => void;
    const provider = mock();
    const result = await auth(provider);
    vi.mocked(provider.getCurrentUser).mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await act(async () => {
      const read = result.current.reloadUser!();
      await result.current.signOut();
      answer(alice);
      expect(await read).toEqual({ user: null, accountRead: 'SIGNED_OUT' });
    });
    expect(result.current.user).toBeNull();
  });
});

describe('userReadFailed', () => {
  it('is set by a failed first read, and ends with a reload that works', async () => {
    const account: { answer: Answer } = { answer: 'FAILED' };
    const result = await auth(reading(account));
    expect(result.current).toMatchObject({ user: null, isAuthenticated: false, userReadFailed: true });
    await act(async () => void (await result.current.reloadUser!()));
    expect(result.current.userReadFailed).toBe(true);
    account.answer = alice;
    await act(async () => void (await result.current.reloadUser!()));
    expect(result.current).toMatchObject({ user: alice, userReadFailed: false });
  });

  it.each(['signIn', 'confirmSignIn'] as const)('is set by a failed read after %s, and not by a session that has ended', async (step) => {
    const account: { answer: Answer } = { answer: 'SIGNED_OUT' };
    const result = await auth(reading(account));
    const go = () =>
      step === 'signIn' ? result.current.signIn!(CREDS) : result.current.confirmSignIn!({ challengeResponse: '123456' });
    await act(async () => void (await go()));
    expect(result.current.userReadFailed).toBe(false);
    account.answer = 'FAILED';
    await act(async () => void (await go()));
    expect(result.current.userReadFailed).toBe(true);
    account.answer = alice;
    await act(async () => void (await go()));
    expect(result.current.userReadFailed).toBe(false);
  });

  it('is not set when nobody is signed in', async () => {
    const result = await auth(reading({ answer: 'SIGNED_OUT' }));
    expect(result.current.userReadFailed).toBe(false);
  });

  it('ends when a sign-in begins, also one that is refused', async () => {
    const signIn = vi.fn().mockRejectedValue(new AuthError('INVALID_CREDENTIALS', 'no'));
    const result = await auth(reading({ answer: 'FAILED' }, { signIn }));
    await act(async () => expect(result.current.signIn!(CREDS)).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' }));
    expect(result.current.userReadFailed).toBe(false);
  });

  it('is not set while a sign-in is under way', async () => {
    let answer!: (user: null) => void;
    let refuse!: (e: unknown) => void;
    const provider = reading(
      { answer: 'FAILED' },
      {
        getCurrentUser: vi.fn(() => new Promise<null>((resolve) => (answer = resolve))),
        signIn: vi.fn(() => new Promise<SignInResult>((_, reject) => (refuse = reject))),
      },
    );
    const wrapper = ({ children }: { children: ReactNode }) => <AuthProvider provider={provider}>{children}</AuthProvider>;
    const { result } = renderHook(() => useAuth(), { wrapper });
    await act(async () => {
      const signingIn = result.current.signIn!(CREDS);
      answer(null);
      await Promise.resolve();
      refuse(failure);
      await expect(signingIn).rejects.toBe(failure);
    });
    expect(result.current).toMatchObject({ loading: false, userReadFailed: false });
  });

  it('is set by a failed read after a redirect sign-in', async () => {
    const account: { answer: Answer } = { answer: 'SIGNED_OUT' };
    const result = await auth({
      ...reading(account),
      signInWithRedirect: vi.fn(),
      handleRedirectCallback: vi.fn().mockResolvedValue(undefined),
    } as Provider);
    account.answer = 'FAILED';
    await act(async () => void (await result.current.handleRedirectCallback!()));
    expect(result.current).toMatchObject({ user: null, userReadFailed: true });
  });
});

describe('<AccountNotLoaded>', () => {
  function show(provider: Provider, accountRead: 'FAILED' | 'SIGNED_OUT' = 'FAILED') {
    const onLoaded = vi.fn();
    const onBack = vi.fn();
    const { unmount } = render(
      <TestIntlProvider>
        <AuthProvider provider={provider}>
          <AccountNotLoaded brandName="Acme" accountRead={accountRead} onLoaded={onLoaded} onBack={onBack} />
        </AuthProvider>
      </TestIntlProvider>,
    );
    return { onLoaded, onBack, unmount };
  }
  const tryAgain = () => screen.getByRole('button', { name: 'Try again' });
  const wayBack = () => screen.getByRole('button', { name: 'Back to sign in' });

  it('announces a failed try again and gives the focus back', async () => {
    const user = userEvent.setup();
    const provider = reading({ answer: 'FAILED' });
    const { onLoaded } = show(provider);
    let answer!: (user: null) => void;
    vi.mocked(provider.getCurrentUser).mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const first = screen.getByRole('alert');
    await user.click(tryAgain());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(wayBack()).toBeDisabled();
    await act(async () => answer(null));

    expect(screen.getByRole('alert')).not.toBe(first);
    expect(tryAgain()).toHaveFocus();
    expect(onLoaded).not.toHaveBeenCalled();
  });

  it('takes an error of the provider for a failed try', async () => {
    const user = userEvent.setup();
    const provider = reading({ answer: 'FAILED' });
    show(provider);
    vi.mocked(provider.getCurrentUser).mockRejectedValue(failure);
    await user.click(tryAgain());
    await waitFor(() => expect(tryAgain()).toHaveFocus());
  });

  it('moves the focus to the way back once the session is gone', async () => {
    const user = userEvent.setup();
    const { onBack } = show(reading({ answer: 'SIGNED_OUT' }));
    await user.click(tryAgain());
    await waitFor(() => expect(wayBack()).toHaveFocus());
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Your sign-in has expired. Go back and sign in again.');
    expect(onBack).not.toHaveBeenCalled();
  });

  it('goes back for someone the app turns away, without a sign-out or a wrong reason', async () => {
    const user = userEvent.setup();
    const provider = reading({ answer: null });
    const { onBack } = show(provider);
    await user.click(tryAgain());
    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
    // They asked for another read, not for a sign-out, which ends their sessions everywhere.
    expect(provider.signOut).not.toHaveBeenCalled();
    expect(screen.queryByText(/has expired/)).not.toBeInTheDocument();
  });

  it('goes back after a sign-out, also one that fails', async () => {
    const user = userEvent.setup();
    const provider = mock({ signOut: vi.fn().mockRejectedValue(failure) });
    const { onBack } = show(provider, 'SIGNED_OUT');
    await user.click(wayBack());
    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
    expect(provider.signOut).toHaveBeenCalledTimes(1);
  });

  it.each(['Try again', 'Back to sign in'])('%s does not move someone who has left the page', async (name) => {
    const user = userEvent.setup();
    const answers: Array<() => void> = [];
    const provider = mock();
    const { onLoaded, onBack, unmount } = show(provider);
    vi.mocked(provider.getCurrentUser).mockImplementation(() => new Promise((r) => answers.push(() => r(alice))));
    vi.mocked(provider.signOut).mockImplementation(() => new Promise((r) => answers.push(() => r())));
    await user.click(screen.getByRole('button', { name }));
    unmount();
    await act(async () => answers.forEach((answer) => answer()));
    expect(answers).toHaveLength(1);
    expect(onLoaded).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
  });
});
