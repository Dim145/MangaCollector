use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

/// SeaORM entity — genres stored as comma-separated string in DB
#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "user_libraries")]
pub struct Model {
    #[sea_orm(primary_key)]
    pub id: i32,
    pub created_on: chrono::DateTime<chrono::Utc>,
    pub modified_on: chrono::DateTime<chrono::Utc>,
    pub user_id: i32,
    pub mal_id: Option<i32>,
    pub name: String,
    pub volumes: i32,
    pub volumes_owned: i32,
    pub image_url_jpg: Option<String>,
    pub genres: Option<String>,
    /// MangaDex UUID when the entry was added from MangaDex or cross-linked
    /// during a merged search. Enables "refresh from MangaDex".
    pub mangadex_id: Option<String>,
    /// Free-text publisher (Glénat, Viz, Kodansha…). Trimmed +
    /// length-clamped before persistence; empty string maps to None.
    pub publisher: Option<String>,
    /// Free-text edition variant (Standard, Kanzenban, Deluxe…). Same
    /// validation contract as `publisher`.
    pub edition: Option<String>,
    /// 記憶 Kioku · Free-text personal review of the series as a
    /// whole. Distinct from per-volume `notes` — this is the user's
    /// reflection on the work, not a per-tome data field. Capped at
    /// 5 000 chars (mirrored in the textarea maxLength on the SPA).
    pub review: Option<String>,
    /// True iff `review` should be surfaced on the user's public
    /// profile. NOT enough on its own — the user must also have a
    /// `public_slug` set; the public-profile builder enforces both.
    pub review_public: bool,
    /// 作家 Sakka · FK reference into the normalised `authors` table.
    /// Single source of truth for the author / mangaka credit:
    ///   • Positive mal_id author → shared MAL row (user_id IS NULL)
    ///   • Negative mal_id author → custom row owned by this user
    /// NULL when the series has no recorded author yet. The previous
    /// schema had both `author` (text) and `author_mal_id` (soft FK)
    /// duplicated on every library row; this column replaces both.
    pub author_id: Option<i32>,
    /// 読 · Where the reader stands with the series as a whole:
    /// `planned` / `reading` / `paused` / `completed` / `dropped`, or
    /// NULL for "never started". Kept in step with the volume rows by
    /// `services::library::refresh_reading_progress` on every read flip;
    /// the user can override it by hand.
    pub reading_status: Option<String>,
    pub started_reading_at: Option<chrono::NaiveDate>,
    pub finished_reading_at: Option<chrono::NaiveDate>,
    /// Complete read-throughs so far. A re-read (`start_reread`) bumps
    /// it and clears every `read_at` so the emaki starts over.
    pub times_read: i32,
    /// 版 · Where the *edition on the shelf* stands, which is not what
    /// MyAnimeList tracks. `None` means "no opinion" and behaves
    /// exactly as before. See `PUBLICATION_STATUSES`.
    pub publication_status: Option<String>,
    /// 収 · Whether the reader is still collecting the series:
    /// `paused` / `dropped`, or NULL for Automatic (follow ownership).
    /// A pure override — it never touches volumes, ownership or reading
    /// data. See `COLLECTION_STATUSES`.
    pub collection_status: Option<String>,
}

/// The five reading states a series can be in, by hand or derived.
pub const READING_STATUSES: [&str; 5] = ["planned", "reading", "paused", "completed", "dropped"];

/// 版 · What the reader's own edition is doing, as opposed to the
/// Japanese original MAL reports. `ongoing` and `paused` still expect
/// volumes; `completed` and `stopped` do not, which is what the
/// calendar and the gap suggestions read.
pub const PUBLICATION_STATUSES: [&str; 4] = ["ongoing", "paused", "completed", "stopped"];

/// 収 · The two ways a reader can set a series aside. There is no value
/// for "collecting": that is NULL (Automatic), where Ongoing, Wishlist
/// and Complete keep following the tomes on the shelf.
pub const COLLECTION_STATUSES: [&str; 2] = ["paused", "dropped"];

/// Has the reader set the series aside, for now or for good? Such a
/// series is not "being collected" and not a wish either, so the
/// Ongoing and Wishlist views and the public wishlist leave it out.
pub fn collection_is_stopped(status: Option<&str>) -> bool {
    matches!(status, Some("paused") | Some("dropped"))
}

