import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayManager } from './ipfs';

describe('GatewayManager.fetchJSON', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('resolves with parsed JSON for a successful response', async () => {
    const payload = { cid: 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi', size: 42 };
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const manager = new GatewayManager(['https://gateway.example.com']);
    const result = await manager.fetchJSON('/ipfs/bafytest');

    expect(result).toEqual(payload);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('https://gateway.example.com/ipfs/bafytest');
  });

  it('rejects with an explicit error when a 200 response contains invalid JSON', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('not-valid-json{', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const manager = new GatewayManager(['https://gateway.example.com']);

    await expect(manager.fetchJSON('/ipfs/bafytest')).rejects.toThrow(/invalid json/i);
  });

  it('rejects when a 200 response has an empty body', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const manager = new GatewayManager(['https://gateway.example.com']);

    await expect(manager.fetchJSON('/ipfs/bafytest')).rejects.toThrow(/invalid json/i);
  });

  it('falls back to the next gateway when the first gateway returns a non-success status', async () => {
    const payload = { ok: true };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('gateway error', { status: 502 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const manager = new GatewayManager([
      'https://gateway-one.example.com',
      'https://gateway-two.example.com',
    ]);
    const result = await manager.fetchJSON('/ipfs/bafytest');

    expect(result).toEqual(payload);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain('https://gateway-one.example.com');
    expect(String(fetchMock.mock.calls[1][0])).toContain('https://gateway-two.example.com');
  });

  it('rejects when all gateways return non-success responses', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(new Response('not found', { status: 404 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const manager = new GatewayManager([
      'https://gateway-one.example.com',
      'https://gateway-two.example.com',
    ]);

    await expect(manager.fetchJSON('/ipfs/bafytest')).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects when the network request itself fails on every gateway', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockRejectedValueOnce(new TypeError('network down'));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const manager = new GatewayManager([
      'https://gateway-one.example.com',
      'https://gateway-two.example.com',
    ]);

    await expect(manager.fetchJSON('/ipfs/bafytest')).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});