// ---------------------------------------------------------------------------
// Who an ID token belongs to. Tabs share the sign-in, so the token a request is
// about to carry can be another PERSON's than the one on screen, in the same
// account or in another.
//
// Internal to the auth module: not exported from the barrel. No imports: this is
// part of the /core entry, which loads nothing but its required peers.
// ---------------------------------------------------------------------------

/** The `sub` of an ID token, or null for a token that can't be read as a JWT. */
export function personOf(idToken: string | null): string | null {
  const payload = idToken?.split('.')[1];
  if (!payload) return null;
  try {
    // Not verified, intentionally: this is the browser's own session token.
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    // Read as ASCII: a `sub` holds no other characters.
    const { sub } = JSON.parse(json) as { readonly sub?: unknown };
    return typeof sub === 'string' && sub ? sub : null;
  } catch {
    return null;
  }
}
