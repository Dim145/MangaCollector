//! 試 · A `replace` restore and the collection status, against a real
//! Postgres.
//!
//! `imported_collection_status` is pinned on its own; what these pin is
//! that the importer hands it the live value — read before the row is
//! deleted — every time the bundle has nothing usable to say. Same setup
//! as `volume_physical_db_tests.rs`; they skip, loudly, without
//! `TEST_DATABASE_URL`:
//!
//! ```text
//! TEST_DATABASE_URL=postgres://postgres:t@127.0.0.1:54330/t cargo test collection_status_db
//! ```

use sea_orm::{ActiveModelTrait, ColumnTrait, EntityTrait, ModelTrait, QueryFilter, Set};

use super::{apply_import_merge, build_export};
use crate::db::{Db, create_db, create_pool, run_migrations};
use crate::models::archive::ImportMode;
use crate::models::library::{self, Entity as LibraryEntity};
use crate::models::user::{self, User};

const MAL_ID: i32 = 710_001;

/// A reader with one series, or `None` (and a message) when no test
/// database is configured.
async fn reader_with_a_series() -> Option<(Db, User)> {
    let Ok(url) = std::env::var("TEST_DATABASE_URL") else {
        eprintln!("collection_status_db: TEST_DATABASE_URL not set — skipped");
        return None;
    };
    let pool = create_pool(&url)
        .await
        .expect("connect to TEST_DATABASE_URL");
    run_migrations(&pool)
        .await
        .expect("migrate the test database");
    let db = create_db(pool);
    let tag = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now();
    let reader = user::ActiveModel {
        created_on: Set(now),
        modified_on: Set(now),
        name: Set(Some("collection-status-db-test".into())),
        email: Set(Some(format!("{tag}@example.invalid"))),
        google_id: Set(Some(tag)),
        ..Default::default()
    }
    .insert(&db)
    .await
    .expect("insert the reader");
    library::ActiveModel {
        created_on: Set(now),
        modified_on: Set(now),
        user_id: Set(reader.id),
        mal_id: Set(Some(MAL_ID)),
        name: Set("Series".into()),
        volumes: Set(3),
        volumes_owned: Set(0),
        ..Default::default()
    }
    .insert(&db)
    .await
    .expect("insert the series");
    Some((db, reader))
}

async fn live(db: &Db, reader: &User) -> library::Model {
    LibraryEntity::find()
        .filter(library::Column::UserId.eq(reader.id))
        .filter(library::Column::MalId.eq(MAL_ID))
        .one(db)
        .await
        .expect("read the series back")
        .expect("the series is there")
}

/// Drop the live series, replace it from a bundle naming `in_bundle`,
/// and say what it ends up with.
async fn restored(db: &Db, reader: &User, in_bundle: Option<Option<&str>>) -> Option<String> {
    let mut row: library::ActiveModel = live(db, reader).await.into();
    row.collection_status = Set(Some("dropped".into()));
    row.update(db).await.expect("drop the live series");
    let mut bundle = build_export(db, reader).await.expect("export");
    bundle.library[0].collection_status = in_bundle.map(|v| v.map(str::to_string));
    apply_import_merge(db, reader, &bundle, false, ImportMode::Replace)
        .await
        .expect("restore");
    live(db, reader).await.collection_status
}

#[tokio::test]
async fn a_replace_restore_loses_a_status_only_when_the_bundle_says_so() {
    let Some((db, reader)) = reader_with_a_series().await else {
        return;
    };
    let dropped = Some("dropped".to_string());
    // Nothing usable in the bundle: what the reader chose stays.
    assert_eq!(restored(&db, &reader, None).await, dropped);
    assert_eq!(restored(&db, &reader, Some(Some("bogus"))).await, dropped);
    // The bundle speaks: it wins, Automatic included.
    assert_eq!(
        restored(&db, &reader, Some(Some("paused"))).await,
        Some("paused".to_string())
    );
    assert_eq!(restored(&db, &reader, Some(None)).await, None);
    let _ = reader.delete(&db).await;
}
