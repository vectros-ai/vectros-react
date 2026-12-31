// ---------------------------------------------------------------------------
// AccountNotLoaded — shown on a sign-in page when the user could not be read:
// after an accepted sign-in (`accountRead` of the COMPLETE sign-in result), or as
// the app was opened. `userReadFailed` of `useAuth` is true in both cases while the
// read has failed, so a page that is opened later can show it too.
//
// "Try again" repeats only the read: the session exists, and a verification code
// cannot be used twice. It is not offered once the session is gone. The way back
// signs out first, so that the next sign-in does not meet the old session. That is
// the provider's own sign-out, and with Cognito it ends the person's sessions on all
// their devices, as every sign-out does.
// ---------------------------------------------------------------------------

import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Stack } from '@mui/material';
import { FormattedMessage, useIntl } from 'react-intl';

import { useAuth } from '../auth';
import { AuthCard } from './AuthCard';
import { SubmitButton } from './SubmitButton';

export interface AccountNotLoadedProps {
  /** Brand mark shown above the card, as in `AuthCard`. */
  readonly brandName: string;
  /**
   * `accountRead` of the sign-in result; `FAILED` for `userReadFailed`. Copy that flag to a
   * state of your own and render from there: it ends as soon as the way back starts, and
   * `onBack` is not called on a component that is gone.
   */
  readonly accountRead: 'FAILED' | 'SIGNED_OUT';
  /** Called once the user is loaded: go where the sign-in was headed. */
  readonly onLoaded: () => void;
  /** Called when the user goes back: show the sign-in form. */
  readonly onBack: () => void;
}

/** How long the way back waits for the sign-out to be answered. */
const SIGN_OUT_WAIT_MS = 3_000;

export function AccountNotLoaded({
  brandName,
  accountRead,
  onLoaded,
  onBack,
}: AccountNotLoadedProps): React.JSX.Element {
  const { reloadUser, signOut } = useAuth();
  const intl = useIntl();
  const [signedOut, setSignedOut] = useState(accountRead === 'SIGNED_OUT');
  const [failedTries, setFailedTries] = useState(0);
  const [busy, setBusy] = useState<'retry' | 'back' | null>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);

  // The user can leave the page while an answer is awaited; they are not moved then.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  // A button loses the focus while it is disabled: give it back after a try that
  // failed, on what can be done next.
  useEffect(() => {
    if (failedTries > 0) (retryRef.current ?? backRef.current)?.focus();
  }, [failedTries]);

  const back = async (): Promise<void> => {
    setBusy('back');
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      signOut().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SIGN_OUT_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (mounted.current) onBack();
  };

  const retry = async (): Promise<void> => {
    setBusy('retry');
    const failed = { user: null, accountRead: 'FAILED' } as const;
    const read = reloadUser ? await reloadUser().catch(() => failed) : failed;
    if (!mounted.current) return;
    if (read.user) {
      onLoaded();
      return;
    }
    if (!read.accountRead) {
      // Neither a failed read nor an ended session: the app turned the user away. They are
      // not signed out, which would end their sessions everywhere.
      onBack();
      return;
    }
    setSignedOut(read.accountRead === 'SIGNED_OUT');
    setBusy(null);
    setFailedTries((n) => n + 1);
  };

  return (
    <AuthCard brandName={brandName} title={intl.formatMessage({ id: 'auth.accountNotLoaded.title' })}>
      <Stack spacing={2}>
        {/* Taken away during a try, so that a screen reader reads it again when the try fails. */}
        {busy !== 'retry' && (
          <Alert severity="error" role="alert">
            <FormattedMessage
              id={signedOut ? 'auth.accountNotLoaded.signedOut' : 'auth.accountNotLoaded.failed'}
            />
          </Alert>
        )}
        {!signedOut && (
          <SubmitButton
            ref={retryRef}
            variant="contained"
            size="large"
            fullWidth
            pending={busy === 'retry'}
            disabled={busy !== null}
            onClick={() => void retry()}
          >
            <FormattedMessage id="auth.accountNotLoaded.tryAgain" />
          </SubmitButton>
        )}
        <Button ref={backRef} fullWidth disabled={busy !== null} onClick={() => void back()}>
          <FormattedMessage id="auth.accountNotLoaded.backToSignIn" />
        </Button>
      </Stack>
    </AuthCard>
  );
}