/// Has the reader stopped collecting this series for good? A dropped
/// series leaves the places that look forward — Upcoming, the calendar
/// and the nightly sweep — the way a closed edition does. A paused one
/// stays in them: it is expected back.
pub fn collection_is_dropped(status: Option<&str>) -> bool {
    matches!(status, Some("dropped"))
}

/// Is this edition finished, one way or the other? A series nobody will
/// print another volume of should not be advertised as nearly complete,
/// nor swept for upcoming releases.
pub fn edition_is_closed(status: Option<&str>) -> bool {
    matches!(status, Some("completed") | Some("stopped"))
}

/// Trim + lowercase + validate a reading status coming off the wire.
/// `None`, empty and whitespace-only mean "clear"; anything that is not
/// one of `READING_STATUSES` is a 400 rather than a silently ignored
/// field, so a typo in a client or a bundle is visible.
pub fn normalize_reading_status(
    raw: Option<String>,
) -> Result<Option<String>, crate::errors::AppError> {
    let Some(raw) = raw else { return Ok(None) };
    let value = raw.trim().to_ascii_lowercase();
    if value.is_empty() {
        return Ok(None);
    }
    if READING_STATUSES.contains(&value.as_str()) {
        Ok(Some(value))
    } else {
        Err(crate::errors::AppError::BadRequest(format!(
            "Unknown reading status '{raw}' (expected one of {}).",
            READING_STATUSES.join(", ")
        )))
    }
}

/// Same contract as `normalize_reading_status`, for the collection
/// override. `None`, empty and whitespace-only mean Automatic.
pub fn normalize_collection_status(
    raw: Option<String>,
) -> Result<Option<String>, crate::errors::AppError> {
    let Some(raw) = raw else { return Ok(None) };
    let value = raw.trim().to_ascii_lowercase();
    if value.is_empty() {
        return Ok(None);
    }
    if COLLECTION_STATUSES.contains(&value.as_str()) {
        Ok(Some(value))
    } else {
        Err(crate::errors::AppError::BadRequest(format!(
            "Unknown collection status '{raw}' (expected one of {}).",
            COLLECTION_STATUSES.join(", ")
        )))
    }
}

/// Same contract as `normalize_reading_status`, for the edition's own
/// status. Unknown values are a 400 rather than a silent drop: a client
/// that invents a state should hear about it.
pub fn normalize_publication_status(
    raw: Option<String>,
) -> Result<Option<String>, crate::errors::AppError> {
    let Some(raw) = raw else { return Ok(None) };
    let value = raw.trim().to_ascii_lowercase();
    if value.is_empty() {
        return Ok(None);
    }
    if PUBLICATION_STATUSES.contains(&value.as_str()) {
        Ok(Some(value))
    } else {
        Err(crate::errors::AppError::BadRequest(format!(
            "Unknown publication status '{raw}' (expected one of {}).",
            PUBLICATION_STATUSES.join(", ")
        )))
    }
}

/// Maximum byte length (after trim) for `publisher` / `edition`. Picked
/// to comfortably hold "Édition originale collector" or longest known
/// imprint names without letting a malicious client paste a megabyte.
pub const PUBLISHER_MAX_LEN: usize = 80;
/// 名 · A series title, in characters. MyAnimeList's longest run to a
/// couple of hundred (light-novel adaptations); this is the ceiling, not
/// a budget. Uncapped, a name could be a megabyte, stored once and sent
/// to every visitor of the profile, the comparison and the feed.
pub const SERIES_NAME_MAX_LEN: usize = 300;
pub const EDITION_MAX_LEN: usize = 60;
/// Per-row review cap. 5 000 chars holds a comfortable few paragraphs
/// while keeping the public profile rendering predictable. Mirrored in
/// the SPA's textarea maxLength.
pub const REVIEW_MAX_LEN: usize = 5_000;

/// Per-genre length cap and per-row count cap, used by `sanitize_genres`.
/// 40 chars is roomy enough for "Slice of Life" or "Comédie romantique"
/// without letting a megabyte of "spam" land in the column. 30 entries
/// covers the broadest MAL series (Naruto stops at ~14) with headroom
/// for user customs without bloating the comma-string.
pub const GENRE_MAX_LEN: usize = 40;
pub const GENRES_MAX_COUNT: usize = 30;

