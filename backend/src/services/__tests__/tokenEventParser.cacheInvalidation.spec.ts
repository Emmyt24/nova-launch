import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { TokenEventParser, RawTokenEvent } from "../tokenEventParser";
import { eventBus } from "../eventBus";
import { TokenInfoCache } from "../tokenInfoCache";

// Regression coverage for #2572: token info cached by TokenInfoCache must be
// invalidated once the listener projects a deployment or a metadata update.
const TOKEN = "CTOKEN_CACHE_001";

const makePrisma = () =>
  ({
    token: {
      upsert: vi.fn().mockResolvedValue({ id: "t1", address: TOKEN }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  } as unknown as PrismaClient);

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe("TokenEventParser — token info cache invalidation (#2572)", () => {
  let cache: TokenInfoCache<string>;

  beforeEach(() => {
    cache = new TokenInfoCache<string>(60_000, 0);
    cache.bindInvalidation(eventBus);
  });

  afterEach(() => {
    cache.destroy();
    vi.restoreAllMocks();
  });

  it("invalidates cached info after a metadata update event", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce("old").mockResolvedValueOnce("new");
    await cache.get(TOKEN, fetcher);

    const event: RawTokenEvent = {
      type: "tok_meta",
      tokenAddress: TOKEN,
      transactionHash: "tx-meta",
      ledger: 10,
      metadataUri: "ipfs://new",
      updatedBy: "GADMIN",
    };
    await new TokenEventParser(makePrisma()).parseEvent(event);
    await flush();

    const result = await cache.get(TOKEN, fetcher);
    expect(result).toEqual({ data: "new", status: "miss" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("invalidates cached info after a token deployment event", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce("pre-deploy").mockResolvedValueOnce("deployed");
    await cache.get(TOKEN, fetcher);

    const event: RawTokenEvent = {
      type: "tok_reg",
      tokenAddress: TOKEN,
      transactionHash: "tx-reg",
      ledger: 11,
      creator: "GCREATOR",
      name: "Token",
      symbol: "TKN",
      decimals: 7,
      initialSupply: "1000",
    };
    await new TokenEventParser(makePrisma()).parseEvent(event);
    await flush();

    const result = await cache.get(TOKEN, fetcher);
    expect(result).toEqual({ data: "deployed", status: "miss" });
  });

  it("leaves other tokens' cached info untouched", async () => {
    const other = vi.fn().mockResolvedValue("other");
    await cache.get("COTHER", other);

    await new TokenEventParser(makePrisma()).parseEvent({
      type: "tok_meta",
      tokenAddress: TOKEN,
      transactionHash: "tx-meta-2",
      ledger: 12,
      metadataUri: "ipfs://x",
    });
    await flush();

    const result = await cache.get("COTHER", other);
    expect(result.status).toBe("hit");
    expect(other).toHaveBeenCalledTimes(1);
  });

  it("does not fail the projection when event emission fails", async () => {
    vi.spyOn(eventBus, "publish").mockRejectedValue(new Error("bus down"));

    await expect(
      new TokenEventParser(makePrisma()).parseEvent({
        type: "tok_meta",
        tokenAddress: TOKEN,
        transactionHash: "tx-meta-3",
        ledger: 13,
        metadataUri: "ipfs://y",
      })
    ).resolves.toBeUndefined();
  });
});
