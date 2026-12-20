//! 試 · `link_mangadex_if_unset` against a real Postgres — the write
//! behind the volume-covers page.
//!
//! What they pin: a series is searched once and then read from its row,
//! a link already there (set by the user, or by a request that won the
//! race) is never overwritten, and a miss or a malformed id writes
//! nothing. Same setup as `volume_physical_db_tests.rs`; they skip,
//! loudly, without `TEST_DATABASE_URL`:
//!
//! ```text
//! TEST_DATABASE_URL=postgres://postgres:t@127.0.0.1:54330/t cargo test mangadex_link_db
//! ```

use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};

use sea_orm::{ConnectionTrait, DbBackend, Statement};

use super::{MangadexLink, link_mangadex_if_unset};
use crate::db::{Db, create_db, create_pool, run_migrations};

static SEQ: AtomicU32 = AtomicU32::new(0);

const A: &str = "331deec0-fb1a-4680-9248-8a0fc55b5b07";
const B: &str = "02f827bd-c817-4e80-b63f-94a44b2eb504";

struct Fixture {
    db: Db,
    user_id: i32,
    mal_id: i32,
}

impl Fixture {
    async fn new(stored_link: Option<&str>) -> Option<Self> {
        let Ok(url) = std::env::var("TEST_DATABASE_URL") else {
            eprintln!("mangadex_link_db: TEST_DATABASE_URL not set — skipped");
            return None;
        };
        let pool = create_pool(&url)
            .await
            .expect("connect to TEST_DATABASE_URL");
        run_migrations(&pool)
            .await
            .expect("migrate the test database");
        let db = create_db(pool);
        let n = SEQ.fetch_add(1, Ordering::SeqCst);
        let tag = format!("{}-{n}", uuid::Uuid::new_v4());
        let mal_id = 710_000 + (n as i32);
        let user_id = scalar(
            &db,
            &format!(
                "INSERT INTO users (created_on, modified_on, name, email, google_id) \
                 VALUES (now(), now(), 'mangadex-link-test', '{tag}@example.invalid', '{tag}') RETURNING id"
            ),
        )
        .await;
        let link = stored_link.map_or("NULL".to_string(), |id| format!("'{id}'"));
        scalar(
            &db,
            &format!(
                "INSERT INTO user_libraries (created_on, modified_on, user_id, mal_id, name, volumes, volumes_owned, mangadex_id) \
                 VALUES (now(), now(), {user_id}, {mal_id}, 'Series {n}', 3, 0, {link}) RETURNING id"
            ),
        )
        .await;
        Some(Self {
            db,
            user_id,
            mal_id,
        })
    }

    async fn stored(&self) -> Option<String> {
        let row = self
            .db
            .query_one_raw(Statement::from_string(
                DbBackend::Postgres,
                format!(
                    "SELECT mangadex_id FROM user_libraries WHERE user_id = {} AND mal_id = {}",
                    self.user_id, self.mal_id
                ),
            ))
            .await
            .expect("query")
            .expect("the row");
        row.try_get::<Option<String>>("", "mangadex_id")
            .expect("a mangadex_id column")
    }

    async fn cleanup(self) {
        let _ = self
            .db
            .execute_raw(Statement::from_string(
                DbBackend::Postgres,
                format!("DELETE FROM users WHERE id = {}", self.user_id),
            ))
            .await;
    }
}

async fn scalar(db: &Db, sql: &str) -> i32 {
    let row = db
        .query_one_raw(Statement::from_string(DbBackend::Postgres, sql.to_string()))
        .await
        .expect("query")
        .expect("a row came back");
    row.try_get::<i32>("", "id").expect("an id")
}

#[tokio::test]
async fn mangadex_link_db_searches_once_then_reads_the_row() {
    let Some(f) = Fixture::new(None).await else {
        return;
    };
    let searches = AtomicUsize::new(0);
    let lookup = |_name: String| {
        searches.fetch_add(1, Ordering::SeqCst);
        async { Some(A.to_string()) }
    };

    let first = link_mangadex_if_unset(&f.db, f.user_id, f.mal_id, lookup)
        .await
        .unwrap();
    assert_eq!(
        first,
        MangadexLink::Linked(A.into()),
        "the first view links"
    );
    assert_eq!(f.stored().await.as_deref(), Some(A));

    let second = link_mangadex_if_unset(&f.db, f.user_id, f.mal_id, lookup)
        .await
        .unwrap();
    assert_eq!(
        second,
        MangadexLink::Stored(A.into()),
        "the next one reads it"
    );
    assert_eq!(searches.load(Ordering::SeqCst), 1, "one search, ever");
    f.cleanup().await;
}

#[tokio::test]
async fn mangadex_link_db_a_stored_link_is_never_looked_up_or_replaced() {
    let Some(f) = Fixture::new(Some(B)).await else {
        return;
    };
    let out = link_mangadex_if_unset(&f.db, f.user_id, f.mal_id, |_| async {
        panic!("a linked series must not be searched")
    })
    .await
    .unwrap();
    assert_eq!(out, MangadexLink::Stored(B.into()));
    assert_eq!(f.stored().await.as_deref(), Some(B));
    f.cleanup().await;
}

#[tokio::test]
async fn mangadex_link_db_a_miss_or_a_malformed_id_writes_nothing() {
    let Some(f) = Fixture::new(None).await else {
        return;
    };
    for found in [None, Some("../../etc/passwd".to_string())] {
        let out = link_mangadex_if_unset(&f.db, f.user_id, f.mal_id, |_| async move { found })
            .await
            .unwrap();
        assert_eq!(out, MangadexLink::None);
        assert_eq!(f.stored().await, None);
    }
    f.cleanup().await;
}

#[tokio::test]
async fn mangadex_link_db_the_link_that_landed_first_wins() {
    let Some(f) = Fixture::new(None).await else {
        return;
    };
    // Another request (the user picking by hand, a second tab) records B
    // while this one is still searching; its A must not overwrite it, and
    // since this call wrote nothing it must not claim to have linked.
    let db = f.db.clone();
    let (user_id, mal_id) = (f.user_id, f.mal_id);
    let out = link_mangadex_if_unset(&f.db, user_id, mal_id, |_| async move {
        db.execute_raw(Statement::from_string(
            DbBackend::Postgres,
            format!(
                "UPDATE user_libraries SET mangadex_id = '{B}' WHERE user_id = {user_id} AND mal_id = {mal_id}"
            ),
        ))
        .await
        .expect("the racing write");
        Some(A.to_string())
    })
    .await
    .unwrap();
    assert_eq!(out, MangadexLink::Stored(B.into()));
    assert_eq!(f.stored().await.as_deref(), Some(B));
    f.cleanup().await;
}

#[tokio::test]
async fn mangadex_link_db_no_row_no_search() {
    let Some(f) = Fixture::new(None).await else {
        return;
    };
    let out = link_mangadex_if_unset(&f.db, f.user_id, f.mal_id + 500_000, |_| async {
        panic!("nothing to link, nothing to search")
    })
    .await
    .unwrap();
    assert_eq!(out, MangadexLink::None);
    f.cleanup().await;
}