/// Trim + length-clamp + empty-to-None. Returned `None` means "unset
/// the field"; returned `Some(_)` is guaranteed to be a non-empty
/// string of at most `max_len` chars. Length is measured in characters
/// (not bytes) so multi-byte UTF-8 (é, 限, …) doesn't count double.
pub fn sanitize_label(value: Option<String>, max_len: usize) -> Option<String> {
    let v = value?.trim().to_string();
    if v.is_empty() {
        return None;
    }
    let truncated: String = v.chars().take(max_len).collect();
    Some(truncated)
}

/// Same contract as `sanitize_label`, applied per entry, plus:
///   - drop empties
///   - dedup case-sensitive while preserving first-seen order
///   - clamp the total count to `GENRES_MAX_COUNT`
///
/// Returns the sanitized vector. Caller decides whether to persist as
/// the comma-joined `genres` column (`Vec::is_empty()` → empty string,
/// rendered as `Option::<String>::None` upstream).
pub fn sanitize_genres(values: Vec<String>) -> Vec<String> {
    // Pre-allocate the constant upper bound (`GENRES_MAX_COUNT`) rather
    // than `values.len().min(GENRES_MAX_COUNT)`. The two were
    // arithmetically equivalent — the loop below enforces the same cap
    // via `out.len() >= GENRES_MAX_COUNT` — but CodeQL's
    // `rust/uncontrolled-allocation-size` taint tracker doesn't propagate
    // `.min()` as a sink-side bound, so it flagged `values.len()` as a
    // user-controlled allocation size. Allocating the constant directly
    // removes the user-input source from the data flow entirely. Cost: a
    // few bytes of unused capacity when the input has fewer than 30
    // entries (the common case) — negligible vs. a Vec<String> reallocation.
    let mut out: Vec<String> = Vec::with_capacity(GENRES_MAX_COUNT);
    for raw in values {
        let trimmed: String = raw.trim().chars().take(GENRE_MAX_LEN).collect();
        if trimmed.is_empty() {
            continue;
        }
        if out.iter().any(|x| x == &trimmed) {
            continue;
        }
        out.push(trimmed);
        if out.len() >= GENRES_MAX_COUNT {
            break;
        }
    }
    out
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}

/// 作家 · Embedded author summary on a LibraryEntry. Carries just
/// enough info for the SPA to render the byline ("by X") and link
/// to the author's monograph page. The full bio/photo lives on the
/// authors table and is fetched on demand by /api/authors/{mal_id}.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthorRef {
    /// Synthetic FK target — the authors.id PK. Lets the frontend
    /// match library rows to author detail without round-tripping
    /// the user_id (the route already implies the caller).
    pub id: i32,
    /// Routing identifier for the author detail page. Positive for
    /// shared MAL rows, negative for custom rows.
    pub mal_id: i32,
    pub name: String,
}

/// API response shape — genres as Vec<String>, author embedded as
/// a small reference object built by JOIN-in-memory.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LibraryEntry {
    pub id: i32,
    pub created_on: chrono::DateTime<chrono::Utc>,
    pub modified_on: chrono::DateTime<chrono::Utc>,
    pub user_id: i32,
    pub mal_id: Option<i32>,
    pub name: String,
    pub volumes: i32,
    pub volumes_owned: i32,
    pub image_url_jpg: Option<String>,
    pub genres: Vec<String>,
    pub mangadex_id: Option<String>,
    pub publisher: Option<String>,
    pub edition: Option<String>,
    pub review: Option<String>,
    pub review_public: bool,
    /// 読 · Reading progression — see `Model`.
    pub reading_status: Option<String>,
    pub started_reading_at: Option<chrono::NaiveDate>,
    pub finished_reading_at: Option<chrono::NaiveDate>,
    pub times_read: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publication_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collection_status: Option<String>,
    /// Embedded author summary — None when the row has no recorded
    /// author OR when the FK target was deleted. Constructed by the
    /// service layer's enrichment pass (single batched lookup over
    /// `authors WHERE id IN (collected_ids)`) — `From<Model>`
    /// produces None and lets the caller fill it in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<AuthorRef>,
}

