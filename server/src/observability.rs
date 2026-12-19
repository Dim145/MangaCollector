//! Sentry / Bugsink + Umami environment configuration.
//!
//! Two distinct concerns live here:
//!
//! 1. **Backend SDK init** — `init()` reads `SENTRY_DSN` / `BUGSINK_DSN`
//!    (mutex enforced) and stands up the `sentry` Rust client whose
//!    transport runs on a background worker thread. Must run BEFORE
//!    the tracing subscriber so `sentry::integrations::tracing::layer()`
//!    can hook in and forward events.
//!
//! 2. **Frontend config exposure** — `frontend_config()` reads the
//!    `FRONTEND_*` env vars (separate mutex), validates them, and
//!    builds a struct that the backend serves verbatim to the SPA via
//!    `GET /api/public-config`. Same env-driven, fail-fast contract:
//!    misconfiguring two DSNs aborts startup.
//!
//! Status messages go to `eprintln!` instead of `tracing::info!` because
//! both validators run BEFORE the tracing subscriber is installed —
//! the subscriber wants to wrap the sentry-tracing layer, so sentry
//! has to come up first.

use anyhow::{Context, Result, anyhow, bail};
use serde::Serialize;
use std::env;

/// Reads `SENTRY_DSN` / `BUGSINK_DSN` from the environment, validates
/// the mutual-exclusion rule, and (when at least one is set) initialises
/// the Sentry client. Returns the guard so `main()` can keep the client
/// alive for the program's lifetime — dropping it triggers a flush.
///
/// `Ok(None)` means observability is opted out: both env vars are unset
/// or empty. Errors abort startup with a non-zero exit code.
pub fn init() -> Result<Option<sentry::ClientInitGuard>> {
    let sentry_dsn = env_nonempty("SENTRY_DSN");
    let bugsink_dsn = env_nonempty("BUGSINK_DSN");

    let (dsn, provider) = match (sentry_dsn, bugsink_dsn) {
        (Some(_), Some(_)) => {
            // Hard fail — see module docs for rationale.
            bail!(
                "SENTRY_DSN and BUGSINK_DSN are both set. They target the same SDK; \
                 configure exactly one (or neither, to disable error tracking)."
            );
        }
        (Some(dsn), None) => (dsn, "sentry"),
        (None, Some(dsn)) => (dsn, "bugsink"),
        (None, None) => return Ok(None),
    };

    let environment = env_nonempty("SENTRY_ENVIRONMENT").unwrap_or_else(|| "production".into());

    // Tracing is opt-in — sample rate defaults to 0.0 (errors only). Any
    // value > 0 turns on the per-request transaction layer below; the
    // value is also clamped to [0.0, 1.0] so a typo can't blow past 100%.
    let traces_sample_rate = parse_sample_rate("SENTRY_TRACES_SAMPLE_RATE")?;

    let dsn_parsed: sentry::types::Dsn = dsn
        .parse()
        .map_err(|e| anyhow!("invalid {provider} DSN: {e}"))?;

    // sentry 0.49 made `ClientOptions` non-exhaustive: it is built with
    // its setters, no longer as a struct literal.
    let mut options = sentry::ClientOptions::new()
        .maybe_release(sentry::release_name!())
        .environment(environment)
        // `attach_stacktrace = true` captures stack frames on every
        // event (not just panics) — useful for `tracing::error!`
        // events that wouldn't otherwise carry a backtrace.
        .attach_stacktrace(true)
        // PII opt-out: don't send IP addresses or user agents by
        // default. Operators who want richer context can flip this
        // on per-deployment, but the default is GDPR-conservative.
        .send_default_pii(false);
    // An explicit rate — even 0.0 — is not the same as none: a fixed
    // rate of zero still honours a sampling decision *inherited* from
    // the caller's `sentry-trace` header, so any client could have this
    // server record transactions on demand. Errors-only deployments
    // leave sampling unset, which is tracing off.
    if traces_sample_rate > 0.0 {
        options = options.traces_sample_rate(traces_sample_rate);
    }
    let guard = sentry::init((dsn_parsed, options));

    eprintln!(
        "[observability] backend error tracking enabled · provider={provider} · traces_sample_rate={traces_sample_rate}"
    );

    Ok(Some(guard))
}

