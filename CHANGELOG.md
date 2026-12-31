# Changelog

All notable changes to `@vectros-ai/react` are documented here.
This project adheres to [Semantic Versioning](https://semver.org).

## 1.1.0 — 2026-12-30

### Added

- **`AuthErrorCode` has two new values.** Code that switches over every `AuthErrorCode` needs a case for each.
  - `MEMBERSHIP_INACTIVE`: the Cognito provider's `setActiveTenant` rejects with it, instead of `UNKNOWN`, when your membership in
    that tenant is not active.
  - `ACCOUNT_CHANGED`: a Vectros API token or the list of app contexts is refused with it when the user's sign-in no longer matches
    what your app asked for. They moved to another account, someone else signed in, or a member who isn't the owner moved between live
    and test. Before, a token for another tenant was refused with `UNKNOWN`.
- **`useCurrentTenant` returns `getAccountIdToken`**, the ID token for your own requests to the Developer API. It rejects with
  `ACCOUNT_CHANGED` when the sign-in is on another account, belongs to someone else, or, for a member who isn't the owner, is on the
  account's other environment. An owner's token can name the other environment, so name the one you mean in the request. If your code
  builds a `CurrentTenantContextValue` itself, for example in a test, add the new function there.
- **`createPublicClient` takes `getToken` and `visitor`**, for browser keys that require a signed token. The client sends the token
  with every read and retries once with a new one when it has expired. The hooks cache each visitor's answers separately. Needs
  platform 1.1.0 or later.
- **`signIn` and `confirmSignIn` tell you when a sign-in was accepted but the user could not be read.** The `COMPLETE` result then
  has `accountRead`: `FAILED` when the read failed, `SIGNED_OUT` when the session has ended. `userReadFailed` of `useAuth` is true
  while the user could not be read, after a sign-in or when the app was opened. Show the new `AccountNotLoaded` component then, or call
  the new `reloadUser` to repeat only the read. An app that ignores them works as before.
- **`AuthProviderAdapter` has an optional method, `lastAccountRead`**, which says why the last `getCurrentUser` answered null. The
  Cognito provider has it. Add it to your own auth provider to get the outcomes above.
- **New messages.** If you do not merge `baseMessagesEn`, add `auth.errors.MEMBERSHIP_INACTIVE`, `auth.errors.ACCOUNT_CHANGED` and
  `auth.accountNotLoaded.*` to your catalog.

### Changed

- **If you wrote your own auth provider:**
  - `AuthUser.sub` must be the `sub` of the ID token. If the two differ, the two-factor functions and `changePassword` of `useAuth` are
    refused with `ACCOUNT_CHANGED`, and with `CurrentTenantProvider` every request is.
  - `getIdToken` must return null only when nobody is signed in, and throw when the token could not be read. `CurrentTenantProvider`
    takes null as a sign-out. The built-in Auth0 and Expo providers return null for a failed read too: handle that first if you use one
    in a browser with your own `tenancyProvider`.
- **`CurrentTenantProvider` starts clean when the account changes**, also after a switch made in another tab or app. It clears cached
  tokens and queries, reloads the memberships after such a switch, and remounts its children, so unsaved input in them is lost. If a
  change or a question to the assistant was refused, `AppLayout` says so.
- **`CurrentTenantProvider` clears your app's query cache when the user signs out or someone else signs in.** This covers all queries
  of that `QueryClient`, also those without tenant data. When someone else signs in, it also remounts its children.
- **`CurrentTenantProvider` takes the user off the screen when they signed out in another tab.** It checks when the page becomes
  visible.
- **`CurrentTenantProvider` prefers an active or pending membership** when the session does not already name one of your
  tenants, and reloads the memberships after a switch is refused with `MEMBERSHIP_INACTIVE`.
- **`setActiveTenant` of the Cognito provider always refreshes the sign-in, and rejects if the new sign-in does not name the requested
  tenant.** It skipped the refresh when the server already had that tenant stored, for example when a failed switch was repeated or the
  tenant had been chosen on another device. An app could then show one account while its requests ran in the other.
- **`setTenant` no longer waits until your queries have been read again.** It resolves when the switch is done.
- **The two-factor functions and `changePassword` of `useAuth` are refused with `ACCOUNT_CHANGED` when someone else has signed in,**
  for example in another tab. Before, they changed the settings of the person who had signed in last.
- **Signing in no longer ends your sign-ins elsewhere.** With the Cognito provider, if an old session was still stored on the device,
  `signIn` ended all your sign-ins. It now ends only the old one. To end all of them, call `signOut`.
- **`prepareMediaForUpload` shrinks a photo of more than 65 megapixels** to a longest edge of 4096 pixels, without transparency or
  animation, because public media refuses larger photos. A side of more than 30,000 pixels counts too. It needs the asset's `width`
  and `height`, which the Expo image picker gives.
- **`waitForMedia` waits up to two minutes by default**, from one, because very large images take longer to process. Set
  `timeoutMs` to change it.
- The comments of `PublicSearchOptions` say how to get the next page: add the number of results you received to `offset`.
- The README names `MEMBERSHIP_LIMIT_REACHED` among the codes of a `409`.
- **Built and tested against SDK 1.1.0.** The SDK stays a peer dependency (`>=0.9.0`).

### Fixed

- **A sign-out that is still running no longer ends the next sign-in.** `signIn` of the Cognito provider waits for it, for at most 10
  seconds, and then rejects with `NETWORK_ERROR`.
- **Signing in directly after signing out no longer fails.** `signIn` of the Cognito provider now starts at least one second after the
  last sign-out was answered. Cognito can otherwise end the new session together with the old one.
- **Two sign-ins no longer overlap.** `signIn` of the Cognito provider waits for an earlier one, for at most 10 seconds, and then
  rejects with `NETWORK_ERROR`. A sign-in that was followed by a newer one or by a sign-out rejects with `ACCOUNT_CHANGED`, and its
  session is ended; an app can ignore that error there.
- **A first read of the user that is answered late no longer replaces someone who signed in meanwhile.**
- **Sign out ends your other sign-ins after a break, too.** With the Cognito provider, if the app had been idle long enough for its
  access token to expire (an hour by default), `signOut` signed you out of that app only, and your sign-ins elsewhere stayed active.

## 1.0.0 — 2026-12-24

### Added

- **`search` takes `stemming`.** `true` also matches other forms of a word (`dog` finds `dogs`); `false` matches words as written. Left
  out, it is on in a `text` search and off in a `hybrid` one. It needs `q` and is refused in a `semantic` search.
- **`search` takes `highlight`.** With `highlight: true`, each result carries `highlights`: for each text field that holds a word of `q`,
  the matched words as `[start, end]` pairs, where `value.slice(start, end)` is the word. It needs `q` and is refused in a
  `semantic` search.
- **`assertSessionAccount(sessionTenant, tenantId, memberships)`** throws when an ID token acts in another account than the tenant you
  ask for.
- A `PartnerApiTokenMinter` may return `tenantId`, the tenant the token acts in.

### Changed

- **Built and tested against SDK 1.0.0.** The SDK stays a peer dependency (`>=0.9.0`).

### Fixed

- A token for another tenant than the one asked for is refused and not cached, and `CurrentTenantProvider` then shows the tenant the
  session is in.
- `mintPartnerApiToken` and `listAppContexts` reject a tenant that is not among the user's memberships; they used `live` before. An
  empty membership list is no longer kept.

## 0.21.0 — 2026-12-11

### Breaking changes

- **A `search` filter object that names a key the client does not know, or mixes a set with a range, throws a `RangeError`**
  before any request: for example a misspelt bound such as `form`, an extra property such as `label`, or `{ in: [...], from: 1 }`.
  0.20.0 sent such a filter without the extra part, so the search ran with a wider filter than written. Remove the extra key,
  and keep to one kind of filter per field (a range may carry `ne`).

### Added

- **Exclusion filters on `search`.** A filter value of `{ ne: value }` is sent as `filter.<field>.ne` and leaves out the records whose
  value is `value` (a `string`, `enum`, `number`, `instant` or `boolean` field); `{ nin: [a, b] }` is sent as `filter.<field>.nin` and
  leaves out the records whose value is any of them (a `string`, `enum`, `number` or `instant` field), sorted and without duplicates as a
  set is. A record with no value for the field is kept. Not on a `date` or `array` field. The `PublicExclusion` type is exported. Needs
  a server that takes these filters (API 0.53.0).
- **Exclusive bounds, string ranges and a range with `ne` on `search`.** A `PublicRange` takes `gt` and `lt`, sent as `filter.<field>.gt`
  and `filter.<field>.lt` (bounds that leave their own value out, in place of `from` and `to`), takes string bounds for a range on a
  `string` or `enum` field in `text` search (a bound may contain letters and digits of any alphabet, `_`, `.` and `-`, not first; a value
  with spaces or other characters, or one that reads as a number (`02134`, `inf` and `nan` included), a date, an IPv4 address or
  `true`/`false`, can't be a bound), and takes `ne`, sent as `filter.<field>.ne` beside the bounds. Sending `from` with `gt`, or
  `to` with `lt`, throws a `RangeError`. A set holds up to 25 values (was 10), and `q` up to 512 characters and 32 words. Needs a server
  that takes these (API 0.53.0).
- **Records with no location in a search near a place.** `PublicSearchOptions` takes `unlocated: 'include'`: with `near` and `q`, the
  records that have no location are kept beside those within the radius, in the usual order, with no `distanceMeters`. Needs a server
  that takes it (API 0.53.0).

### Changed

- **Built and tested against SDK 0.53.0.** The SDK stays a peer dependency (`>=0.9.0`); nothing in the shipped bundle changes for this.

## 0.20.0 — 2026-12-06

### Added

- **Match options on `search`.** `PublicSearchOptions` takes `textMode` (`'or'`, the default, `'and'` or `'phrase'`), `slop` (0 to 10,
  with `'phrase'`) and `stopwords` (`'en'`, the default, or `'none'`), sent as the public search route's query parameters. With the
  default `stopwords`, common English words such as "and" and "the" no longer widen an `'or'` match or have to be present in an `'and'`
  match. It also takes `minSimilarity` (0.15 to 1, on a `'semantic'` or `'hybrid'` search, only raising the floor) and
  `minTextRelevance` (0 to 1, default 0.3, on a `'hybrid'` search: how much of the keyword match is kept; it can be raised or lowered).
- **Search by publish time.** `PublicSearchOptions` takes `publishedAfter` and `publishedBefore`, each a `Date` or a
  `YYYY-MM-DDTHH:MM:SS.sssZ` string (or, on a whole second, `YYYY-MM-DDTHH:MM:SSZ`, so a result's `publishedAt` can be sent back as is),
  inclusive. An invalid `Date` is refused before any request with a `RangeError`. A type not prepared for it answers
  `PUBLIC_SEARCH_WINDOW_NOT_READY`; its message says whether to retry later or whether it will not become available on its own.
- **Public-media upload helpers in `/core`.** `uploadMedia` uploads one image of a public-media document type: it declares `size` from the exact bytes it sends, sends the upload response's `requiredHeaders`, and refuses an empty file or a HEIC or HEIF photo before any request (`MEDIA_FORMAT_NOT_ACCEPTED`, with `convertTo: 'image/jpeg'`). It takes a `signal`, and other upload fields through `uploadFields`.
- **`prepareMediaForUpload`** converts a HEIC or HEIF photo to JPEG on a React Native device with the app's own `expo-image-manipulator` module, so the size uploaded is the converted file's. The file's first bytes decide its format where they show one. With `maxBytes` it makes a larger photo smaller until it fits.
- **`waitForMedia`** reads an uploaded image until it is `READY`, `PUBLISHED` or `REJECTED`.
- Failures are a `MediaUploadError` with a stable `code`: the API's `errorCode`, or `MEDIA_UPLOAD_FAILED`, `MEDIA_CONVERSION_FAILED` or `MEDIA_TOO_LARGE`. `isHeicMedia`, `mediaTypeFromFileName` and `mediaHead` are exported.
- The media upload helpers need `@vectros-ai/sdk` 0.51.0 or later.

### Changed

- **A projection type's `publishedAt` no longer moves when the record is edited** (server change): it is when the record's public copy
  was first written, and a record published again after being unpublished gets a new value.
- **Built and tested against SDK 0.52.0.** The SDK stays a peer dependency (`>=0.9.0`); nothing in the shipped bundle changes for this.
- The documentation of `q` says it is also optional with `publishedAfter` or `publishedBefore`.

## 0.19.0 — 2026-11-25

### Added

- **The `@vectros-ai/react/public` entry** (`createPublicClient`, `usePublicRecord`, `usePublicList`): anonymous reads of public records with a publishable key. Needs `@vectros-ai/sdk` 0.50.0 or later.
- **Range filters in public search:** a `filters` value may be a `PublicRange`, `{ from?, to? }`, on a filterable `number`, `date` or `instant` field; it is sent as `filter.<field>.from` and `filter.<field>.to` (both inclusive). A date bound is a calendar day, `YYYY-MM-DD`, in UTC. Needs platform 0.51.0 or later.
- **Set filters in public search:** a `filters` value may be a `PublicSet`, `{ in: [...] }`, of 1 to 10 strings or numbers on a filterable `string`, `enum`, `number` or `instant` field; it is sent as `filter.<field>.in`, sorted and without duplicates, and matches any value in the set. Needs platform 0.51.0 or later.
- **Public search with filters and no `q`:** `search(type, { filters })` without `q` (a blank `q` is not sent) lists the type's published records that match the filters, in a fixed order, the same on every page. Needs platform 0.51.0 or later.
- **`instant` fields in record forms.** `RecordFormFields` edits an `instant` field with a date-time input in the viewer's local time (seconds and milliseconds kept) and saves it in UTC; a local time skipped by a daylight-saving change is left for the server to refuse. In the hour a daylight-saving change repeats, the input shows local time without its offset, so the two moments in that hour look the same and a time typed there is read as the first of them. The headless helpers `isInstantField`, `toInstantLocalInputValue` and `fromInstantLocalInputValue` are exported. Needs platform 0.51.0 or later.
- **Instant filters and ordering in public search:** a `filters` value on a filterable `instant` field may be a value, a `PublicRange` or a `PublicSet`, each moment written `YYYY-MM-DDTHH:MM:SS.sssZ` (`new Date(...).toISOString()` gives it); `search(type, { sortBy, order })` puts the results in the order of a filterable `number`, `date` or `instant` field the type's public view publishes (`order`: `'asc'`, the default, or `'desc'`), records without a value last. Needs platform 0.51.0 or later.
- The `serverSecret` description of an issued key says that a retry that repeats the same `Idempotency-Key` returns the secret again.

## 0.18.0 — 2026-11-14

### Breaking changes

- **The web UI peers are optional, so npm no longer installs them for you.** `react-dom`, `@mui/material`,
  `@mui/icons-material`, `@emotion/react`, `@emotion/styled` and `react-router` are optional peer dependencies; the
  root entry still needs all six. **Migration:** a web app that does not list them in its own `dependencies` adds
  them (`npm install react-dom @mui/material @mui/icons-material @emotion/react @emotion/styled react-router`).

### Added

- **`@vectros-ai/react/core`, a headless entry for React Native and server rendering:** everything that does not
  render MUI (auth, scope and tenant gates, the token cache, `useInferenceStream`, the schema form and column logic,
  the API error helpers, `IntlProvider`, `baseMessagesEn`). It needs only `react`, `react-intl`,
  `@tanstack/react-query` and `@vectros-ai/sdk`. The root entry re-exports all of it.
- **`@vectros-ai/react/providers/expo`: `ExpoAuthProvider`,** sign-in for an Expo app through any identity provider
  that offers the OpenID Connect authorization-code flow with PKCE to a public client. It keeps the provider's
  refresh token in `expo-secure-store` and exchanges the provider's token for a Vectros `st_*`; wire
  `mintPartnerApiToken` into the token cache with `setPartnerApiTokenMinter`. The Expo modules are passed to the
  constructor, so the package depends on neither Expo nor React Native. The constructor refuses an exchange endpoint that is
  not https (http only to localhost), and `signOut()` throws an `AuthError` if the secure store refuses the delete. Sign-in and
  sign-out clear the cached Vectros bearers; `getAccessToken()` returns the provider's access token.
- **`exchangeSubjectToken(endpoint, token, options?)`,** one call to the Vectros token exchange, for a minter of
  your own (for example, an app that signs in with the Firebase SDK). It is the root entry's only new runtime export. A success
  response without a token or a positive `expires_in` is an `AuthError`, and a request is abandoned as `NETWORK_ERROR` after
  30 seconds.
- **A rate-limited token exchange throws `AuthError('LIMIT_EXCEEDED')`** (also from the Auth0 provider's minter) instead of `UNKNOWN`, with the server's
  `Retry-After` in the error's new `retryAfterSeconds`. The token cache does not retry it, and refuses further calls
  for the same tenant and context locally until that time has passed (at most an hour); signing out or switching
  tenant clears the wait.
- **`typesVersions`,** so TypeScript resolves `/core` and `providers/*` under `moduleResolution` `node10` too.

### Fixed

- **`filterableFieldIds` leaves out `geo`, `asset` and `assets` fields,** which a text filter cannot match.
- **`IntlProvider` renders in React Native,** where `navigator` has no `language`: it falls back to `defaultLocale`.
  Pass the device locale as the `locale` prop.

### Changed

- **`useScopeGate().can('runs:c:<agent>')` is also true for a caller holding a bare `runs:c`,** as the API answers.
  A grant naming one agent still never satisfies a bare `runs:c` ask, and every other resource is unchanged.

## 0.17.0 — 2026-11-07

### Added

- **`AppLayout` takes `appBarStart`,** a node rendered on the left of the top bar after the mobile menu button, so you can show your app's
  name, a breadcrumb or a page title there. It renders even while no user is signed in; `switcher` and the account menu still appear only
  for a signed-in user. Give it a `noWrap` `Typography` to truncate a long text.
- **`AppLayout` takes `appBarDense`,** which makes the top bar 48px (MUI's dense toolbar) instead of the default 64px (56px on a narrow
  portrait screen), and the sidebar's brand header 48px with it. It defaults to `false`; if your theme makes every toolbar dense, also pass
  `appBarDense` so the sidebar header matches.

## 0.16.0 — 2026-10-25

### Breaking changes

- **BREAKING (types): `InferenceStreamEvent` gains a `reasoning_delta` member.** SDK 0.48.0 adds a `reasoning_delta` event to
  the chat, RAG and document-ask streams (sent only when a request sets `reasoning` to `"stream"`), and those streams now
  type-check when you pass them to `useInferenceStream`. `reduceInferenceEvent` leaves the state unchanged for it: reasoning is
  never added to `text`. **Migration:** a `switch` on `event.event` that ends with a `never` check needs a
  `case 'reasoning_delta'`, or its own `tsc` run fails.

### Added

- **`useInferenceStream` reports the HTTP status and API error code of a thrown error.** `state.error` carries `status`, the
  HTTP status, and `errorCode`, the API's own machine-readable code when the error response names one (for example
  `RATE_LIMITED`). This covers a request the API refused before the stream started (HTTP 400, 403, 404, 409, 429 and so on)
  and a server error alike, so an app can choose its own message. Both fields are absent for a stream `error` event and for a
  failure that had no response, such as a network error. `message` and `code: 'stream_error'` are unchanged. The error type is
  exported as `InferenceStreamError`.
- **`useInferenceStream` reports the API's own message as `state.error.detail`,** for example that a busy pre-paid balance is
  not a shortage and the call can be retried. For a thrown error `message` is still the SDK's multi-line text. `detail` is
  absent for a stream `error` event and for a response that carries no message.

### Changed

- **`baseMessagesEn` is typed `Readonly<Record<string, string>>`.** Spreading it into a message catalog is unchanged;
  `keyof typeof baseMessagesEn` is now `string`.
- **The package description names casework-spa among the reference apps.**
- **The `isVersionConflict` documentation says a `409` on a record or document update means the item changed while your update
  was in flight, whether or not you sent `expectedVersion`.** The function is unchanged.
- **The comments in the shipped code describe the code as it is today.** Behaviour is unchanged.

### Fixed

- **`require('@vectros-ai/react')` loads the CommonJS build, and the type declarations compile with `skipLibCheck: false`.**
  The CommonJS files use the `.cjs` extension and the `exports` map names separate `types` for `import` and `require`.
  `import` resolves to the same files as before.

## 0.15.1 — 2026-10-12

### Documentation

- **README corrections.** The package ships no tenant or context switcher component: `AppLayout` renders
  the node you pass as `switcher`, and `CurrentTenantProvider` with `useCurrentTenant` hold the
  memberships and the active tenant a switcher reads and changes. `isVersionConflict` is a test for
  HTTP 409, which means a version conflict only on a versioned record or document update. The peer
  dependency ranges are open-ended (React 19 or later, react-router 7 or later), not pinned to one
  major version. The MFA component is `TotpEnrollmentWizard`; the account page that hosts it is the
  app's own. The components use short-lived scoped tokens.
- **Source comments state their rules themselves.** The comments on the MFA enrollment component that pointed at
  internal design documents now say what the rule is, so the source maps that ship with the package read on their own.
  No behavior changes.
### Changed

- **Runtime error messages name the Vectros API token.** The messages thrown when no token minter or assumer is
  registered, when a token mint fails, and when the session is cleared during a mint now say "Vectros API token".
  `setPartnerApiTokenMinter`, `setPartnerApiTokenAssumer` and the other exported names are unchanged.

## 0.15.0 — 2026-10-01

### Added

- **`SchemaSurface` now includes `'user'`.** `schemasForSurface` can select the schemas that govern a
  user's `payload`, so an app can render it with `RecordFormFields` like a record, document or entity
  instead of as raw JSON. A `Record<SchemaSurface, …>` or an exhaustive `switch` over `SchemaSurface`
  needs a `'user'` entry.

## 0.14.0 — 2026-09-22

### Changed — breaking

- **`SearchResultCard` links a result only to a safe target; every other `href` now renders as plain
  text.** It now links only an `http:` or `https:` URL, a `mailto:` URL, an in-page `#fragment`, and
  a rooted path on the same site (`/cases/1`). Any other value renders the title as plain text, the
  same as an omitted `href`. The shapes that stop being links:
  - a script scheme (`javascript:`, `data:`, `vbscript:`, `blob:`, `file:`);
  - a protocol-relative URL (`//host/x`) and a path that a browser reads as leaving the site
    (`/\host`, or a slash followed by a tab or line break);
  - a **relative path with no leading slash** (`cases/1`), which a router link component used to
    resolve against the current route;
  - `tel:`, `sms:` and any **custom app scheme** (`myapp://cases/1`);
  - a value that is not a string.

  **Migration:** a host that passes a rooted path, as the casework reference app does, or an
  `http(s):`/`mailto:` URL needs no change. A host that passed a relative path adds the leading slash
  (`/cases/1`). A host that linked a result to `tel:`, `sms:` or an app scheme renders that link itself,
  outside the card. This is a minor release, not a patch, because a `^0.13.0` range floats only patch
  versions and a consumer must opt in.

### Changed

- **`Auth0AuthProvider.exchangeToken` now documents that an issuer registered without `restrictedToDomain` refuses
  the exchange until it is verified (Vectros 0.45.0 and later).** Such an issuer starts as pending verification,
  and the exchange endpoint answers `404` for it, which reaches your app only as the
  generic `Token exchange failed: 404 ...`. Verify the issuer with `vectros issuers verify` (`@vectros-ai/cli`
  0.23.0 or later) before expecting sign-ins; an issuer registered before 0.45.0 is already active and is
  unaffected. Documentation only: no behavior of the provider changes.

## 0.13.0 — 2026-09-17

### Added

- **`schema-ui` now recognizes the `entity` surface.** `schemasForSurface` accepted only
  `'record' | 'document'`, even though the platform's schema model has always defined a third
  bindable surface, `entity` (every identity namespace's entities bind under it). A host listing
  or browsing identity entities had no way to select the schemas that describe them without
  hand-rolling the filter a second time. Widened to a new exported `SchemaSurface` union
  (`'record' | 'document' | 'entity'`); every other schema-ui primitive (`RecordFormFields`,
  `deriveValueColumns`, etc.) was already surface-agnostic and needed no change.
- **`RecordFormFields` accepts a `disabled` prop.** Every input rendered fully interactive
  regardless of caller intent, so a host with no write path for a payload (a read-only browser)
  could only reuse this component by wiring a form that visually invites an edit it then silently
  discards. `disabled` (default `false`) renders every input disabled and guards every input's
  `onChange` behind it, so the host's `onChange` is never called while disabled.

### Fixed

- **Two source comments carried repo-relative internal paths** (a sibling reference app's file, in
  `AuthContext`'s doc comment; an internal conventions doc, in `PasswordField`'s) that resolve to
  nothing in this package's own public mirror — the mirrored tree root IS the package, so a path
  outside it is a broken link there even before considering it as an internal reference. Reworded
  both to state the same guidance without naming an internal file; no behavioral change.

- **One more of the same class, found on a later sweep**: `eslint.config.js`'s header comment named
  the two consuming reference apps by their monorepo-relative paths. Reworded to name them
  descriptively instead; no behavioral change.

- **Five more source comments named internal backend classes by name** (in `cognito.ts` x3,
  `types.ts`, `useCurrentTenant.ts`), describing which backend endpoint/handler a response shape or
  a persisted-preference mechanism corresponds to. Reworded to describe the mechanism without the
  class name. No behavioral change.

## 0.12.0 — 2026-09-07

### Added

- **`RecordColumn.inline`** — `deriveValueColumns` now reports the schema's `inline` flag on each
  derived column, alongside the `filterable` flag it already carried. `inline` keeps a field on the
  record row when the payload is stored out of line, so a list read without `includePayload` has a
  value to render; a column derived from a payload-only field has nothing to show for *any* row on
  such a schema, and neither the schema nor the response says why. Reported, not acted on — whether
  to hide the column, render it empty, or read payloads instead is the host's call.

  Note `inline: false` does **not** mean "absent from a payload-less row": `filterable` fields and
  the schema's lookup fields are kept on the row too, and lookup fields are not visible from a
  `FieldDef` at all (`lookupFields` is a sibling collection on the schema). Union this flag with
  `filterable` and your own lookup field ids if you need the whole question answered.

- **`getVectrosResolvedScope(tenantId, contextId?, identityOverride?)`** — reads the resolved scope
  for the same slot `getVectrosApiToken` mints, sharing all of its caching/coalescing/retry
  machinery. `PartnerApiResolvedScope` is exported alongside it.

- **`errorCodeOf(err)`** — reads the machine-readable `errorCode` off a failed call's error
  envelope, alongside the existing `extractRequestId`/`extractErrorMessage`/`statusCodeOf`. The pair
  it exists for is the one a status test cannot resolve: `VERSION_CONFLICT` (your update raced
  another writer — reload and retry) and `RESOURCE_IN_USE` (the resource is still referenced by live
  dependents, so retrying the identical request never succeeds) both arrive as HTTP 409. Returns
  `undefined` when the API named no cause, which is common and is not the same as "no error"; match
  on the value and treat an unrecognised code as unknown rather than assuming your list is
  exhaustive.

### Changed

- **`useScopeGate` no longer decodes the token client-side.** It now reads the mint/exchange/assume
  response's server-resolved `allowedActions`/`identity` (`resolvedScope`) directly — the backend
  resolves them from the exact same plaintext scope data it's about to compress into the token's own
  `scope` claim, so there's nothing left to decode (or drift) on this side. Replaces the old
  client-side JWT decode + a duplicated DEFLATE preset dictionary that had to stay byte-for-byte in
  sync with the platform's own copy.
- **`PartnerApiTokenMinter`/`PartnerApiTokenAssumer`** now carry an optional `resolvedScope` field on
  their resolved value. Both reference providers (`CognitoAuthProvider`, `Auth0AuthProvider`) supply
  it; a fork's own minter that hasn't wired it yet keeps compiling and minting working bearers — it
  just gets an empty scope out of `useScopeGate`/`getVectrosResolvedScope` until it does.

### Removed

- **`__resetScopeGateDecodeCacheForTest`/`__compressScopeClaimForTest`** — both retired along with the
  client-side JWT/compressed-`scope`-claim decode they supported (`scopeCompression.ts`, and its `pako`
  dependency) now that `useScopeGate` reads the plaintext `resolvedScope` field instead. A consuming
  app's test suite building a mint-response fixture should set `resolvedScope` directly rather than
  compressing a token claim. (`decodeAllowedActions`/`decodeIdentity`, the decode functions themselves,
  are also gone, but were never re-exported from this package's public entry point — an internal
  implementation detail, not a public-API removal.)

### Fixed

- **`useScopeGate` can now evaluate the `x` (execute) op letter.** The hook's ops-letter set predated
  `x` — the letter that grants execution of a stored script, as `scripts:x` for every script or
  `scripts:x:<name>` for one — so an ops segment carrying it stopped being recognized as an ops
  string at all, and both the grant and the ask fell out of ops-aware evaluation into the
  exact-string fallback.

  **The breakage was partial.**
  `can('scripts:x')` against a grant spelled exactly `scripts:x` already answered `true` through
  that fallback — the simplest case, and the one you would check first. Every other spelling of the
  same permission answered `false`: a combined grant (`scripts:cx`), ops split across separate
  entries (`scripts:c` + `scripts:x`, asked as `scripts:cx`), and — the sharpest — an ask for an
  UNRELATED letter on a resource whose grant merely mentions `x`, so a credential holding
  `scripts:rx` was told it could not do `scripts:r`. Gating on the compact form now behaves the same
  way for `x` as for every other letter.

  **One divergence from the API is worth planning around**, because it is the shape a per-script
  UI reaches for first: a BARE `scripts:x` grant covers every script, and this gate does not treat
  it as satisfying a per-script ask like `can('scripts:x:daily-report')` — an unqualified grant
  never feeds a qualified ask here, though the API itself would allow the call. Gate a "can execute
  scripts at all" surface on the bare form, and reserve the qualified ask for a credential you
  expect to hold the qualified grant.

- **`isVersionConflict`'s documentation now says where its premise actually holds.** It reported a
  409 as an optimistic-concurrency conflict on the strength of "no other 409 arises on an update
  path", which is true of the record and document updates it exists for and not of the API
  generally: other endpoints answer 409 for resource-state reasons that a reload-and-retry never
  clears, and `PUT /v1/schemas/{id}` became one of them in the 0.43.0 API. Behaviour is unchanged —
  it remains a 409 status test, so nothing that calls it today answers differently — but the
  contract now scopes the claim and points callers at `errorCodeOf` for the cases where the status
  alone does not decide.

## 0.11.0 — 2026-09-01

### Added

- **`SearchResultCard` + `SearchModeToggle`** — presentational primitives for a hybrid-search result
  list. `SearchResultCard` renders one search hit (source-type chip, title/link, snippet, similarity
  badge, date) from flat, presentational props — the host resolves a raw SDK `search.content()` result
  into those props itself, since routing/folder-name resolution stays app-specific. `SearchModeToggle`
  is the Hybrid/Semantic/Keyword ranking-mode control. Both copy-agnostic (host passes already-localized
  strings), same convention as `LoadingBlock`/`ApiErrorAlert`.

### Fixed

- **Fixed duplicate token-exchange calls on a fresh Auth0 sign-in.** A cache-driven token mint no
  longer issues more than one `POST /v1/auth/token/exchange` request when retrying a transient
  failure. A direct `exchangeToken()` call outside the cache (self-signup, invite-accept) is
  unaffected.

## 0.10.0 — 2026-08-30

### Added

- **`ApiErrorAlert` + `RequestIdCaption`**, plus the `extractErrorMessage`/`extractRequestId`/
  `statusCodeOf`/`isVersionConflict` API-error helpers they're built on. A friendly error `Alert`
  (announces via `role="alert"`, MUI's own `Alert` has no implicit one) that surfaces a failed
  call's support-correlation `requestId` as a small reference line, plus the pure, framework-free
  extractors it's built on (duck-typed against the API's uniform error envelope, no SDK error-class
  import needed). Ships with a new `error.requestId` entry in the package's base message catalog
  (`baseMessagesEn`) — a host merging its own catalog over the base gets the reference-line
  copy for free, same pattern the `recordForm.*` catalog entries already use.

- **`AuthErrorCode` gains `USER_ALREADY_EXISTS`**, mapped from Cognito's `UsernameExistsException` in
  `CognitoAuthProvider.signUp`. Previously this fell through to the generic `UNKNOWN` code, which gave
  a host app no way to distinguish "the email you just typed already has an identity" from any other
  signup failure. A host app can now dispatch on this specific code to offer a "sign in instead"
  recovery path rather than a dead-end generic error. Every consuming app's own `auth.errors.*` message
  catalog needs its own `USER_ALREADY_EXISTS` entry to translate it — the shared `authErrorToMessage`
  translator falls back to react-intl's own missing-message handling otherwise.

## 0.9.0 — 2026-08-27

### Added

- **Identity-override token axis** (`vectrosApiTokenCache`) — a (tenant, context) partner-API bearer's
  `identity.<namespace>` picks one default value; a caller admitted to more than one (a multi-org
  practitioner choosing which org to act as) can now get a bearer with a single namespace switched to
  a different admitted value via `getVectrosApiToken`'s optional third argument
  (`{ namespace: 'scope:org', value: 'orgB' }`), backed by `POST /v1/auth/token/assume`. Cached in its
  own slot per (tenant, context, namespace, value) — resolving it first resolves and shares the base
  bearer's own cache/coalescing, so switching back and forth between two orgs re-uses both cached
  bearers rather than re-exchanging every time. A host app wires the exchange call via the new
  `setPartnerApiTokenAssumer(assumer: PartnerApiTokenAssumer)`, mirroring `setPartnerApiTokenMinter`'s
  injection shape; omit it entirely for a tenant/context-only app and the override branch is never
  reached.

- **Schema-driven record UI** (`schema-ui`) — a schema's `FieldDef[]` + `renderHints` drive typed
  form inputs and derived table columns generically, so a host app builds its own record
  editor/list page around these primitives instead of hand-rolling one per record type:
  - **`RecordFormFields`** — renders a typed input per schema field (string/number/boolean/date/enum),
    reporting edits via `onChange`; complex types and schema-undescribed payload keys are listed as a
    raw-view hint rather than silently dropped. Ships default English strings for its own copy
    (`recordForm.*` in `baseMessagesEn`).
  - **`schemasForSurface`/`distinctTypes`** — filter a schema list down to the types that bind to a
    given surface (`record`/`document`) and collapse to one entry per distinct `typeName`.
  - **Form helpers** — `fieldLabel`/`fieldHelpText`/`fieldWidget`/`orderedFormFields`/
    `groupFieldsBySection`/`temporalInputKind`/`coerceFieldValue`/`validateFields`/`withField`/
    `isReservedPayloadKey`/`stripReservedPayloadKeys` and their supporting types (`RenderHints`,
    `FieldErrors`, `FieldSection`).
  - **List-column helpers** — `deriveValueColumns`/`findDisplayFieldId`/`filterableFieldIds`/
    `formatCellValue`/`compareValues`/`sortRecords`/`payloadMatchesQuery`.

  Types re-source directly from `@vectros-ai/sdk`'s `Vectros` namespace rather than a host app's own
  API wrapper — no new dependency category (the package already declared `@mui/material`/
  `@mui/icons-material` as peer deps).

- **Streaming inference state** (`useInferenceStream`/`reduceInferenceEvent`) — folds the SSE
  event stream any of the three inference endpoints (`chat`/`rag`/`documentAsk`) return into one flat
  render state (`InferenceStreamState`) via a pure, independently-testable reducer
  (`reduceInferenceEvent`) plus a thin React hook (`useInferenceStream`) that drives the async
  iteration, handles cancellation (abort + a stale-run guard so a cancelled stream's late events
  never apply), and exposes `run`/`cancel`/`reset`. Endpoint-agnostic — the caller supplies the SDK
  call as a runner thunk, so the same hook serves chat, RAG, and document-ask alike.

- **Repinned to `@vectros-ai/sdk` 0.41.0.** No API surface this package uses changed shape; see the
  [SDK changelog](https://github.com/vectros-ai/sdk/blob/main/CHANGELOG.md) for the full release.

### Changed — breaking

- **`HostedRedirectAuth` gains a third required method, `acceptInvite(inviteToken)`** — alongside the
  existing `signInWithRedirect`/`handleRedirectCallback`. Backed by `Auth0AuthProvider.exchangeToken({
  inviteToken })`: call it once, from your app's own accept-invite route, right after
  `handleRedirectCallback()` has established a session — it performs the server-side bind that
  transitions a first-time signer from PENDING to ACTIVE.

  **Migration for a `HostedRedirectAuth` implementer:** add an `acceptInvite(inviteToken: string):
  Promise<void>` method that presents the invite token to your own token-exchange endpoint (see
  `Auth0AuthProvider.exchangeToken`'s `inviteToken` option for the reference shape). An app that never
  routes an invite-accept flow through `useAuth()` can implement it as a no-op or a rejected promise.

### Fixed

- **`Auth0AuthProvider.exchangeToken` now retries once on a `403`.** A first-time sign-in could
  occasionally fail immediately with a hard, unrecoverable error even though the account was
  valid, caused by a benign server-side race on a brand-new identity's very first token exchange.
  The client now retries once after a short delay, which resolves the race silently; any other
  cause of a `403` still fails as before. The retry is skipped when `inviteToken` is set, since an
  invite-accept exchange never hits this race.

- **`Auth0AuthProvider.exchangeToken` now presents the access token, not the ID token.** Token
  exchange was failing for every Auth0-based sign-in: the client was presenting the ID token,
  whose `aud` claim can never match the audience the exchange endpoint requires. It now presents
  the access token, which carries the right audience.

- **Fixed a bug where a token mint attempted before `setPartnerApiTokenMinter` had registered a
  minter could permanently break all later token requests for that (tenant, context).** Every
  subsequent caller would hang forever instead of getting a token, even after a minter registered
  correctly moments later. This was reachable in normal use — for example a gated nav item
  mounting before app boot finished registering the minter — not just a theoretical edge case.

- **`useScopeGate`/`RequireScope` now correctly resolve permissions from a compressed `scope` claim.**
  The platform mints the `st_*` token's `scope` claim DEFLATE-compressed against a shared preset
  dictionary rather than as a plain JSON object; the decode here now decompresses it before reading
  `allowed_actions`/`identity`, so gated routes and nav items render for the permissions a session
  actually holds. A plain-object `scope` claim still decodes, unchanged. Adds `pako` as a runtime
  dependency (not a peer).

- **`ScopeGate`/`RequireScope`/`AppLayout` gain an optional tenant override, for a single-tenant host
  with no `CurrentTenantProvider` in its tree** (`ScopeGateProps.tenantOverride` /
  `RequireScopeProps.tenantOverride` / `AppLayoutProps.scopeGateTenant`, the last threading down into
  every gated nav item's own `ScopeGate`). Without a `CurrentTenantProvider`, a gated nav item or
  route would silently never resolve — no content, no redirect, no error. Supplying a stable,
  app-wide tenant-key string fixes this; a single-tenant exchange-based auth provider ignores the
  value entirely (it exists only as a cache key), so any non-empty constant works. Fully backward
  compatible — omitting the new props preserves the existing multi-tenant behavior unchanged.

- **`canPerform` now recognizes a combined-ops grant for a qualified action ask.** A caller holding
  a combined grant like `records:crud:case` was incorrectly denied a qualified ask like
  `records:r:case`, hiding gated nav items/routes the token actually authorized. Fixed; an
  unqualified grant still never satisfies a qualified ask, and a qualified grant still never leaks
  into a different qualifier.
- **Auth0's unverified-email login rejection now maps to a real `AuthErrorCode` instead of `UNKNOWN`.**
  A database-connection login requiring email verification previously showed a generic "something
  went wrong" with no indication a verification email had been sent. Adds a new
  `EMAIL_NOT_VERIFIED` code, kept deliberately separate from the Cognito-shaped `USER_NOT_CONFIRMED`
  (which expects a code, not a link).
- **Fixed several redundant `/token/exchange` calls firing for one page load after a failed token
  mint right after invite-accept.** Independent `useScopeGate` consumers mounting around the same
  moment (separate nav items) each raced a fresh mint instead of joining a single retry. The
  one-shot delayed retry now lives inside the shared cache slot, so every caller arriving during
  the attempt/delay/retry window shares it.

## 0.8.0 — 2026-08-19

### Added

- **`Auth0AuthProvider`** — a second `AuthProviderAdapter` reference implementation, backed by Auth0
  Universal Login (`@auth0/auth0-spa-js`, now an optional peer dependency). Implements the core
  adapter plus the new `HostedRedirectAuth` interface (`signInWithRedirect`/`handleRedirectCallback`)
  — Auth0's hosted pages own the entire sign-in/signup/password/MFA ceremony under Universal Login, so
  this provider deliberately does not implement `EmbeddedCredentialAuth` or `VectrosTenancyProvider`
  (see below). Also exposes `exchangeToken`/`mintPartnerApiToken`, wiring the RFC 8693 token-exchange
  endpoint as the app's `PartnerApiTokenMinter`, the same seam `CognitoAuthProvider.mintPartnerApiToken`
  already uses.

### Changed — breaking

- **`AuthProviderAdapter` is now the minimal core (`getCurrentUser`/`signOut`/`getIdToken`) every
  provider implements unconditionally.** The rest of the old, single 22-method interface is split
  across three new, purpose-named interfaces along two independent axes, not left as one flat pile of
  optional methods:
  - **`EmbeddedCredentialAuth`** — `signIn`/`confirmSignIn`/`signUp`/`confirmSignUp`/`resendSignUpCode`/
    `forgotPassword`/`confirmForgotPassword`/`changePassword`/`getMfaStatus`/`setUpTotp`/
    `verifyTotpSetup`/`disableTotp`. A provider implements this only when it lets the app drive the
    whole credential ceremony itself — `CognitoAuthProvider` still does, in full.
  - **`HostedRedirectAuth`** (new) — `signInWithRedirect`/`handleRedirectCallback`, for providers whose
    own hosted page owns the ceremony end to end.
  - **`VectrosTenancyProvider`** — `getMemberships`/`getActiveTenant`/`getActivePartnerUserId`/
    `setActiveTenant`/`checkUserExists`/`linkInvitation`/`listAppContexts`. Vectros's own multi-tenant
    developer-portal model — structurally inapplicable to any token-exchange-based provider (one
    registered issuer pins exactly one tenant, permanently), so it's no longer part of the generic,
    provider-agnostic contract at all.

  `useAuth()`'s `AuthContextValue` mirrors this: every `EmbeddedCredentialAuth`/`HostedRedirectAuth`
  method is now **optional**, present only when the concrete provider implements it (`<AuthProvider>`
  detects this at construction). The multi-tenancy methods are **removed from `useAuth()` entirely** —
  `CurrentTenantProvider` now takes the tenancy-capable provider as an explicit new `tenancyProvider`
  prop instead, and itself exposes `getActivePartnerUserId`/`listAppContexts`/`checkUserExists`/
  `linkInvitation` via `useCurrentTenant()` for descendants that need them (e.g. a data-plane context
  switcher) without going through `useAuth()`.

  **Migration for an existing Cognito-only consumer:** pass the same adapter instance to both
  `<AuthProvider provider={cognitoProvider}>` and `<CurrentTenantProvider tenancyProvider={cognitoProvider}>`.
  If your app always uses one provider shape, narrow `useAuth()`'s return type once in your own local
  wrapper — using the new exported `assertEmbeddedAuth`/`assertHostedAuth` type-assertion functions,
  which back the narrowing with a real runtime check rather than a bare cast, so a future provider swap
  fails loudly at the first `useAuth()` call instead of compiling clean and throwing deep inside some
  page (see `admin-app`'s `src/auth/index.ts` for the pattern) — rather than optional-chaining every
  call site.

- **`aws-amplify` is now an optional peer dependency** (was required) — an Auth0-only consumer no
  longer needs to install it. `@auth0/auth0-spa-js` is added as a second optional peer dependency,
  needed only by consumers constructing `Auth0AuthProvider`.

### Changed

- Updated the `@vectros-ai/sdk` version the toolkit is built and tested against to **0.40.0**. No
  functional changes; the peer-dependency range (`>=0.9.0`) is unchanged.
- **`Auth0AuthProvider.exchangeToken`/`mintPartnerApiToken` now forward an optional `contextId`** on
  `POST /v1/auth/token/exchange` as `context_id`. Relevant only when your registered issuer serves more
  than one app context (each via its own `POST /v1/auth/issuers` row and audience) — omit it when your
  issuer serves exactly one, the common case, unaffected by this addition. `mintPartnerApiToken` already
  accepted a `contextId` argument per the shared `PartnerApiTokenMinter` signature; it previously
  discarded it, now it's forwarded.

## 0.7.0 — 2026-08-05

### Changed

- **`useScopeGate` now also exposes the session's own `identity` claim** (`ScopeGateValue.identity`
  and the new `decodeIdentity` export) — the ownership dimensions (`scope:org`, `scope:client`, etc.)
  the signed-in credential itself holds, decoded from the same token `can()` already reads. This
  answers a different question than `can(action)`: whether a session's own credential could
  legitimately be granted a specific identity value elsewhere (the platform's identity-conferral
  rule permits confering exactly the value you hold, never an arbitrary one) — useful for any surface
  that renders an identity-authoring control and needs to know, per session, whether it's reachable at
  all. Empty for a credential with no identity of its own (an account-level/owner session). Additive;
  existing `useScopeGate()`/`decodeAllowedActions` consumers are unaffected.

- **`useScopeGate`'s (and `RequireScope`'s / `ScopeGate`'s) `can(action)` now recognizes a
  `resource:ops` permission regardless of how it's granted.** A caller holding `users:c`, `users:r`
  and `users:u` as three separate entries, or one combined `users:cru` entry, both now satisfy
  `can('users:ru')` — previously only an exact string match against a single entry counted, so a
  permission split across several grants (or expressed with different but equivalent letters) could
  read as denied even though the caller held it. A grant that carries a qualifier (e.g.
  `documents:r:foo`) is narrower and is not unioned into an unqualified ask, and anything outside the
  compact `resource:ops` shape still matches only verbatim — this widens what `can()` recognizes as
  an equivalent grant, never what it treats as sufficient to satisfy one.

### Fixed

- **`listAppContexts` no longer returns a partial list of app contexts without saying so.** It pages
  through the developer API a hundred contexts at a time, bounded by a ceiling on how many pages it
  will chase. On reaching that ceiling it returned what it had, so a caller received a short list
  indistinguishable from a complete one — and because this list backs a context switcher, a missing
  context reads as "you do not have access to it" rather than as a failure. It now throws instead. A
  listing that ends exactly on the ceiling is still complete and still returned: confirming there is
  nothing further costs one more request, and that request is no longer counted against the ceiling.

- **An authorization failure part-way through that listing is no longer reported as an empty or short
  list.** A 401, 403 or 404 on the first page still yields an empty list — there is genuinely nothing
  to show. The same status arriving mid-listing means the enumeration was interrupted, and returning
  the pages already read would understate what exists; it now throws.

- **Test fixtures for `useScopeGate` / `ScopeGate` / `AppLayout` no longer use the retired
  `admin:<resource>` scope spelling as a stand-in for a grantable permission.** That form is not
  authorable vocabulary — the backend rejects it at grant time — so a fixture built on it could pass
  while asserting nothing about a permission an app could actually hold. Fixtures now use the real
  compact `resource:ops` form (e.g. `users:r`) throughout; behavior is unchanged.

### Changed

- Updated the `@vectros-ai/sdk` version the toolkit is built and tested against to **0.38.0**. No
  functional changes; the peer-dependency range (`>=0.9.0`) is unchanged.

## 0.6.1 — 2026-07-13

### Changed

- Documentation: added a "Security & trust" section to the README linking the
  compliance and trust guide. No code or API changes.

## 0.6.0 — 2026-07-08

### Added

- `VersionUpdateBanner` — a non-blocking prompt that polls a `version.json`
  manifest (on an interval and on tab focus/visibility) and, when the deployed
  build id differs from the one baked into the running bundle, offers a
  user-initiated refresh. Lets a long-open tab recover from version skew (a
  pruned lazy-loaded chunk) without ever forcing a reload.

## 0.5.2 — 2026-07-03

### Changed

- Updated the `@vectros-ai/sdk` version the toolkit is built and tested against to
  **0.32.0**. No functional changes; the peer-dependency range (`>=0.9.0`) is
  unchanged.

## 0.5.1 — 2026-07-01

### Fixed

- Sidebar navigation no longer renders empty on the first sign-in of a session.
  `CurrentTenantProvider` now reloads the tenant memberships when the signed-in
  identity changes, so scope-gated nav items appear immediately after signing in
  rather than only after a full page reload.

## 0.5.0 — 2026-06-20

Initial public release of the Vectros React toolkit.

### Added

- The auth stack, Vectros API token cache, MFA flow, and UI primitives shared by
  the Vectros reference apps.
- Provider-agnostic authentication: swap Cognito for Auth0, Clerk, or any OIDC
  provider behind a single adapter.