impl From<Model> for LibraryEntry {
    fn from(row: Model) -> Self {
        let genres = row
            .genres
            .as_deref()
            .unwrap_or("")
            .split(',')
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect();

        LibraryEntry {
            id: row.id,
            created_on: row.created_on,
            modified_on: row.modified_on,
            user_id: row.user_id,
            mal_id: row.mal_id,
            name: row.name,
            volumes: row.volumes,
            volumes_owned: row.volumes_owned,
            image_url_jpg: row.image_url_jpg,
            genres,
            mangadex_id: row.mangadex_id,
            publisher: row.publisher,
            edition: row.edition,
            review: row.review,
            review_public: row.review_public,
            reading_status: row.reading_status,
            started_reading_at: row.started_reading_at,
            finished_reading_at: row.finished_reading_at,
            times_read: row.times_read,
            publication_status: row.publication_status,
            collection_status: row.collection_status,
            // Author is filled in by the service layer's enrichment
            // pass — `From<Model>` alone can't JOIN. Default None
            // here; the listing services collect distinct author_ids,
            // batch-lookup, then attach AuthorRef.
            author: None,
        }
    }
}

/// Build a LibraryEntry from a Model AND a pre-resolved author map.
/// Single-row paths (add/update) call this directly; bulk paths
/// (`get_user_library`) iterate after a single batched author fetch.
pub fn entry_with_author(
    row: Model,
    author_lookup: &std::collections::HashMap<i32, AuthorRef>,
) -> LibraryEntry {
    let author = row.author_id.and_then(|id| author_lookup.get(&id)).cloned();
    let mut entry: LibraryEntry = row.into();
    entry.author = author;
    entry
}

/// Request body for adding a manga to the library
#[derive(Debug, Deserialize)]
pub struct AddLibraryRequest {
    pub mal_id: Option<i32>,
    pub name: String,
    pub volumes: i32,
    pub volumes_owned: Option<i32>,
    pub image_url_jpg: Option<String>,
    pub genres: Option<Vec<String>>,
    /// Optional MangaDex cross-reference. Present when the client picked a
    /// result that the merged search resolved against both sources.
    #[serde(default)]
    pub mangadex_id: Option<String>,
    /// Optional editorial metadata (publisher / edition variant) — the
    /// scan flow extracts these from Google Books and pre-fills them
    /// when first registering the series. Both run through
    /// `sanitize_label` server-side, so a pasted megabyte is clamped.
    #[serde(default)]
    pub publisher: Option<String>,
    #[serde(default)]
    pub edition: Option<String>,
    /// 作家 · Optional MAL author id, surfaced by the MAL search
    /// result when the picked manga ships with an author credit.
    /// When present and positive, the service eagerly resolves it
    /// to an `authors.id` (cache-aside via Jikan) and writes the
    /// FK on the freshly-inserted row, so the user sees the author
    /// on the manga page without first triggering a "refresh from
    /// MAL". Absent / null / non-positive values leave `author_id`
    /// NULL — the existing refresh path will populate it later.
    #[serde(default)]
    pub author_mal_id: Option<i32>,
}

/// Request body for adding an entry sourced from MangaDex (no MAL id).
/// Mirrors the shape returned by `/api/external/search` so the client can
/// post the selected result back mostly as-is, plus the user-provided
/// volume count.
#[derive(Debug, Deserialize)]
pub struct AddFromMangadexRequest {
    pub mangadex_id: String,
    pub name: String,
    pub volumes: i32,
    pub volumes_owned: Option<i32>,
    pub image_url_jpg: Option<String>,
    pub genres: Option<Vec<String>>,
}

/// Request body for a custom library entry
#[derive(Debug, Deserialize)]
pub struct AddCustomRequest {
    pub name: String,
    pub volumes: i32,
    pub volumes_owned: Option<i32>,
    pub genres: Option<Vec<String>>,
    /// 叢 · What a catalogue already knew about the book the reader
    /// scanned. All optional: the hand-typed form sends none of them,
    /// and a series created from a barcode sends what the ISBN chain
    /// found, so the reader does not retype a publisher a library
    /// catalogue just told us. The cover goes through the same
    /// allow-list as every other poster URL.
    #[serde(default)]
    pub image_url_jpg: Option<String>,
    #[serde(default)]
    pub publisher: Option<String>,
    #[serde(default)]
    pub edition: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
}

