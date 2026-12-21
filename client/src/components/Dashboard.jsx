import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router-dom";
import MangaGrid from "./dashboard/MangaGrid.jsx";
import DensityToggle from "./dashboard/DensityToggle.jsx";
import { gridClassFor } from "@/lib/gridDensity.js";
import { useGridDensity } from "@/hooks/useGridDensity.js";
import SortMenu from "./dashboard/SortMenu.jsx";
import { LENSES, SORT_LABEL_KEYS } from "./dashboard/viewOptions.js";
import BulkActionsBar from "./BulkActionsBar.jsx";
import DefaultBackground from "./DefaultBackground";
import PullToRefresh from "./ui/PullToRefresh.jsx";
import { syncOutbox } from "@/lib/sync.js";
import MangaSearchBar from "./MangaSearchBar";
import GapSuggestions from "./GapSuggestions.jsx";
import LoansWidget from "./LoansWidget.jsx";
import { FilterButton, ActiveChips } from "./TagFilter.jsx";
import Skeleton from "./ui/Skeleton.jsx";
import MarginaliaPaper from "./ui/MarginaliaPaper.jsx";
import WelcomeTour from "./LazyWelcomeTour.jsx";
import SeasonGreeting from "./SeasonGreeting.jsx";
import { hasSeenTour } from "@/lib/tour.js";
import SettingsContext from "@/SettingsContext.js";
import { useLibrary } from "@/hooks/useLibrary.js";
import { useAllVolumes } from "@/hooks/useVolumes.js";
import { useStreak } from "@/hooks/useStreak.js";
import { filterAdultGenreIfNeeded } from "@/utils/library.js";
import { DEFAULT_SORT, normalizeSort, sortLibrary } from "@/utils/librarySort.js";
import { skippedCounts } from "@/lib/gaps.js";
import { isStopped } from "@/lib/collectionStatus.js";
import {
  isComplete,
  isOngoing,
  isUpcoming,
  isWishlist,
} from "@/lib/shelfStatus.js";
import { computeLibraryStats } from "@/utils/libraryStats.js";
import { useLang, useT } from "@/i18n/index.jsx";
import { announce } from "@/lib/announce.js";

// All series are rendered on mount — `content-visibility: auto` on each
// card (see render below) lets the browser skip layout / paint for
// offscreen cards, and the document is full-height from frame 1 so
// scroll restoration after a back-navigation lands inside it instead
// of clamping against a partially-rendered grid.

// Two sessionStorage keys: scroll-Y is written at ~60 Hz so it's kept
// raw to skip the JSON cost.
// 遅 · The phone's filter sheet — fetched when its button is approached,
// rendered once pressed, kept mounted after for its exit animation.
const loadFiltersSheet = () => import("./dashboard/FiltersSheet.jsx");
const FiltersSheet = lazy(loadFiltersSheet);

const DASHBOARD_STATE_KEY = "mc:dashboard:view";

// Lens predicates lean on `created_on` / `modified_on` from the
// library rows. Cheap shared helpers — `parseTs` returns 0 (epoch)
// for missing or malformed values so the comparisons safely degrade
// to "never matches" rather than throwing.
const DAY_MS = 24 * 60 * 60 * 1000;
function parseTs(value) {
  if (!value) return 0;
  const n = new Date(value).getTime();
  return Number.isFinite(n) ? n : 0;
}

function readPersistedDashboardState() {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(DASHBOARD_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return {
      query: typeof parsed.query === "string" ? parsed.query : "",
      filter: typeof parsed.filter === "string" ? parsed.filter : "all",
      activeTags: Array.isArray(parsed.activeTags) ? parsed.activeTags : [],
      // 鏡 · Lens (time-based smart filter). Mutex with `filter`: a
      // lens forces `filter = "all"` so the two axes don't compose
      // ambiguously. Old persisted states without the field default
      // to null (no lens) — backwards-compatible.
      lens: typeof parsed.lens === "string" ? parsed.lens : null,
      // 並 · Sort `{ key, dir }` — validated by `normalizeSort` at use
      // time, so an unknown key from an older build falls back to the
      // title order instead of throwing.
      sort: parsed.sort && typeof parsed.sort === "object" ? parsed.sort : null,
    };
  } catch {
    return null;
  }
}

function writePersistedDashboardState(state) {
  if (typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.setItem(DASHBOARD_STATE_KEY, JSON.stringify(state));
  } catch {
    /* quota / private mode — non-fatal */
  }
}

