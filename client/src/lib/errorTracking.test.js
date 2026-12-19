import { afterEach, describe, expect, it } from "vitest";
import * as Sentry from "@sentry/browser";
import { DATA_COLLECTION, initErrorTracking } from "./errorTracking.js";

/*
 * 秘 · What the error tracker may collect about a reader — asked of the
 * real SDK, not of a mock.
 *
 * The point is the SDK's *next* major. Version 11 removed
 * `sendDefaultPii` and made "collect" the default of the option that
 * replaced it: this file's `sendDefaultPii: false` became an unknown
 * key, ignored without a word, and a version bump would have started
 * sending every reader's IP address. A mock would have gone on
 * agreeing with whatever we passed. So the SDK is initialised for real
 * and asked what it resolved our settings to.
 */

const CONFIG = { dsn: "https://public@errors.invalid/1", provider: "sentry" };

// The two keys that are about stack frames, not about a person; they
// keep the SDK's own default.
const NOT_ABOUT_A_READER = new Set(["stackFrameVariables", "frameContextLines"]);

describe("what the error tracker collects", () => {
  afterEach(async () => {
    await Sentry.close();
  });

  it("does nothing without a configuration", async () => {
    await initErrorTracking(null);
    expect(Sentry.getClient()).toBeUndefined();
  });

  it("resolves to no IP address, no cookies, no bodies, no query strings", async () => {
    await initErrorTracking(CONFIG);
    const resolved = Sentry.getClient().getDataCollectionOptions();
    expect(resolved.userInfo).toBe(false);
    expect(resolved.cookies).toBe(false);
    expect(resolved.httpBodies).toEqual([]);
    expect(resolved.urlQueryParams).toBe(false);
    // What the backend is told about the address the event came from.
    expect(Sentry.getClient().getSdkMetadata().sdk.settings.infer_ip).toBe(
      "never",
    );
  });

  it("has decided every category the SDK knows", async () => {
    await initErrorTracking(CONFIG);
    const known = Object.keys(
      Sentry.getClient().getDataCollectionOptions(),
    ).filter((key) => !NOT_ABOUT_A_READER.has(key));
    // A category added by an SDK update lands here undecided, and
    // undecided means collected.
    expect(known.filter((key) => !(key in DATA_COLLECTION))).toEqual([]);
  });

  it("strips the query string from a breadcrumb that still carries one", async () => {
    await initErrorTracking(CONFIG);
    const { beforeBreadcrumb } = Sentry.getClient().getOptions();
    const crumb = beforeBreadcrumb({
      category: "fetch",
      data: { url: "https://www.googleapis.com/books/v1/volumes?q=isbn&key=SECRET" },
    });
    expect(crumb.data.url).toBe("https://www.googleapis.com/books/v1/volumes");
  });
});
