import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeAll, describe, expect, it } from "vitest";
import en from "@/i18n/en.js";
import es from "@/i18n/es.js";
import fr from "@/i18n/fr.js";
import { I18nProvider, loadLanguage } from "@/i18n/index.jsx";
import Manga from "./Manga.jsx";

/*
 * 収 · The card's corner badge is a ladder, and the collection status
 * sits just under "Complete": a paused or dropped series says so with
 * its own mark and word and stops reading as Ongoing or Wishlist, while
 * the owned / total counter keeps showing the physical count.
 */

beforeAll(async () => {
  await loadLanguage("en");
});

const card = (over) =>
  render(
    <MemoryRouter>
      <I18nProvider lang="en">
        <Manga
          manga={{ mal_id: 1, name: "Test", volumes: 20, volumes_owned: 5, ...over }}
        />
      </I18nProvider>
    </MemoryRouter>,
  );

describe("Manga card and the collection status", () => {
  it("shows Ongoing for an Automatic series with some tomes", () => {
    card({});
    expect(screen.getByText("Ongoing")).toBeInTheDocument();
    expect(screen.queryByText("On hold")).not.toBeInTheDocument();
  });

  it("shows On hold, not Ongoing, and keeps the 5 / 20 count", () => {
    card({ collection_status: "paused" });
    expect(screen.getByText("On hold")).toBeInTheDocument();
    expect(screen.queryByText("Ongoing")).not.toBeInTheDocument();
    expect(screen.getByText("5")).toBeInTheDocument();
    expect(screen.getByText(/\/ 20/)).toBeInTheDocument();
  });

  it("shows Stopped with a different mark than On hold", () => {
    const { container } = card({ collection_status: "dropped" });
    expect(screen.getByText("Stopped")).toBeInTheDocument();
    expect(container).toHaveTextContent("降");
    expect(container).not.toHaveTextContent("留");
  });

  it("does not call an unowned paused series a wish", () => {
    card({ collection_status: "paused", volumes_owned: 0 });
    expect(screen.getByText("On hold")).toBeInTheDocument();
    expect(screen.queryByText("Wishlist")).not.toBeInTheDocument();
  });

  it("still calls an unowned Automatic series a wish", () => {
    card({ volumes_owned: 0 });
    expect(screen.getByText("Wishlist")).toBeInTheDocument();
  });

  it("keeps the Stopped word on a fully owned dropped series", () => {
    // The card's one badge slot belongs to the reader's override, for
    // dropped as for paused: completeness shows in the full bar and
    // the 20 / 20 counter, and in the Complete filter — not by taking
    // the badge back.
    card({ collection_status: "dropped", volumes_owned: 20 });
    expect(screen.getByText("Stopped")).toBeInTheDocument();
    expect(screen.queryByText("Complete")).not.toBeInTheDocument();
  });

  it("still says On hold on a fully owned paused series", () => {
    // The status is what the reader asked to see on the card; the full
    // bar and the 20 / 20 counter carry the rest.
    const { container } = card({ collection_status: "paused", volumes_owned: 20 });
    expect(screen.getByText("On hold")).toBeInTheDocument();
    expect(container).toHaveTextContent("留");
    expect(screen.getByText("20")).toBeInTheDocument();
  });

  it("sits on its own near-opaque ink, whatever the cover", () => {
    // Two `bg-*` on one element are settled by stylesheet order: the
    // dropped badge lost its ink to a 10 % white veil, and its white
    // words with it on a light cover.
    for (const [status, word] of [
      ["paused", "On hold"],
      ["dropped", "Stopped"],
    ]) {
      const { unmount } = card({ collection_status: status });
      const backgrounds = screen
        .getByText(word)
        .className.split(/\s+/)
        .filter((c) => c.startsWith("bg-"));
      expect(backgrounds).toEqual(["bg-ink-0/85"]);
      unmount();
    }
  });

  it("keeps the selector's full wording as the badge's title", () => {
    card({ collection_status: "dropped" });
    expect(screen.getByText("Stopped")).toHaveAttribute(
      "title",
      "No longer buying",
    );
  });

  it("has a word short enough for a phone's card in every language", () => {
    // Two cards a row at 375 px leave about 110 px beside the 積
    // counter: a dozen capitals at this size, with the glyph.
    for (const { manga } of [en, fr, es]) {
      expect(manga.collectionCardPaused.length).toBeLessThanOrEqual(11);
      expect(manga.collectionCardDropped.length).toBeLessThanOrEqual(11);
    }
  });
});
