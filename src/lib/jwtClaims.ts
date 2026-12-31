// ---------------------------------------------------------------------------
// The claims of a JWT, read without checking its signature. No runtime globals beyond the language, so it works in
// every browser, on a server and in a React Native app.
// ---------------------------------------------------------------------------

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * Decodes a base64url string as UTF-8 without `atob` or `TextDecoder`, which
 * older React Native runtimes lack. Returns null on a character outside the
 * alphabet.
 */
function decodeBase64UrlUtf8(input: string): string | null {
  const clean = input.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  let escaped = '';
  for (const ch of clean) {
    const index = BASE64URL.indexOf(ch);
    if (index < 0) return null;
    value = ((value << 6) | index) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      escaped += `%${((value >> bits) & 0xff).toString(16).padStart(2, '0')}`;
    }
  }
  try {
    return decodeURIComponent(escaped);
  } catch {
    return null;
  }
}

/** The claims of a JWT, unverified, or null when `token` is not a JWT. Display and expiry only, never trust. */
export function decodeJwtClaims(token: string): Record<string, unknown> | null {
  const payload = token.split('.')[1];
  if (payload === undefined) return null;
  const json = decodeBase64UrlUtf8(payload);
  if (json === null) return null;
  try {
    const claims: unknown = JSON.parse(json);
    return claims !== null && typeof claims === 'object' && !Array.isArray(claims)
      ? (claims as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