/// Request body for the `PATCH /library/:mal_id` endpoint.
///
/// Every field is optional and applied only when present, so a client
/// can update a single attribute (e.g. just the publisher) without
/// echoing back the whole row. `volumes` was the original — and only —
/// field; we kept the route shape and grew the body.
///
/// `publisher` / `edition` carry an `Option<String>`:
///   - field omitted → leave the column untouched
///   - `Some("")`    → unset (handled by `sanitize_label` before save)
///   - `Some(text)`  → trim + clamp to `PUBLISHER_MAX_LEN` / `EDITION_MAX_LEN`
// `Default` so a caller with one field to change (the MCP
// `set_reading_state` tool) can build the patch without spelling out ten
// `None`s — every field is already an `Option`, so the derive is exactly
// "touch nothing".
#[derive(Debug, Default, Deserialize)]
pub struct UpdateLibraryRequest {
    pub volumes: Option<i32>,
    /// Use `Option<Option<String>>` via custom serde so the client can
    /// distinguish "field absent" from "field present and explicitly
    /// null". In practice we treat `Some(None)` and `Some(Some(""))`
    /// identically: clear the column. `None` means "leave alone".
    #[serde(default, deserialize_with = "deserialize_optional_field")]
    pub publisher: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_optional_field")]
    pub edition: Option<Option<String>>,
    /// Replace the whole genres list. Editing genres post-creation is
    /// only allowed for **custom rows** — i.e. `mal_id < 0` AND
    /// `mangadex_id IS NULL`. Rows that have either an upstream MAL or
    /// MangaDex link silently ignore this field, because letting the
    /// user diverge from upstream without an override-tracking schema
    /// would make the next `refresh-from-*` clobber the edits without
    /// warning. The handler enforces the gate.
    ///
    /// Three-state shape (`Option<Option<Vec<String>>>`) so the client
    /// can send `null` to clear all genres on a custom row.
    #[serde(default, deserialize_with = "deserialize_optional_genres")]
    pub genres: Option<Option<Vec<String>>>,
    /// 記憶 · Personal review on the series. Three-state via
    /// `Option<Option<String>>` exactly like `publisher` / `edition`:
    ///   - field absent → leave the column untouched
    ///   - `null` or `""` → clear the review
    ///   - non-empty string → trim, clamp to `REVIEW_MAX_LEN`, persist
    #[serde(default, deserialize_with = "deserialize_optional_field")]
    pub review: Option<Option<String>>,
    /// `Some(true)`/`Some(false)` flips visibility, `None` leaves
    /// alone. Plain `Option<bool>` (not nested) — the public flag is
    /// boolean-valued, no "absent vs. null" distinction needed.
    pub review_public: Option<bool>,
    /// 作家 · Manual author override. Three-state shape mirrors
    /// publisher/edition: omitted/null/value → leave/clear/set. The
    /// service layer resolves the typed name to an `author_id`,
    /// auto-creating a per-user custom row (negative mal_id) when no
    /// existing author matches the trimmed name (case-insensitive).
    /// Length-clamped at `AUTHOR_NAME_MAX_LEN` (160 chars) inside the
    /// resolver.
    #[serde(default, deserialize_with = "deserialize_optional_field")]
    pub author: Option<Option<String>>,
    /// 読 · Reading progression, three-state like `publisher`:
    /// omitted → leave, `null`/"" → clear, value → validate + set.
    #[serde(default, deserialize_with = "deserialize_optional_field")]
    pub reading_status: Option<Option<String>>,
    /// 版 · The edition's own status — see `PUBLICATION_STATUSES`.
    #[serde(default, deserialize_with = "deserialize_optional_field")]
    pub publication_status: Option<Option<String>>,
    /// 収 · The collection override, three-state like `publisher`:
    /// omitted → leave, `null`/"" → back to Automatic, value → validate + set.
    #[serde(default, deserialize_with = "deserialize_optional_field")]
    pub collection_status: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_optional_date")]
    pub started_reading_at: Option<Option<chrono::NaiveDate>>,
    #[serde(default, deserialize_with = "deserialize_optional_date")]
    pub finished_reading_at: Option<Option<chrono::NaiveDate>>,
    /// Plain `Option<i32>` — a count has no "clear" state, 0 is it.
    pub times_read: Option<i32>,
}

