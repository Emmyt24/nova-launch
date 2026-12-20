/**
 * Idempotency-Key support on POST /api/tokens/batch (#2197)
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import request from "supertest";
import express from "express";
import tokenRoutes from "../tokens";
import { batchDeployTokens } from "../../services/batchTokenDeployService";

vi.mock("../../lib/prisma", () => ({
  prisma: { token: { findMany: vi.fn(), count: vi.fn(), create: vi.fn() }, $transaction: vi.fn() },
}));
vi.mock("../../services/batchTokenDeployService", () => ({
  batchDeployTokens: vi.fn(),
  BATCH_MAX_SIZE: 10,
}));

const app = express();
app.use(express.json());
app.use("/api/tokens", tokenRoutes);

const body = {
  tokens: [
    { creator: "GCREATORABC123", name: "Test Token", symbol: "TEST", decimals: 7, initialSupply: "1000000" },
  ],
};

// Each test uses its own key, so the shared in-memory store needs no reset.
const post = (key?: string, tenant = "GCREATOR1", payload: unknown = body) => {
  const r = request(app).post("/api/tokens/batch").set("X-Tenant-ID", tenant);
  if (key) r.set("Idempotency-Key", key);
  return r.send(payload as object);
};

const otherBody = {
  tokens: [
    { creator: "GCREATORABC123", name: "Other Token", symbol: "OTHER", decimals: 7, initialSupply: "5" },
  ],
};

let deployCount = 0;

beforeEach(() => {
  vi.clearAllMocks();
  deployCount = 0;
  (batchDeployTokens as any).mockImplementation(async () => {
    const n = ++deployCount;
    await new Promise((r) => setTimeout(r, 40));
    return { succeeded: [{ id: `tok-${n}` }], failed: [] };
  });
});

describe("POST /api/tokens/batch — Idempotency-Key", () => {
  it("replays the original response without deploying again", async () => {
    const first = await post("key-replay");
    const second = await post("key-replay");

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.headers["idempotency-status"]).toBe("replayed");
    expect(second.body).toEqual(first.body);
    expect(batchDeployTokens).toHaveBeenCalledTimes(1);
  });

  it("rejects a key reused with a different payload without replaying or deploying", async () => {
    const first = await post("key-payload-mismatch");
    const reused = await post("key-payload-mismatch", "GCREATOR1", otherBody);

    expect(first.status).toBe(200);
    expect(reused.status).toBe(409);
    expect(reused.headers["idempotency-status"]).toBe("mismatch");
    expect(reused.body).toMatchObject({ success: false, error: { code: "CONFLICT" } });
    expect(JSON.stringify(reused.body)).not.toContain("Other Token");
    expect(batchDeployTokens).toHaveBeenCalledTimes(1);
  });

  it("still replays when the same payload only differs in key order", async () => {
    const reordered = {
      tokens: [
        { initialSupply: "1000000", decimals: 7, symbol: "TEST", name: "Test Token", creator: "GCREATORABC123" },
      ],
    };
    const first = await post("key-key-order");
    const second = await post("key-key-order", "GCREATOR1", reordered);

    expect(second.status).toBe(200);
    expect(second.headers["idempotency-status"]).toBe("replayed");
    expect(batchDeployTokens).toHaveBeenCalledTimes(1);
    expect(second.body).toEqual(first.body);
  });

  it("deploys every time when no key is supplied", async () => {
    await post();
    await post();
    expect(batchDeployTokens).toHaveBeenCalledTimes(2);
  });

  it("deploys once for concurrent requests sharing a key", async () => {
    const results = await Promise.all([post("key-concurrent"), post("key-concurrent"), post("key-concurrent")]);

    expect(batchDeployTokens).toHaveBeenCalledTimes(1);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409, 409]);
    const conflict = results.find((r) => r.status === 409)!;
    expect(conflict.body).toEqual({ status: "PROCESSING", requestId: "key-concurrent" });
  });

  it("atomically claims a key before concurrent deployments can both start", async () => {
    let releaseDeployment!: () => void;
    const deploymentGate = new Promise<void>((resolve) => { releaseDeployment = resolve; });
    (batchDeployTokens as any).mockImplementation(async () => {
      deployCount += 1;
      await deploymentGate;
      return { succeeded: [{ id: "atomic-token" }], failed: [] };
    });

    const firstRequest = post("key-atomic");
    const secondRequest = post("key-atomic");
    const firstResponsePromise = firstRequest;
    const secondResponsePromise = secondRequest;
    const secondResponse = await secondResponsePromise;

    expect(secondResponse.status).toBe(409);
    expect(batchDeployTokens).toHaveBeenCalledTimes(1);

    releaseDeployment();
    const firstResponse = await firstResponsePromise;
    expect(firstResponse.status).toBe(200);
    expect(batchDeployTokens).toHaveBeenCalledTimes(1);
  });

  it("does not share a key between tenants", async () => {
    await post("key-shared", "TENANT-A");
    const other = await post("key-shared", "TENANT-B");

    expect(other.headers["idempotency-status"]).toBeUndefined();
    expect(batchDeployTokens).toHaveBeenCalledTimes(2);
  });

  it("does not cache failures, so the client can retry with the same key", async () => {
    (batchDeployTokens as any).mockRejectedValueOnce(new Error("rpc down"));
    const failed = await post("key-retry");
    const retried = await post("key-retry");

    expect(failed.status).toBe(500);
    expect(retried.status).toBe(200);
    expect(batchDeployTokens).toHaveBeenCalledTimes(2);
  });

  it("rejects a malformed key with 400 before deploying", async () => {
    const res = await post("x".repeat(300));
    expect(res.status).toBe(400);
    expect(batchDeployTokens).not.toHaveBeenCalled();
  });
});
