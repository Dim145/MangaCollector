import { describe, expect, it } from "vitest";
import { computeDoubles, computeLibraryStats } from "./libraryStats.js";

/*
 * `computeLibraryStats` is the single source of truth behind the
 * profile dashboard, the snapshot page and the author page. Its
 * contract is documented in the module header — these tests pin each
 * clause of it, with particular attention to the rounding and
 * tie-breaking rules that the three former copies disagreed on.
 */

const series = (over = {}) => ({
  volumes: 0,
  volumes_owned: 0,
  genres: [],
  ...over,
});

describe("computeLibraryStats", () => {
  it("returns a zeroed shape for an empty library", () => {
    expect(computeLibraryStats([])).toEqual({
      seriesCount: 0,
      totalVolumes: 0,
      totalOwned: 0,
      seriesComplete: 0,
      activeOwned: 0,
      activeVolumes: 0,
      completionPct: 0,
      completionRate: 0,
      topGenres: [],
    });
  });

  it("rounds one fraction two ways, never two fractions", () => {
    // 率 · The dashboard shows the integer, the profile the decimal.
    // They disagreed for years because each counted its own numerator
    // and denominator; the point of returning both here is that they
    // cannot any more.
    const stats = computeLibraryStats([
      { volumes: 7, volumes_owned: 3 },
      { volumes: 5, volumes_owned: 2 },
    ]);
    // 5 owned of 12 = 41.666…
    expect(stats.totalOwned).toBe(5);
    expect(stats.totalVolumes).toBe(12);
    expect(stats.completionRate).toBe(41.7);
    expect(stats.completionPct).toBe(42);
    expect(Math.round(stats.completionRate)).toBe(stats.completionPct);
  });

  it.each([[null], [undefined], ["not an array"], [42], [{}]])(
    "treats non-array input %p as an empty library",
    (input) => {
      expect(computeLibraryStats(input).seriesCount).toBe(0);
    },
  );

  it("sums volumes and owned counts across series", () => {
    const stats = computeLibraryStats([
      series({ volumes: 10, volumes_owned: 4 }),
      series({ volumes: 5, volumes_owned: 5 }),
    ]);
    expect(stats.seriesCount).toBe(2);
    expect(stats.totalVolumes).toBe(15);
    expect(stats.totalOwned).toBe(9);
  });

  it("counts a series as complete when owned meets or exceeds volumes", () => {
    const stats = computeLibraryStats([
      series({ volumes: 5, volumes_owned: 5 }), // exactly complete
      series({ volumes: 5, volumes_owned: 7 }), // over-owned (duplicates)
      series({ volumes: 5, volumes_owned: 4 }), // incomplete
    ]);
    expect(stats.seriesComplete).toBe(2);
  });

  it("does not count an ongoing series with unknown volume count as complete", () => {
    // `volumes: 0` means "MAL doesn't know yet" — owning 3 of an
    // unknown total is not completion, and the `v > 0` guard is what
    // keeps the profile page from claiming otherwise.
    const stats = computeLibraryStats([
      series({ volumes: 0, volumes_owned: 3 }),
    ]);
    expect(stats.seriesComplete).toBe(0);
  });

  it("rounds the completion percentage to the nearest integer", () => {
    // 1/3 → 33.33… → 33
    expect(
      computeLibraryStats([series({ volumes: 3, volumes_owned: 1 })])
        .completionPct,
    ).toBe(33);
    // 2/3 → 66.66… → 67
    expect(
      computeLibraryStats([series({ volumes: 3, volumes_owned: 2 })])
        .completionPct,
    ).toBe(67);
  });

  it("reports 0% rather than NaN when no series has a volume count", () => {
    const stats = computeLibraryStats([
      series({ volumes: 0, volumes_owned: 0 }),
    ]);
    expect(stats.completionPct).toBe(0);
    expect(Number.isNaN(stats.completionPct)).toBe(false);
  });

  it("tolerates missing fields and null rows", () => {
    const stats = computeLibraryStats([{}, null, undefined, { volumes: 2 }]);
    expect(stats.seriesCount).toBe(4);
    expect(stats.totalVolumes).toBe(2);
    expect(stats.totalOwned).toBe(0);
  });

  describe("topGenres", () => {
    it("counts genres once per series, not per volume", () => {
      const stats = computeLibraryStats([
        series({ volumes: 100, volumes_owned: 100, genres: ["Action"] }),
        series({ volumes: 1, volumes_owned: 1, genres: ["Action"] }),
      ]);
      // Weighted by volumes this would be 101; series-level it is 2.
      expect(stats.topGenres).toEqual([{ name: "Action", count: 2 }]);
    });

    it("sorts by descending count", () => {
      const stats = computeLibraryStats([
        series({ genres: ["Action", "Drama"] }),
        series({ genres: ["Action"] }),
        series({ genres: ["Action", "Drama"] }),
      ]);
      expect(stats.topGenres).toEqual([
        { name: "Action", count: 3 },
        { name: "Drama", count: 2 },
      ]);
    });

    it("breaks count ties alphabetically so the order is stable", () => {
      const stats = computeLibraryStats([
        series({ genres: ["Seinen", "Action", "Mystery"] }),
      ]);
      expect(stats.topGenres.map((g) => g.name)).toEqual([
        "Action",
        "Mystery",
        "Seinen",
      ]);
    });

    it("caps the list at the default limit of 6", () => {
      const genres = ["a", "b", "c", "d", "e", "f", "g", "h"];
      const stats = computeLibraryStats([series({ genres })]);
      expect(stats.topGenres).toHaveLength(6);
    });

    it("honours an explicit topGenresLimit", () => {
      const genres = ["a", "b", "c", "d", "e", "f", "g", "h"];
      expect(
        computeLibraryStats([series({ genres })], { topGenresLimit: 3 }),
      ).toHaveProperty("topGenres.length", 3);
    });

    it("trims whitespace and drops empty genre names", () => {
      const stats = computeLibraryStats([
        series({ genres: ["  Action  ", "", "   ", "Action"] }),
      ]);
      expect(stats.topGenres).toEqual([{ name: "Action", count: 2 }]);
    });

    it("survives a series whose genres field is missing", () => {
      expect(() => computeLibraryStats([{ volumes: 1 }])).not.toThrow();
      expect(computeLibraryStats([{ volumes: 1 }]).topGenres).toEqual([]);
    });
  });
});

