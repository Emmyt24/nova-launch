import { describe, it, expect, beforeEach, vi } from "vitest";
import { TransactionHistoryStorage } from "../TransactionHistoryStorage";
import type { TokenInfo } from "../../types";

const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: vi.fn((key: string) => store[key] || null),
    setItem: vi.fn((key: string, value: string) => { store[key] = value; }),
    removeItem: vi.fn((key: string) => { delete store[key]; }),
    clear: vi.fn(() => { store = {}; }),
    get length() { return Object.keys(store).length; },
  };
})();

const token = (address: string): TokenInfo => ({
  address,
  name: "Test Token",
  symbol: "TEST",
  decimals: 7,
  totalSupply: "1000000",
  creator: "GCCCCCCCCCCCCCCCCCCCCCC",
  deployedAt: 5000,
  transactionHash: "H".repeat(64),
});

describe("TransactionHistoryStorage equal timestamps", () => {
  let storage: TransactionHistoryStorage;

  beforeEach(() => {
    localStorageMock.clear();
    vi.stubGlobal("localStorage", localStorageMock);
    storage = TransactionHistoryStorage.createInstance();
  });

  it("returns persisted entries in a stable order when timestamps match", () => {
    localStorageMock.setItem("transaction_history", JSON.stringify({
      v1: { GWALLET: [token("GTOKEN_FIRST"), token("GTOKEN_SECOND")] },
    }));

    const addresses = () => storage.getTokens("GWALLET").map(entry => entry.address);
    expect(addresses()).toEqual(["GTOKEN_FIRST", "GTOKEN_SECOND"]);
    expect(addresses()).toEqual(["GTOKEN_FIRST", "GTOKEN_SECOND"]);
  });
});
