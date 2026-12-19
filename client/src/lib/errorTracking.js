/*
 * 監 · Frontend error tracking — Sentry SDK init.
 *
 * The DSN can target the official Sentry cloud, a self-hosted Sentry
 * instance, or a Bugsink instance — all three speak the same wire
 * protocol. The choice (and mutual exclusion) is enforced server-side
 * by `observability::frontend_config()`; this module trusts the
 * payload it gets from `GET /api/public-config`.
 *
 * Performance tracing + session replay are opt-in operator-side via
 * `FRONTEND_SENTRY_TRACES_SAMPLE_RATE` and `FRONTEND_SENTRY_REPLAY` —
 * both default off so a hobby PWA doesn't pay for features it won't use.
 *
 * Init is a no-op when called with a falsy `config` (the SPA passes
 * `null` when the backend's payload had `errorTracking: null`, OR when
 * the public-config fetch failed silently — see `publicConfig.js`).
 */

/*
 * 秘 · What the SDK may collect by itself. Every key is written out.
 *
 * SDK 11 removed `sendDefaultPii` — the `false` this file used to pass
 * is now an unknown option, silently ignored — and replaced it with
 * `dataCollection`, whose *unset* default is the permissive one: the
 * reader's IP address inferred by the backend (`userInfo`), cookies,
 * request and response bodies. Leaving it out would have turned all of
 * that on with a version bump.
 *
 * This is SDK 10's `sendDefaultPii: false`, with one tightening:
 * `urlQueryParams` is off entirely rather than filtered by name, which
 * is what `beforeBreadcrumb` below already did by hand for breadcrumbs —
 * the page address, navigation breadcrumbs and request spans now lose
 * their query strings too. The header filter is the one the migration
 * guide gives as the old default (`User-Agent` and `Referer` are what a
 * browser event carries; they stay, the forwarding ones go).
 *
 * The categories a browser never produces (database, queues, GenAI,
 * GraphQL, MCP) are listed anyway: a key left out takes the SDK's
 * default, and the default is "collect".
 */
const HEADER_FILTER = { deny: ["forwarded", "-ip", "remote-", "via", "-user"] };
export const DATA_COLLECTION = Object.freeze({
  userInfo: false,
  cookies: false,
  httpHeaders: { request: HEADER_FILTER, response: HEADER_FILTER },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
});

export async function initErrorTracking(config) {
  if (!config) return;
  // 遅 · The SDK is loaded on demand, only once the runtime config
  // says a DSN is configured. A static `import * as Sentry` put the
  // whole SDK (~100 KB minified) in the critical-path index chunk for
  // every install — including the majority that never set a DSN, for
  // whom this function returns on the line above. Callers don't await
  // the result (main.jsx fires it from `fetchPublicConfig().then`), so
  // the extra round trip costs nothing on the first paint.
  const Sentry = await import("@sentry/browser");

  const integrations = [];
  const tracesSampleRate = clampSampleRate(config.tracesSampleRate);
  if (tracesSampleRate > 0) {
    integrations.push(Sentry.browserTracingIntegration());
  }
  if (config.replay) {
    integrations.push(
      // `maskAllText: true` is the GDPR-safe default — replays show
      // the page structure but never the user's manga titles, notes,
      // or PII. Operator can flip it via a follow-up integration
      // override if they really want raw text in replays.
      Sentry.replayIntegration({ maskAllText: true, blockAllMedia: true }),
    );
  }

  Sentry.init({
    dsn: config.dsn,
    environment: config.environment ?? "production",
    release: config.release ?? undefined,
    integrations,
    tracesSampleRate,
    replaysSessionSampleRate: config.replay ? 0.1 : 0,
    replaysOnErrorSampleRate: config.replay ? 1.0 : 0,
    dataCollection: DATA_COLLECTION,
    // 塵 · Breadcrumbs record the full URL of every request the app
    // makes. That sweeps up the user's Google Books key (it rides in
    // the query string) and the text they typed into the library
    // search. `urlQueryParams: false` above has the SDK drop them from
    // the URLs it collects itself; this stays as the second line, for a
    // breadcrumb that reaches us some other way, and because whether
    // the backend scrubs them depends on which backend the operator
    // chose — so strip them here, where the answer is certain.
    beforeBreadcrumb(breadcrumb) {
      const url = breadcrumb?.data?.url;
      if (typeof url === "string") {
        const cut = url.indexOf("?");
        if (cut !== -1) breadcrumb.data.url = url.slice(0, cut);
      }
      return breadcrumb;
    },
  });

  // Dev-only — production builds shouldn't litter the user's
  // devtools console with an init banner. The information is still
  // useful for local debugging (verifying the right DSN / sample
  // rate landed) but doesn't belong on a deployed customer build.
  if (import.meta.env.DEV) {
    console.info(
      `[observability] error tracking enabled · provider=${config.provider} · traces=${tracesSampleRate} · replay=${Boolean(config.replay)}`,
    );
  }
}

function clampSampleRate(n) {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}
