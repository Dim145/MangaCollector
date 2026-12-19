use chrono::Utc;
use rust_decimal::Decimal;
use sea_orm::sea_query::{Expr, ExprTrait, OnConflict};
use sea_orm::{
    AccessMode, ActiveModelTrait, ColumnTrait, ConnectionTrait, DbBackend, DbErr, EntityTrait,
    IsolationLevel, QueryFilter, QuerySelect, Set, Statement, TransactionTrait,
};

use crate::db::Db;
use crate::errors::AppError;
use crate::models::activity::event_types;
use crate::models::coffret::STORE_MAX_LEN;
use crate::models::follow::{self, Entity as FollowEntity};
use crate::models::library::{self as library_mod, Entity as LibraryEntity, sanitize_label};
use crate::models::user::{self as user_mod, Entity as UserEntity};
use crate::models::volume::{
    self, ActiveLoan, ActiveModel, BorrowedVolume, EXTRA_COPIES_MAX, Entity as VolumeEntity,
    LOAN_BORROWER_MAX_CHARS, LOCATION_MAX_LEN, LoanPatch, NOTE_MAX_CHARS, PhysicalPatch, Volume,
    normalize_condition,
};
use crate::services::activity;

/// Trim, truncate to NOTE_MAX_CHARS, and collapse empty strings to
/// NULL. Truncation is silent — the client enforces the same cap
/// with a live counter, so a payload exceeding it is either a stale
/// outbox replay or a misbehaving caller.
fn normalise_note(input: String) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        None
    } else if trimmed.chars().count() > NOTE_MAX_CHARS {
        Some(trimmed.chars().take(NOTE_MAX_CHARS).collect())
    } else {
        Some(trimmed.to_string())
    }
}

/// 差 · The reader's volume revision: the number the last insert or
/// update of one of their volumes was stamped with (0 before any). Kept
/// by a database trigger — see `20261011120000_volume_sync_rev.sql`.
pub async fn current_rev<C: ConnectionTrait>(db: &C, user_id: i32) -> Result<i64, AppError> {
    let row = db
        .query_one_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "SELECT rev FROM user_volume_revs WHERE user_id = $1",
            [user_id.into()],
        ))
        .await?;
    Ok(row
        .map(|r| r.try_get::<i64>("", "rev"))
        .transpose()?
        .unwrap_or(0))
}

/// Every volume of the reader, and the revision they were read at — in
/// one snapshot, so a write landing in between cannot be counted in the
/// revision without being in the rows.
pub async fn snapshot_for_user(db: &Db, user_id: i32) -> Result<(i64, Vec<Volume>), AppError> {
    let txn = db
        .begin_with_config(
            Some(IsolationLevel::RepeatableRead),
            Some(AccessMode::ReadOnly),
        )
        .await?;
    let rev = current_rev(&txn, user_id).await?;
    let volumes = VolumeEntity::find()
        .filter(volume::Column::UserId.eq(user_id))
        .all(&txn)
        .await?;
    txn.commit().await?;
    Ok((rev, volumes))
}

/// What changed in the reader's volumes since revision `since`.
#[derive(Debug, serde::Serialize)]
pub struct VolumeDelta {
    /// The revision to ask from next time.
    pub rev: i64,
    /// Rows inserted or updated after `since`.
    pub changed: Vec<Volume>,
    /// Every id that exists now — a row the device holds and this does
    /// not list was deleted.
    pub ids: Vec<i32>,
}

/// The delta behind `GET /api/user/volume?since=`, read in one snapshot
/// like `snapshot_for_user`.
pub async fn delta_for_user(db: &Db, user_id: i32, since: i64) -> Result<VolumeDelta, AppError> {
    let txn = db
        .begin_with_config(
            Some(IsolationLevel::RepeatableRead),
            Some(AccessMode::ReadOnly),
        )
        .await?;
    let rev = current_rev(&txn, user_id).await?;
    let changed = VolumeEntity::find()
        .filter(volume::Column::UserId.eq(user_id))
        .filter(volume::Column::SyncRev.gt(since))
        .all(&txn)
        .await?;
    let ids: Vec<i32> = VolumeEntity::find()
        .select_only()
        .column(volume::Column::Id)
        .filter(volume::Column::UserId.eq(user_id))
        .into_tuple()
        .all(&txn)
        .await?;
    txn.commit().await?;
    Ok(VolumeDelta { rev, changed, ids })
}

pub async fn get_all_for_user_by_mal_id(
    db: &Db,
    user_id: i32,
    mal_id: i32,
) -> Result<Vec<Volume>, AppError> {
    VolumeEntity::find()
        .filter(volume::Column::UserId.eq(user_id))
        .filter(volume::Column::MalId.eq(mal_id))
        .all(db)
        .await
        .map_err(AppError::from)
}

/// 来 · Force-zero the "I have this" axes when the row is upcoming.
///
/// A future-dated announcement can't be owned, read, or marked
/// collector. Coerced silently (not 400) so a stale outbox entry
/// replayed after the announcement landed doesn't jam the sync
/// loop. Returns `(owned, collector, read)`.
fn coerce_upcoming_flags(
    is_upcoming: bool,
    owned: bool,
    collector: bool,
    read: Option<bool>,
) -> (bool, bool, Option<bool>) {
    if is_upcoming {
        (false, false, Some(false))
    } else {
        (owned, collector, read)
    }
}

/// Three-way reading-status semantics:
///   • `None`        → leave the column alone
///   • `Some(true)`  → stamp NOW iff currently NULL (preserves the
///                     original read date across toggles)
///   • `Some(false)` → clear to NULL
fn apply_read_transition<E>(
    query: sea_orm::UpdateMany<E>,
    read: Option<bool>,
    existing: Option<&volume::Model>,
    now: chrono::DateTime<chrono::Utc>,
) -> sea_orm::UpdateMany<E>
where
    E: EntityTrait<Column = volume::Column>,
{
    match read {
        None => query,
        Some(true) => {
            let already_read = existing.and_then(|r| r.read_at).is_some();
            if already_read {
                query
            } else {
                query.col_expr(volume::Column::ReadAt, now.into())
            }
        }
        Some(false) => query.col_expr(
            volume::Column::ReadAt,
            sea_orm::sea_query::Expr::value(Option::<chrono::DateTime<chrono::Utc>>::None),
        ),
    }
}