impl UpdateLibraryRequest {
    /// Does the patch carry anything for the library row itself, as
    /// opposed to the tome count alone? Both write paths ask this to skip
    /// a round-trip (and the realtime fan-out) for a patch that changes
    /// nothing.
    ///
    /// The destructuring is exhaustive on purpose: a field added to the
    /// request without being listed here stops compiling, instead of
    /// becoming a patch that is saved and never announced to the reader's
    /// other devices (as `publication_status` was).
    pub fn touches_row(&self) -> bool {
        let Self {
            volumes: _,
            publisher,
            edition,
            genres,
            review,
            review_public,
            author,
            reading_status,
            publication_status,
            collection_status,
            started_reading_at,
            finished_reading_at,
            times_read,
        } = self;
        publisher.is_some()
            || edition.is_some()
            || genres.is_some()
            || review.is_some()
            || review_public.is_some()
            || author.is_some()
            || reading_status.is_some()
            || publication_status.is_some()
            || collection_status.is_some()
            || started_reading_at.is_some()
            || finished_reading_at.is_some()
            || times_read.is_some()
    }
}

/// Three-state deserializer for `YYYY-MM-DD` dates.
fn deserialize_optional_date<'de, D>(
    deserializer: D,
) -> Result<Option<Option<chrono::NaiveDate>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<chrono::NaiveDate>::deserialize(deserializer).map(Some)
}

/// Three-state deserializer: omitted / null / value. Lets the handler
/// detect "the client wants to clear this column" (null) vs "the
/// client didn't touch this column" (omitted). Without it, both
/// collapse into `None` and we can't tell them apart.
fn deserialize_optional_field<'de, D>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

/// Same three-state pattern, but for the `genres` field which carries a
/// `Vec<String>` instead of a `String`.
fn deserialize_optional_genres<'de, D>(
    deserializer: D,
) -> Result<Option<Option<Vec<String>>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<Vec<String>>::deserialize(deserializer).map(Some)
}

#[cfg(test)]
mod reading_status_tests {
    use super::*;

    #[test]
    fn accepts_the_five_states_whatever_the_case_or_padding() {
        for raw in ["reading", " Completed ", "PAUSED", "dropped", "planned"] {
            let out = normalize_reading_status(Some(raw.to_string()))
                .unwrap()
                .unwrap();
            assert!(READING_STATUSES.contains(&out.as_str()), "{raw} → {out}");
        }
    }

    #[test]
    fn empty_means_clear() {
        assert_eq!(normalize_reading_status(None).unwrap(), None);
        assert_eq!(normalize_reading_status(Some("".into())).unwrap(), None);
        assert_eq!(normalize_reading_status(Some("   ".into())).unwrap(), None);
    }

    #[test]
    fn anything_else_is_a_bad_request() {
        assert!(matches!(
            normalize_reading_status(Some("binge".into())),
            Err(crate::errors::AppError::BadRequest(_))
        ));
    }
}

#[cfg(test)]
mod publication_status_tests {
    use super::{PUBLICATION_STATUSES, edition_is_closed, normalize_publication_status};

    /*
     * 版 · The status of the reader's own edition, which is not what
     * MyAnimeList tracks. Two things are pinned here: the vocabulary a
     * client may send, and which of those values mean "no more volumes
     * are coming" — the calendar and the nightly sweep both read that
     * answer, so getting it wrong either announces a volume nobody will
     * print or silently stops announcing one that is.
     */

    #[test]
    fn accepts_the_four_states_and_clears_on_empty() {
        for state in PUBLICATION_STATUSES {
            assert_eq!(
                normalize_publication_status(Some(state.to_string())).unwrap(),
                Some(state.to_string())
            );
        }
        // Case and padding are the client's business, not ours.
        assert_eq!(
            normalize_publication_status(Some("  Completed ".into())).unwrap(),
            Some("completed".into())
        );
        // Empty means "no opinion", which is the default state.
        assert_eq!(normalize_publication_status(Some("".into())).unwrap(), None);
        assert_eq!(
            normalize_publication_status(Some("   ".into())).unwrap(),
            None
        );
        assert_eq!(normalize_publication_status(None).unwrap(), None);
    }

    #[test]
    fn refuses_a_state_it_does_not_know() {
        // Loudly, not silently: a client that invents a state would
        // otherwise see it accepted and dropped.
        for invented in ["finished", "en cours", "cancelled", "ongoing "] {
            let out = normalize_publication_status(Some(invented.to_string()));
            if invented.trim() == "ongoing" {
                assert!(out.is_ok(), "{invented:?} is just padded");
                continue;
            }
            assert!(out.is_err(), "{invented:?} should be refused");
        }
    }

