# MangaCollector — Claude Code Guide

## Project Overview

Full-stack web app and offline-first PWA for tracking manga collections
volume by volume. React 19 frontend + **Rust/Axum** backend + PostgreSQL,
with optional Redis cache and S3/MinIO object storage.

## Architecture

```
client/   → React 19 + Vite 8 (Rolldown) + Tailwind CSS v4
server/   → Rust 2024 + Axum 0.8 + SeaORM 2.0 (over sqlx 0.9)
```

**Backend pattern:** `routes/` → `handlers/` → `services/` → `models/`
(SeaORM entities). 26 handler modules, 35 service modules + `ops/`, 18 entity
modules, plus `routes/mcp/` (the MCP endpoint).

`services/ops/` (書) sits between handlers and services and holds the
**write orchestrations**: a write is a service call plus the realtime
fan-out that invalidates the user's other devices, and the two must not
be separable. Any write path with more than one entry point lives there —
today `library`, `volume`, `locations`. A `#[cfg(test)]` guard in
`services/ops/mod.rs` reads those handlers back and fails on a `broker`
reference. See `docs/modules/realtime.md` § "Who publishes".

**Auth:** `openidconnect` 4 — Google OAuth 2.0 or generic OpenID Connect,
selected by `AUTH_MODE`. Sessions are PostgreSQL-backed via `tower-sessions`
+ `tower-sessions-sqlx-store`; an hourly task deletes the expired rows,
which nothing did before. The `AuthenticatedUser` extractor in
`server/src/auth.rs` is the authz gate on protected routes. Logout and
account deletion answer with `Clear-Site-Data: "cache"` so a shared
browser does not keep the account's private images in its HTTP cache,
and the client wipes its own caches (Dexie, the service-worker image
caches, the stored ETags) on the way out — and on a 401/403 once a
device holds someone's shelf.

**Database:** PostgreSQL. SeaORM for all business logic; a raw sqlx pool is
kept alongside it purely for the session store and for migrations.

**File storage:** `aws-sdk-s3` (MinIO / S3-compatible), with a local
filesystem fallback when `STORAGE_DIR` is set instead.

**Realtime:** Axum WebSocket at `/api/ws` — per-user broadcast that pushes
cache invalidations for cross-device sync. A client frame is capped at
4 KiB (it only ever sends pings), the session is re-checked every 30 s
ping so a revoked device loses its socket, and a subscriber that falls
behind the broadcast gets a full resync instead of silently missed
events.

**Rate limiting:** `tower_governor`, controlled by the `RATE_LIMIT_*`
vars, keyed by `client_ip.rs` (peer address, or the right
`X-Forwarded-For` entry behind `TRUST_PROXY_HEADERS`). Work that holds
something scarce is also queued per account through `util/turnstile.rs`:
one archive import per account and two per instance (its transaction
under a 120 s statement timeout), and the same for imports by username,
which call Jikan / AniList / MangaDex on the instance's behalf (a
MangaDex list stops at 150 s or at the first 429).

**Outbound requests:** the shared client follows at most two redirects,
and only to `https` on a public host (`util/outbound.rs`); the cover
relay follows none.

**Uploads:** image routes take 6 MiB (`UPLOAD_BODY_LIMIT`, per route in
`routes/api.rs`) rather than the global `MAX_BODY_SIZE_MB`, and answer
413 when it is exceeded. Private images (posters, snapshots, author and
shelf photos) are served `private, no-cache` with a weak `ETag` — a
replaced image is never shown stale and an unchanged one costs a 304.

**HTTP caching:** `CompressionLayer` (gzip + brotli) wraps the whole
app, and `http_cache::etag_middleware` gives every JSON `GET` under
`/api` a weak `ETag` plus `private, no-cache` — store it, never use it
without asking. A handler that sets its own `Cache-Control`
(`/api/public-config`) keeps it. The tag is weak because compression
happens outside, so the bytes that leave are not the bytes hashed; a
body whose length is not known in advance is a stream and is passed
through untagged rather than buffered. On the seeded library
`/api/user/volume` went from 998 kB uncompressed and unconditional to
29 kB on a cold cache and a 300-byte revalidation after that. The
client reads the tag back (`lib/coreQueries.js`) and skips parsing and
rewriting an answer it already holds, which is why `ETag` is in the
CORS exposed headers.

**Delta refresh of the volumes:** every `user_volumes` row carries a
`sync_rev`, stamped by a trigger from a per-reader counter
(`user_volume_revs`) in the same transaction as the write — the counter
row's lock serialises one reader's volume writes, so a revision a
device has seen is never followed by a smaller one committing later
(the trap of a plain sequence). `GET /api/user/volume` answers the
revision it was read at in `X-Volume-Rev` (exposed to CORS beside
`ETag`); `?since=<rev>` answers `{ rev, changed, ids }` — the rows
written after it and every id that still exists, which is how deletions
travel. The client keeps the cursor beside its ETags
(`mc:etag:volumes-rev`, wiped with them) and falls back to a full read
on a 400, an older server or an empty table (`lib/coreQueries.js`,
`applyVolumesDelta` in `lib/db.js`). On the seeded library a refresh
after one change went from 1 189 604 bytes to 12.6 kB.

**Dev proxy:** Traefik v2.

> The backend was originally Express + Knex + Objection + Passport. That
> stack was fully replaced by the Rust port; no JavaScript backend remains.
> See `docs/TIMELINE.md`, Step 4 "Architectural reset".

## Key Environment Variables (`server/.env`)

`server/.env.example` carries the common subset. Full set read by the code:

| Variable | Purpose |
|---|---|
| `PORT` | HTTP listen port (default 3000) |
| `POSTGRES_URL` | Database DSN |
| `AUTH_MODE` | `google` or `openidconnect` |
| `AUTH_CLIENT_ID` / `AUTH_CLIENT_SECRET` | OAuth credentials |
| `AUTH_ISSUER` | OIDC issuer URL (generic mode) |
| `AUTH_NAME` / `AUTH_ICON` | Login-page display name and icon. `AUTH_ICON` is the literal `google` or an image URL (`http(s)://…` or `/…`); anything else draws a generic key glyph rather than a broken image |
| `SESSION_SECRET` | **Inert.** Read into the config and used nowhere — session ids come from the Postgres store and the cookie is not signed. Startup says so when it is set. |
| `FRONTEND_URL` | CORS origin + OAuth redirect URI |
| `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET_NAME`, `S3_REGION`, `S3_USE_SSL`, `S3_USE_PATH_STYLE` | S3/MinIO storage backend |
| `STORAGE_DIR` | Local-filesystem storage backend instead of S3 |
| `REDIS_URL` | Optional response cache; unset = cache-less |
| `CACHE_PREFIX` | Key prefix for the Redis cache, and the realtime channel's name (`{CACHE_PREFIX}:sync`) — two instances sharing one Redis no longer hear each other's invalidations, whose payloads name user ids |
| `RATE_LIMIT_ENABLED`, `RATE_LIMIT_PERIOD_SECONDS`, `RATE_LIMIT_BURST_SIZE` | `tower_governor` tuning |
| `TRUST_PROXY_HEADERS` | `true` behind a reverse proxy you control, so the rate limiter keys on `X-Forwarded-For` instead of the socket's peer address. Default `false`. Wrong either way is bad: unset behind a proxy, everyone shares one bucket; set without one, the header is forged and the limiter does nothing. |
| `TRUSTED_PROXY_HOPS` | 源 · How many proxies you run in a row (default 1, clamped to [1, 5]). The client is the address that many places from the **right** of `X-Forwarded-For` — the one your proxy appended. The stock extractor read the leftmost entry, which is the one the client wrote, so a random value per request minted a fresh bucket per request. IPv6 is bucketed by /64 (`client_ip.rs`) |
| `MAX_BODY_SIZE_MB` | Optional, default 10, clamped to [1, 1024] |
| `X_FRAME_OPTIONS` | Frame-ancestors header value |
| `APP_UNSECURE_HEALTHCHECK` | `true` allows non-loopback `/api/health` |
| `APP_ENABLE_DOTENV` | Whether to load `.env` at startup |
| `EXTERNAL_PROXY_URL`, `EXTERNAL_PROXY_TIMEOUT_SECS` | Release-calendar proxy (see `docs/release-calendar-proxy.md`) |
| `GOOGLE_BOOKS_API_KEY` | Optional, for ISBN lookups |
| `JIKAN_API_URL` | 源 · Base of a Jikan v4 gateway, version included (`https://jikan.example.org/v4`). Empty = the public `https://api.jikan.moe/v4`, which has spent long stretches hanging until every call times out. Mirrors that keep Jikan's routes but not its JSON are read too — jikan-edge (`https://jikan.lucashdo.com/v1`: camelCase, flattened, `{ data, meta }`) is translated item by item in `services/jikan_compat.rs`. `http` is accepted for a mirror on your network; a base with a query, a fragment or credentials is refused at startup (logged) and the default used |
| `MAL_CLIENT_ID` | 源 · A MyAnimeList API client id. Set and non-empty, search, series details, alternate covers, recommendations and the import by username go to the official API v2 first, with Jikan as the fallback when it *fails* (a 404 is an answer). Authors and characters stay on Jikan — the official API has neither. Public endpoints need no client secret and no user login, so there is no `MAL_CLIENT_SECRET`. Sent as `X-MAL-CLIENT-ID`, marked sensitive, never logged |
| `PROXY_COVERS` | 影 · Relay covers through the server instead of the browser fetching them from MAL/MangaDex, so those CDNs stop seeing every reader's address. Default `false` — it moves the bytes onto the operator's connection. Works for MyAnimeList; MangaDex refuses a server client outright (`ENHANCE_YOUR_CALM` on the first stream, any concurrency), and the browser falls back to fetching those directly. Doing better needs a server-side cover cache |
| `RUM_ENABLED` | 測 · Field measurements. Default `false`. When on, signed-in readers' browsers send their Core Web Vitals (LCP / INP / CLS / FCP / TTFB with web-vitals' attribution: the page as `/author/:param`, the phases, the CSS selector at fault — nothing that names the reader) to `POST /api/rum` when a page is hidden. Each value is logged under the `mc_rum` target; `GET /api/rum/summary` (loopback only, like `/api/health`) answers p50 / p75 / p95 per page and metric over the last 512 values. A visitor on the landing sends nothing and downloads nothing |
| `MCP_ENABLED` | 接 · Opt-in switch for `/mcp`. Default `false` — it hands an agent write access to a whole library |
| `MCP_ALLOWED_HOSTS` | Extra `Host` values the MCP transport answers to, comma-separated. rmcp ships loopback-only and validates `Host` against DNS rebinding, so a real deployment must name itself here or every request is refused |
| `MCP_ALLOWED_ORIGINS` | `Origin` values to accept. Empty = unchecked, which is right for a cookie-less endpoint |
| `MCP_RATE_LIMIT_PER_SECOND`, `MCP_RATE_LIMIT_BURST` | Per-key token bucket for `/mcp` (default 1/s, burst 20) |

Never commit real values — `docker-compose.yml` is tracked.

## Running the Project

```bash
# Full stack (recommended) — Traefik on :12000, dashboard on :8080
docker compose up

# Client dev server only — Vite on :5173
cd client
nvm use            # Node 24 from client/.nvmrc
pnpm install
pnpm run dev

# Server dev only — Axum on :3000
cd server && cargo run
```

## Package manager: pnpm

The client uses **pnpm**, not npm — pinned via `packageManager` in
`client/package.json` and activated through corepack. Reasons: a
content-addressable store that hard-links shared deps across worktrees,
faster installs and builds, and strict dep resolution (no phantom
transitives).

First-time setup:
```bash
nvm use 24
corepack enable
cd client && pnpm install
```

`client/package.json` also carries a `pnpm.overrides` block pinning
security-patched transitive versions — three entries today (`glob`,
`minimatch`, `qs`), each one a real GHSA that a dependency's own range
still lets in (`workbox-build` asks for `glob ^11`, Stryker for
`minimatch ~10.2` and an old `qs`). Fourteen others were dropped in
December 2026 once their fix sat inside the ranges upstream declares;
the way to tell is to resolve without the block (in a scratch copy) and
run `pnpm audit`. Leave an entry in place until that says it is no
longer needed.

## Updating dependencies

A release has to be **seven days old** before it is locked — the
maintainer's machine enforces it for npm, and the rule is kept by hand
where a tool does not know it:

- **client**: `pnpm update --latest --config.minimumReleaseAge=10080`
  (pnpm 10 does not read npm's `min-release-age`), then `pnpm audit`.
- **server**: `cargo update`, then `node scripts/cargo-lock-age.mjs
  --hold` — cargo has no stable equivalent, so the script reads each
  locked crate's publication time from the index and steps the young
  ones back — then `cargo audit`. A security fix younger than a week is
  the one case to decide by hand.
- **`scripts/perf`** has its own npm lockfile: exact versions in its
  `package.json`, `npm install --package-lock-only`.
- Docker images and GitHub Actions: pinned minor lines and commit SHAs,
  moved by hand. `rust:…-alpine`, `server/rust-toolchain.toml` and the
  two `toolchain:` inputs in `ci.yml` say the same Rust version.

After any of it: the performance budgets (`node
scripts/perf-budget.mjs`), which a heavier React or a new chunk moves —
raise one only with the measured reason in `perf-budget.json`'s note.

## Building

```bash
cd client && pnpm run build      # → client/dist/
cd server && cargo build --release
docker compose build
```

## Testing

- **Server:** `cargo test` — 233 tests across 42 `#[cfg(test)]` modules
  (`storage.rs`, `errors.rs`, `http_cache.rs`, `handlers/cover.rs`,
  `observability.rs`, `client_ip.rs`,
  `util/{url,uuid,image,isbn,outbound,turnstile}.rs`,
  `services/{genres,proxy_client,google_books_api,isbn_resolver,activity,activity_coalescer,realtime,archive,external_import,library,cover_pool,loan_history,locations,settings,users,mal_api,jikan_compat,rum}.rs`,
  `handlers/realtime.rs`, `models/{archive,library,volume}.rs`).
  `services/activity.rs` pins the streak rule (`streak_of`, shared by the
  current and the best run): after seven active days one missed day no
  longer ends a run — once per seven active days — two in a row always
  do, and a run that ended the day before yesterday is still alive while
  today can bridge it.
  `services/rum.rs` pins what a web-vitals beacon may carry: the five
  metrics and nothing else, values a browser can measure, a page and
  never a query or an address, selectors cleaned and cut, a dozen
  metrics a beacon, and a store that forgets its oldest values and caps
  the pages it keeps.
  `services/api_keys.rs` pins the MCP credential rules — the scope
  vocabulary, that the read-only preset really is read-only, that a
  scope from a newer build degrades instead of failing the key while an
  unknown one requested at mint time is refused, and that only a
  well-formed `mcp_<prefix>_<secret>` parses. `services/ops/mod.rs`
  holds the write-orchestration guard: it reads the migrated handlers
  back and fails on a `broker` reference.
  `services/users.rs` pins `row_publicly_visible` — the one predicate
  every cross-user surface asks before showing a row (adult opt-out AND
  the Birthday-mode wishlist horizon, independently); `archive.rs` also
  pins the import ceilings — counting the tomes a series' `volumes`
  would *generate* and the box sets, not only the rows the bundle lists
  — that a restore bounds free text without rewriting it (an empty
  store stays empty), and the ledger index.
  `services/archive.rs` also pins the **spreadsheet export**: a BOM so
  Excel reads the accents, dates as days rather than instants, one line
  per tome carrying the copy (price, grade, shelf, barcode, purchase
  day, doubles) and not just its price, and a formula hidden in a
  series name neutralised.
  `services/mal_api.rs` pins the MyAnimeList source choice against a
  local mock of both upstreams: the official API answers first and only
  with the client id, a 500 or a refused id falls back to Jikan, a 404
  does not, and a refused id is logged with MAL's own reason
  ("Invalid client id"); an official answer reads like Jikan's (MAL's `0` volumes is
  `None`, themes dropped from the single `genres` list, authors as
  "Family, Given"); a Jikan base with a query or credentials is refused;
  the client id never appears in `Debug`. `services/jikan_compat.rs`
  pins the translation of jikan-edge's dialect on its real answers (a
  manga, a search result, covers, recommendations, characters, a person
  with a family-first name and a `Jan 1, 1975` birthday, a list entry
  whose `progress` is chapters and so never becomes a volume count) and
  that a Jikan v4 item passes through untouched. The mock binds a loopback
  port, which the local sandbox refuses (EPERM) — run those seven outside
  it; CI binds fine.
  `services/cover_pool.rs` pins the cover-URL allowlist (host match,
  `http`→`https`, no credentials, and of the same-origin paths only the
  owner's own poster — `/\evil.test/x` is another host to a browser);
  `handlers/cover.rs` pins that the relay only ever fetches a URL it
  **rebuilt** from a literal origin and parsed numbers (a MAL image
  path, a pair of MangaDex UUIDs), never the one it was handed — that
  is what closed CodeQL's `rust/request-forgery`; `client_ip.rs` which
  `X-Forwarded-For` entry the limiter trusts; `util/outbound.rs` that
  a redirect never takes a server request into a private network;
  `loan_history.rs`
  the loans CSV (statuses, BOM, date bounds); `locations.rs` the note
  hygiene; `settings.rs` pins the currency catalogue — which character
  groups the thousands and which marks the fraction, a pair that was
  swapped for USD and printed `$12.166,30` on every default account. `util/isbn.rs`
  pins ISBN normalisation (10 → 13, checksums); `services/isbn_resolver.rs`
  pins the four catalogue parsers on real fixtures (Google Books, Open
  Library, **BnF SRU in UNIMARC**, openBD) — including what turns a
  barcode into a shelf entry: the series (225 `$a` / 461 `$t`) and the
  volume number (`$v`), with the publisher's imprint (a 225 carrying an
  ISSN) refused, since every shōnen in the catalogue shares it and the cache freshness rule
  (a hit lives 30 days, a miss 1 day). `services/library.rs`
  pins the reading-progression rule (`next_reading_state`): what a series'
  status and dates become as tomes are marked read or unread. The archive ones pin the
  bundle wire format (v1 still imports) and the series-identity rule the
  importer matches conflicts with (MAL id → MangaDex UUID → title).