/// 預け · Auto-clear the loan triplet when ownership transitions
/// from owned → unowned. A volume the user no longer owns can't
/// logically still be on loan; without this clear, the loan would
/// stay stuck in the DB invisible to the loan UI (the LoanChip is
/// gated on `ownedStatus`).
fn auto_clear_loan_if_unown<E>(
    query: sea_orm::UpdateMany<E>,
    was_owned: bool,
    owned: bool,
) -> sea_orm::UpdateMany<E>
where
    E: EntityTrait<Column = volume::Column>,
{
    // Named rather than inlined: clippy 1.94's `nonminimal_bool` rejects
    // the nested negation and would have it as `!was_owned || owned`,
    // which says nothing about what is going on. The transition is the
    // point, so it gets a name.
    let became_unowned = was_owned && !owned;
    if !became_unowned {
        return query;
    }
    query
        .col_expr(
            volume::Column::LoanedTo,
            sea_orm::sea_query::Expr::value(Option::<String>::None),
        )
        .col_expr(
            volume::Column::LoanStartedAt,
            sea_orm::sea_query::Expr::value(
                Option::<chrono::DateTime<chrono::Utc>>::None,
            ),
        )
        .col_expr(
            volume::Column::LoanDueAt,
            sea_orm::sea_query::Expr::value(
                Option::<chrono::DateTime<chrono::Utc>>::None,
            ),
        )
        .col_expr(
            volume::Column::LoanedToUserId,
            sea_orm::sea_query::Expr::value(Option::<i32>::None),
        )
}

// 9 positional args — acknowledged. Wrapping in a struct here would
// require touching every caller (handler + activity emitter + test
// fixture); the call site is also internal, never user-facing API.
// The named record is the *contract* in models::volume::PatchVolume,
// this fn is the dispatcher behind it.
#[allow(clippy::too_many_arguments)]
pub async fn update_by_id(
    db: &Db,
    activity_buffer: &crate::services::activity_coalescer::ActivityCoalescer,
    id: i32,
    user_id: i32,
    owned: bool,
    price: Option<Decimal>,
    store: Option<String>,
    collector: bool,
    read: Option<bool>,
    // `None` leaves the note column untouched.
    notes: Option<String>,
) -> Result<VolumeUpdateOutcome, AppError> {
    // Idempotent on two axes — a row that no longer exists (offline
    // outbox replay after deletion) and a row that exists under
    // another user (IDOR attempt or stale client state). Both paths
    // return Ok without touching the DB. The caller doesn't need to
    // distinguish, and we never leak existence info.
    let now = Utc::now();
    let store = sanitize_label(store, STORE_MAX_LEN);

    let existing = VolumeEntity::find()
        .filter(volume::Column::Id.eq(id))
        .filter(volume::Column::UserId.eq(user_id))
        .one(db)
        .await
        .map_err(AppError::from)?;
    // Captured before `existing` is destructured further down; handed
    // back so the handler can scope its realtime event to the series.
    let series_id = existing.as_ref().and_then(|r| r.mal_id);

    let is_upcoming = existing
        .as_ref()
        .and_then(|r| r.release_date)
        .map(|d| d > now)
        .unwrap_or(false);
    let (owned, collector, read) = coerce_upcoming_flags(is_upcoming, owned, collector, read);

    // Second-line authz: scope the UPDATE itself by (id, user_id).
    // Even if `existing` were wrong somehow, the DB refuses to touch
    // rows owned by anyone else.
    let mut query = VolumeEntity::update_many()
        .filter(volume::Column::Id.eq(id))
        .filter(volume::Column::UserId.eq(user_id))
        .col_expr(volume::Column::Owned, owned.into())
        .col_expr(
            volume::Column::Price,
            price.map_or_else(
                || sea_orm::sea_query::Expr::value(Option::<Decimal>::None),
                sea_orm::sea_query::Expr::value,
            ),
        )
        .col_expr(
            volume::Column::Store,
            store.map_or_else(
                || sea_orm::sea_query::Expr::value(Option::<String>::None),
                sea_orm::sea_query::Expr::value,
            ),
        )
        .col_expr(volume::Column::Collector, collector.into())
        .col_expr(volume::Column::ModifiedOn, now.into());

    // Conditional write so a stale outbox replay of an unrelated
    // partial PATCH (price-only) can't accidentally wipe a note
    // set by a later request that already landed.
    if let Some(raw_note) = notes {
        let normalised = normalise_note(raw_note);
        query = query.col_expr(
            volume::Column::Notes,
            normalised.map_or_else(
                || sea_orm::sea_query::Expr::value(Option::<String>::None),
                sea_orm::sea_query::Expr::value,
            ),
        );
    }

    query = apply_read_transition(query, read, existing.as_ref(), now);

    let was_owned = existing.as_ref().is_some_and(|r| r.owned);
    // Read off the row that is about to be overwritten. A missing row
    // (idempotent replay) flips nothing.
    let owned_changed = existing.as_ref().is_some_and(|r| r.owned != owned);
    query = auto_clear_loan_if_unown(query, was_owned, owned);
    // 飛 · Skipping a tome is a decision about one you do not have.
    // Owning it answers the question, so an owned row is wanted again.
    // Without this the row keeps `wanted = false` for good — the drawer
    // hides the toggle once a tome is owned — and the completion maths
    // then counts the copy in `volumes_owned` while leaving it out of
    // the target, so a series with a real hole reads as finished.
    if owned {
        query = query.col_expr(volume::Column::Wanted, true.into());
    }

    query.exec(db).await.map_err(AppError::from)?;

    // 預け · An un-owned tome cannot stay on loan (see the auto-clear
    // above) — the ledger gets its return too.
    if was_owned && !owned && existing.as_ref().is_some_and(|r| r.loaned_to.is_some()) {
        crate::services::loan_history::close_open(db, id, now).await?;
    }

    // 読 · A read/unread flip may move the series' reading progression
    // (started, completed, back to reading). Derived here so every
    // path — drawer toggle, offline replay — keeps it honest.
    let mut library_changed = false;
    if read.is_some()
        && let Some(mal) = series_id
    {
        library_changed =
            crate::services::library::refresh_reading_progress(db, user_id, mal).await?;
    }

    // Log ownership transitions only — price/store edits alone don't produce
    // an activity entry.
    if let Some(prev) = existing
        && prev.owned != owned {
            let mal_id = prev.mal_id.unwrap_or(0);
            // Series name is a nice-to-have for the activity feed —
            // failing to fetch it shouldn't block the ownership flip,
            // but we do want operator visibility when it happens,
            // otherwise the feed degrades to "unknown series" entries
            // and the cause is invisible.
            let series_name = match LibraryEntity::find()
                .filter(library_mod::Column::UserId.eq(prev.user_id))
                .filter(library_mod::Column::MalId.eq(mal_id))
                .one(db)
                .await
            {
                Ok(opt) => opt.map(|r| r.name),
                Err(err) => {
                    tracing::warn!(
                        %err,
                        user_id = prev.user_id,
                        mal_id,
                        "update_by_id: series-name lookup for activity log failed"
                    );
                    None
                }
            };

            // Routed through the coalescer: a rapid undo within
            // the buffer window cancels both events instead of
            // surfacing them as a noise pair in the feed.
            activity_buffer
                .record(
                    prev.user_id,
                    if owned {
                        event_types::VOLUME_OWNED
                    } else {
                        event_types::VOLUME_UNOWNED
                    },
                    Some(mal_id),
                    Some(prev.vol_num),
                    series_name,
                    None,
                )
                .await;
        }

    Ok(VolumeUpdateOutcome {
        series_id,
        library_changed,
        owned_changed,
    })
}

