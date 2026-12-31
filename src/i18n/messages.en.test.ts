import { describe, expect, it } from 'vitest';

import messages from './messages.en.json';

describe('the English messages', () => {
  it('hold no placeholder for a text that is still to be approved', () => {
    expect(Object.entries(messages).filter(([, text]) => /not approved/i.test(text))).toEqual([]);
  });

  it('say that the account could not be loaded, and what to do', () => {
    expect(messages['auth.accountNotLoaded.failed']).toBe(
      'You are signed in, but we could not load your account. Try again. If this keeps happening, contact support.',
    );
  });
});