- **Client:** `pnpm test` (Vitest 5 + jsdom) — 1 325 tests across 89 suites
  covering the logic layer. `pnpm run test:coverage` writes an HTML/lcov
  report to `client/coverage/`; scope is `src/utils/**` + `src/lib/**`
  (~41% statements), and untested modules there show as 0% on purpose so
  the remaining gaps stay visible.
  - `utils/`: `date`, `price`, `volume`, `library`, `libraryStats`,
    `user`, `auth` (~76% overall).
  - `lib/`: `isbn`, `season`, `queryState`, `share`, `pasteDetect`,
    `coverPalette`, `sealsCatalog`, `accent`, `theme`, `tour`,
    `deepLinks`, `scrollLock`, `scrollMemory` (one scroll position per
    history entry, mirrored to sessionStorage, bounded), `haptics`,
    `connectivity` (only an HTML page on an API call means the backend is
    gone — a 204, a CSV export or a blob is the server answering),
    `dailyTexts`, `scanQueue` (列 the batch scan: owned / to mark /
    announced / unknown, a catalogue title matched to a library series),
    `announce` (`ariaNotify`, else one polite live region), `motion`
    (`prefersReducedMotion`, the damped spring as a `linear()` easing),
    `dynamicType` (iOS text size on the root, touch pointers only,
    bounded to [1, 2]),
    `scanLookup` (a scanned barcode against the cached shelf),
    `loanHistory` and `navCounters` (pure read-side helpers),
    `locations` (grouping tomes by place, move payloads), `shelfPhoto`
    (fitting a camera photo inside 1 600 px before upload), `wrapped`
    (収 what a year *or* a month of collecting looked like — one pure
    aggregation behind both posters, including the monthly recap's
    comparison with the month before), `inventory`
    (the stock-taking state machine), `labels` (Avery sheet geometry,
    EAN-13 checksums, label text fitting), `gridDensity` (the two grid
    shapes — a test parses the Tailwind class string against the lane
    table so the plain and windowed paths cannot drift), `markdown` (the
    help pages' reader), `barcode` (what a camera says it can do) and
    `upcomingPicker` (来 the series the calendar offers for a new
    upcoming volume, and the number it proposes).
    `lib/errorTracking.test.js` initialises the **real** Sentry SDK and
    asks it what it resolved: no reader's IP address, no cookie, no
    request body, no query string. v11 removed `sendDefaultPii`; left
    unset, its replacement (`dataCollection`) collects all four, so a
    version bump alone would have started sending them.
    `lib/isbnResolve.test.js` pins the lookup order — Dexie cache, then
    the server's resolver, then the browser's own direct fallback only
    when the server is unreachable.
  - `lib/sync/`: `events`, and `outbox` — the offline queue runs against
    a real in-memory IndexedDB (`fake-indexeddb`), so coalescing and the
    delete cascade are exercised rather than mocked, and a second block
    covers what actually *leaves* the device on a flush. `lib/db.test.js`
    covers the outbox-aware cache writers the same way; `lib/owner.js`
    (which account the local caches belong to) pins the asymmetry that
    matters — a foreign stamp wipes, an absent one adopts; `clientId` and
    `realtimePlan` (the websocket decision table) are pure and tested.
  - `i18n/parity.test.js` and `i18n/keys-used.test.js` are what let the
    app ship **one catalogue per reader**: the three carry the same
    2 184 keys, so `t()`'s English fallback can never fire and English
    is no longer co-loaded beside French or Spanish. The second walks
    the source for `t("…")` and fails on a key no catalogue has — it
    found two that were shipping as visible text.
  - `lib/covers.test.js` pins where a cover is fetched from: nothing
    changes unless the operator set `PROXY_COVERS`, and even then only
    somebody else's `http(s)` address is relayed — never our own poster
    paths, a `data:` preview, or this origin.
  - `lib/coreQueries.test.js` pins the conditional refresh: the library
    and the volumes are fetched as **text**, and an answer whose `ETag`
    matches the last one is neither parsed nor written — unless the
    local table is empty, which is the guard that keeps a wiped cache
    from staying wiped.
  - `components/volumeOverlays.test.js` pins why the volume drawer and
    the loan sheet are fetched by hand rather than through
    `React.lazy`: once fetched they must be available *synchronously*,
    because a suspension between a reader's tap and the drawer cost
    302 ms against 3 ms without one.
  - `components/ui/CoverImage.test.jsx`, `components/VirtualVolumeGrid.test.jsx`,
    `components/ArchiveSection.test.jsx` (the import modal's merge /
    replace choice), `components/MangaPageRoute.test.jsx` (the deep-link
    contract: a printed QR code resolves its series against the server
    rather than bouncing to the dashboard when the device cache is cold)
    and `components/McpKeysSection.test.jsx` (the API-key
    panel: that the mint dialog opens on the read-only preset, and that
    the secret is shown once and then dropped) and `components/About.test.jsx`
    (the landing: no request and no third-party fetch for a stranger, the
    visitor's own shelf read from the device cache, screenshots with real
    alt text and intrinsic sizes, en/fr/es key parity),
    `components/dashboard/FiltersSheet.test.jsx` (the phone's filter sheet:
    named, a visible Close, a key's natural direction, a lens released on
    a second tap, genres as checkboxes, reset only when something is set),
    `components/ui/ActionMenu.test.jsx` (a menu button named by its words,
    opening on its first usable entry, arrows) and
    `components/BarcodeScanner.test.jsx` (a mocked camera: it keeps reading
    after the first barcode, reads a book held still once) are the
    component tests; `hooks/useAnchoredPopover.test.jsx` pins both paths of
    the native popover hook (shown with its button as `source`, the browser's
    close handed back, focus returned; the hand-made dismissal without the
    API); `hooks/useScrollMemory.test.jsx` pins the way back to the
    library — the target announced while the shell renders, the page
    placed from the layout effect when it can already hold the position
    (before any frame), a page still too short waited for, and no wait
    once a grid has laid itself out for the target; `lib/warmReads` and
    `lib/scrollMemory` pin their halves of it, and `CoverImage.test.jsx`
    that a cover already drawn comes back at once, unfaded, decoded with
    its frame; `components/dialogs.test.js` holds every `<dialog>` to
    `overflow-clip` and `hooks/useFocusTrap.test.jsx` the first focus to
    `preventScroll`; `hooks/useWindowGridVirtualizer.test.js`
    covers the lane / pinned-row maths shared by both windowed grids and
    the learnt row height (one measured row sizes every unmeasured one,
    remembered for the grid's next mount, measured the way TanStack
    measures so the two agree to the pixel; a correction the reader did
    not ask for is instant), and
    `hooks/useArchive.test.jsx` pins the import endpoint's wire shape.
  - Three suites assert **cross-language parity** by parsing the Rust
    source: the seal catalogue against `services/seals.rs::CATALOG`, the
    accent list against `services/settings.rs::VALID_ACCENT_COLORS`, and
    the accent list against the `[data-accent]` blocks in the stylesheet.
    They self-skip when the file is absent, so a client-only checkout
    still runs green.
  - Config: `client/vitest.config.js` (separate from `vite.config.js` so
    the PWA plugin stays out of the test run); `src/test/setup.js` pins
    `TZ=UTC` and clears web storage between cases.
  - Performance contracts, each pinned where it could regress:
    `lib/lazyRoute.test.jsx` (a preloaded page renders without its
    `<Suspense>` fallback — React 19 holds a page 300 ms after one —
    and a mounted page is never swapped for another element type),
    `routePages.test.js` (the page table and `vite.config.js`'s
    `ROUTE_MODULES` list the same paths to the same files),
    `i18n/split.test.js` (reads the import graph from `main.jsx` and
    fails when a component using a namespace that ships with a page can
    reach the screen without that page), `utils/axios.test.js` (the
    `fetch` client answers in axios's shape), `components/Header.bootShell.test.jsx`
    (the boot shell in `index.html` is the real header's markup),
    `components/analytics/charts/*.test.*` (the SVG charts' geometry,
    keyboard path and hidden table), `hooks/useAfterFirstPaint.test.jsx`,
    `lib/labelsPdf.test.js` (the worker and its fallbacks),
    `lib/rum.test.js` and `lib/publicConfig.test.js` (a switch the
    server announces is never dropped on the way).
  - Not covered yet: most other components and hooks, and the
    canvas/Web-Audio modules (`shelfSnapshot`, `sounds`, `barcode`).
- **Toolchain caveat:** `server/rust-toolchain.toml` pins **1.100**, and CI
  runs that. A Homebrew `cargo` earlier on `PATH` than rustup's shim
  silently wins locally (`cargo --version` will say so), and its clippy
  is not the same clippy — under the previous pin, 1.98 did not fire
  `nonminimal_bool` where 1.94 did, so a local green run can still fail
  CI. `rustup run 1.100 cargo …` is **not enough for clippy**: it fixes
  `cargo` but `cargo clippy` still resolves `cargo-clippy` through
  `PATH`, where Homebrew wins. Same for `rustfmt`, which the
  touched-lines script shells out to. Put the toolchain's own bin
  directory first instead:

  ```bash
  export PATH="$HOME/.rustup/toolchains/1.100-aarch64-apple-darwin/bin:$PATH"
  cargo clippy --version   # must say 0.1.100
  cargo clippy --all-targets -- -D warnings
  ```
  The pin is a floor the dependencies set, not a preference: sqlx 0.9
  and sea-orm 2.0 declare Rust 1.94, the AWS SDK 1.94.1.
- **Formatting caveat:** neither tree is clean under its formatter — a
  blind `cargo fmt` reflows ~54 Rust files, and `prettier --write .`
  rewrites 199 of 209 client files (including `lib/season.js`, whose
  hand-aligned astronomical coefficients it would make worse). Format
  only the hunks you touch: `python3 scripts/rustfmt-touched.py
  server/src/<file>.rs …` applies rustfmt's layout to the lines changed
  since HEAD (±2) and nothing else. CI runs the same script with
  `RUSTFMT_TOUCHED_BASE`. It refuses to write a file when rustfmt's
  re-sorting of the `use` block would drop an import out of the touched
  hunks — if it says so, reformat the import block by hand.
  Two bugs that made it corrupt files were fixed in 2.15.0, both found
  when CI ran the script over a branch's worth of new files: it never
  recognised rustfmt's `--emit stdout` banner (printed with a trailing
  colon, and on macOS naming the *resolved* `/private/var/…` while
  `tempfile` hands back the `/var/…` symlink), so the banner landed in
  any file whose first changed range reached the top; and its safety net
  only looked for declarations that *vanished*, so one the merge left in
  the file **twice** — `use` items inside a braced list, `pub mod`
  lines — sailed through and broke the build. Both are guarded now, and
  the script refuses to write rather than duplicate.
  Still true: untracked files get no diff ranges at all, so format a
  brand-new file with plain
  `rustfmt --edition 2024 --config skip_children=true <file>`; and
  `cargo check` after running it, because a refusal is silent by design.
  When it refuses, sort the declaration block by hand — that is usually
  pre-existing drift your edit pulled into range.
- **Mutation testing:** `node scripts/stryker-module.mjs <lib/foo>` runs a
  Stryker campaign over one module against its own test file (a minute);
  `--all` sweeps every paired module; `pnpm test:mutants` mutates the
  whole logic layer against the whole suite (slow, deliberate). The
  official Vitest runner is unusable — it `JSON.stringify`s Vitest 5's
  resolved config, which is circular — so `client/stryker.conf.json`
  uses the generic command runner and pays for it by rerunning the
  command for every mutant. The logic layer sits around 80%; a module
  under 70% usually means its tests assert an answer that an inverted
  condition would also produce.
- **Contrast:** `node scripts/contrast-audit.mjs` reads the palette out of
  `client/src/styles/index.css` (base, light override, every
  `[data-accent]` block), walks the JSX for the colour utilities actually
  used, and exits non-zero on any text pair under 4.5:1. Currently 0
  failures. Watermark kanji under 50 % opacity are listed apart, not
  counted. Run it after touching the palette or adding a `text-…` /
  `bg-…` pair.

## Local test stack

`docs/test-stack.md` — Postgres + a mock OpenID Connect provider in Docker
(`docker-compose.test-stack.yml`), the server run natively with
`server/test-stack.env`, the client with `VITE_API_PROXY=http://localhost:3000`.
Log in with any username. `node scripts/seed-test-stack.mjs [--big]` fills the
library from MyAnimeList (Jikan) with a MangaDex fallback, including a
110-volume One Piece for the virtualized volumes grid.
`node scripts/verify-archive-roundtrip.mjs` then proves export → import is
lossless against that library (fresh-account merge and same-account replace),
and fails on any dropped field or duplicated series. It also compares the
loan ledger and the places registry row by row, and checks ISBN
normalisation on real input. Run it whenever a column is added to the
library, volume or coffret tables — the bundle must carry it.

These scripts create accounts and, in the round-trip verifier's case,
damage data on purpose to prove the backup restores it. They refuse to
run against anything but localhost; a deliberate `SEED_ALLOW_REMOTE=1`
is the only way past that, per run.

## Module guides

`docs/modules/` explains one subsystem per file — mental model, data,
flows as Mermaid diagrams, endpoints, client side, invariants, where the
code lives, how it is tested: `archive.md` (export / import / restore),
`loans.md` (loans, borrowing, the ledger), `locations.md` (the places
registry), `mcp.md` (the agent endpoint, its keys and its tools),
`realtime.md` (WebSocket + Dexie + the outbox), `releases.md`
(upcoming volumes and the calendar), `scan.md` (barcodes, ISBN
resolution, inventory, labels). Read the relevant one before changing a
subsystem; they are written against the code, not the intent.

## Code Style

- Frontend: ESLint 10 + Prettier 3 (`client/eslint.config.js`). Currently
  clean — 0 errors, 0 warnings across 285 files. Keep it that way.
- Backend: `cargo fmt` + `cargo clippy`. Currently clippy-clean; the one
  `#[allow(clippy::too_many_arguments)]` in `services/library.rs` is
  deliberate and documented at the call site.
  sea-query's `ExprTrait` (what gives an `Expr` its `eq`, `max`,
  `is_not_null`… since SeaORM 2) is implemented for everything that can
  become an expression, numbers included: where it is in scope,
  `n.max(1)` no longer compiles (ambiguous with `Ord::max`). Import it
  in the function that builds the SQL, or write `std::cmp::max(n, 1)`.
  Raw SQL goes through `execute_raw` / `query_one_raw`.
- `.editorconfig` defines indentation.
- Tailwind utility-first; conditional classes assembled inline via template
  strings or ternaries — no `clsx` / `twMerge`.
- **Touch targets:** a control may stay compact for a mouse, but under a
  finger it reaches 44 px through the `pointer-coarse:` variants
  (`pointer-coarse:min-h-11`, `pointer-coarse:h-11 pointer-coarse:w-11`,
  `pointer-coarse:py-3`); a fixed-size switch extends its hit area with
  `after:absolute after:-inset-*` instead of growing. Anything that only
  appears on `hover:` needs `pointer-coarse:opacity-100` or it does not
  exist on a phone.
- **Layout shift:** decorative blooms and watermarks anchored to a page's
  *bottom* (`bottom-*`, `top-1/3`) slide when the page grows and count as
  layout shift although nothing a reader sees moves — pin them
  (`fixed`) or anchor them to the top. Reserve the space of anything
  that arrives with data (skeletons with the real heights, placeholder
  cells in stat strips); `deriveListState` keeps the initial load alive
  through the few milliseconds between React Query settling and Dexie
  emitting, so an empty state never flashes in between.
- **Scroll on navigation** is the app shell's job, not a page's:
  `hooks/useScrollMemory.js` (mounted once in `AppShell`) puts every
  page at the top on every arrival — except the library
  (`remembersScroll` in `lib/scrollMemory.js`), which on a *pop* comes
  back to *that history entry's* own position once the page can hold it
  (waiting for Dexie and the virtualizer, holding 400 ms against the
  mount's own scrolls). The reader's decision: a series or the backlog
  reopening half-way down reads as the wrong place, not as memory.
  `history.scrollRestoration` is `manual` because the browser's restore
  fires before any of that. **What is recorded is where the reader was
  when they pressed**: a click scrolls the page by itself — the browser
  reveals what it focused, the next route mounts under the old
  document, the virtualizer corrects an estimate — and every one of
  those looks like a reader's scroll. `pointerdown` writes the position
  and stops the recording; the next real scroll resumes it. A scroll
  that lands on a *reduced* maximum (the page shrank underneath) and
  one the virtualizer announced through `lib/scrollAdjusting.js` are
  ignored for the same reason. Only a clearly *vertical* wheel, a touch
  drag or a key cancels a restore — a trackpad swipe-back hands the
  arriving page horizontal wheel events, and treating those as intent
  cancelled the restore and overwrote the memory with 0; a cancel never
  writes. A page must not keep its own scroll memory (the dashboard used
  to, under one global key, which is why three round trips deep "back"
  landed on the latest position rather than that entry's). A "back"
  control that means *back* calls `navigate(-1)` — the series page does
  when `location.state.from === "library"` — so the entry behind
  restores itself instead of a new entry starting at the top. Never
  guard an effect with a "first run" ref: development runs effects
  twice. A windowed grid must report its true height from its first
  paint, or a restore into its tail has nothing to hold on to:
  `useWindowGridVirtualizer` learns the row height from the first row
  it measures, remembers it per grid, lane count and viewport width
  across mounts, and makes TanStack's own scroll corrections instant
  (the stylesheet's `scroll-behavior: smooth` would animate them into a
  visible drift). The learnt height reaches the rows not yet measured
  through a fresh, identical row-key function: the one option whose
  change makes the virtualizer lay everything out again while keeping
  what it measured. It used to ride on the library re-reading its
  estimate after any resize, which TanStack Virtual stopped doing
  (virtual-core 3.22 only shifts the rows below) — the test that sizes a
  grid from a row in its middle is what pins it. With the guess 34 px short per row, coming back to a
  series near the bottom of the library waited the restore's full
  1.5 s cap — those rows are only measured once rendered, and only
  rendered once reached — then descended in three hops.
  **The first frame back is the right one** (measured frame by frame by
  `scripts/perf/scroll-nav.mjs`): the shell announces the target while
  it renders (`announceRestore` / `restoringTo` in `lib/scrollMemory.js`)
  and the windowed grid is created on it, the library's reads start
  from their last answer instead of `undefined` (`lib/warmReads.js`,
  wiped with the caches), so the shelf is in the very commit of the
  arrival and the layout effect places it before paint; a cover already
  drawn this session renders at once — no observer, no fade, decoded
  with its frame (`lib/seenCovers.js`); and the header takes its
  backdrop without its 300 ms fade when the scroll *jumped*. Two things
  break this silently: a card that is not as wide as its cell (a
  `<button>` is fit-content — the library card carries `w-full`, or the
  grid learns a 15 px row before its cover loads), and anything above
  the grid that is there on one mount and not the next (the seasonal
  banner now stays for the whole visit).

**Interface conventions** (the October 2026 design pass; the
accessibility gate is `node scripts/perf/a11y.mjs` — Lighthouse's axe
audit, 100 on every page, phone, desktop and signed out):

- **Names are the visible words** (WCAG 2.5.3). A control is named by
  what it shows; extra context goes after it in `sr-only` text or in
  `title`, never in an `aria-label` that says something else.
  `aria-label` is for icon-only controls — and never on a plain
  `span`/`div` (give it `role="img"` or `role="group"`).
- **Menus are native popovers**: `hooks/useAnchoredPopover.js` (top
  layer, light dismiss, next in the Tab order, CSS anchor positioning,
  piecewise fallback). A button that does not move with the page —
  inside a `fixed` or `sticky` box, like the header's account button —
  gets its panel placed from its rectangle instead (`isPinned`): WebKit
  compensated the scroll for the anchor, moved the menu with the page
  and put it back at the next layout (`scripts/perf/popover-scroll.mjs`
  reads that on the painted frames). A row's secondary actions go behind
  `ui/ActionMenu.jsx` (words beside the glyphs); a phone's extra
  controls in `ui/Sheet.jsx` (visible Close, drag to close). Dialogs are
  `<dialog>` + `useTopLayer`; anything shown over one goes inside it.
  **Every `<dialog>` carries `overflow-clip`** (`components/dialogs.test.js`
  scans for it): the browser gives a modal dialog `overflow: auto`, a
  panel arriving translated made it scrollable by its own width, the
  opening focus scrolled it, and the drawer appeared 80 px left of its
  place and jumped back as the slide ended. `hidden` is not enough — a
  focus still scrolls it. The focus trap's first focus never scrolls
  (`preventScroll`).
- **The way back** is `ui/BackLink.jsx`, top left, with
  `common.backToLibrary` / `backToProfile` / `backToSettings` — or
  `common.back` for a step back in history.
- **Reduced motion reduces**: fades and colour stay, movement goes
  (`styles/index.css`). An animation started from script
  (`element.animate`) is out of the stylesheet's reach — check
  `prefersReducedMotion()` (`lib/motion.js`); spatial springs use
  `springEasing()`, never a bounce on a colour.
- **View transitions** run through `navigateWithCover()`
  (`lib/viewTransition.js`): React Router's `viewTransition` option does
  nothing under the `<BrowserRouter>` this app mounts.
- **Contrast modes**: a repair layer at the end of `index.css` for
  `forced-colors` (selected states in `Highlight`, progress fills —
  give them `meter-fill` — in `CanvasText`) and `prefers-contrast:
  more`.
- **Say what a sighted reader sees change**: `announce()`
  (`lib/announce.js`) for an ownership flip, a filter's result count, a
  batch scan.
- **French is formal** (`vous`) everywhere; the catalogue had a dozen
  `tu` strings.

## API Routes

Mounted in `server/src/main.rs` as `/auth` and `/api`.

| Prefix | Purpose |
|---|---|
| `/auth` | OAuth callbacks & session lifecycle |
| `/api/library` | Manga library CRUD, reading progression (`reading_status`, dates, `times_read`; `POST /{mal_id}/reread`), edition status (`publication_status`), collection status (`collection_status`) |
| `/api/volume` | Volume tracking (including 飛 `wanted` — a tome deliberately skipped), bulk marks, upcoming volumes, loans (`/loans`, `/loans/borrowed`, append-only ledger at `/loans/history`, spreadsheet at `/loans/export.csv?from&to`), physical copy (condition, location, extra copies, bought on, `isbn`, and 附 the box extras `has_obi` / `has_jacket` / `has_slipcase` — what the copy still has, asked apart from the grade because a mint copy can still have lost its obi); the full list answers its revision in `X-Volume-Rev` and `?since=<rev>` answers only what changed (see Delta refresh above) |
| `/api/authors` | Author records, photos, refresh |
| `/api/external` | `search?q=` (MAL + MangaDex merged), and 源 `mal/{id}`, `mal/{id}/recommendations`, `mal/{id}/characters` — what the browser used to fetch from Jikan itself, now from whichever upstream the operator configured |
| `/api/user`, `/api/account` | Profile, deletion, public slug; `GET /api/user/isbn/{isbn}` resolves a barcode through the server-side chain (see External Integrations) |
| `/api/user/api-keys` | 鍵 · Mint / list / revoke the per-user keys that open the MCP endpoint, plus `GET /api-keys/scopes` (catalogue + whether the operator enabled `/mcp`) and `GET /api-keys/audit` (what agents did). Session-authenticated: a key never authenticates here, only on `/mcp` |
| `/api/user/locations` | The places registry — list with per-place counts, create, rename (cascades to the tomes filed there), annotate, reorder, delete (unfiles them), and 写 the shelf's own photo at `/{id}/photo` (GET / POST multipart / DELETE) |
| `/api/settings` | User preferences |
| `/api/seals` | Milestone trophies |
| `/api/activity`, `/api/streak` | Activity feed & streak (one missed day forgiven after seven active days, once per seven — `services/activity.rs::streak_of`) |
| `/api/follows` | Friends / following & feed |
| `/api/sessions` | Active device sessions |
| `/api/import` | External imports: MAL by username (Jikan) or official XML export, AniList, MangaDex list, Yamtrack CSV |
| `/api/health` | Health checks (loopback-gated by default) |
| `/api/ws` | WebSocket for cross-device invalidation |
| `/mcp` | 接 · Model Context Protocol over Streamable HTTP (rmcp). Bearer API key, **no cookie**. Mounted at the top level, outside the CSRF guard and the per-IP limiter — see below |
| `/.well-known/oauth-protected-resource` | RFC 9728 metadata for `/mcp`, deliberately without `authorization_servers` |
| `/api/public-config`, `/api/public-slug`, `/api/public-adult` | Public config & profile visibility |
| `/api/rum`, `/api/rum/summary` | 測 · Field measurements (`RUM_ENABLED`): the SPA's web-vitals beacon (session required, 16 KiB), and the operator's p50/p75/p95 summary (loopback only). 404 when off |
| `/public/u/{slug}` | Anonymous public profile + poster endpoint |

## MCP endpoint (`/mcp`)

`server/src/routes/mcp/` — an MCP server over Streamable HTTP (rmcp 3.13,
stateless), so an AI client can read and curate one account's collection.
**Off by default**: `MCP_ENABLED=true` opts in.

- **Auth** is a per-user API key, `mcp_<prefix>_<secret>`, presented as
  `Authorization: Bearer` (`X-Api-Key` is accepted as a fallback). Only
  the prefix is stored in the clear; the secret is a SHA-256 digest
  compared in constant time. This deviates from the spec's OAuth 2.1
  profile deliberately — authorization is OPTIONAL there, and a static
  key is the right shape for self-hosting. The cost: header-setting
  clients work, claude.ai web connectors (OAuth-only) do not.
- **Mounted at the top level and merged *after* `csrf_layer`**
  (`main.rs`). MCP clients send no `Origin`, so `csrf_origin_guard`
  would 403 every tool call. Skipping it is safe because the endpoint
  accepts **no cookie** — there is no ambient authority to abuse. It
  also skips the app-wide per-IP limiter and brings its own two.
- **Layer order** is `require_enabled → governor(IP) → authenticate →
  governor(key) → transport`: a disabled feature costs a config read,
  and a flood of bad credentials is shed by the address limiter (six
  times looser than the key's, so several agents behind one NAT fit)
  before it can spend a key lookup each. The per-key bucket sits
  *behind* authentication and is keyed on the **verified key id**. It
  used to sit ahead and trust the presented prefix, which is public —
  the settings list shows it, and it is safe to log — so anyone who
  had seen it could drain the owner's budget by sending garbage under
  it. `guard.rs` pins that the bucket never comes from the header.
- **`allowed_hosts` is extended, never assigned.** rmcp validates `Host`
  to block DNS rebinding and ships loopback-only; assigning the list
  drops those defaults and 403s everything silently.
- **Writes go through `services::ops`**, never a service directly, and
  pass `origin = mcp:<key_id>` — an id matching no websocket, so every
  one of the user's real devices gets the invalidation.
- **`ctx::as_structured_content`** normalises every result to a JSON
  object at the boundary (lists become `{count, items}`). A bare array
  fails the client's schema check on revisions 2025-06-18 → 2025-11-25
  and surfaces as an opaque "tool execution failed".
- **`ctx::fence`** wraps every payload in `<<untrusted-data>>` markers
  that the server `instructions` teach the model to read as inert data.
  Synopses come from MAL/MangaDex and notes from users; both reach a
  model's context and are an injection surface.
- **Scopes** are an explicit allow-list, no wildcard, empty grants
  nothing. `tools/list` advertises only what a key can call;
  `ctx::authorize` is what actually enforces it. Destructive tools need
  `confirm: true` *on top of* the scope.
- **Audit**: one `mcp_audit_log` row per call — tool, outcome
  (`ok|denied|error`), duration, and a **digest** of the arguments,
  never their content. Read back at `GET /api/user/api-keys/audit`.
- **Nothing personal an agent does not need.** `whoami` answers the
  display name and the scopes the key carries, not the account's
  e-mail: every tool result lands in a model provider's context.
- **A tool description is an API.** Closed vocabularies
  (`READING_STATUSES`, `VOLUME_CONDITIONS`) must be spelled out exactly
  as the server accepts them; written from memory they were wrong twice,
  and an agent sending a refused value cannot tell the schema lied. A
  test in `routes/mcp/server.rs` pins them.
- Twenty-three tools and five prompts. Env: `MCP_ENABLED`, `MCP_ALLOWED_HOSTS`,
  `MCP_ALLOWED_ORIGINS`, `MCP_RATE_LIMIT_PER_SECOND`,
  `MCP_RATE_LIMIT_BURST`. Traefik and the client nginx both route `/mcp`
  explicitly — as `Path`, not `PathPrefix`. Full guide:
  `docs/modules/mcp.md`.

## Database

- Migrations: **`server/migrations/`** — 58 raw `.sql` files, embedded at
  compile time via `sqlx::migrate!("./migrations")` in `server/src/db.rs`
  and applied automatically on startup. There is no separate migrate script.
- Entities (`server/src/models/`): `activity`, `api_key`, `archive`, `author`,
  `coffret`, `compare`, `follow`, `isbn_cache`, `library`, `loan_history`,
  `mcp_audit`,
  `location`, `session_meta`, `setting`, `snapshot`, `user`, `user_seal`,
  `volume`.
- `user_volumes.wanted` (飛) is **a decision, not a hole**: `false`
  means the reader deliberately skipped that tome, which keeps its
  number in the run and stops counting as missing. The rule lives in
  `client/src/lib/gaps.js` (`skippedCounts`, `wantedVolumes`,
  `seriesIsComplete`) and reaches the gap suggestions, the completion
  percentage and the dashboard's 完 / 進 filters — a run of twelve with
  two skipped is a run of ten, and owning the ten is finished. Default
  TRUE everywhere, including for rows an archive bundle predating the
  column describes.
- `user_libraries.publication_status` (版) is **the edition on the
  shelf**, not the Japanese original MAL reports: `ongoing`, `paused`,
  `completed`, `stopped`, or NULL for "no opinion". A closed edition
  (`edition_is_closed`) drops out of the nightly upcoming sweep and out
  of the calendar, and a `stopped` one out of the gap suggestions —
  its volume count still comes from MAL, so it counts books nobody
  will print. A field like this has to pass **four** whitelists to
  reach the server (`useUpdateMangaMeta`'s destructure, its `fields`
  map, `enqueueLibraryPatch`, the outbox flush's request builder);
  miss one and the interface accepts the value and loses it.
- `user_libraries.collection_status` (収) is **whether the reader is still
  collecting the series**, a manual override on top of the
  ownership-derived Ongoing / Wishlist / Complete: `paused`, `dropped`,
  or NULL for Automatic (follow ownership, exactly as before). It is
  separate from `reading_status` (the story) and `publication_status`
  (the publisher), and it changes *where a series is listed* and nothing
  else — never a volume, its ownership, price, reading data or `wanted`
  flag. Paused and Dropped leave the Ongoing and Wishlist filters (and the
  public wishlist, via `users::wishlist_gate_open`) and the gap
  suggestions, and appear under the dashboard's 止 Stopped tab and in All.
  Completeness itself is a fact about the shelf, so it stays purely
  ownership-derived: a dropped series holding every tome is "Complete"
  (badge, finished-series counts in `computeLibraryStats`, the snapshot
  capture, the seals, MCP `library_stats`) and keeps its Dropped chip
  alongside. What Dropped alone leaves is the completion *rate* — the
  percentage in `computeLibraryStats` and the per-author / per-publisher
  figures measure progress across the series still being collected, so
  a dropped series adds nothing to either side of them; its owned /
  total and every inventory count stay the physical truth. Dropped also
  leaves Upcoming, the calendar and the nightly sweep; Paused stays in
  them. The chips say it in buying words (On hold / No longer buying),
  the poster card in one (`cardKey`): it shares the card's top edge with
  the 積 counter, and brings its own ink because a cover can be white.
  The vocabulary is `models::library::COLLECTION_STATUSES` and
  `client/src/lib/collectionStatus.js`, the shelf rules are in
  `client/src/lib/shelfStatus.js`. Only `apply_library_patch`
  and the archive importer write it (refreshes from MAL / MangaDex set
  named columns and never touch it),
  it passes the same four client whitelists as `publication_status`, and
  a `replace` import keeps the live value when the bundle carries none.
- A place can carry a **photo of the shelf itself** (`locations.photo_updated_at`
+ a blob at `uploads/places/{user}/{id}.jpg`). The date is the
cache-buster: the URL is stable, so without `?v=` a replacement photo
would be served from the browser's cache. The image is scaled down on
the client (`lib/shelfPhoto.js`) because the server never resizes — it
only checks magic bytes and a 4 MiB ceiling.

`locations` is a **registry, not a foreign key**: a tome keeps naming
  its place in `user_volumes.location` (what the offline cache and the
  archive carry), and the table adds the note, the order and the identity
  that let a place be renamed or emptied in one move. A place typed on a
  tome registers itself; a rename rewrites the tomes filed under it;
  deleting one unfiles them.
- `user_libraries.volumes_owned` is a **denormalised counter, derived
  server-side**. `services::ops::volume::update_volume` re-runs
  `library::recount_volumes_owned` on every ownership flip, so every
  entry point — drawer, scanner, stock-taking, archive restore, import,
  `/mcp`, replayed outbox — leaves it true. It used to be the *client*
  that pushed the count back from the series page, and every other path
  left it stale: the dashboard's 完/願 filters and the public profile's
  wishlist gate both read it, so a shelf collected through the scanner
  could be shown to visitors as a wishlist entry. Never write it from a
  count a caller supplies without a reason.
- `loan_history` is an **append-only ledger**: a row per lend, closed by
  `returned_at` when the tome comes back (or is un-owned), never deleted
  with the volume (`volume_id` goes `NULL`). It travels in the archive
  bundle and is what "already lent N times" and the borrower suggestions
  read from.
- A loan **linked to another account** (`borrower_user_id`) needs a
  **mutual follow**, checked on lend and again on archive restore
  (`volume::mutual_follow`). Following is one-sided and needs nobody's
  consent, so on its own it let anyone write a row into a stranger's
  "borrowed" page; the page itself only lists lenders the borrower
  follows, so unfollowing is how a borrower hides one. The loan sheet
  offers only friends with `follows_back`.
- Custom (non-MAL) series use a **negative `mal_id`**, allocated from a
  sequence to stay race-free.
- Whatever one account shows another goes through the visibility rule:
  public totals count only the series the visitor may see, the friends
  feed drops an event whose series is gone rather than naming it, and a
  cover is rewritten to the owner's public poster URL
  (`cover_pool::cover_seen_by_others`) instead of the private path.

## Frontend (`client/src/`)

133 components in `components/`, 60 hooks in `hooks/`, plus `lib/`
(Dexie `db.js`, outbox `sync.js`, `connectivity.js`, `theme.js`,
`barcode.js`, `isbn.js`, `scanLookup.js`, `locations.js`, `inventory.js`,
`labels.js`), `i18n/` (en/fr/es, only the reader's own; `bootstrapLanguage`
picks it from `localStorage` before the first render, so nothing starts
in English and switches) and `styles/`. Each catalogue is still one file
per language, but `plugins/i18n-split.js` cuts it at build time
(`i18n/split.js`): a core the first render waits for (7.4 kB gzipped
for English, from 34.5) and small chunks that ship with the pages that
use them — `routePages.js` loads a page's text with its module, the
boot script modulepreloads both, and once a reader's first screen is up
the rest of their language is fetched at idle, once per deploy, for
offline. A namespace not listed in `split.js` stays in the core.
The barcode scanner is fully client-side (`/scan` finds a tome on the
shelf, adds a double, or hands the ISBN to the add flow); only the
catalogue lookup needs a network. It reads continuously — one read per
book, the same book again only once it has left the frame — and /scan
offers two rhythms, one by one or 列 in a row with a review at the end
(`docs/modules/scan.md`). `/rangement` is the places view (move
tomes by selection or by scanning into a place), `/inventaire` the
stock-taking count, and both the series page and a place can print an
Avery label sheet with each tome's EAN-13 (jsPDF + JsBarcode, lazy).
The barcode scanner also reads a still photo (the way in when the camera
is refused or absent) and offers torch and zoom when the device reports
them. Réglages → Compte carries the **Accès API** panel (`components/McpKeysSection.jsx`
+ `hooks/useMcpKeys.js`): mint, list and revoke MCP keys, read the agent
audit trail, and copy a ready-made `claude mcp add` line. The minted
secret never enters the query cache — it lives in component state for
the life of the reveal dialog and no longer, because the server keeps
only a digest and cannot show it twice. `vite.config.js`'s dev proxy
forwards `/mcp` and the `.well-known` path alongside `/api`, so that
copied command works verbatim against `pnpm dev`.

`/` is the landing (`components/About.jsx`). Everything on it is the
product or a claim true of every deployment: real screenshots from
`assets/screens/` (AVIF / WebP / JPEG at 800 and 1400 px, served from
our own origin), the visitor's own shelf when the device cache holds
one, and an "it is / it isn't" ledger. No testimonials, no
third-party fetch for a stranger, no bundled covers under someone
else's copyright. Auth comes from `useAuth()` like the header — not
from App's `googleUser`, which only a protected route ever sets.

**Fonts are ours.** The four families are served from this origin —
`client/src/styles/fonts.css`, via `@fontsource`, with Fraunces and
Instrument Sans as variable fonts (note the family name carries the
` Variable` suffix; asking for plain `"Fraunces"` silently draws
Georgia). Noto Serif JP is **subsetted to the kanji this interface
draws**: `python3 scripts/subset-jp-font.py` rescans `client/src` and
rewrites the two woff2 files, so run it after adding a kanji and commit
what it writes. It skips comments and tests — the kanji that mark a
section in a comment are not drawn, and 143 of them were shipping as
glyphs: 61.5 kB a weight, from 79.5. Japanese a reader *types* is deliberately not covered
and falls back to the system Mincho. Nothing is fetched from Google any
more, which is also why the CSP no longer names `fonts.googleapis.com`.
A first visit went from 788 kB across two third-party origins to 374 kB
from ours.

`/aide` is the help page: its prose lives in
`client/src/content/help.{en,fr,es}.md` and is fetched with the page, not
bundled — a small in-house reader parses it to plain objects that the
renderer turns into React nodes, so nothing is ever set as HTML.

Server state via TanStack Query 5 with WebSocket-driven invalidation;
local cache in Dexie (IndexedDB) with an offline outbox that replays
chronologically on reconnect. Routing via React Router 7.

**What the first screen waits for** (measured in `scripts/perf/`, whose
README explains how; `scripts/perf-budget.mjs` holds the build to it in
CI against `client/perf-budget.json`):

- **Pages load before they render.** Every page is `lazyRoute`
  (`lib/lazyRoute.js`, table in `routePages.js`): `main.jsx` loads the
  page the address names — and its text — before the first render
  (capped at 1 s), and a link's hover, focus or touch loads the page it
  leads to. Rendered before it was there, a page suspends, and React 19
  keeps the router's fallback up 300 ms however soon the page arrives —
  /stats appeared at 492 ms instead of 210 at 4× CPU.
- **The boot shell.** `index.html` carries the header's brand inside
  `#root`, drawn by the stylesheet alone; React replaces it with the
  same markup (`components/Header.bootShell.test.jsx`). On a first
  visit over slow 4G the first paint moved from 2.6–4.2 s to 1.25 s;
  Lighthouse's simulation cannot show it, a real throttled trace does.
  The boot script that modulepreloads the language, the page and its
  text stays after the stylesheet on purpose — ahead of it, it took the
  stylesheet's bandwidth and the page mounted no sooner.
- **The HTTP client is `fetch` in axios's shape** (`utils/axios.js`):
  same responses, errors and interceptors, 13 kB gzipped less in the
  entry. Third-party catalogues (`lib/isbn.js`) use `fetch` directly.
- **/stats** draws its charts in plain SVG
  (`components/analytics/charts/`: bars, rings, keyboard path, hidden
  table) instead of recharts (92 kB gzipped), and renders its first
  section before the six below (`hooks/useAfterFirstPaint.js`).
- **Dialogs are native.** `ui/Modal.jsx` and the volume drawer are
  `<dialog>`s opened with `showModal()` (`hooks/useTopLayer.js`): the
  top layer, an inert page behind; the focus trap, scroll lock and exit
  animations are unchanged.
- **The label sheet is built in a worker** (`lib/labelsPdf.js`) with
  `OffscreenCanvas`, and on the page when that is missing or fails: a
  hundred-tome sheet held the page for 16 s at 4× CPU, it now holds it
  for none.
- **The Japanese faces are `font-display: optional`**: the largest
  thing on some first screens is a kanji watermark, which waited for
  80 kB of Noto Serif JP; the service worker precaches the subset, so
  from the second visit on it arrives in time.

## Docker / Infrastructure

- `docker-compose.yml` — dev stack: Traefik, PostgreSQL 15, Redis 8,
  server, client. Traefik on `:12000` is the way in; the dashboard
  (`:8080`) and the direct server/client mappings are bound to loopback.
  `AUTH_CLIENT_SECRET` and the other real secrets come from the
  environment — compose refuses to start without them.
- `docker-compose.prod.yml` — prod: server + client only, published on
  **loopback** (`127.0.0.1:3000`, `127.0.0.1:5173`): the reverse proxy in
  front is the way in. Published on every interface, the server was
  reachable around the proxy — and with `TRUST_PROXY_HEADERS` on, a
  direct caller could forge `X-Forwarded-For`.
- `client/docker-entrypoint.sh` templates the operator's variables into
  `index.html` and the CSP; each value must match a pattern of its own
  and carry no line break. `grep` matches line by line, so a value
  spanning two lines used to pass on the strength of one of them and
  template the other in as it was — out of the JS string, or as a
  header of its own.
- Backend image: multi-stage `rust:alpine` → static musl binary in
  `FROM scratch`, running as `USER 65532:65532`.
- Frontend image: `node:24-alpine` build → `nginx:alpine`. The nginx master
  intentionally stays root to bind :80 and drops its workers to `nginx`.
- Both run read-only with `cap_drop: ALL` and `no-new-privileges`.
- CI: `.github/workflows/ci.yml` runs the gates on every push and PR —
  client (install `--frozen-lockfile`, lint, tests, build, performance
  budgets via `scripts/perf-budget.mjs`), server
  (rustfmt on touched lines, clippy `-D warnings`, tests) and `cargo
  audit`. `.github/workflows/docker-images.yaml.yml` builds and pushes
  both images on GitHub **release publish**. Actions are pinned to commit
  SHAs — keep new ones pinned too.
  - Neither formatter runs as a blanket check: `cargo fmt --check` fails
    on ~54 files and `prettier --check .` on 199 of 209, one of which
    (`client/src/lib/season.js`) Prettier would make worse. CI checks
    that the lines a commit *touched* are formatted, via
    `RUSTFMT_TOUCHED_BASE=<base> python3 scripts/rustfmt-touched.py`.
- Security scanners, each with its exceptions recorded next to it:
  `semgrep --config=auto .` (`.semgrepignore`), `gitleaks detect`
  (`.gitleaks.toml`), `cargo audit` (`server/.cargo/audit.toml`) and
  `trivy fs .` (`trivy.yaml` + `.trivyignore`). All four are clean; an
  ignore without a written reason is a bug.

## External Integrations

- **MyAnimeList** — primary metadata source, through Jikan at
  `JIKAN_API_URL` (Jikan v4 or a mirror in another dialect, see
  `services/jikan_compat.rs`; a Jikan search is sent without `limit`,
  which jikan-edge refuses, and cut to ten), or the official API v2 when
  `MAL_CLIENT_ID` is set
  (`services/mal_api.rs`, which reshapes official answers into Jikan's
  structs so no caller knows the difference). The browser never calls
  either: recommendations, characters and the recommendation sheet's
  details come from `/api/external/mal/…` (`client/src/lib/malData.js`),
  and the CSP no longer names `api.jikan.moe`. A shared author's page
  is Jikan-only; when Jikan is down at add time the series still gets
  its author, recorded by name alone with an epoch `fetched_at` so the
  first visit revalidates it
- **MangaDex** — fallback search and enrichment
- **ISBN resolvers** — 叢 they answer with a **series and a volume
  number**, not just a title: a national library catalogues a manga
  under the *volume's* title ("Droit devant !!" for One Piece 15), so
  the series is what makes the answer usable. BnF is queried in UNIMARC
  for that reason. `lib/isbn.js` prefers it over the title heuristic,
  and `/scan` offers to build a custom series from it — the way in for
  bande dessinée, comics and anything else MyAnimeList does not have.
  `services/isbn_resolver.rs` walks Google Books →
  Open Library → BnF SRU → openBD (7 s each) and stores the outcome in
  `isbn_cache`, hit or miss, so a barcode costs one upstream round per
  month at most. When the server itself is unreachable the browser asks
  Google Books, Open Library and openBD directly (they send CORS headers;
  the BnF does not, so it stays server-only)
- **Release-calendar proxy** — optional, see `docs/release-calendar-proxy.md`
- **Google OAuth / generic OIDC** — authentication
- **Sentry / Bugsink** — optional, mutually exclusive error tracking.
  Both SDKs changed their defaults towards *more* telemetry in the same
  season, and both are held back explicitly: the browser's
  (`@sentry/browser` 11, `lib/errorTracking.js`) through
  `dataCollection`, the server's (`sentry` 0.49) through
  `default-features = false`, which keeps its new `logs` and `metrics`
  features off, and by leaving trace sampling unset rather than at 0.0
  when tracing is off — a fixed rate of zero still honours a sampling
  decision inherited from a caller's `sentry-trace` header. Sentry
  supports the v11 browser SDK against self-hosted 26.4.2 or later
- **Umami** — optional frontend analytics, templated in at container start