/// What `update_by_id` touched, so the caller can scope its realtime
/// events and repair what the write knocked out of date: the series the
/// volume belongs to, whether the library row itself moved (reading
/// progression), and whether ownership flipped.
#[derive(Debug, Clone, Copy, Default)]
pub struct VolumeUpdateOutcome {
    pub series_id: Option<i32>,
    pub library_changed: bool,
    /// The `owned` flag actually flipped on an existing row — so the
    /// library's denormalised `volumes_owned` counter is now one out
    /// and has to be re-derived. A price or note edit leaves it false.
    pub owned_changed: bool,
}

/// 物 · Apply the physical-copy fields of a PATCH: condition (validated),
/// location (trimmed / clamped / empty → NULL), extra copies (0..=99),
/// the purchase date, the price and the store, each only when present.
/// A field that is absent from the patch is not in the UPDATE at all, so
/// it keeps whatever the row holds. Same (id, user_id) gate as every
/// other volume write; a missing row is a silent Ok.
pub async fn set_physical_details(
    db: &Db,
    id: i32,
    user_id: i32,
    patch: PhysicalPatch,
) -> Result<(), AppError> {
    if patch.is_empty() {
        return Ok(());
    }
    let Some(existing) = VolumeEntity::find()
        .filter(volume::Column::Id.eq(id))
        .filter(volume::Column::UserId.eq(user_id))
        .one(db)
        .await
        .map_err(AppError::from)?
    else {
        return Ok(());
    };
    let owns_a_copy = existing.owned;
    let mut active: ActiveModel = existing.into();
    if let Some(flag) = patch.wanted {
        // The same invariant as the upsert above, on the path that
        // could otherwise undo it: the drawer sends the whole physical
        // block, so a tome skipped long ago and bought since would
        // arrive carrying `wanted: false` beside its new grade.
        active.wanted = Set(flag || owns_a_copy);
    }
    if let Some(flag) = patch.has_obi {
        active.has_obi = Set(flag);
    }
    if let Some(flag) = patch.has_jacket {
        active.has_jacket = Set(flag);
    }
    if let Some(flag) = patch.has_slipcase {
        active.has_slipcase = Set(flag);
    }
    if let Some(raw) = patch.condition {
        active.condition = Set(normalize_condition(raw)?);
    }
    if let Some(raw) = patch.location {
        // 棚 · A place typed on a tome is a place — register it.
        let clean = sanitize_label(raw, LOCATION_MAX_LEN);
        if let Some(name) = clean.as_deref() {
            crate::services::locations::ensure(db, user_id, name).await?;
        }
        active.location = Set(clean);
    }
    if let Some(n) = patch.extra_copies {
        active.extra_copies = Set(n.clamp(0, EXTRA_COPIES_MAX));
    }
    if let Some(date) = patch.bought_at {
        active.bought_at = Set(date);
    }
    if let Some(amount) = patch.price {
        // 値 · `None` clears. The caller has already checked the shape
        // and the range (`routes::mcp::dto::parse_price`); the column is
        // DECIMAL(12, 2).
        active.price = Set(amount);
    }
    if let Some(raw) = patch.store {
        // 店 · The same label rules as the REST path (`update_by_id`):
        // trimmed, empty → NULL, clamped to STORE_MAX_LEN.
        active.store = Set(sanitize_label(raw, STORE_MAX_LEN));
    }
    if let Some(raw) = patch.isbn {
        // 番 · Empty clears; anything else must be a real ISBN-10/13 and
        // is kept in the 13-digit form the scanner produces.
        active.isbn =
            Set(match raw.as_deref().map(str::trim) {
                None | Some("") => None,
                Some(text) => Some(crate::util::isbn::normalize_isbn13(text).ok_or_else(|| {
                    AppError::BadRequest("Not a valid ISBN-10 or ISBN-13.".into())
                })?),
            });
    }
    active.modified_on = Set(Utc::now());
    active.update(db).await.map_err(AppError::from)?;
    Ok(())
}

