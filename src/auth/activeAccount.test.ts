import { describe, expect, it } from 'vitest';

import { accountChangedError, actsElsewhere, isAccountChanged, isOtherAccount } from './activeAccount';
import { AuthError } from './errors';
import type { TenantMembership } from './types';

const m = (tenantId: string, partnerId: string): TenantMembership => ({
  tenantId,
  tenantName: tenantId,
  tenantKind: 'live',
  role: 'OWNER',
  status: 'ACTIVE',
  partnerId,
});
const LIST = [m('live-a', 'p-a'), m('test-a', 'p-a'), m('live-b', 'p-b'), m('old-1', ''), m('old-2', '')];

describe('isOtherAccount', () => {
  it.each([
    ['the same tenant', 'live-a', 'live-a', false],
    ['the other tenant of the account', 'test-a', 'live-a', false],
    ['another account', 'live-b', 'live-a', true],
    ['no tenant in the sign-in', null, 'live-a', false],
    ['a sign-in tenant that is not listed', 'gone', 'live-a', true],
    ['a requested tenant that is not listed', 'live-a', 'gone', true],
    ['the same tenant, listed or not', 'gone', 'gone', false],
    ['no account id on either', 'old-1', 'old-2', false],
  ])('%s', (_, claim, tenant, expected) => {
    expect(isOtherAccount(LIST, claim, tenant)).toBe(expected);
  });
});

describe('actsElsewhere', () => {
  const member = (tenantId: string): TenantMembership => ({ ...m(tenantId, 'p-m'), role: 'SUB_USER' });
  const list = [...LIST, member('live-m'), member('test-m')];
  it.each([
    ['an owner, for the other tenant of the account', 'test-a', 'live-a', false],
    ['a member, for the other tenant of the account', 'test-m', 'live-m', true],
    ['a member, for the tenant the sign-in names', 'live-m', 'live-m', false],
    ['an owner, for another account', 'live-b', 'live-a', true],
    ['a sign-in that names no tenant', null, 'live-m', false],
  ])('%s', (_, claim, tenant, expected) => {
    expect(actsElsewhere(list, claim, tenant)).toBe(expected);
  });
});

describe('isAccountChanged', () => {
  it('finds the refusal, also as the cause of another error', () => {
    const refusal = accountChangedError();
    expect(isAccountChanged(refusal)).toBe(true);
    expect(isAccountChanged(new Error('step 2 failed', { cause: refusal }))).toBe(true);
  });

  it('is false for anything else, and ends on a circular cause', () => {
    const loop = new Error('loop');
    loop.cause = loop;
    for (const e of [loop, new AuthError('UNKNOWN', 'x'), null, undefined, 'ACCOUNT_CHANGED']) {
      expect(isAccountChanged(e)).toBe(false);
    }
  });
});
