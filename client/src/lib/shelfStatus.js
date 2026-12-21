/**
 * 棚 · Which shelf filter a series belongs to, with the collection
 * override applied. Pure, so the rules can be tested without React or
 * Dexie; the dashboard and the card both read them from here.
 *
 * Automatic series (no `collection_status`) follow ownership exactly as
 * they always did. See `collectionStatus.js` for the override itself.
 */
import { isDropped, isStopped } from "@/lib/collectionStatus.js";
import { seriesIsComplete, wantedVolumes } from "@/lib/gaps.js";

/**
 * Ongoing (進): something owned, not everything, and still collected.
 * A series with no published total counts as long as the reader owns
 * something, as before.
 */
export function isOngoing(series, skipped = 0) {
  if (isStopped(series)) return false;
  const owned = series?.volumes_owned ?? 0;
  const target = wantedVolumes(series, skipped);
  return owned > 0 && (target === 0 || owned < target);
}

/**
 * Wishlist (願): tracked, nothing owned, a known total — and still
 * wanted. A paused or dropped series is not a wish.
 */
export function isWishlist(series) {
  return (
    !isStopped(series) &&
    (series?.volumes_owned ?? 0) === 0 &&
    (series?.volumes ?? 0) > 0
  );
}

/**
 * Complete (完): every wanted tome owned. Completeness is a fact about
 * the shelf, so it is purely ownership-derived: a dropped series that
 * holds every tome is complete, and wears the badge next to its
 * Dropped chip. Whether dropped series count toward the collection's
 * completion *rate* is a separate question, answered in
 * `utils/libraryStats.js` — they do not.
 */
export function isComplete(series, skipped = 0) {
  return seriesIsComplete(series, skipped);
}

/**
 * Upcoming (来): a series with an announced tome on the horizon —
 * unless the reader dropped it. A dropped series leaves the
 * forward-looking lists (Upcoming here; the calendar and the nightly
 * sweep on the server) the way a closed edition does. A paused series
 * stays: it is expected back.
 */
export function isUpcoming(series, announced = 0) {
  return announced > 0 && !isDropped(series);
}