/// 預け · Apply a loan-state mutation to a single volume.
///
/// `patch` arity:
///   - `None` → clear all three loan columns (volume returned)
///   - `Some(LoanPatch { to, due_at })` → mark as lent, capturing the
///     borrower handle and an optional due date. `loan_started_at` is
///     set to NOW iff the volume isn't already lent — this preserves
///     the original lend date when the user only edits the due date.
///
/// Same horizontal-authz gate as `update_by_id`: the (id, user_id)
/// filter is mandatory; an attacker can't lend someone else's volume.
/// Empty / whitespace-only borrower names are rejected — clearing the
/// loan needs `Some(None)` from the caller, not `Some(Some(""))`.
pub async fn set_loan(
    db: &Db,
    id: i32,
    user_id: i32,
    patch: Option<LoanPatch>,
) -> Result<(), AppError> {
    let now = Utc::now();
    // 一括 · The ledger row and the volume row are one fact written in
    // two places, so they go in one transaction. They used to be two
    // bare statements with the ledger first: a failure in between — a
    // dropped connection, a 500 the client retries — left a lend
    // recorded against a volume that was never marked as lent, and the
    // retry, seeing `loaned_to` still NULL, opened a second row for the
    // same loan. "Lent 3×" for a tome that went out once, permanently,
    // in an append-only ledger.
    let txn = db.begin().await.map_err(AppError::from)?;
    let existing = VolumeEntity::find()
        .filter(volume::Column::Id.eq(id))
        .filter(volume::Column::UserId.eq(user_id))
        .one(&txn)
        .await
        .map_err(AppError::from)?;
    let Some(existing) = existing else {
        // No row to mutate — same forgiving policy as `update_by_id`.
        return Ok(());
    };

    let mut active: ActiveModel = existing.clone().into();
    match patch {
        None => {
            // Return path — clear all three columns. Allowed
            // unconditionally: even if the volume was somehow
            // marked as lent on a non-owned row (legacy data, race
            // with an unown op), clearing the loan is a strict
            // improvement and should never error.
            active.loaned_to = Set(None);
            active.loan_started_at = Set(None);
            active.loan_due_at = Set(None);
            active.loaned_to_user_id = Set(None);
            if existing.loaned_to.is_some() {
                crate::services::loan_history::close_open(&txn, id, now).await?;
            }
        }
        Some(p) => {
            // 預け · Lending requires real ownership. You can't
            // hand someone what isn't yours. The check covers two
            // states: the volume isn't currently owned, OR it's
            // an upcoming announcement (release_date in the future,
            // owned forced to false by upstream invariants). Both
            // surface the same `BadRequest`; the SPA already gates
            // the loan UI on `ownedStatus && !isUpcoming` so the
            // server-side reject is defense in depth, not a primary
            // signal.
            if !existing.owned {
                return Err(AppError::BadRequest(
                    "Cannot lend a volume that is not currently owned.".into(),
                ));
            }
            let is_upcoming = existing
                .release_date
                .map(|d| d > now)
                .unwrap_or(false);
            if is_upcoming {
                return Err(AppError::BadRequest(
                    "Cannot lend an upcoming volume.".into(),
                ));
            }
            let trimmed = p.to.trim();
            if trimmed.is_empty() {
                return Err(AppError::BadRequest(
                    "Borrower name is required when setting a loan.".into(),
                ));
            }
            let name: String = trimmed.chars().take(LOAN_BORROWER_MAX_CHARS).collect();
            active.loaned_to = Set(Some(name.clone()));
            // Preserve the existing started_at if the volume was already
            // lent — this is an "edit" path (e.g. updating the due date).
            // Mint a new started_at only on first lend.
            if existing.loan_started_at.is_none() {
                active.loan_started_at = Set(Some(now));
            }
            // 友 · A linked borrower must be a friend both ways: someone
            // the lender follows *and* who follows the lender back.
            // Following alone is one-sided — it needs nothing but the
            // other person's public slug — so it let anyone pin loans,
            // with a name and a cover of their choosing, onto a
            // stranger's dashboard. `list_borrowed` checks the same
            // consent when it reads. Re-lending to a free-text name
            // drops the link.
            if let Some(friend) = p.to_user_id
                && !mutual_follow(&txn, user_id, friend).await?
            {
                return Err(AppError::BadRequest(
                    "A linked borrower must be someone you follow who follows you back.".into(),
                ));
            }
            active.loaned_to_user_id = Set(p.to_user_id);
            active.loan_due_at = Set(p.due_at);
            // 預け · Ledger: a first lend opens a row, an edit of an open
            // loan (borrower, due date) mirrors it.
            if existing.loaned_to.is_none() {
                crate::services::loan_history::record_lend(
                    &txn,
                    &crate::services::loan_history::LendRecord {
                        user_id,
                        volume_id: id,
                        mal_id: existing.mal_id,
                        vol_num: existing.vol_num,
                        borrower: &name,
                        borrower_user_id: p.to_user_id,
                        loaned_at: existing.loan_started_at.unwrap_or(now),
                        due_at: p.due_at,
                    },
                )
                .await?;
            } else {
                crate::services::loan_history::update_open(&txn, id, &name, p.to_user_id, p.due_at)
                    .await?;
            }
        }
    }
    active.modified_on = Set(now);
    active.update(&txn).await.map_err(AppError::from)?;
    txn.commit().await.map_err(AppError::from)?;
    Ok(())
}

/// 預け · Listing endpoint backing the dashboard "outstanding loans"
/// widget. Returns every volume currently lent by the caller, joined
/// with the parent series name + cover URL for friendly rendering.
/// Sorted by due date ascending so overdue loans surface first;
/// undated loans (no due_at) sink to the bottom.
pub async fn list_active_loans(db: &Db, user_id: i32) -> Result<Vec<ActiveLoan>, AppError> {
    let rows = VolumeEntity::find()
        .filter(volume::Column::UserId.eq(user_id))
        .filter(volume::Column::LoanedTo.is_not_null())
        .all(db)
        .await
        .map_err(AppError::from)?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    // Single batched library lookup to attach series_name + cover URL.
    let mal_ids: std::collections::HashSet<i32> = rows.iter().filter_map(|v| v.mal_id).collect();
    let lib_rows = if mal_ids.is_empty() {
        Vec::new()
    } else {
        LibraryEntity::find()
            .filter(library_mod::Column::UserId.eq(user_id))
            .filter(library_mod::Column::MalId.is_in(mal_ids))
            .all(db)
            .await
            .map_err(AppError::from)?
    };
    let mut name_lookup: std::collections::HashMap<i32, (String, Option<String>)> =
        std::collections::HashMap::new();
    for r in lib_rows {
        if let Some(m) = r.mal_id {
            name_lookup.insert(m, (r.name, r.image_url_jpg));
        }
    }
    // 友 · Linked borrowers → public identity, one batched query.
    let friend_ids = dedup_ids(rows.iter().filter_map(|v| v.loaned_to_user_id));
    let friends = lookup_users(db, &friend_ids).await?;
    let mut loans: Vec<ActiveLoan> = rows
        .into_iter()
        .filter_map(|v| {
            let started = v.loan_started_at?;
            let to = v.loaned_to?;
            let friend = v.loaned_to_user_id.and_then(|id| friends.get(&id));
            let (series_name, series_image_url) = v
                .mal_id
                .and_then(|m| name_lookup.get(&m))
                .map(|p| (Some(p.0.clone()), p.1.clone()))
                .unwrap_or((None, None));
            Some(ActiveLoan {
                volume_id: v.id,
                mal_id: v.mal_id,
                vol_num: v.vol_num,
                series_name,
                series_image_url,
                loaned_to: to,
                loan_started_at: started,
                loan_due_at: v.loan_due_at,
                loaned_to_user_id: v.loaned_to_user_id,
                borrower_slug: friend.and_then(|u| u.public_slug.clone()),
                borrower_name: friend.and_then(|u| u.name.clone()),
            })
        })
        .collect();
    // Overdue first, then by due date asc, then undated last.
    loans.sort_by(|a, b| {
        loan_order(
            a.loan_due_at,
            b.loan_due_at,
            a.loan_started_at,
            b.loan_started_at,
        )
    });
    Ok(loans)
}