describe("computeDoubles", () => {
  const NOW = Date.UTC(2026, 8, 13);
  const vol = (over) => ({
    id: 1,
    mal_id: 13,
    owned: true,
    price: 7.5,
    extra_copies: 0,
    release_date: null,
    ...over,
  });

  it("returns zeros for nothing, junk and single copies", () => {
    const zero = {
      extraCopies: 0,
      tomes: 0,
      series: 0,
      value: 0,
      pricedTomes: 0,
    };
    expect(computeDoubles(undefined, NOW)).toEqual(zero);
    expect(computeDoubles("nope", NOW)).toEqual(zero);
    expect(
      computeDoubles([vol(), vol({ id: 2, extra_copies: "many" })], NOW),
    ).toEqual(zero);
  });

  it("sums extras, counts tomes and distinct series, prices the estimate", () => {
    const rows = [
      vol({ id: 1, extra_copies: 1 }),
      vol({ id: 2, extra_copies: 2, price: 10 }),
      vol({ id: 3, mal_id: 2, extra_copies: 1, price: null }),
    ];
    expect(computeDoubles(rows, NOW)).toEqual({
      extraCopies: 4,
      tomes: 3,
      series: 2,
      value: 27.5,
      pricedTomes: 2,
    });
  });

  it("ignores copies that are not on the shelf", () => {
    const rows = [
      vol({ id: 1, owned: false, extra_copies: 3 }),
      vol({
        id: 2,
        extra_copies: 2,
        release_date: new Date(NOW + 86400000).toISOString(),
      }),
      vol({ id: 3, extra_copies: -1 }),
      vol({
        id: 4,
        extra_copies: 1,
        release_date: new Date(NOW - 86400000).toISOString(),
      }),
    ];
    expect(computeDoubles(rows, NOW)).toMatchObject({
      extraCopies: 1,
      tomes: 1,
    });
  });
});

