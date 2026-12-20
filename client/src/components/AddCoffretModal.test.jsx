import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/useCoffrets.js", () => ({
  useCreateCoffret: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useOnline.js", () => ({ useOnline: () => true }));
vi.mock("@/hooks/useKnownStores.js", () => ({ useKnownStores: () => [] }));
vi.mock("@/lib/sync.js", () => ({ notifySyncError: vi.fn() }));

const { I18nProvider, loadLanguage, loadNamespaces } = await import("@/i18n/index.jsx");
const { default: AddCoffretModal } = await import("./AddCoffretModal.jsx");

/*
 * 銭 · The hint under a boxset's total price says what each tome's share
 * will read once saved — in the account's own currency, decimals and
 * marks, not a fixed two-decimal dot with the symbol stuck after it.
 */

// Exactly the payloads the server emits (`services/settings.rs`).
const USD = { code: "USD", symbol: "$", separator: ",", decimal: ".", precision: 2, format: "!#", negativePattern: "-!#" };
const EUR = { code: "EUR", symbol: "€", separator: " ", decimal: ",", precision: 2, format: "#!", negativePattern: "-#!" };
const JPY = { code: "JPY", symbol: "¥", separator: ",", decimal: ".", precision: 0, format: "!#", negativePattern: "-!#" };

beforeAll(async () => {
  await loadLanguage("en");
  await loadNamespaces(["coffret"]);
});

function typeTotal(currencySetting, total) {
  render(
    <I18nProvider lang="en">
      {/* Three tomes: 1 to 3. */}
      <AddCoffretModal open onClose={() => {}} mal_id={1} totalVolumes={3} currencySetting={currencySetting} />
    </I18nProvider>,
  );
  fireEvent.change(document.getElementById("coffret-price"), { target: { value: total } });
}

describe("AddCoffretModal · the per-volume share", () => {
  it("is written in whole yen in JPY", () => {
    typeTotal(JPY, "4000");
    expect(screen.getByText("¥1,333 per volume")).toBeTruthy();
  });

  it("uses the euro's comma and trailing symbol", () => {
    typeTotal(EUR, "12.50");
    expect(screen.getByText("4,17€ per volume")).toBeTruthy();
  });

  it("keeps cents in dollars", () => {
    typeTotal(USD, "10");
    expect(screen.getByText("$3.33 per volume")).toBeTruthy();
  });

  it("says nothing before a price is typed", () => {
    typeTotal(JPY, "");
    expect(screen.queryByText(/per volume/)).toBeNull();
  });
});