/// 一括 · Cascade `owned` and/or `read` to every released volume of a
/// series in one shot. Used by the dashboard's bulk-actions bar so a
/// "mark this series as fully owned" click sets every individual
/// volume row (not just the denormalised counter on the library row).
///
/// Upcoming volumes (`release_date > now`) are intentionally excluded:
/// they're announced-but-not-shipped tomes, and the rest of the
/// system enforces `owned = false` / `read_at = NULL` on them. A bulk
/// op shouldn't break that invariant.
///
/// `owned` and `read` are independent and both `Option`. Passing
/// `None` for either leaves it untouched. Passing `Some(false)` for
/// `read` clears the timestamp (NULL); `Some(true)` stamps `now()`.
///
/// After the cascade the library's `volumes_owned` counter is
/// recomputed from the actual volume rows to keep the dashboard's
/// progress numbers in sync.
pub async fn bulk_mark_for_series(
    db: &Db,
    user_id: i32,
    mal_id: i32,
    owned: Option<bool>,
    read: Option<bool>,
) -> Result<(), AppError> {
    use sea_orm::{Condition, PaginatorTrait, sea_query::Expr};

    if owned.is_none() && read.is_none() {
        return Ok(());
    }

    let now = Utc::now();

    // Released-only filter: NULL release_date (no announcement → it
    // shipped) or release_date <= now. Same predicate the per-row
    // path uses to gate the upcoming guardrail.
    let released_filter = Condition::any()
        .add(volume::Column::ReleaseDate.is_null())
        .add(volume::Column::ReleaseDate.lte(now));

    // SeaORM's `update_many` accepts a chain of `.col_expr` calls. We
    // build the chain conditionally so a partial update (just
    // `owned`, or just `read`) doesn't write columns the caller
    // didn't ask for.
    let mut updater = VolumeEntity::update_many()
        .filter(volume::Column::UserId.eq(user_id))
        .filter(volume::Column::MalId.eq(mal_id))
        .filter(released_filter);

    // 預け · Un-owning in bulk has to return the loans too. The
    // single-volume path clears the triplet and closes the ledger row
    // precisely because the loan chip is gated on ownership: a lent
    // tome marked unowned keeps showing in the loans widget and in the
    // overdue badge, keeps counting as out in the borrower's list, and
    // there is no longer any control in the UI to mark it returned.
    // Collect the ids first — after the UPDATE the predicate no longer
    // matches anything.
    let returning: Vec<i32> = if owned == Some(false) {
        VolumeEntity::find()
            .filter(volume::Column::UserId.eq(user_id))
            .filter(volume::Column::MalId.eq(mal_id))
            .filter(volume::Column::Owned.eq(true))
            .filter(volume::Column::LoanedTo.is_not_null())
            .all(db)
            .await
            .map_err(AppError::from)?
            .into_iter()
            .map(|v| v.id)
            .collect()
    } else {
        Vec::new()
    };

    if let Some(o) = owned {
        updater = updater.col_expr(volume::Column::Owned, Expr::value(o));
        updater = auto_clear_loan_if_unown(updater, true, o);
    }
    if let Some(r) = read {
        let value: Option<chrono::DateTime<chrono::Utc>> = if r { Some(now) } else { None };
        updater = updater.col_expr(volume::Column::ReadAt, Expr::value(value));
    }
    updater = updater.col_expr(volume::Column::ModifiedOn, Expr::value(now));
    updater.exec(db).await.map_err(AppError::from)?;

    // Close the ledger rows the clear above just orphaned, so the
    // history stops reading "still out" forever.
    for volume_id in returning {
        crate::services::loan_history::close_open(db, volume_id, now).await?;
    }

    // 読 · Marking a whole series read (or unread) is the most common
    // way a series gets completed — keep the progression in step.
    if read.is_some() {
        crate::services::library::refresh_reading_progress(db, user_id, mal_id).await?;
    }

    // Recompute the library counter when ownership was the lever
    // changed — a true cascade should reflect on the dashboard's
    // "x / y volumes" stat without a separate refetch.
    if owned.is_some() {
        let owned_count = VolumeEntity::find()
            .filter(volume::Column::UserId.eq(user_id))
            .filter(volume::Column::MalId.eq(mal_id))
            .filter(volume::Column::Owned.eq(true))
            .count(db)
            .await
            .map_err(AppError::from)? as i32;

        let lib_row = LibraryEntity::find()
            .filter(library_mod::Column::UserId.eq(user_id))
            .filter(library_mod::Column::MalId.eq(mal_id))
            .one(db)
            .await
            .map_err(AppError::from)?;

        if let Some(existing) = lib_row {
            let total_volumes = existing.volumes;
            let previous_owned = existing.volumes_owned;
            let series_name = existing.name.clone();
            let mut active: library_mod::ActiveModel = existing.into();
            active.volumes_owned = Set(owned_count);
            active.modified_on = Set(now);
            active.update(db).await.map_err(AppError::from)?;

            // Completion milestone — same trigger as the per-row
            // `update_volumes_owned`. Bulk ops can flip a series to
            // complete in one click; we want the activity feed +
            // seal grant to fire just once.
            if total_volumes > 0
                && previous_owned < total_volumes
                && owned_count >= total_volumes
            {
                activity::record(
                    db,
                    user_id,
                    event_types::SERIES_COMPLETED,
                    Some(mal_id),
                    None,
                    Some(series_name),
                    Some(total_volumes),
                )
                .await;
            }
        }

        activity::check_volume_milestone(db, user_id).await;
    }

    Ok(())
}

