/**
 * End-to-end verification for webhook delivery signatures (#2607).
 *
 * Exercises the real outbound pipeline (payload creation + HMAC signing via
 * WebhookDeliveryService) against a real local HTTP receiver that verifies the
 * delivery with the inbound Express middleware. Covers uncompressed and gzip
 * deliveries, the documented canonical payload (signature field excluded),
 * malformed/tampered/replayed requests, and ensures secrets are not leaked
 * into logs, payloads, or responses.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import * as http from "http";
import { AddressInfo } from "net";

vi.mock("../../middleware/rateLimiter", () => ({
  createRedisClient: vi.fn(),
  incrementSlidingWindow: vi
    .fn()
    .mockResolvedValue({ allowed: true, remaining: 100 }),
}));

vi.mock("../../services/tenantWebhookRateLimiter", () => ({
  default: { acquire: vi.fn().mockResolvedValue(undefined) },
  TenantWebhookRateLimiter: class {},
}));

import {
  generateWebhookSignature,
  generateWebhookSecret,
  verifyStoredWebhookSignature,
  verifyWebhookSignature,
} from "../../utils/crypto";
import { verifyInboundWebhookSignature } from "../../middleware/webhookSignature";
import { WebhookDeliveryService } from "../../services/webhookDeliveryService";
import webhookService from "../../services/webhookService";
import { WebhookEventType } from "../../types/webhook";
import type {
  TokenCreatedEventData,
  WebhookSubscription,
} from "../../types/webhook";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const nodeVerifier = require("../../../../docs/webhooks/verifiers/verify-webhook.js");

interface CapturedRequest {
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  body: any;
}

const EVENT = WebhookEventType.TOKEN_CREATED;

const EVENT_DATA: TokenCreatedEventData = {
  tokenAddress: "CTESTTOKENADDRESSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  creator: "GTESTCREATORADDRESSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  name: "Signature Verification Token",
  symbol: "SIGV",
  decimals: 7,
  initialSupply: "1000000",
  transactionHash: "testnet-signature-verification-tx",
  ledger: 123456,
};

function makeSubscription(url: string, secret: string): WebhookSubscription {
  return {
    id: "sub-signature-e2e",
    url,
    tokenAddress: null,
    events: [EVENT],
    secret,
    active: true,
    createdBy: "GTESTOWNERADDRESSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    lastTriggered: null,
  };
}

function canonicalPayloadFromBody(body: any): string {
  return JSON.stringify({
    event: body.event,
    timestamp: body.timestamp,
    data: body.data,
  });
}

describe("Webhook delivery signature verification (E2E, #2607)", () => {
  const secret = generateWebhookSecret();
  let server: http.Server;
  let webhookUrl: string;
  let captured: CapturedRequest[];
  let updateLastTriggeredSpy: ReturnType<typeof vi.spyOn>;
  let logDeliverySpy: ReturnType<typeof vi.spyOn>;
  let consoleSpies: ReturnType<typeof vi.spyOn>[];
  const originalCompressionThreshold =
    process.env.WEBHOOK_COMPRESSION_THRESHOLD_BYTES;

  beforeEach(async () => {
    captured = [];
    updateLastTriggeredSpy = vi
      .spyOn(webhookService, "updateLastTriggered")
      .mockResolvedValue(undefined);
    logDeliverySpy = vi
      .spyOn(webhookService, "logDelivery")
      .mockResolvedValue(undefined);
    consoleSpies = [
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
    ];

    const app = express();
    app.post(
      "/webhook",
      express.raw({ type: "application/json" }),
      verifyInboundWebhookSignature(async () => secret),
      (req, res) => {
        const rawBody = Buffer.isBuffer(req.body)
          ? req.body.toString("utf-8")
          : String(req.body ?? "");
        captured.push({
          headers: { ...req.headers },
          rawBody,
          body: JSON.parse(rawBody),
        });
        res.status(200).json({ received: true });
      }
    );

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    webhookUrl = `http://127.0.0.1:${port}/webhook`;
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalCompressionThreshold === undefined) {
      delete process.env.WEBHOOK_COMPRESSION_THRESHOLD_BYTES;
    } else {
      process.env.WEBHOOK_COMPRESSION_THRESHOLD_BYTES =
        originalCompressionThreshold;
    }
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  async function postRaw(
    rawBody: string,
    signature?: string,
    extraHeaders: Record<string, string> = {}
  ): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...extraHeaders,
    };
    if (signature !== undefined) {
      headers["X-Webhook-Signature"] = signature;
    }
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers,
      body: rawBody,
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  it("delivers a signature that verifies end-to-end (uncompressed)", async () => {
    process.env.WEBHOOK_COMPRESSION_THRESHOLD_BYTES = "10000";

    const service = new WebhookDeliveryService();
    const subscription = makeSubscription(webhookUrl, secret);

    const result = await service.deliverWebhook(
      subscription,
      EVENT,
      EVENT_DATA,
      "corr-signature-e2e"
    );

    expect(result).toEqual({
      success: true,
      statusCode: 200,
      attempts: 1,
      error: null,
    });
    expect(captured).toHaveLength(1);

    const delivery = captured[0];
    expect(delivery.headers["content-encoding"]).toBeUndefined();
    const header = delivery.headers["x-webhook-signature"];
    expect(typeof header).toBe("string");
    expect(delivery.body.event).toBe(EVENT);
    expect(delivery.body.data).toEqual(EVENT_DATA);
    expect(delivery.body.signature).toBe(header);

    const signedPayload = canonicalPayloadFromBody(delivery.body);
    expect(signedPayload).not.toContain('"signature":');
    expect(Object.keys(JSON.parse(signedPayload)).sort()).toEqual([
      "data",
      "event",
      "timestamp",
    ]);
    expect(
      verifyWebhookSignature(signedPayload, header as string, secret)
    ).toBe(true);
    expect(
      verifyStoredWebhookSignature(signedPayload, header as string, secret)
    ).toBe(true);
    expect(
      nodeVerifier.verifyNovaWebhook(delivery.rawBody, header as string, secret)
    ).toBe(true);

    // The signed payload excludes the signature field, but the body carries it.
    expect(
      verifyWebhookSignature(delivery.rawBody, header as string, secret)
    ).toBe(false);
    expect(updateLastTriggeredSpy).toHaveBeenCalledWith(subscription.id);
    expect(logDeliverySpy).toHaveBeenCalledTimes(1);

    // Secrets must never appear in captured requests, delivery logs, or logs.
    expect(JSON.stringify(captured)).not.toContain(secret);
    expect(JSON.stringify(logDeliverySpy.mock.calls)).not.toContain(secret);
    for (const spy of consoleSpies) {
      for (const call of spy.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(secret);
      }
    }
  });

  it("verifies gzip-compressed deliveries after decompression", async () => {
    process.env.WEBHOOK_COMPRESSION_THRESHOLD_BYTES = "1";
    const service = new WebhookDeliveryService();
    const subscription = makeSubscription(webhookUrl, secret);

    const result = await service.deliverWebhook(
      subscription,
      EVENT,
      EVENT_DATA,
      "corr-signature-gzip"
    );

    expect(result.success).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(captured).toHaveLength(1);

    const delivery = captured[0];
    expect(delivery.headers["content-encoding"]).toBe("gzip");
    expect(delivery.rawBody).toContain(EVENT_DATA.tokenAddress);

    const header = delivery.headers["x-webhook-signature"] as string;
    const signedPayload = canonicalPayloadFromBody(delivery.body);
    expect(verifyWebhookSignature(signedPayload, header, secret)).toBe(true);
    expect(
      nodeVerifier.verifyNovaWebhook(delivery.rawBody, header, secret)
    ).toBe(true);
  });

  it("rejects tampered payloads, wrong secrets, and missing headers with 401", async () => {
    const payload = webhookService.createPayload(EVENT, EVENT_DATA, secret);
    const rawBody = JSON.stringify(payload);

    const tampered = JSON.parse(rawBody);
    tampered.data.symbol = "EVIL";
    const tamperedResponse = await postRaw(
      JSON.stringify(tampered),
      payload.signature
    );
    expect(tamperedResponse.status).toBe(401);

    const wrongSecretPayload = webhookService.createPayload(
      EVENT,
      EVENT_DATA,
      "wrong-secret-value"
    );
    const wrongSecretResponse = await postRaw(
      JSON.stringify(wrongSecretPayload),
      wrongSecretPayload.signature
    );
    expect(wrongSecretResponse.status).toBe(401);

    const missingHeaderResponse = await postRaw(rawBody);
    expect(missingHeaderResponse.status).toBe(401);

    expect(captured).toHaveLength(0);
  });

  it("rejects malformed and truncated signatures with 401 rather than 500", async () => {
    const payload = webhookService.createPayload(EVENT, EVENT_DATA, secret);
    const rawBody = JSON.stringify(payload);
    const validHeader = payload.signature;
    const headerTimestamp = Math.floor(Date.now() / 1000);

    const malformedHeaders = [
      validHeader.slice(0, validHeader.length - 8),
      "v1." + headerTimestamp + ".",
      "v1." + headerTimestamp + ".abcd",
      "v1.not-a-timestamp." + "a".repeat(64),
      "v2." + headerTimestamp + "." + validHeader.split(".")[2],
      "not-a-signature",
    ];

    for (const header of malformedHeaders) {
      expect(() =>
        verifyWebhookSignature(rawBody, header, secret)
      ).not.toThrow();
      expect(verifyWebhookSignature(rawBody, header, secret)).toBe(false);

      const response = await postRaw(rawBody, header);
      expect(response.status).toBe(401);
    }

    expect(captured).toHaveLength(0);
  });

  it("enforces the replay window boundary exactly", async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000;
    vi.setSystemTime(now * 1000);

    const payload = JSON.stringify({
      event: EVENT,
      timestamp: new Date(now * 1000).toISOString(),
      data: EVENT_DATA,
    });

    const atWindowEdge = generateWebhookSignature(payload, secret, now - 300);
    const justOutside = generateWebhookSignature(payload, secret, now - 301);
    const futureEdge = generateWebhookSignature(payload, secret, now + 300);
    const futureOutside = generateWebhookSignature(payload, secret, now + 301);

    expect(verifyWebhookSignature(payload, atWindowEdge, secret)).toBe(true);
    expect(verifyWebhookSignature(payload, justOutside, secret)).toBe(false);
    expect(verifyWebhookSignature(payload, futureEdge, secret)).toBe(true);
    expect(verifyWebhookSignature(payload, futureOutside, secret)).toBe(false);

    // Historical verification intentionally ignores the replay window.
    expect(verifyStoredWebhookSignature(payload, justOutside, secret)).toBe(
      true
    );
  });

  it("keeps raw-body verification working for non-Nova payload shapes", async () => {
    const legacyPayload = JSON.stringify({
      event: "token.created",
      data: { id: "legacy" },
    });
    const legacySignature = generateWebhookSignature(legacyPayload, secret);

    const response = await postRaw(legacyPayload, legacySignature);

    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(JSON.parse(captured[0].rawBody)).toEqual(JSON.parse(legacyPayload));
  });
});
