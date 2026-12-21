import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, loadLanguage } from "@/i18n/index.jsx";

vi.mock("@/hooks/useLibrary.js", () => ({
  useUpdateMangaMeta: vi.fn(),
}));

const { useUpdateMangaMeta } = await import("@/hooks/useLibrary.js");
const CollectionStatus = (await import("./CollectionStatus.jsx")).default;

/*
 * 収 · The selector saves on click through the library patch, like the
 * reading status next to it, and "Automatic" is the absence of a value:
 * it is sent as the empty string the patch treats as "clear".
 */

let meta;

beforeAll(async () => {
  await loadLanguage("en");
});

beforeEach(() => {
  meta = { mutate: vi.fn(), isPending: false };
  useUpdateMangaMeta.mockReturnValue(meta);
});

const series = (over) => ({ mal_id: 13, volumes: 20, ...over });

function renderIt(row) {
  return render(
    <I18nProvider lang="en">
      <CollectionStatus series={row} />
    </I18nProvider>,
  );
}

describe("CollectionStatus", () => {
  it("offers Automatic, On hold and No longer buying, Automatic selected by default", () => {
    renderIt(series());
    expect(screen.getAllByRole("radio")).toHaveLength(3);
    expect(screen.getByRole("radio", { name: /automatic/i })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("radio", { name: /on hold/i })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  it("shows the stored status as selected", () => {
    renderIt(series({ collection_status: "dropped" }));
    expect(screen.getByRole("radio", { name: /no longer buying/i })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("radio", { name: /automatic/i })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  it("saves On hold and No longer buying on click, sending only the status", () => {
    renderIt(series());
    fireEvent.click(screen.getByRole("radio", { name: /on hold/i }));
    expect(meta.mutate).toHaveBeenCalledWith({
      mal_id: 13,
      collection_status: "paused",
    });
    fireEvent.click(screen.getByRole("radio", { name: /no longer buying/i }));
    expect(meta.mutate).toHaveBeenLastCalledWith({
      mal_id: 13,
      collection_status: "dropped",
    });
  });

  it("goes back to Automatic by clearing the status", () => {
    renderIt(series({ collection_status: "paused" }));
    fireEvent.click(screen.getByRole("radio", { name: /automatic/i }));
    expect(meta.mutate).toHaveBeenCalledWith({
      mal_id: 13,
      collection_status: "",
    });
  });

  it("does not save when the selected option is clicked again", () => {
    renderIt(series({ collection_status: "paused" }));
    fireEvent.click(screen.getByRole("radio", { name: /on hold/i }));
    expect(meta.mutate).not.toHaveBeenCalled();
  });

  it("is disabled while a save is in flight", () => {
    useUpdateMangaMeta.mockReturnValue({ mutate: vi.fn(), isPending: true });
    renderIt(series());
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio).toBeDisabled();
    }
  });

  it("gives only the selected radio a tab stop", () => {
    renderIt(series({ collection_status: "paused" }));
    expect(screen.getByRole("radio", { name: /on hold/i })).toHaveAttribute(
      "tabindex",
      "0",
    );
    expect(screen.getByRole("radio", { name: /automatic/i })).toHaveAttribute(
      "tabindex",
      "-1",
    );
    expect(
      screen.getByRole("radio", { name: /no longer buying/i }),
    ).toHaveAttribute("tabindex", "-1");
  });

  it("moves and selects with the arrow keys, wrapping at the ends", () => {
    renderIt(series());
    const automatic = screen.getByRole("radio", { name: /automatic/i });
    fireEvent.keyDown(automatic, { key: "ArrowRight" });
    expect(meta.mutate).toHaveBeenCalledWith({
      mal_id: 13,
      collection_status: "paused",
    });
    expect(screen.getByRole("radio", { name: /on hold/i })).toHaveFocus();
    // Left from the first chip wraps to the last.
    fireEvent.keyDown(automatic, { key: "ArrowLeft" });
    expect(meta.mutate).toHaveBeenLastCalledWith({
      mal_id: 13,
      collection_status: "dropped",
    });
    expect(
      screen.getByRole("radio", { name: /no longer buying/i }),
    ).toHaveFocus();
  });

  it("jumps to the ends with Home and End", () => {
    renderIt(series({ collection_status: "paused" }));
    const hold = screen.getByRole("radio", { name: /on hold/i });
    fireEvent.keyDown(hold, { key: "End" });
    expect(meta.mutate).toHaveBeenCalledWith({
      mal_id: 13,
      collection_status: "dropped",
    });
    fireEvent.keyDown(hold, { key: "Home" });
    expect(meta.mutate).toHaveBeenLastCalledWith({
      mal_id: 13,
      collection_status: "",
    });
  });
});