/// 国際標準図書番号 · Strip cosmetic separators (dashes, spaces) from
/// an ISBN candidate and verify the remaining digit count is 10 or
/// 13. Returns `Ok(None)` when the input is empty/whitespace-only.
fn normalize_release_isbn(raw: Option<&str>) -> Result<Option<String>, AppError> {
    match raw.map(str::trim) {
        None | Some("") => Ok(None),
        Some(s) => {
            let cleaned: String = s
                .chars()
                .filter(|c| c.is_ascii_digit() || *c == 'X' || *c == 'x')
                .map(|c| c.to_ascii_uppercase())
                .collect();
            if !(cleaned.len() == 10 || cleaned.len() == 13) {
                return Err(AppError::BadRequest(
                    "ISBN must be 10 or 13 characters once dashes/spaces are stripped".into(),
                ));
            }
            Ok(Some(cleaned))
        }
    }
}

/// Validate a release-page URL: only `http(s)://` schemes accepted.
/// We don't probe DNS — just refuse anything that could mismount on
/// click (`javascript:` / relative paths / data URIs).
fn normalize_release_url(raw: Option<&str>) -> Result<Option<String>, AppError> {
    match raw.map(str::trim) {
        None | Some("") => Ok(None),
        Some(s) => {
            if !is_http_url(s) {
                return Err(AppError::BadRequest(
                    "release_url must start with http:// or https://".into(),
                ));
            }
            Ok(Some(s.to_string()))
        }
    }
}

/// Non-erroring counterpart to `normalize_release_url`, for batch
/// contexts (the nightly upcoming-volume sweep) where an upstream-
/// supplied URL — MangaUpdates / the release-proxy serve third-party
/// submitted links — must be dropped silently rather than failing the
/// whole job. Anything that isn't `http(s)://` becomes `None` so a
/// `javascript:` / `data:` payload can never reach the `<a href>` the
/// client renders for a release row.
pub(crate) fn sanitize_release_url(raw: Option<&str>) -> Option<String> {
    match raw.map(str::trim) {
        Some(s) if is_http_url(s) => Some(s.to_string()),
        _ => None,
    }
}

#[inline]
fn is_http_url(s: &str) -> bool {
    s.starts_with("http://") || s.starts_with("https://")
}

/// 来 · Manually create an upcoming-volume row.
///
/// Mirrors the API-cascade insert path in `services::releases::reconcile_user`,
/// but with two key differences:
///   1. `origin = "manual"` — the nightly sweep is forbidden from
///      touching this row even if the auto-cascade later finds a
///      conflicting date for the same vol_num.
///   2. The caller chose every value (date, ISBN, URL) — we validate
///      shape but never override the user's intent.
///
/// The function refuses to create a row if:
///   * `release_date` is in the past (or now) — a tome already out
///     should not be marked "upcoming".
///   * `release_isbn` is non-empty but not 10/13 ASCII digits (allowing
///     a trailing `X` for the legacy ISBN-10 check digit).
///   * `release_url` is non-empty and lacks an `http://` / `https://`
///     scheme.
///   * The series is not in the user's library — same authz gate as
///     `reconcile_user`.
///   * A row already exists at `(user_id, mal_id, vol_num)`. The DB
///     would catch this via the partial unique index, but we surface
///     it as a 409 instead of a 500 so the SPA can inline a clear
///     "tome déjà existant" hint.
pub async fn add_upcoming_manually(
    db: &Db,
    user_id: i32,
    mal_id: i32,
    vol_num: i32,
    release_date: chrono::DateTime<chrono::Utc>,
    release_isbn: Option<String>,
    release_url: Option<String>,
) -> Result<Volume, AppError> {
    let now = Utc::now();

    // 巻 · Bounded like every other volume number the server writes. An
    // announcement of volume 2 147 483 647 was accepted, and the nightly
    // sweep starts from the highest number it knows: past `i32::MAX`
    // there is no next volume to look for.
    if !(1..=crate::services::library::MAX_VOLUMES_PER_SERIES).contains(&vol_num) {
        return Err(AppError::BadRequest(format!(
            "vol_num must be between 1 and {}",
            crate::services::library::MAX_VOLUMES_PER_SERIES
        )));
    }
    if release_date <= now {
        return Err(AppError::BadRequest(
            "release_date must be strictly in the future".into(),
        ));
    }

    // Authz gate — the user must already follow this series. Without
    // this check, a malicious caller could probe arbitrary mal_ids
    // and inflate the volume table with orphan rows.
    let owns_series = LibraryEntity::find()
        .filter(library_mod::Column::UserId.eq(user_id))
        .filter(library_mod::Column::MalId.eq(mal_id))
        .one(db)
        .await
        .map_err(AppError::from)?
        .is_some();
    if !owns_series {
        return Err(AppError::NotFound("Library entry not found".into()));
    }

    let normalised_isbn = normalize_release_isbn(release_isbn.as_deref())?;
    let normalised_url = normalize_release_url(release_url.as_deref())?;

    // Pre-check for duplicates so we can return a meaningful 409.
    let already = VolumeEntity::find()
        .filter(volume::Column::UserId.eq(user_id))
        .filter(volume::Column::MalId.eq(mal_id))
        .filter(volume::Column::VolNum.eq(vol_num))
        .one(db)
        .await
        .map_err(AppError::from)?;
    if already.is_some() {
        return Err(AppError::Conflict(
            "A volume already exists at this number for this series".into(),
        ));
    }

    let model = ActiveModel {
        created_on: Set(now),
        modified_on: Set(now),
        user_id: Set(user_id),
        mal_id: Set(Some(mal_id)),
        vol_num: Set(vol_num),
        owned: Set(false),
        price: Set(None),
        store: Set(Some(String::new())),
        collector: Set(false),
        coffret_id: Set(None),
        read_at: Set(None),
        release_date: Set(Some(release_date)),
        release_isbn: Set(normalised_isbn),
        release_url: Set(normalised_url),
        origin: Set("manual".to_string()),
        announced_at: Set(Some(now)),
        ..Default::default()
    };

    let inserted = model.insert(db).await.map_err(AppError::from)?;
    Ok(inserted)
}

