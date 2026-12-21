/**
 * 統計 · Single source of truth for "library aggregate stats".
 *
 * Three near-identical copies used to live in `SnapshotsPage`,
 * `useCollection`, and `AuthorPage`. They diverged on which fields
 * they emitted and on the `topGenres` cap (5 vs. 6). Centralising
 * here lets each caller pick the cap and only the fields they need.
 *
 * Returned shape:
 *   {
 *     seriesCount,      // number of distinct series in the input
 *     totalVolumes,     // sum of `volumes`
 *     totalOwned,       // sum of `volumes_owned`
 *     seriesComplete,   // count of series with volumes_owned >= wanted volumes (and > 0)
 *     completionPct,    // round((activeOwned / activeVolumes) * 100), 0 when activeVolumes is 0
 *     activeOwned,      // owned tomes of the series still being collected
 *     activeVolumes,    // wanted tomes of the series still being collected
 *     topGenres,        // sorted [{ name, count }] capped at `topGenresLimit`
 *   }
 *
 * Pass `skippedByMal` (from `lib/gaps.js`) to discount the volumes the
 * reader deliberately skipped; without it the function counts every
 * published tome, which is what every caller did before the column
 * existed.
 *
 * 収 · Two different questions live here, and a dropped series
 * (`collection_status`) answers them differently. Whether a series is
 * finished is a fact about the shelf: `seriesComplete` is purely
 * ownership-derived, so a dropped series holding every tome counts,
 * exactly as its Complete badge says. The completion *rate* is a
 * progress metric over the collection still being collected, so a
 * dropped series leaves it on both sides (`activeOwned` /
 * `activeVolumes`). Its tomes still count in `totalOwned` /
 * `totalVolumes` — those are what is physically on the shelf, and 5 / 20
 * stays 5 / 20. A paused series stays in everything: it is expected back.
 *
 * `topGenres` counts at the SERIES level — "genres this corpus
 * touches", not "genres weighted by volume count". `name`s are
 * trimmed; empty strings dropped.
 */
import { isDropped } from "@/lib/collectionStatus.js";

export function computeLibraryStats(
  rows,
  { topGenresLimit = 6, skippedByMal = null } = {},
) {
  const list = Array.isArray(rows) ? rows : [];

  let totalVolumes = 0;
  let totalOwned = 0;
  let seriesComplete = 0;
  let activeOwned = 0;
  let activeVolumes = 0;
  const genreFreq = new Map();

  for (const m of list) {
    // 飛 · Tomes the reader chose to skip are not part of the goal, so
    // they leave the denominator: owning the other ten of twelve is
    // finished, not 83 %. Callers that have no volume table pass
    // nothing and get the old count, unchanged.
    const skipped = skippedByMal?.get(m?.mal_id) ?? 0;
    const v = Math.max(0, (m?.volumes ?? 0) - skipped);
    const o = m?.volumes_owned ?? 0;
    totalVolumes += v;
    totalOwned += o;
    if (v > 0 && o >= v) seriesComplete += 1;
    if (!isDropped(m)) {
      activeOwned += o;
      activeVolumes += v;
    }
    for (const g of m?.genres ?? []) {
      const trimmed = String(g).trim();
      if (!trimmed) continue;
      genreFreq.set(trimmed, (genreFreq.get(trimmed) ?? 0) + 1);
    }
  }

  const completionPct =
    activeVolumes > 0 ? Math.round((activeOwned / activeVolumes) * 100) : 0;
  // 率 · The same fraction to one decimal, for the surfaces that show it
  // large enough to earn one. Derived here rather than recomputed at the
  // call site so "61 %" and "61,4 %" can never disagree about which
  // fraction they are rounding — the dashboard, the profile and the
  // stats page each used to count this for themselves, from two
  // different denominators, and printed three different answers for one
  // shelf.
  const completionRate =
    activeVolumes > 0
      ? Number(((activeOwned / activeVolumes) * 100).toFixed(1))
      : 0;

  const topGenres = Array.from(genreFreq.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, topGenresLimit)
    .map(([name, count]) => ({ name, count }));

  return {
    seriesCount: list.length,
    totalVolumes,
    totalOwned,
    seriesComplete,
    activeOwned,
    activeVolumes,
    completionPct,
    completionRate,
    topGenres,
  };
}

/**
 * 重 · Doubles — copies held beyond the first, across a set of volume
 * rows. Only a copy that is actually on the shelf counts: owned, and
 * released (an announced tome cannot be held twice).
 *
 * Returned shape:
 *   {
 *     extraCopies,  // sum of `extra_copies` over qualifying rows
 *     tomes,        // rows with at least one extra copy
 *     series,       // distinct mal_ids among them
 *     value,        // Σ price × extra_copies over priced rows, 2 decimals —
 *                   // an estimate that assumes each extra cost what the first did
 *     pricedTomes,  // rows that fed `value`
 *   }
 */
export function computeDoubles(volumes, now = Date.now()) {
  let extraCopies = 0;
  let tomes = 0;
  let value = 0;
  let pricedTomes = 0;
  const series = new Set();
  for (const v of Array.isArray(volumes) ? volumes : []) {
    if (!v?.owned) continue;
    const extra = Math.trunc(Number(v.extra_copies)) || 0;
    if (extra <= 0) continue;
    const release = v.release_date ? new Date(v.release_date).getTime() : NaN;
    if (Number.isFinite(release) && release > now) continue;
    extraCopies += extra;
    tomes += 1;
    if (v.mal_id != null) series.add(v.mal_id);
    const price = Number(v.price) || 0;
    if (price > 0) {
      value += price * extra;
      pricedTomes += 1;
    }
  }
  return {
    extraCopies,
    tomes,
    series: series.size,
    value: Number(value.toFixed(2)),
    pricedTomes,
  };
}
