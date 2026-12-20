import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayManager } from './ipfs';

const fetchMock = vi.fn();

vi.stubGlobal('fetch', fetchMock);

import {
  buildGatewayUrl,
  fetchIpfsLogo,
  isValidIpfsCid,
  normalizeGatewayBaseUrl,
} from './ipfs';

const VALID_CID_V0 = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
const VALID_CID_V1 = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';

function createStreamResponse(chunks: Uint8Array[], init: ResponseInit = {}) {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'image/png' },
    ...init,
  });
}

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

describe('ipfs service', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('isValidIpfsCid', () => {
    it('accepts valid CIDv0 and CIDv1 identifiers', () => {
      expect(isValidIpfsCid(VALID_CID_V0)).toBe(true);
      expect(isValidIpfsCid(VALID_CID_V1)).toBe(true);
    });

    it('rejects empty, malformed, and path-traversal identifiers', () => {
      expect(isValidIpfsCid('')).toBe(false);
      expect(isValidIpfsCid('   ')).toBe(false);
      expect(isValidIpfsCid('not-a-cid')).toBe(false);
      expect(isValidIpfsCid('../etc/passwd')).toBe(false);
      expect(isValidIpfsCid(`${VALID_CID_V0}/../../secret`)).toBe(false);
      expect(isValidIpfsCid(`${VALID_CID_V0}?foo=bar`)).toBe(false);
      expect(isValidIpfsCid('QmTooShort')).toBe(false);
    });
  });

  describe('normalizeGatewayBaseUrl', () => {
    it('strips trailing slashes from gateway base URLs', () => {
      expect(normalizeGatewayBaseUrl('https://ipfs.io/')).toBe('https://ipfs.io');
      expect(normalizeGatewayBaseUrl('https://ipfs.io///')).toBe('https://ipfs.io');
    });

    it('preserves path prefixes while removing trailing slashes', () => {
      expect(normalizeGatewayBaseUrl('https://gateway.example.com/ipfs/')).toBe(
        'https://gateway.example.com/ipfs',
      );
      expect(normalizeGatewayBaseUrl('https://gateway.example.com/api/v1/ipfs//')).toBe(
        'https://gateway.example.com/api/v1/ipfs',
      );
    });

    it('leaves base URLs without trailing slashes unchanged', () => {
      expect(normalizeGatewayBaseUrl('https://ipfs.io')).toBe('https://ipfs.io');
      expect(normalizeGatewayBaseUrl('https://gateway.example.com/ipfs')).toBe(
        'https://gateway.example.com/ipfs',
      );
    });
  });

  describe('buildGatewayUrl', () => {
    it('builds URLs for valid CIDv0 and CIDv1 identifiers', () => {
      expect(buildGatewayUrl('https://ipfs.io', VALID_CID_V0)).toBe(
        `https://ipfs.io/ipfs/${VALID_CID_V0}`,
      );
      expect(buildGatewayUrl('https://ipfs.io/', VALID_CID_V1)).toBe(
        `https://ipfs.io/ipfs/${VALID_CID_V1}`,
      );
    });

    it('preserves CID paths when the gateway has a path prefix', () => {
      expect(buildGatewayUrl('https://gateway.example.com/ipfs/', VALID_CID_V0)).toBe(
        `https://gateway.example.com/ipfs/ipfs/${VALID_CID_V0}`,
      );
    });

    it('rejects invalid identifiers before building a URL', () => {
      expect(() => buildGatewayUrl('https://ipfs.io', '')).toThrow();
      expect(() => buildGatewayUrl('https://ipfs.io', 'not-a-cid')).toThrow();
      expect(() => buildGatewayUrl('https://ipfs.io', '../etc/passwd')).toThrow();
      expect(() => buildGatewayUrl('https://ipfs.io', `${VALID_CID_V0}/../../secret`)).toThrow();
    });
  });

  describe('fetchIpfsLogo', () => {
    it('downloads a logo within the size limit', async () => {
      const payload = new Uint8Array([1, 2, 3, 4]);
      fetchMock.mockResolvedValueOnce(
        new Response(payload, {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'content-length': String(payload.byteLength),
          },
        }),
      );

      const result = await fetchIpfsLogo(VALID_CID_V0, {
        gateways: ['https://ipfs.io'],
        maxBytes: 1024,
      });

      expect(result).toBeInstanceOf(Blob);
      expect(result.size).toBe(payload.byteLength);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe(`https://ipfs.io/ipfs/${VALID_CID_V0}`);
    });

    it('rejects responses whose Content-Length exceeds the limit', async () => {
      fetchMock.mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'content-length': '2048',
          },
        }),
      );

      await expect(
        fetchIpfsLogo(VALID_CID_V0, {
          gateways: ['https://ipfs.io'],
          maxBytes: 1024,
        }),
      ).rejects.toThrow();
    });

    it('rejects streamed bodies that exceed the limit', async () => {
      const chunk = new Uint8Array(600);
      fetchMock.mockResolvedValueOnce(
        createStreamResponse([chunk, chunk, chunk]),
      );

      await expect(
        fetchIpfsLogo(VALID_CID_V0, {
          gateways: ['https://ipfs.io'],
          maxBytes: 1024,
        }),
      ).rejects.toThrow();
    });

    it('aborts a timed-out request before falling back to the next gateway', async () => {
      let firstSignal: AbortSignal | undefined;

      fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
        firstSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      });

      fetchMock.mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      );

      const result = await fetchIpfsLogo(VALID_CID_V0, {
        gateways: ['https://slow.example.com', 'https://fast.example.com'],
        timeoutMs: 10,
        maxBytes: 1024,
      });

      expect(firstSignal?.aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toBe(
        `https://fast.example.com/ipfs/${VALID_CID_V0}`,
      );
      expect(result).toBeInstanceOf(Blob);
    });

    it('falls back to the next gateway after a timeout', async () => {
      fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      });

      fetchMock.mockResolvedValueOnce(
        new Response(new Uint8Array([9, 8, 7]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      );

      const result = await fetchIpfsLogo(VALID_CID_V1, {
        gateways: ['https://slow.example.com/', 'https://fast.example.com/'],
        timeoutMs: 10,
        maxBytes: 1024,
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toBe(
        `https://fast.example.com/ipfs/${VALID_CID_V1}`,
      );
      expect(result.size).toBe(3);
    });

    it('rejects invalid identifiers without issuing a request', async () => {
      await expect(
        fetchIpfsLogo('not-a-cid', {
          gateways: ['https://ipfs.io'],
          maxBytes: 1024,
        }),
      ).rejects.toThrow();

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});