/// 来 · Update the announce-side fields of an existing
/// `origin = "manual"` upcoming row. Refuses on API-origin rows so
/// the nightly sweep keeps authority over what it produced.
///
/// The owned/read/collector axes are NOT updatable here — the regular
/// `update_by_id` path already handles those (and applies the upcoming
/// guardrail that forces them off while the row is still in the future).
pub async fn update_upcoming_manually(
    db: &Db,
    id: i32,
    user_id: i32,
    release_date: chrono::DateTime<chrono::Utc>,
    release_isbn: Option<String>,
    release_url: Option<String>,
) -> Result<Volume, AppError> {
    let now = Utc::now();
    if release_date <= now {
        return Err(AppError::BadRequest(
            "release_date must be strictly in the future".into(),
        ));
    }

    let normalised_isbn = normalize_release_isbn(release_isbn.as_deref())?;
    let normalised_url = normalize_release_url(release_url.as_deref())?;

    // Fetch the row scoped to the caller — same defence-in-depth as
    // `update_by_id`. Refuse if the row doesn't belong to the user OR
    // if its origin isn't "manual".
    let existing = VolumeEntity::find()
        .filter(volume::Column::Id.eq(id))
        .filter(volume::Column::UserId.eq(user_id))
        .one(db)
        .await
        .map_err(AppError::from)?
        .ok_or_else(|| AppError::NotFound("Volume not found".into()))?;
    if existing.origin != "manual" {
        return Err(AppError::Conflict(
            "Only manual upcoming volumes can be edited this way".into(),
        ));
    }

    let mut active: ActiveModel = existing.into();
    active.release_date = Set(Some(release_date));
    active.release_isbn = Set(normalised_isbn);
    active.release_url = Set(normalised_url);
    active.modified_on = Set(now);
    let updated = active.update(db).await.map_err(AppError::from)?;
    Ok(updated)
}

/// 消 · Delete a volume row.
///
/// Limited by design to `origin = "manual"` rows. API-origin rows are
/// re-created by the nightly sweep, so a delete on those would just
/// resurrect the row on the next refresh — surprising the user. We
/// refuse instead and let the caller manage that side via the regular
/// "release date passed → flips back to a normal volume" lifecycle.
pub async fn delete_manual_volume(
    db: &Db,
    id: i32,
    user_id: i32,
) -> Result<(), AppError> {
    let existing = VolumeEntity::find()
        .filter(volume::Column::Id.eq(id))
        .filter(volume::Column::UserId.eq(user_id))
        .one(db)
        .await
        .map_err(AppError::from)?
        .ok_or_else(|| AppError::NotFound("Volume not found".into()))?;
    if existing.origin != "manual" {
        return Err(AppError::Conflict(
            "Only manual upcoming volumes can be deleted".into(),
        ));
    }
    VolumeEntity::delete_many()
        .filter(volume::Column::Id.eq(id))
        .filter(volume::Column::UserId.eq(user_id))
        .exec(db)
        .await
        .map_err(AppError::from)?;
    Ok(())
}

pub async fn add_volume_tx(
    conn: &impl ConnectionTrait,
    user_id: i32,
    mal_id: i32,
    vol_num: i32,
) -> Result<(), AppError> {
    let now = Utc::now();
    let model = ActiveModel {
        created_on: Set(now),
        modified_on: Set(now),
        user_id: Set(user_id),
        mal_id: Set(Some(mal_id)),
        vol_num: Set(vol_num),
        owned: Set(false),
        price: Set(None),
        store: Set(Some(String::new())),
        ..Default::default()
    };
    // Idempotent insert. A replayed outbox op (the offline client
    // re-sends a library-add / volume-count change after a transient
    // failure) or a race with the nightly upcoming-sweep must NOT raise
    // a 23505 on the partial unique index
    // `(user_id, mal_id, vol_num) WHERE mal_id IS NOT NULL`. ON CONFLICT
    // DO NOTHING turns a duplicate into a clean no-op. `target_and_where`
    // restates the partial index's predicate, which Postgres requires to
    // match a partial unique index. On a conflict Postgres returns no row
    // from the `DO NOTHING ... RETURNING`, which sea-orm surfaces as
    // `RecordNotInserted` — that's the success case here (the row the
    // caller wanted already exists), so we swallow it.
    match VolumeEntity::insert(model)
        .on_conflict(
            OnConflict::columns([
                volume::Column::UserId,
                volume::Column::MalId,
                volume::Column::VolNum,
            ])
            .target_and_where(Expr::col(volume::Column::MalId).is_not_null())
            .do_nothing()
            .to_owned(),
        )
        .exec(conn)
        .await
    {
        Ok(_) | Err(DbErr::RecordNotInserted) => Ok(()),
        Err(e) => Err(AppError::from(e)),
    }
}

pub async fn delete_all_for_user_by_mal_id_tx(
    conn: &impl ConnectionTrait,
    user_id: i32,
    mal_id: i32,
) -> Result<(), AppError> {
    VolumeEntity::delete_many()
        .filter(volume::Column::UserId.eq(user_id))
        .filter(volume::Column::MalId.eq(mal_id))
        .exec(conn)
        .await
        .map_err(AppError::from)?;
    Ok(())
}

pub async fn remove_volume_by_num_tx(
    conn: &impl ConnectionTrait,
    user_id: i32,
    mal_id: i32,
    vol_num: i32,
) -> Result<(), AppError> {
    VolumeEntity::delete_many()
        .filter(volume::Column::UserId.eq(user_id))
        .filter(volume::Column::MalId.eq(mal_id))
        .filter(volume::Column::VolNum.eq(vol_num))
        .exec(conn)
        .await
        .map_err(AppError::from)?;
    Ok(())
}