    #[test]
    fn only_completed_and_stopped_close_an_edition() {
        assert!(edition_is_closed(Some("completed")));
        assert!(edition_is_closed(Some("stopped")));
        // Still expecting volumes — the sweep must keep looking.
        assert!(!edition_is_closed(Some("ongoing")));
        assert!(!edition_is_closed(Some("paused")));
        // No opinion behaves exactly as before the column existed.
        assert!(!edition_is_closed(None));
    }
}

#[cfg(test)]
mod collection_status_tests {
    use super::{
        COLLECTION_STATUSES, collection_is_dropped, collection_is_stopped,
        normalize_collection_status,
    };

    #[test]
    fn accepts_both_states_and_clears_on_empty() {
        for state in COLLECTION_STATUSES {
            assert_eq!(
                normalize_collection_status(Some(state.to_string())).unwrap(),
                Some(state.to_string())
            );
        }
        assert_eq!(
            normalize_collection_status(Some("  Dropped ".into())).unwrap(),
            Some("dropped".into())
        );
        // Empty means Automatic, which is the default state.
        assert_eq!(normalize_collection_status(Some("".into())).unwrap(), None);
        assert_eq!(
            normalize_collection_status(Some("  ".into())).unwrap(),
            None
        );
        assert_eq!(normalize_collection_status(None).unwrap(), None);
    }

    #[test]
    fn refuses_a_state_it_does_not_know() {
        // "automatic" is the absence of a value, not a value: a client
        // that sends the word is told so instead of storing it.
        for invented in ["automatic", "collecting", "stopped", "on hold"] {
            assert!(
                normalize_collection_status(Some(invented.to_string())).is_err(),
                "{invented:?} should be refused"
            );
        }
    }

    #[test]
    fn paused_and_dropped_are_both_stopped() {
        assert!(collection_is_stopped(Some("paused")));
        assert!(collection_is_stopped(Some("dropped")));
        assert!(!collection_is_stopped(None));
    }

    #[test]
    fn only_dropped_is_dropped() {
        assert!(collection_is_dropped(Some("dropped")));
        // Paused is expected back, so the forward-looking surfaces
        // (Upcoming, the calendar, the sweep) keep it.
        assert!(!collection_is_dropped(Some("paused")));
        assert!(!collection_is_dropped(None));
    }
}

#[cfg(test)]
mod update_request_tests {
    use super::UpdateLibraryRequest;

    fn patch(json: serde_json::Value) -> UpdateLibraryRequest {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn an_empty_patch_touches_no_row() {
        assert!(!patch(serde_json::json!({})).touches_row());
        // The tome count alone is the volumes path's business.
        assert!(!patch(serde_json::json!({ "volumes": 12 })).touches_row());
    }

    /// Regression: a patch carrying only `publication_status` used to be
    /// judged empty by the realtime guard, so the write landed and the
    /// reader's other devices were never told to refetch.
    #[test]
    fn every_row_field_counts_alone_including_the_two_edition_statuses() {
        for body in [
            serde_json::json!({ "publisher": "Glénat" }),
            serde_json::json!({ "edition": null }),
            serde_json::json!({ "genres": ["Action"] }),
            serde_json::json!({ "review": "" }),
            serde_json::json!({ "review_public": true }),
            serde_json::json!({ "author": "Oda" }),
            serde_json::json!({ "reading_status": "paused" }),
            serde_json::json!({ "publication_status": "stopped" }),
            serde_json::json!({ "publication_status": null }),
            serde_json::json!({ "collection_status": "dropped" }),
            serde_json::json!({ "collection_status": "" }),
            serde_json::json!({ "collection_status": null }),
            serde_json::json!({ "started_reading_at": "2026-01-02" }),
            serde_json::json!({ "finished_reading_at": null }),
            serde_json::json!({ "times_read": 2 }),
        ] {
            assert!(patch(body.clone()).touches_row(), "{body} should count");
        }
    }

    #[test]
    fn collection_status_distinguishes_absent_from_clear() {
        assert!(patch(serde_json::json!({})).collection_status.is_none());
        assert_eq!(
            patch(serde_json::json!({ "collection_status": null })).collection_status,
            Some(None)
        );
        assert_eq!(
            patch(serde_json::json!({ "collection_status": "paused" })).collection_status,
            Some(Some("paused".to_string()))
        );
    }
}