/// Public config served to the SPA at boot via `GET /api/public-config`.
///
/// Only error tracking lives here — Umami's config is injected directly
/// into `index.html` by the nginx container's envsubst entrypoint
/// (synchronous, no fetch round-trip, available before `main.jsx`
/// even runs). Sentry/Bugsink stay on the API path because the SDK
/// init is non-blocking by design and the cached payload survives
/// offline boots via the service worker.
///
/// `error_tracking` is `null` when neither DSN env var is set; the
/// frontend simply checks for null and skips init. None of these
/// fields carry secrets — DSNs are designed to be exposed to clients.
#[derive(Debug, Clone, Serialize)]
pub struct FrontendObservabilityConfig {
    #[serde(rename = "errorTracking")]
    pub error_tracking: Option<ErrorTrackingConfig>,
    /// 影 · Whether the SPA should ask this server for covers rather
    /// than the two CDNs. Read at boot from `/api/public-config`, so an
    /// operator flips `PROXY_COVERS` and redeploys without rebuilding
    /// the frontend.
    #[serde(rename = "proxyCovers")]
    pub proxy_covers: bool,
    /// 測 · Whether the SPA should report the Core Web Vitals its
    /// readers' browsers measure (`RUM_ENABLED`, off by default).
    pub rum: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ErrorTrackingConfig {
    /// `"sentry"` or `"bugsink"` — diagnostic-only, the SDK behaves
    /// identically for both.
    pub provider: &'static str,
    pub dsn: String,
    pub environment: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release: Option<String>,
    #[serde(rename = "tracesSampleRate")]
    pub traces_sample_rate: f32,
    pub replay: bool,
}

/// Validates the `FRONTEND_*` env vars and builds the config payload
/// the backend will serve to the SPA. Runs at boot so misconfigurations
/// (both DSNs set) fail fast — the operator sees the error during
/// `docker compose up`, not at the user's first page load.
pub fn frontend_config() -> Result<FrontendObservabilityConfig> {
    let error_tracking = build_error_tracking_config()?;
    let proxy_covers = proxy_covers_enabled();

    if let Some(ref t) = error_tracking {
        eprintln!(
            "[observability] frontend error tracking enabled · provider={} · traces_sample_rate={} · replay={}",
            t.provider, t.traces_sample_rate, t.replay
        );
    }

    let rum = rum_enabled();
    if rum {
        eprintln!("[observability] field measurements enabled · POST /api/rum");
    }

    Ok(FrontendObservabilityConfig {
        error_tracking,
        proxy_covers,
        rum,
    })
}

/// 測 · `RUM_ENABLED` — read here and in `main` (for `AppState`), so the
/// switch the SPA is told about and the one the route enforces are the
/// same switch. Anything but a clear "yes" is off.
pub fn rum_enabled() -> bool {
    flag_is_on(std::env::var("RUM_ENABLED").ok().as_deref())
}

/// 影 · `PROXY_COVERS` — read here and in `main` (for `AppState`), so
/// the switch the SPA is told about and the one the route enforces are
/// the same switch. Anything but a clear "yes" is off.
pub fn proxy_covers_enabled() -> bool {
    flag_is_on(std::env::var("PROXY_COVERS").ok().as_deref())
}

/// The reading half of the switch, kept apart from the environment so
/// it can be tested without touching it. `std::env::set_var` is unsafe
/// in Rust 2024 for a reason that applies here: the test harness runs
/// tests on several threads and thirty-odd call sites read the
/// environment, so a test that writes it races all of them.
fn flag_is_on(raw: Option<&str>) -> bool {
    matches!(
        raw.unwrap_or_default().trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

fn build_error_tracking_config() -> Result<Option<ErrorTrackingConfig>> {
    let sentry_dsn = env_nonempty("FRONTEND_SENTRY_DSN");
    let bugsink_dsn = env_nonempty("FRONTEND_BUGSINK_DSN");

    let (dsn, provider) = match (sentry_dsn, bugsink_dsn) {
        (Some(_), Some(_)) => bail!(
            "FRONTEND_SENTRY_DSN and FRONTEND_BUGSINK_DSN are both set. They target the same SDK; \
             configure exactly one (or neither, to disable frontend error tracking)."
        ),
        (Some(dsn), None) => (dsn, "sentry"),
        (None, Some(dsn)) => (dsn, "bugsink"),
        (None, None) => return Ok(None),
    };

    let environment =
        env_nonempty("FRONTEND_SENTRY_ENVIRONMENT").unwrap_or_else(|| "production".into());
    let release = env_nonempty("FRONTEND_SENTRY_RELEASE");
    let traces_sample_rate = parse_sample_rate("FRONTEND_SENTRY_TRACES_SAMPLE_RATE")?;
    let replay = parse_bool("FRONTEND_SENTRY_REPLAY");

    Ok(Some(ErrorTrackingConfig {
        provider,
        dsn,
        environment,
        release,
        traces_sample_rate,
        replay,
    }))
}

fn env_nonempty(key: &str) -> Option<String> {
    env::var(key).ok().filter(|s| !s.is_empty())
}

fn parse_sample_rate(key: &str) -> Result<f32> {
    Ok(env_nonempty(key)
        .map(|s| s.parse::<f32>().with_context(|| format!("{key} must be a float")))
        .transpose()?
        .unwrap_or(0.0)
        .clamp(0.0, 1.0))
}

fn parse_bool(key: &str) -> bool {
    match env_nonempty(key) {
        Some(s) => matches!(s.to_lowercase().as_str(), "1" | "true" | "yes" | "on"),
        None => false,
    }
}

#[cfg(test)]
mod proxy_covers_tests {
    use super::flag_is_on;

    /// The default is off, and only an unambiguous value turns it on:
    /// an operator who mistypes should keep the behaviour they had,
    /// not silently start paying for every cover.
    #[test]
    fn only_a_clear_yes_turns_the_relay_on() {
        for (value, expected) in [
            ("true", true),
            ("TRUE", true),
            (" on ", true),
            ("1", true),
            ("yes", true),
            ("false", false),
            ("0", false),
            ("", false),
            ("maybe", false),
        ] {
            assert_eq!(flag_is_on(Some(value)), expected, "for {value:?}");
        }
        // Unset is the default, and the default is off.
        assert!(!flag_is_on(None));
    }
}