/// Sorted, deduplicated id list — the shape `is_in` wants.
fn dedup_ids(ids: impl Iterator<Item = i32>) -> Vec<i32> {
    let mut v: Vec<i32> = ids.collect();
    v.sort_unstable();
    v.dedup();
    v
}

/// Batched `users` lookup, for attaching a public identity to the
/// other party of a linked loan.
async fn lookup_users(
    db: &Db,
    ids: &[i32],
) -> Result<std::collections::HashMap<i32, user_mod::Model>, AppError> {
    if ids.is_empty() {
        return Ok(Default::default());
    }
    let rows = UserEntity::find()
        .filter(user_mod::Column::Id.is_in(ids.iter().copied()))
        .all(db)
        .await
        .map_err(AppError::from)?;
    Ok(rows.into_iter().map(|u| (u.id, u)).collect())
}

/// Overdue first, then by due date ascending, undated last (oldest
/// open loan first among those). Shared by both sides of a loan so
/// lender and borrower read the same order.
fn loan_order(
    a_due: Option<chrono::DateTime<Utc>>,
    b_due: Option<chrono::DateTime<Utc>>,
    a_started: chrono::DateTime<Utc>,
    b_started: chrono::DateTime<Utc>,
) -> std::cmp::Ordering {
    match (a_due, b_due) {
        (Some(x), Some(y)) => x.cmp(&y),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a_started.cmp(&b_started),
    }
}

/// 友 · Borrower-side listing: every volume a friend has lent to the
/// caller. Series identity comes from the LENDER's library row — the
/// borrower may not track the series at all — and the lender's public
/// identity rides along so the widget can say who to give it back to.
/// Do `a` and `b` follow each other? The app's only definition of a
/// friend, and the consent a linked loan needs.
async fn mutual_follow(
    db: &impl sea_orm::ConnectionTrait,
    a: i32,
    b: i32,
) -> Result<bool, AppError> {
    use sea_orm::PaginatorTrait;
    let edges = FollowEntity::find()
        .filter(
            sea_orm::Condition::any()
                .add(
                    sea_orm::Condition::all()
                        .add(follow::Column::FollowerId.eq(a))
                        .add(follow::Column::FollowingId.eq(b)),
                )
                .add(
                    sea_orm::Condition::all()
                        .add(follow::Column::FollowerId.eq(b))
                        .add(follow::Column::FollowingId.eq(a)),
                ),
        )
        .count(db)
        .await
        .map_err(AppError::from)?;
    Ok(edges >= 2)
}

pub async fn list_borrowed(db: &Db, user_id: i32) -> Result<Vec<BorrowedVolume>, AppError> {
    let rows = VolumeEntity::find()
        .filter(volume::Column::LoanedToUserId.eq(user_id))
        .filter(volume::Column::LoanedTo.is_not_null())
        .all(db)
        .await
        .map_err(AppError::from)?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    // 友 · Only loans from people this reader follows. The link was
    // written by the lender; showing it is the borrower's consent, and
    // unfollowing a lender is how a borrower takes an unwanted loan off
    // their page. Links written before the lend path asked for a mutual
    // follow — or through an archive import — are held to the same
    // rule here.
    let lenders_followed: std::collections::HashSet<i32> = FollowEntity::find()
        .filter(follow::Column::FollowerId.eq(user_id))
        .filter(follow::Column::FollowingId.is_in(dedup_ids(rows.iter().map(|v| v.user_id))))
        .all(db)
        .await
        .map_err(AppError::from)?
        .into_iter()
        .map(|f| f.following_id)
        .collect();
    let rows: Vec<_> = rows
        .into_iter()
        .filter(|v| lenders_followed.contains(&v.user_id))
        .collect();
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let lender_ids = dedup_ids(rows.iter().map(|v| v.user_id));
    let lenders = lookup_users(db, &lender_ids).await?;
    let mal_ids = dedup_ids(rows.iter().filter_map(|v| v.mal_id));
    let lib_rows = if mal_ids.is_empty() {
        Vec::new()
    } else {
        LibraryEntity::find()
            .filter(library_mod::Column::UserId.is_in(lender_ids.iter().copied()))
            .filter(library_mod::Column::MalId.is_in(mal_ids))
            .all(db)
            .await
            .map_err(AppError::from)?
    };
    let mut series: std::collections::HashMap<(i32, i32), (String, Option<String>)> =
        std::collections::HashMap::new();
    for r in lib_rows {
        if let Some(m) = r.mal_id {
            series.insert((r.user_id, m), (r.name, r.image_url_jpg));
        }
    }
    let mut out: Vec<BorrowedVolume> = rows
        .into_iter()
        .filter_map(|v| {
            let started = v.loan_started_at?;
            let lender = lenders.get(&v.user_id);
            let (series_name, series_image_url) = v
                .mal_id
                .and_then(|m| series.get(&(v.user_id, m)).map(|p| (m, p)))
                .map(|(m, p)| {
                    // 門 · The lender's cover as the borrower can load it
                    // — see `cover_seen_by_others`.
                    let cover = crate::services::cover_pool::cover_seen_by_others(
                        p.1.as_deref(),
                        lender.and_then(|u| u.public_slug.as_deref()),
                        m,
                    );
                    (Some(p.0.clone()), cover)
                })
                .unwrap_or((None, None));
            Some(BorrowedVolume {
                volume_id: v.id,
                mal_id: v.mal_id,
                vol_num: v.vol_num,
                series_name,
                series_image_url,
                lender_id: v.user_id,
                lender_slug: lender.and_then(|u| u.public_slug.clone()),
                lender_name: lender.and_then(|u| u.name.clone()),
                loan_started_at: started,
                loan_due_at: v.loan_due_at,
            })
        })
        .collect();
    out.sort_by(|a, b| {
        loan_order(
            a.loan_due_at,
            b.loan_due_at,
            a.loan_started_at,
            b.loan_started_at,
        )
    });
    Ok(out)
}

#[cfg(test)]
#[path = "volume_physical_db_tests.rs"]
mod physical_db_tests;
