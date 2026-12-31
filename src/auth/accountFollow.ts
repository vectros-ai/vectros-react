// ---------------------------------------------------------------------------
// Three small internal contexts for following an account switch made elsewhere.
// None is exported from the barrel.
//
//   - RefreshUserContext: lets CurrentTenantProvider ask AuthProvider to read
//     the signed-in user again. A sign-in is shared by the browser's tabs, so
//     another PERSON can have signed in. Resolves to that user; to null, with the
//     user on screen kept, when they could not be read or signed out meanwhile.
//     Rejects when someone signed in here meanwhile: that sign-in shows its own user.
//   - ForgetUserContext: takes the user off this tab's screen after a sign-out made in
//     another one. It ends no session: the adapter's signOut is global, and someone
//     may just have signed in elsewhere.
//   - RefusedWriteContext: whether something the user did (a change, or a
//     question to the assistant) was refused because the account changed.
//     CurrentTenantProvider holds it above the pages it remounts, and AppLayout
//     shows it.
// ---------------------------------------------------------------------------

import { createContext } from 'react';

import type { AuthUser } from './types';

export const RefreshUserContext = createContext<() => Promise<AuthUser | null>>(async () => null);

export const ForgetUserContext = createContext<() => void>(() => undefined);

export interface RefusedWrite {
  readonly refused: boolean;
  readonly dismiss: () => void;
  /**
   * Call when an action starts. The returned function records that it was
   * refused, for the person signed in when it started and for no one else.
   * Mutations are followed without it.
   */
  readonly begin: () => () => void;
}

export const RefusedWriteContext = createContext<RefusedWrite>({
  refused: false,
  dismiss: () => undefined,
  begin: () => () => undefined,
});