export default function Dashboard() {
  // Single read of the persisted state at mount time — used to seed
  // every piece of view state below. Subsequent state changes are
  // each individually persisted in their own effect.
  const persisted = useMemo(() => readPersistedDashboardState(), []);

  const [query, setQuery] = useState(() => persisted?.query ?? "");
  const [filter, setFilter] = useState(() => persisted?.filter ?? "all");
  // filter ∈ "all" | "inprogress" | "wishlist" | "complete" | "tsundoku"
  //          | "upcoming" | "stopped"
  //   inprogress → at least one owned volume but not all (vraiment "en cours")
  //   wishlist   → tracked but zero volumes acquired (願 · negai)
  //   complete   → every tracked volume owned
  //   tsundoku   → at least one owned-but-unread volume
  //   stopped    → paused or dropped by the reader (収 collection status);
  //                those leave inprogress and wishlist, never "all"
  // The filters are mutually exclusive; "inprogress" used to also catch
  // wishlist series (owned === 0), which made the ladder ambiguous. The
  // new contract gives wishlist its own bucket.

  // 鏡 · Lens — time-based "smart filter" that's mutex with the rank
  // filter above. When a lens is set, `filter` is forced to "all" so
  // the two axes don't compose ambiguously (e.g. "complete AND
  // recent" is well-defined but harder to surface in the UI than a
  // single chip; v1 keeps it strictly mutex).
  //   recent         → series added in the last 30 days
  //   sleeping       → series untouched 6+ months
  //   wishlist_aged  → wishlist items > 1 year old
  const [lens, setLens] = useState(() => persisted?.lens ?? null);

  // 並 · Sort order of the grid — `{ key, dir }`, see utils/librarySort.
  // Orthogonal to the filter axes above: it only reorders whatever
  // survives them. Title A→Z by default; the Dexie read underneath is
  // in mal_id order, which is no order at all for a reader.
  const [sort, setSort] = useState(() => normalizeSort(persisted?.sort));

  // 題 · The phone's filter sheet — order, lenses and genres, which
  // stand in their own rows and popovers from `sm:` up.
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetMounted, setSheetMounted] = useState(false);

  // 札 · The status tabs. Where the row scrolls (a narrow screen, a long
  // language), the selected tab is brought into it — horizontally only:
  // `scrollIntoView` would also move the page, under the scroll memory.
  const tablistRef = useRef(null);
  useEffect(() => {
    const list = tablistRef.current;
    const tab = list?.querySelector('[aria-selected="true"]');
    if (!list || !tab || list.scrollWidth <= list.clientWidth) return;
    list.scrollLeft = tab.offsetLeft - (list.clientWidth - tab.offsetWidth) / 2;
  }, [filter]);
  const onTablistKey = (event) => {
    const tabs = [...(tablistRef.current?.querySelectorAll('[role="tab"]') ?? [])];
    const at = tabs.indexOf(document.activeElement);
    if (at < 0) return;
    const next =
      event.key === "ArrowRight"
        ? (at + 1) % tabs.length
        : event.key === "ArrowLeft"
          ? (at - 1 + tabs.length) % tabs.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? tabs.length - 1
              : -1;
    if (next < 0) return;
    event.preventDefault();
    tabs[next].focus();
    tabs[next].click();
  };

  // 一括 · Bulk-select state. NOT persisted — selection is a transient
  // UI mode tied to the current tab; reloading the page clears it on
  // purpose so a forgotten selection doesn't auto-apply on the next
  // visit. `selectionMode` is the gate (set on first long-press /
  // Cmd-click) and `selectedIds` is the Set<mal_id> of picks. The
  // BulkActionsBar at the bottom of the page reads both.
  const { density } = useGridDensity();
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set());

  const exitSelection = useCallback(() => {
    setSelectionMode(false);
    setSelectedIds(new Set());
  }, []);

  const toggleSelected = useCallback((mal_id) => {
    if (mal_id == null) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(mal_id)) next.delete(mal_id);
      else next.add(mal_id);
      return next;
    });
  }, []);

  // 選 · The visible way in — a long press and a Cmd/Ctrl-click were the
  // only ones, and neither is something a reader finds by looking.
  const startSelection = useCallback(() => {
    setSelectionMode(true);
    setSelectedIds(new Set());
  }, []);

  const enterSelectionWith = useCallback((mal_id) => {
    if (mal_id == null) return;
    setSelectionMode(true);
    setSelectedIds(new Set([mal_id]));
  }, []);

  // ESC exits selection mode globally (independent of any modal's
  // own ESC handling). The keydown listener is gated on
  // `selectionMode` so it doesn't compete with the focus-trap inside
  // open modals — those install their own ESC + the global one
  // here just sees the synthetic event as a no-op.
  useEffect(() => {
    if (!selectionMode) return;
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        exitSelection();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectionMode, exitSelection]);
  // Genre filter — Set<string>. Multi-select with AND intersection (series
  // must carry every selected tag to remain visible). Kept as Set for O(1)
  // membership checks in the hot filter path below.
  const [activeTags, setActiveTags] = useState(
    () => new Set(persisted?.activeTags ?? []),
  );
  const { adult_content_level, shelf_3d_enabled } = useContext(SettingsContext);
  const navigate = useNavigate();
  const t = useT();
  const lang = useLang();

  // 並 · Tag toggles update state directly. The earlier revisions
  // wrapped them in `withViewTransition` for a per-card FLIP morph
  // between filter states, but the View Transitions composited the
  // page chrome's translucent surfaces (search bar, atmosphere)
  // visibly darker for the duration of the animation, and every
  // attempted opt-out (root opacity hard-cut, view-transition-name:
  // none, opaque-during-VT, transition-all removal) either left
  // residual flicker or broke the card animation entirely. The
  // brutal-but-stable behaviour is the surviving compromise.
  const toggleTag = useCallback((name) => {
    setActiveTags((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);

  const clearTags = useCallback(() => setActiveTags(new Set()), []);

  const { data: rawLibrary, isInitialLoad, isEmpty } = useLibrary();
  const { data: allVolumes } = useAllVolumes();
  // 飛 · Tomes the reader chose to skip, per series. Feeds the header
  // figures and the 完 / 進 filters: a run of twelve with two skipped
  // is a run of ten, and owning the ten is finished.
  const skippedByMal = useMemo(() => skippedCounts(allVolumes), [allVolumes]);

  // 始 · Welcome tour gating.
  // Auto-open on the first dashboard visit when the archive is genuinely
  // empty AND the user hasn't seen (or dismissed) the tour. We wait for
  // the library hook to finish its initial fetch before deciding —
  // surfacing the tour against a cached library that's still loading
  // would be misleading. The tour itself persists the seen flag on
  // close, so the auto-open path fires at most once.
  const [tourOpen, setTourOpen] = useState(false);
  useEffect(() => {
    if (isInitialLoad) return;
    if (!isEmpty) return;
    if (hasSeenTour()) return;
    setTourOpen(true);
  }, [isInitialLoad, isEmpty]);
  const library = useMemo(
    () => filterAdultGenreIfNeeded(adult_content_level, rawLibrary ?? []),
    [adult_content_level, rawLibrary],
  );

  // Series where every owned volume is flagged collector (and at least one is
  // owned). Discreet gold 限 seal on the poster tells the user "full collector
  // set". Computed once at the Dashboard level so each card stays cheap.
  // Tsundoku map is derived in the same pass — one per series counting
  // owned but unread volumes (owned && !read_at). Piggyback avoids a
  // second full scan of the volumes array.
  const { allCollectorSet, tsundokuByMal, upcomingByMal, nextUpcomingByMal } =
    useMemo(() => {
      const byMal = new Map();
      const tsundoku = new Map();
      // 来 · Upcoming-volume tally per series. A series counts as
      // "upcoming" the moment it has at least one announced tome
      // whose release_date is still in the future. Computed in the
      // same pass as collector / tsundoku to avoid a second sweep
      // over the volumes array.
      const upcoming = new Map();
      // 次 · Per-series record of the SOONEST upcoming volume
      // ({ vol_num, release_date_ms }). Surfaced on the dashboard
      // card when the user already owns every published volume —
      // the "you're caught up, here's what arrives next" moment.
      // Storing the timestamp as a number avoids re-parsing the
      // ISO string on every comparison while sweeping.
      const nextUpcoming = new Map();
      const now = Date.now();
      for (const v of allVolumes ?? []) {
        // Track upcoming irrespective of `owned` — an upcoming tome
        // is by definition unowned (server enforces). The flag we're
        // computing is "this series has something on the horizon".
        if (v.release_date) {
          const ts = new Date(v.release_date).getTime();
          if (!Number.isNaN(ts) && ts > now) {
            upcoming.set(v.mal_id, (upcoming.get(v.mal_id) ?? 0) + 1);
            // Keep only the soonest one per series.
            const cur = nextUpcoming.get(v.mal_id);
            if (!cur || ts < cur.release_date_ms) {
              nextUpcoming.set(v.mal_id, {
                vol_num: v.vol_num,
                release_date_ms: ts,
              });
            }
          }
        }
        if (!v.owned) continue;
        const entry = byMal.get(v.mal_id) ?? {
          any: false,
          anyNonCollector: false,
        };
        entry.any = true;
        if (!v.collector) entry.anyNonCollector = true;
        byMal.set(v.mal_id, entry);
        if (!v.read_at) {
          tsundoku.set(v.mal_id, (tsundoku.get(v.mal_id) ?? 0) + 1);
        }
      }
      const set = new Set();
      for (const [mal, { any, anyNonCollector }] of byMal) {
        if (any && !anyNonCollector) set.add(mal);
      }
      return {
        allCollectorSet: set,
        tsundokuByMal: tsundoku,
        upcomingByMal: upcoming,
        nextUpcomingByMal: nextUpcoming,
      };
    }, [allVolumes]);

  // 数 · The shelf's headline figures, from the one function that
  // defines them (`utils/libraryStats.js`). The dashboard, the profile
  // and the stats page each counted this for themselves and printed
  // three different answers for the same shelf; they all read the same
  // numbers now.
  const stats = useMemo(() => {
    const { seriesCount, totalOwned, totalVolumes, seriesComplete } =
      computeLibraryStats(library, { skippedByMal });
    return {
      series: seriesCount,
      owned: totalOwned,
      total: totalVolumes,
      complete: seriesComplete,
      // 収 · The header percentage is the plain fraction of the volumes
      // figure beside it (owned / total), dropped series included: the
      // two numbers sit side by side and must agree. The dropped-
      // excluding completion rate lives where it is explained — the
      // stats page, the profile, the per-author/publisher figures.
      pct:
        totalVolumes > 0 ? Math.round((totalOwned / totalVolumes) * 100) : 0,
    };
  }, [library, skippedByMal]);

  // 遅 · The field follows every keystroke; the shelf follows the
  // deferred copy. Filtering and re-laying the grid took 70–90 ms a key
  // on 128 series (measured, CPU ×4), all of it inside the key's own
  // frame; deferred, React renders the new shelf in an interruptible
  // pass and the next keystroke lands first.
  const deferredQuery = useDeferredValue(query);
  const filtered = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    let result = library;
    if (q) {
      result = result.filter((m) => m.name?.toLowerCase().includes(q));
    }
    // 鏡 · Lens takes precedence over the rank filter (mutex). Rank
    // is only consulted when no lens is engaged — the UI mirrors
    // that by forcing `filter = "all"` whenever a lens is selected.
    if (lens === "recent") {
      // 新 · Added in the last 30 days. Uses `created_on` from the
      // server-side library row.
      const cutoff = Date.now() - 30 * DAY_MS;
      result = result.filter((m) => parseTs(m.created_on) > cutoff);
    } else if (lens === "sleeping") {
      // 眠 · Untouched in the last 6 months — `modified_on` covers
      // any volume mutation, ownership flip, or metadata edit.
      const cutoff = Date.now() - 180 * DAY_MS;
      result = result.filter((m) => parseTs(m.modified_on) < cutoff);
    } else if (lens === "wishlist_aged") {
      // 慕 · Wishlist longing for > 1 year. Same predicate as the
      // wishlist rank but layered with a creation-age guard.
      const cutoff = Date.now() - 365 * DAY_MS;
      result = result.filter(
        (m) => isWishlist(m) && parseTs(m.created_on) < cutoff,
      );
    } else if (filter === "complete") {
      result = result.filter((m) =>
        isComplete(m, skippedByMal.get(m.mal_id) ?? 0),
      );
    } else if (filter === "inprogress") {
      // Genuinely in flight: at least one owned volume, but not all of
      // them. Series with no published total (volumes === 0) also count
      // here as long as the user owns something — they're objectively
      // "being collected". A paused or dropped series is not (収).
      result = result.filter((m) =>
        isOngoing(m, skippedByMal.get(m.mal_id) ?? 0),
      );
    } else if (filter === "wishlist") {
      // 願 · tracked, none owned yet. Requires a known total so we never
      // confuse a freshly-imported custom series (no published count) with
      // a deliberate wishlist intent. A paused or dropped one is no wish.
      result = result.filter((m) => isWishlist(m));
    } else if (filter === "stopped") {
      // 止 · Paused or dropped by the reader — kept off Ongoing and
      // Wishlist, still on the shelf, listed here and in All.
      result = result.filter((m) => isStopped(m));
    } else if (filter === "tsundoku") {
      // Tsundoku (積読) = series with ≥1 owned-but-unread volume.
      result = result.filter((m) => (tsundokuByMal.get(m.mal_id) ?? 0) > 0);
    } else if (filter === "upcoming") {
      // 来 · Series with ≥1 announced-but-not-yet-released tome —
      // the calendar's "this is on the horizon" axis surfaced as a
      // dashboard filter so the user can drill in from the library
      // grid without leaving the page. A dropped series leaves it
      // (収): the reader will not buy that tome, whoever prints it.
      result = result.filter((m) =>
        isUpcoming(m, upcomingByMal.get(m.mal_id) ?? 0),
      );
    }
    // Tag intersection — AND logic. Each series must carry every selected
    // tag. Genres are trimmed at read time so "  Romance " matches "Romance".
    if (activeTags.size > 0) {
      result = result.filter((m) => {
        const owned = new Set(
          (m.genres ?? []).map((g) => (g ?? "").trim()).filter(Boolean),
        );
        for (const tag of activeTags) {
          if (!owned.has(tag)) return false;
        }
        return true;
      });
    }
    return result;
    // `tsundokuByMal` is a memoised Map; including it as a dep lets
    // the filter recompute when the tsundoku slice changes (a volume
    // flip toggles a row in/out of the "積" bucket). `lens` is on the
    // dep list so engaging a smart filter triggers a recompute.
  }, [
    library,
    filter,
    deferredQuery,
    activeTags,
    tsundokuByMal,
    upcomingByMal,
    lens,
    skippedByMal,
  ]);

  // 並 · Order is applied after filtering, on the (usually smaller)
  // survivor list. Collation follows the UI language; the "upcoming"
  // key reads the next-release map already derived for the cards.
  const sorted = useMemo(
    () => sortLibrary(filtered, sort, { locale: lang, nextUpcomingByMal }),
    [filtered, sort, lang, nextUpcomingByMal],
  );

  useEffect(() => {
    writePersistedDashboardState({
      query,
      filter,
      activeTags: Array.from(activeTags),
      lens,
      sort,
    });
  }, [query, filter, activeTags, lens, sort]);

  // Back to the top when the reader changes what the shelf shows —
  // compared against the previous values, not "the first run": React
  // runs effects twice in development, which turned a skip-once guard
  // into a reset on mount. Where the shelf was scrolled to is the app
  // shell's business (`hooks/useScrollMemory.js`); this only says that a
  // new list starts at its top.
  const lastViewRef = useRef(null);
  useEffect(() => {
    const view = {
      filter,
      query,
      tags: Array.from(activeTags).sort().join("\u0000"),
    };
    const prev = lastViewRef.current;
    lastViewRef.current = view;
    if (!prev) return;
    if (
      prev.filter === view.filter &&
      prev.query === view.query &&
      prev.tags === view.tags
    ) {
      return;
    }
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  }, [filter, query, activeTags]);

  // 告 · What a change of view left on the shelf, said to a screen reader
  // (`lib/announce.js`) — a sighted reader sees the grid change, a blind
  // one heard nothing. Compared against the previous view, not the first
  // run (development runs effects twice), and said once the reader has
  // paused: typing in the search field is not read count by count.
  const lastSpokenViewRef = useRef(null);
  // Read when the pause ends, so a sync landing in between neither cancels
  // the sentence nor says a stale count.
  const shownCountRef = useRef(0);
  useEffect(() => {
    shownCountRef.current = filtered.length;
  }, [filtered.length]);
  useEffect(() => {
    if (isInitialLoad) return undefined;
    const view = [
      filter,
      lens ?? "",
      deferredQuery.trim().toLowerCase(),
      Array.from(activeTags).sort().join("\u0000"),
    ].join("\u0001");
    const prev = lastSpokenViewRef.current;
    lastSpokenViewRef.current = view;
    if (prev == null || prev === view) return undefined;
    const timer = window.setTimeout(
      () => announce(t("dashboard.resultsAnnounce", { n: shownCountRef.current })),
      700,
    );
    return () => window.clearTimeout(timer);
  }, [filter, lens, deferredQuery, activeTags, isInitialLoad, t]);

  return (
    <DefaultBackground>
      <WelcomeTour open={tourOpen} onClose={() => setTourOpen(false)} />
      {/* 引 · Pull-to-refresh — touch-only. Desktop pays nothing
          (touch listeners no-op without a touch start). The refresh
          callback drives the same `syncOutbox({ force: true })` the
          sync runner uses internally, so any pending outbox writes
          flush AND we pull a fresh server snapshot in one go. */}
      <PullToRefresh
        onRefresh={async () => {
          await syncOutbox({ force: true });
        }}
      >
        {/* 上 · Tighter on a phone: the shelf is what the page is for,
            and its first row has to start inside the first screen (it is
            also the page's largest paint). */}
        <div className="mx-auto max-w-7xl px-4 pt-5 pb-nav md:pb-16 sm:px-6 sm:pt-8 md:pt-12">
          {/* 季節 · Once-per-season banner. Self-renders nothing when
            the current season has already been greeted; sits above
            the masthead so it reads as a foreword to the page rather
            than another stat row. */}
          <SeasonGreeting />
          {/* Masthead */}
          <header className="mb-4 animate-fade-up sm:mb-8">
            {/* 上 · The running head is the header's own word again on a
                phone ("ARCHIVE MangaCollector"); it reads from `sm:` up. */}
            <div className="hidden items-baseline gap-3 sm:flex">
              <span className="font-mono text-xs uppercase tracking-[0.3em] text-washi-dim">
                {t("dashboard.archive")}
              </span>
              <span className="h-px flex-1 bg-gradient-to-r from-border to-transparent" />
            </div>

            {/* 帯 · Stat ribbon — compressed from the previous 4-card
              grid (≈140 px tall) to a single line read.
              Why the change:
                The dashboard's centre-of-gravity is the series grid.
                Four full stat-cards stacked above the title, then a
                gap-suggestion carousel, then a search bar, then a
                filter rail, pushed the grid below the fold on a 1280
                viewport — meaning users had to scroll to see what
                they came for. The ribbon keeps the four numbers
                accessible at a glance but reclaims ~110 px of
                vertical real-estate; the digits remain in
                tabular-nums so updates don't jitter the layout.
              The colour grammar matches the previous card treatment:
              washi for raw counts, gold for the achievement (complete
              series), hanko for the rate (progression %). */}
            {/* 帯 · On a phone the four figures share one row, each value
                over its label — the ribbon took three rows there and,
                with the running head, 140 px above the shelf. */}
            <div
              // Two by two under 360 px (320 is WCAG's reflow width),
              // where four labels side by side were cut short.
              className="grid grid-cols-2 gap-x-3 gap-y-1.5 font-mono text-[11px] uppercase tracking-[0.06em] text-washi-dim min-[22.5rem]:flex min-[22.5rem]:justify-between sm:mt-3 sm:flex-wrap sm:items-baseline sm:justify-start sm:gap-x-6 sm:tracking-[0.18em]"
              role="group"
              aria-label={t("dashboard.archive")}
            >
              <RibbonStat
                label={t("dashboard.series")}
                value={stats.series}
                loading={isInitialLoad}
              />
              <span aria-hidden="true" className="hidden text-washi-dim/40 sm:inline">
                ·
              </span>
              <RibbonStat
                label={t("dashboard.volumes")}
                value={`${stats.owned}/${stats.total || "?"}`}
                loading={isInitialLoad}
                width="6ch"
              />
              <span aria-hidden="true" className="hidden text-washi-dim/40 sm:inline">
                ·
              </span>
              <RibbonStat
                label={t("dashboard.complete")}
                value={stats.complete}
                accent="gold"
                loading={isInitialLoad}
              />
              <span aria-hidden="true" className="hidden text-washi-dim/40 sm:inline">
                ·
              </span>
              <RibbonStat
                label={t("dashboard.progress")}
                value={stats.total ? `${stats.pct}%` : "—"}
                accent="hanko"
                loading={isInitialLoad}
                width="5ch"
              />
              <StreakChip className="hidden sm:inline-flex" separator />
            </div>

            <div className="mt-3 flex flex-wrap items-end justify-between gap-x-3 gap-y-1">
              <h1
                data-ink-trail="true"
                className="font-display text-[1.75rem] font-light italic leading-none tracking-tight text-washi sm:text-4xl md:text-6xl"
              >
                {t("dashboard.yourLibrary")}{" "}
                <span className="text-hanko-gradient font-semibold not-italic">
                  {t("dashboard.library")}
                </span>
              </h1>
              <StreakChip className="inline-flex sm:hidden" />
            </div>
          </header>

          {/* Controls */}
          <section
            className="mb-4 space-y-3 sm:mb-6 sm:space-y-4"
            aria-label={t("dashboard.controlsLabel")}
          >
            <MangaSearchBar
              inlineActions
              query={query}
              setQuery={setQuery}
              // The keyboard's own "search" key: the shelf already
              // follows every keystroke, so it only puts the keyboard
              // away and shows what is left.
              searchManga={() => document.activeElement?.blur?.()}
              showSubmit={false}
              loading={false}
              placeholder={t("dashboard.searchPlaceholder")}
              clearResults={() => setQuery("")}
              hasResults={Boolean(query)}
              clearText={t("dashboard.clearFilter")}
              additionalButtons={
                // 枠 · Mounted during the initial load too (they cope with
                // an empty list): on a phone they sit on their own row
                // under the search field, and appearing only once the
                // library had loaded pushed the whole grid down 42px.
                !isEmpty ? (
                  <>
                    <FilterButton
                      library={library}
                      activeTags={activeTags}
                      onToggle={toggleTag}
                      onClear={clearTags}
                      resultsCount={filtered.length}
                    />
                    <SortMenu sort={sort} onChange={setSort} />
                    <DensityToggle />
                    <button
                      type="button"
                      onClick={selectionMode ? exitSelection : startSelection}
                      aria-pressed={selectionMode}
                      title={t("bulk.selectHint")}
                      className={`hidden items-center gap-2 rounded-full border px-4 py-2.5 text-xs font-semibold uppercase tracking-wider transition sm:inline-flex ${
                        selectionMode
                          ? "border-hanko/60 bg-hanko/15 text-washi"
                          : "border-border bg-ink-1/60 text-washi-muted hover:border-hanko/50 hover:text-washi"
                      }`}
                    >
                      <span aria-hidden="true" className="font-jp text-[15px] leading-none">
                        選
                      </span>
                      {t("bulk.select")}
                    </button>
                    <SheetButton
                      count={
                        activeTags.size +
                        (lens ? 1 : 0) +
                        (sort.key !== DEFAULT_SORT.key ||
                        sort.dir !== DEFAULT_SORT.dir
                          ? 1
                          : 0)
                      }
                      open={sheetOpen}
                      onOpen={() => {
                        setSheetMounted(true);
                        setSheetOpen(true);
                      }}
                      onPrefetch={loadFiltersSheet}
                    />
                  </>
                ) : null
              }
            />

            <div className="flex flex-wrap items-center justify-between gap-3">
              {/* Filter rail — kanji-first navigation.
                Each filter carries a Japanese glyph that's always visible,
                with the romaji label revealed from `sm:` upwards. On mobile
                the pill collapses to a single character framed by a
                ≥44 px touch target — no overflow, no truncation, and the
                glyph stays in the same typographic family as the rest of
                the project (限 collector / 積 tsundoku / 完 complete).

                  全 zen      → all
                  進 shin     → in progress
                  願 negai    → wishlist (wanted, not yet acquired)
                  完 kan      → complete (finished collection)
                  積 tsumu    → tsundoku (owned but unread)

                Selected colour follows the state grammar already used by
                the Manga card badges. */}
              {/* 札 · A two-word label may take two lines; when six tabs
                  still cannot fit (320 px, a long language) the row
                  scrolls instead of pushing its last tab out of the frame.
                  Arrow keys, Home and End move between the tabs (WAI-ARIA
                  tabs pattern), Tab leaves the row from the selected one. */}
              <div
                ref={tablistRef}
                className="flex w-full overflow-x-auto rounded-full border border-border bg-ink-1/60 p-1 backdrop-blur [scrollbar-width:none] sm:inline-flex sm:w-auto sm:overflow-visible"
                role="tablist"
                aria-label={t("dashboard.filterTablistLabel")}
                onKeyDown={onTablistKey}
              >
                {[
                  { id: "all", glyph: "全", label: t("dashboard.tabAll") },
                  {
                    id: "inprogress",
                    glyph: "進",
                    label: t("dashboard.tabOngoing"),
                  },
                  {
                    id: "wishlist",
                    glyph: "願",
                    label: t("dashboard.tabWishlist"),
                    tooltip: `${t("dashboard.tabWishlist")} · ${t("dashboard.tabHintWishlist")}`,
                  },
                  {
                    id: "complete",
                    glyph: "完",
                    label: t("dashboard.tabComplete"),
                  },
                  {
                    id: "tsundoku",
                    glyph: "積",
                    label: t("dashboard.tabTsundoku"),
                    tooltip: `${t("dashboard.tabTsundoku")} · ${t("dashboard.tabHintTsundoku")}`,
                  },
                  {
                    id: "upcoming",
                    glyph: "来",
                    label: t("dashboard.tabUpcoming"),
                    tooltip: `${t("dashboard.tabUpcoming")} · ${t("dashboard.tabHintUpcoming")}`,
                  },
                  {
                    id: "stopped",
                    glyph: "止",
                    label: t("dashboard.tabStopped"),
                    tooltip: `${t("dashboard.tabStopped")} · ${t("dashboard.tabHintStopped")}`,
                  },
                ].map((tab) => {
                  const active = filter === tab.id;
                  const activeBg =
                    tab.id === "wishlist"
                      ? "bg-sakura text-ink-0 shadow-md"
                      : tab.id === "tsundoku"
                        ? "bg-moegi text-ink-0 shadow-md"
                        : tab.id === "upcoming"
                          ? "bg-moegi text-ink-0 shadow-md"
                          : "bg-hanko text-on-hanko shadow-md";
                  return (
                    <button
                      key={tab.id}
                      id={`library-tab-${tab.id}`}
                      role="tab"
                      aria-selected={active}
                      aria-controls="library-shelf"
                      tabIndex={active ? 0 : -1}
                      data-tab={tab.id}
                      title={tab.tooltip ?? tab.label}
                      onClick={() => {
                        // Picking a rank tab clears any active lens —
                        // the two axes are mutex (see `lens` state docstring).
                        setFilter(tab.id);
                        setLens(null);
                      }}
                      className={`group/tab inline-flex min-h-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-full px-1 text-center text-[9px] font-semibold uppercase tracking-wide transition sm:min-h-0 sm:flex-none sm:flex-row sm:gap-1.5 sm:px-3.5 sm:py-1.5 sm:text-xs sm:tracking-wider ${
                        active && !lens
                          ? activeBg
                          : "text-washi-muted hover:text-washi"
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`font-jp text-base font-bold leading-none transition-transform sm:text-sm ${
                          active
                            ? "scale-110"
                            : "opacity-80 group-hover/tab:opacity-100"
                        }`}
                      >
                        {tab.glyph}
                      </span>
                      {/* 札 · The label is always printed. On a phone it sits
                          under the glyph at 9px and the six chips share the
                          row; it used to be hidden below `sm:`, which left a
                          newcomer six kanji and a tooltip they cannot hover. */}
                      <span className="leading-none">{tab.label}</span>
                    </button>
                  );
                })}
              </div>

              <button
                onClick={() => navigate("/addmanga")}
                className="group hidden md:inline-flex items-center gap-2 rounded-full bg-hanko px-5 py-2.5 text-sm font-semibold text-on-hanko shadow-lg transition-all hover:scale-[1.03] hover:glow-red active:scale-95"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="h-4 w-4 transition-transform group-hover:rotate-90"
                >
                  <path d="M12 5v14M5 12h14" />
                </svg>
                {t("dashboard.addManga")}
              </button>
            </div>

            {/* 鏡 · Lens row — time-based "smart filters" sitting one
              level below the rank tablist. Visually distinct (smaller
              chips, thinner border, no opaque background) so they read
              as a refinement rather than a peer of the primary axis.
              Mutex with rank: clicking a lens forces rank → all and
              vice-versa, making the active filter unambiguous. */}
            {/* On a phone the lenses live in the filter sheet. */}
            <div className="mt-3 hidden flex-wrap items-center gap-1.5 sm:flex">
              <span
                aria-hidden="true"
                className="font-mono text-[10px] uppercase tracking-[0.25em] text-washi-dim"
              >
                {t("dashboard.lensLabel")}
              </span>
              {LENSES.map((lensDef) => {
                const opt = {
                  ...lensDef,
                  label: t(lensDef.labelKey),
                  tooltip: t(lensDef.hintKey),
                };
                const active = lens === opt.id;
                const accentRing =
                  opt.accent === "sakura"
                    ? "border-sakura/70 text-sakura"
                    : opt.accent === "moegi"
                      ? "border-moegi/70 text-moegi"
                      : "border-washi/40 text-washi";
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setLens(active ? null : opt.id);
                      if (!active) setFilter("all");
                    }}
                    title={opt.tooltip}
                    aria-pressed={active}
                    className={`group inline-flex min-h-7 items-center gap-1 rounded-full border px-2.5 py-0.5 pointer-coarse:min-h-11 pointer-coarse:px-3 font-mono text-[10px] uppercase tracking-wider transition ${
                      active
                        ? `${accentRing} bg-ink-0/40`
                        : "border-border text-washi-muted hover:text-washi hover:border-border/80"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`font-jp text-[12px] font-bold leading-none ${
                        active ? "" : "text-washi-dim group-hover:text-washi"
                      }`}
                    >
                      {opt.glyph}
                    </span>
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Editorial gloss — only rendered for filters whose name carries
              cultural baggage (the Japanese terms 願 / 積読). The
              `key={filter}` re-mounts the line on every change, replaying
              the fade-up animation as a subtle "you just changed lens" cue.
              `aria-live="polite"` lets screen readers hear the definition
              after a filter switch without interrupting the user.
              余 · No height is reserved for it any more: the reserve was an
              empty band between the controls and the shelf on every other
              tab, and the line only ever appears after a tap — a shift the
              reader asked for. `empty:hidden` drops the region's gap too. */}
            <div className="px-1 empty:hidden" aria-live="polite">
              {(() => {
                if (filter !== "wishlist" && filter !== "tsundoku") return null;
                const isWishlist = filter === "wishlist";
                const romaji = isWishlist ? "願 negai" : "積読 tsundoku";
                const text = isWishlist
                  ? t("dashboard.tabHintWishlist")
                  : t("dashboard.tabHintTsundoku");
                const tone = isWishlist ? "text-sakura" : "text-moegi";
                return (
                  <p
                    key={filter}
                    className="animate-fade-up flex flex-wrap items-baseline gap-x-2 gap-y-0.5 leading-snug"
                    style={{ animationDuration: "0.4s" }}
                  >
                    <span
                      className={`font-jp text-[11px] font-semibold tracking-[0.15em] ${tone}`}
                    >
                      {romaji}
                    </span>
                    <span className="font-display text-[11px] italic text-washi-muted">
                      {text}
                    </span>
                  </p>
                );
              })()}
            </div>
          </section>

          {/* Active tag chips — discreet "Filtré par: [shōnen ×] [drame ×]"
            row. Only renders when at least one tag is active, so zero
            visual weight in the idle state. */}
          <ActiveChips
            activeTags={activeTags}
            onToggle={toggleTag}
            onClear={clearTags}
            // On a phone the lens and a chosen order are only visible
            // here once the sheet is closed; from `sm:` up they have
            // their own rows.
            phoneChips={[
              ...(lens
                ? [
                    {
                      id: "lens",
                      glyph: LENSES.find((l) => l.id === lens)?.glyph,
                      label: t(
                        LENSES.find((l) => l.id === lens)?.labelKey ??
                          "dashboard.lensLabel",
                      ),
                      onRemove: () => setLens(null),
                    },
                  ]
                : []),
              ...(sort.key !== DEFAULT_SORT.key || sort.dir !== DEFAULT_SORT.dir
                ? [
                    {
                      id: "sort",
                      glyph: "並",
                      label: `${t(SORT_LABEL_KEYS[sort.key])} ${sort.dir === "asc" ? "↑" : "↓"}`,
                      onRemove: () => setSort({ ...DEFAULT_SORT }),
                    },
                  ]
                : []),
            ]}
          />

          {/* Grid */}
          <section
            id="library-shelf"
            role="tabpanel"
            aria-labelledby={`library-tab-${filter}`}
          >
            {isInitialLoad ? (
              <div className={gridClassFor(density)}>
                {[...Array(12)].map((_, i) => (
                  <Skeleton.Card key={i} />
                ))}
              </div>
            ) : isEmpty || filtered.length === 0 ? (
              <EmptyState
                hasQuery={Boolean(deferredQuery)}
                hasActiveTags={activeTags.size > 0}
                onAdd={() => navigate("/addmanga")}
                onClearTags={clearTags}
              />
            ) : (
              // Cards mount at full opacity. A previous version
              // staggered an `animate-fade-up` over the first 12 tiles,
              // but that left those tiles invisible until their delay
              // fired — on slow networks it read as holes in the grid
              // while later tiles were already visible. The
              // `<CoverImage>` LQIP swatch is the loading signal now.
              //
              // Beyond `VIRTUALIZE_THRESHOLD` items the grid switches
              // to windowed virtualization (TanStack react-virtual) —
              // small libraries keep the simple render path for zero
              // overhead.
              <MangaGrid
                label={t("dashboard.shelfLabel")}
                filtered={sorted}
                adult_content_level={adult_content_level}
                allCollectorSet={allCollectorSet}
                tsundokuByMal={tsundokuByMal}
                nextUpcomingByMal={nextUpcomingByMal}
                selectionMode={selectionMode}
                selectedIds={selectedIds}
                onToggleSelect={toggleSelected}
                onEnterSelection={enterSelectionWith}
                shelf3d={Boolean(shelf_3d_enabled)}
                // 先 · A fresh session lands on this exact shelf (no
                // remembered view, default order and filters), so its
                // first covers are what the next one will open on.
                recordLcp={
                  persisted == null &&
                  !deferredQuery &&
                  filter === "all" &&
                  lens == null &&
                  activeTags.size === 0 &&
                  sort.key === DEFAULT_SORT.key &&
                  sort.dir === DEFAULT_SORT.dir
                }
              />
            )}
          </section>

          {/* R1 — "Complete your collection" suggestions.
            Repositioned below the grid (was: between the masthead
            and the search/filter rail). The carousel is a discovery
            module, not a primary surface — putting it after the user
            has scanned their actual library makes it a recommendation
            ("here's what you could close out next") rather than a
            prologue ("here's what we suggest before you even see your
            shelves"). The underlying component already self-hides
            when there's nothing to suggest, so empty libraries pay
            zero layout cost. */}
          {!isInitialLoad && !isEmpty && <GapSuggestions />}
          {/* 預け · Outstanding loans rail. Self-hides when nothing is
            currently lent, same pattern as GapSuggestions. Sits
            after the suggestions surface so the user reads the
            dashboard top-to-bottom: shelves → discovery → care for
            what's already out the door. */}
          {/* 預け · Not gated on `isEmpty`: a reader whose own library is
            still empty can already have borrowed a friend's tomes, and
            the widget hides itself when there is nothing on either side. */}
          {!isInitialLoad && <LoansWidget />}
        </div>
      </PullToRefresh>

      {/* 一括 · Bulk-actions bar — fixed at the viewport bottom while
          selection mode is engaged. Renders outside the
          PullToRefresh wrapper so the slide-up animation doesn't
          fight the pull-to-refresh hit zone. */}
      {sheetMounted && (
      <Suspense fallback={null}>
      <FiltersSheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        library={library}
        activeTags={activeTags}
        onToggleTag={toggleTag}
        lens={lens}
        onLens={(next) => {
          setLens(next);
          if (next) setFilter("all");
        }}
        sort={sort}
        onSort={setSort}
        resultsCount={filtered.length}
        onReset={() => {
          clearTags();
          setLens(null);
          setSort({ ...DEFAULT_SORT });
        }}
        onSelectSeries={() => {
          setSheetOpen(false);
          startSelection();
        }}
      />
      </Suspense>
      )}

      {selectionMode && (
        <BulkActionsBar
          library={library}
          selectedIds={selectedIds}
          onClose={exitSelection}
        />
      )}
    </DefaultBackground>
  );
}

/**
 * 連 · Activity streak chip — slips into the masthead ribbon next to
 * the count stats. Hidden when the streak is 0 (no activity yet) so
 * a brand-new account doesn't see a "0 days" mortifier.
 *
 * The chip carries:
 *   - 連 *ren* kanji (continuous, ongoing) as the visual hook
 *   - the day count
 *   - tooltip with best-streak comparison ("Best: 47 days")
 *
 * Tone: hanko-bright (the active accent), so when the user has
 * customised their accent (Tier 8.1) the chip re-tints with the
 * palette they picked. Pulse animation when the streak ≥ 7 days
 * — small reward, calibrated to not be intrusive.
 */
function StreakChip({ className = "", separator = false }) {
  const t = useT();
  // Dexie-backed; returns `null` until the cache or the network has
  // answered, then the StreakInfo shape.
  const data = useStreak();
  if (!data) return null;
  const current = data.current_streak ?? 0;
  const best = data.best_streak ?? 0;
  if (current <= 0) return null;
  const onFire = current >= 7;
  // 恕 · The rule the count follows (`services/activity.rs::streak_of`)
  // is said where the count is shown.
  const tooltip = `${
    best > current
      ? t("dashboard.streakTooltipBest", { current, best })
      : t("dashboard.streakTooltipCurrent", { n: current })
  } · ${t("dashboard.streakGrace")}`;
  return (
    <>
      {separator && (
        <span aria-hidden="true" className="hidden text-washi-dim/40 sm:inline">
          ·
        </span>
      )}
      <span
        title={tooltip}
        className={`${className} shrink-0 items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.18em] ${
          onFire ? "text-hanko-bright" : "text-washi-muted"
        }`}
      >
        <span
          aria-hidden="true"
          className={`font-jp text-[14px] not-uppercase tracking-normal leading-none ${
            onFire ? "text-hanko-bright animate-pulse-glow" : "text-washi-muted"
          }`}
        >
          連
        </span>
        <span className="text-washi-dim">{t("dashboard.streakLabel")}</span>
        <span
          className={`font-mono text-sm font-semibold tracking-normal ${
            onFire ? "text-hanko-bright" : "text-washi"
          }`}
        >
          {current}
        </span>
      </span>
    </>
  );
}

/**
 * 題 · The phone's way into the filter sheet — beside the search field,
 * where the genre, order and density controls sit from `sm:` up. Named
 * by its word; the badge counts what the sheet holds that is not the
 * default (genres, a lens, an order).
 */
function SheetButton({ count, open, onOpen, onPrefetch }) {
  const t = useT();
  return (
    <button
      type="button"
      onClick={onOpen}
      onPointerEnter={onPrefetch}
      onFocus={onPrefetch}
      onTouchStart={onPrefetch}
      aria-haspopup="dialog"
      aria-expanded={open}
      className={`relative inline-flex min-h-11 shrink-0 items-center gap-2 rounded-full border px-3.5 text-xs font-semibold uppercase tracking-wider transition sm:hidden ${
        count > 0
          ? "border-hanko/60 bg-hanko/15 text-washi"
          : "border-border bg-ink-1/60 text-washi-muted hover:text-washi"
      }`}
    >
      <span aria-hidden="true" className="font-jp text-[15px] leading-none">
        題
      </span>
      {t("dashboard.filterShort")}
      {count > 0 && (
        <span
          key={count}
          className="animate-stamp grid h-5 min-w-[1.25rem] place-items-center rounded-full bg-hanko px-1.5 font-mono text-[10px] font-bold tabular-nums text-on-hanko"
        >
          {count}
          <span className="sr-only"> {t("dashboard.tagsSelected")}</span>
        </span>
      )}
    </button>
  );
}

/**
 * 帯 · One stat in the masthead ribbon.
 *
 * Renders as label-then-value spans grouped in an `inline-flex` —
 * keeping `whitespace-nowrap` so a stat never wraps mid-pair (the
 * `12 series` cluster always stays glued together; only the gaps
 * between pairs are wrap points).
 *
 * Accent grammar matches the previous StatChip card it replaces:
 * washi for raw counts, gold for the achievement total
 * (complete series), hanko for the rate (progression %).
 *
 * Loading state borrows `Skeleton.Stat`'s `min-h: 1em` so the
 * baseline doesn't jitter when the placeholder swaps in for the
 * real value.
 */
function RibbonStat({ label, value, accent, loading, width }) {
  const accentClass =
    accent === "hanko"
      ? "text-hanko-bright"
      : accent === "gold"
        ? "text-gold"
        : accent === "moegi"
          ? "text-moegi"
          : "text-washi";
  return (
    <span className="flex min-w-0 flex-col-reverse whitespace-nowrap sm:inline-flex sm:flex-row sm:items-baseline sm:gap-1.5">
      <span className="truncate text-washi-dim">{label}</span>
      <span
        className={`font-display text-lg font-semibold not-italic leading-tight tabular-nums normal-case tracking-normal sm:text-base ${accentClass}`}
      >
        {loading ? <Skeleton.Stat width={width} /> : value}
      </span>
    </span>
  );
}

function EmptyState({ hasQuery, hasActiveTags, onAdd, onClearTags }) {
  const t = useT();
  // Three flavours: filtered-by-tags (loosen the tags), searched
  // (try a different query), or truly empty archive (add first
  // series). Each gets its own kanji backdrop — the brush-stroke
  // SVG carries the affective weight; the title/body just nail
  // down the action.
  //   空 kara — empty / void          (truly empty archive)
  //   探 saku — to search / seek      (no search match)
  //   濾 ro   — to filter / strain    (no tag-filter match)
  const glyph = hasActiveTags ? "濾" : hasQuery ? "探" : "空";
  // Light per-state tilt so the three states don't all land at
  // the same angle when rendered via i18n switching mid-session.
  const rotation = hasActiveTags ? 4 : hasQuery ? -2 : -3;
  const title = hasActiveTags
    ? t("dashboard.noTagMatchTitle")
    : hasQuery
      ? t("dashboard.noMatchTitle")
      : t("dashboard.emptyTitle");
  const body = hasActiveTags
    ? t("dashboard.noTagMatchBody")
    : hasQuery
      ? t("dashboard.noMatchBody")
      : t("dashboard.emptyBody");
  // 余白 · Marginalia inscription per-state. The line is
  // deliberately ceremonial — it tells the user the absence is
  // intentional rather than a glitch. Bottom-right of the panel,
  // italic, hand-rotated.
  const inscription = hasActiveTags
    ? t("dashboard.inscriptionFiltered")
    : hasQuery
      ? t("dashboard.inscriptionSearched")
      : t("dashboard.inscriptionEmpty");
  // 第N · Chapter mark per-state — small running header in the
  // top-left, like the chapter number on a printed manga page.
  const chapterMark = hasActiveTags
    ? t("dashboard.chapterFilter")
    : hasQuery
      ? t("dashboard.chapterSearch")
      : t("dashboard.chapterEmpty");
  return (
    <MarginaliaPaper
      glyph={glyph}
      glyphRotation={rotation}
      chapterMark={chapterMark}
      cornerStamp="棚"
      inscription={inscription}
      accent="hanko"
    >
      <h2 className="font-display text-2xl italic text-washi md:text-3xl">
        {title}
      </h2>
      <p className="mt-1 max-w-md text-sm text-washi-muted">{body}</p>
      {hasActiveTags ? (
        <button
          onClick={onClearTags}
          className="mt-6 inline-flex items-center gap-2 rounded-full border border-hanko/40 bg-hanko/10 px-5 py-2.5 text-sm font-semibold text-washi transition hover:bg-hanko/20 hover:border-hanko"
        >
          <span aria-hidden="true" className="font-jp text-base leading-none">
            解
          </span>
          {t("dashboard.clearTags")}
        </button>
      ) : !hasQuery ? (
        <button
          onClick={onAdd}
          className="mt-6 inline-flex items-center gap-2 rounded-full bg-hanko px-5 py-2.5 text-sm font-semibold text-on-hanko shadow-lg transition-transform hover:scale-[1.03] active:scale-95"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="h-4 w-4"
          >
            <path d="M12 5v14M5 12h14" />
          </svg>
          {t("dashboard.addFirst")}
        </button>
      ) : null}
    </MarginaliaPaper>
  );
}