describe("with volumes the reader skipped", () => {
  /*
   * 飛 · The skipped tomes leave the denominator. A shelf of twelve
   * with two skipped and ten owned reads 100 %, because that is what
   * the reader set out to collect.
   */
  const shelf = [{ mal_id: 1, volumes: 12, volumes_owned: 10, genres: [] }];

  it("counts every published tome when nothing is skipped", () => {
    const out = computeLibraryStats(shelf);
    expect(out.totalVolumes).toBe(12);
    expect(out.completionPct).toBe(83);
    expect(out.seriesComplete).toBe(0);
  });

  it("discounts them when told about them", () => {
    const out = computeLibraryStats(shelf, {
      skippedByMal: new Map([[1, 2]]),
    });
    expect(out.totalVolumes).toBe(10);
    expect(out.completionPct).toBe(100);
    expect(out.seriesComplete).toBe(1);
  });

  it("ignores a count for a series that is not there", () => {
    const out = computeLibraryStats(shelf, {
      skippedByMal: new Map([[999, 5]]),
    });
    expect(out.totalVolumes).toBe(12);
  });
});

/*
 * 収 · A dropped series leaves the percentage, and nothing else: the
 * finished-series count is ownership alone, and what is on the shelf
 * is still on the shelf.
 */
describe("computeLibraryStats and the collection status", () => {
  const library = (extra) => [
    { volumes: 10, volumes_owned: 10 },
    { volumes: 10, volumes_owned: 5 },
    ...extra,
  ];

  it("keeps a dropped series' tomes in the physical totals", () => {
    const stats = computeLibraryStats(
      library([{ volumes: 20, volumes_owned: 5, collection_status: "dropped" }]),
    );
    expect(stats.seriesCount).toBe(3);
    expect(stats.totalOwned).toBe(20);
    expect(stats.totalVolumes).toBe(40);
  });

  it("leaves a dropped series out of the percentage, on both sides", () => {
    const stats = computeLibraryStats(
      library([{ volumes: 20, volumes_owned: 5, collection_status: "dropped" }]),
    );
    // 15 of 20 for the two series still being collected, not 20 of 40.
    expect(stats.activeOwned).toBe(15);
    expect(stats.activeVolumes).toBe(20);
    expect(stats.completionPct).toBe(75);
    expect(stats.completionRate).toBe(75);
  });

  it("counts a dropped series as completed when it holds every tome", () => {
    const stats = computeLibraryStats(
      library([{ volumes: 8, volumes_owned: 8, collection_status: "dropped" }]),
    );
    // The base library contributes one finished series of its own.
    expect(stats.seriesComplete).toBe(2);
    expect(stats.totalOwned).toBe(23);
    // …but a dropped series missing tomes is no more complete than
    // any other unfinished one.
    const partial = computeLibraryStats(
      library([{ volumes: 8, volumes_owned: 5, collection_status: "dropped" }]),
    );
    expect(partial.seriesComplete).toBe(1);
  });

  it("does not let a dropped series raise the percentage either", () => {
    const stats = computeLibraryStats([
      { volumes: 10, volumes_owned: 5 },
      { volumes: 10, volumes_owned: 10, collection_status: "dropped" },
    ]);
    expect(stats.completionPct).toBe(50);
  });

  it("keeps a paused series in every figure, since it is expected back", () => {
    const stats = computeLibraryStats(
      library([{ volumes: 20, volumes_owned: 5, collection_status: "paused" }]),
    );
    expect(stats.activeVolumes).toBe(40);
    expect(stats.completionPct).toBe(50);
  });

  it("reads 0 rather than NaN when every series is dropped", () => {
    const stats = computeLibraryStats([
      { volumes: 10, volumes_owned: 5, collection_status: "dropped" },
    ]);
    expect(stats.activeVolumes).toBe(0);
    expect(stats.completionPct).toBe(0);
    expect(stats.totalOwned).toBe(5);
  });

  it("is unchanged for a library with no status set", () => {
    const stats = computeLibraryStats(library([]));
    expect(stats.completionPct).toBe(75);
    expect(stats.activeOwned).toBe(stats.totalOwned);
    expect(stats.activeVolumes).toBe(stats.totalVolumes);
  });
});
