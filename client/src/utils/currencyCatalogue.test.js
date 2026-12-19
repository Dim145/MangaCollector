import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * The set of currencies lives in four places that nothing links at
 * compile time:
 *
 *   server/src/services/settings.rs      get_currency_by_code (the truth)
 *   server/migrations/*settings_currency* the CHECK constraint on the column
 *   client/.../ChapterContent.jsx         the picker's CURRENCIES
 *   client/.../SettingsPage.jsx           CURRENCY_FORMATS, the optimistic mirror
 *
 * Adding a code to one and forgetting another fails quietly: a picker
 * button whose save the database rejects, or a server code with no
 * button. This reads the four files and fails when they disagree.
 *
 * A client-only checkout has no server tree: the client's two copies
 * are still compared with each other, and the server half skips itself,
 * as the seal and accent parity suites do.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const read = (p) => readFileSync(resolve(root, p), "utf8");

const SETTINGS_RS = "server/src/services/settings.rs";
const MIGRATIONS = "server/migrations";
const serverAvailable =
  existsSync(resolve(root, SETTINGS_RS)) && existsSync(resolve(root, MIGRATIONS));

const pickerCodes = [
  ...read("client/src/components/settings/ChapterContent.jsx").matchAll(
    /\{\s*code:\s*"([A-Z]{3})",\s*key:/g,
  ),
].map((m) => m[1]);

const mirrorCodes = [
  ...read("client/src/components/SettingsPage.jsx").matchAll(
    /^\s{2}([A-Z]{3}):\s*\{\s*code:\s*"\1"/gm,
  ),
].map((m) => m[1]);

function serverCodes() {
  return [
    ...read(SETTINGS_RS).matchAll(/"([A-Z]{3})"\s*=>\s*Some\(CurrencyInfo/g),
  ].map((m) => m[1]);
}

// The constraint as the newest migration that sets it leaves it.
function constraintCodes() {
  const migrations = readdirSync(resolve(root, MIGRATIONS))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  let codes = [];
  for (const f of migrations) {
    const sql = read(`${MIGRATIONS}/${f}`);
    const m = sql.match(/currency[^\n]*IN\s*\(([^)]*)\)/i);
    if (m && /settings/i.test(sql)) {
      codes = [...m[1].matchAll(/'([A-Z]{3})'/g)].map((x) => x[1]);
    }
  }
  return codes;
}

const sorted = (a) => [...a].sort();

describe("currency catalogue", () => {
  it("finds the codes in the client's two copies (the scan itself works)", () => {
    expect(pickerCodes.length).toBeGreaterThanOrEqual(3);
    expect(mirrorCodes.length).toBeGreaterThanOrEqual(3);
  });

  it("keeps the picker and the optimistic mirror in step", () => {
    expect(sorted(pickerCodes)).toEqual(sorted(mirrorCodes));
    expect(pickerCodes).toContain("JPY");
  });

  it.runIf(serverAvailable)("finds the codes on the server (the scan itself works)", () => {
    expect(serverCodes().length).toBeGreaterThanOrEqual(3);
    expect(constraintCodes().length).toBeGreaterThanOrEqual(3);
  });

  it.runIf(serverAvailable)("offers JPY in the server catalogue and the database constraint", () => {
    expect(serverCodes()).toContain("JPY");
    expect(constraintCodes()).toContain("JPY");
  });

  it.runIf(serverAvailable)(
    "keeps the picker, the optimistic mirror and the database constraint in step with the server",
    () => {
      const server = sorted(serverCodes());
      expect(sorted(pickerCodes)).toEqual(server);
      expect(sorted(mirrorCodes)).toEqual(server);
      expect(sorted(constraintCodes())).toEqual(server);
    },
  );
});
