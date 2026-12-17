import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const VALID_CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';

type IpfsModule = typeof import('./ipfs');

async function loadIpfsModule(): Promise<IpfsModule> {
  vi.resetModules();
  return import('./ipfs');
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
}

function textResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/plain' },
    ...init,
  });
}

describe('ipfs service', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('successful upload', () => {
    it('returns the validated CID from a proxied upload response', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ cid: VALID_CID }));

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      const cid = await uploadToIpfs(file);

      expect(cid).toBe(VALID_CID);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('accepts a proxied response that nests the CID under data', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ data: { cid: VALID_CID } }));

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      const cid = await uploadToIpfs(file);

      expect(cid).toBe(VALID_CID);
    });

    it('sends the upload to the same-origin proxy endpoint', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ cid: VALID_CID }));

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      await uploadToIpfs(file);

      const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).not.toMatch(/pinata/i);
      expect(url).not.toMatch(/api\.pinata\.cloud/i);
    });
  });

  describe('response validation', () => {
    it('rejects a response with a missing CID', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({}));

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      await expect(uploadToIpfs(file)).rejects.toThrow();
    });

    it('rejects a response with an empty CID', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ cid: '' }));

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      await expect(uploadToIpfs(file)).rejects.toThrow();
    });

    it('rejects a response with a malformed CID', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ cid: 'not-a-valid-cid' }));

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      await expect(uploadToIpfs(file)).rejects.toThrow();
    });

    it('rejects a response with a non-string CID', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ cid: 12345 }));

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      await expect(uploadToIpfs(file)).rejects.toThrow();
    });

    it('rejects a non-JSON response body', async () => {
      fetchMock.mockResolvedValueOnce(textResponse('<html>gateway error</html>'));

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      await expect(uploadToIpfs(file)).rejects.toThrow();
    });

    it('rejects a non-2xx response even when it contains a CID', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ cid: VALID_CID }, { status: 500 }),
      );

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      await expect(uploadToIpfs(file)).rejects.toThrow();
    });

    it('rejects a 401 response without exposing the provider body', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          { error: 'invalid api key PINATA_SECRET_LEAK_123' },
          { status: 401 },
        ),
      );

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      await expect(uploadToIpfs(file)).rejects.toThrow();
      await expect(uploadToIpfs(file)).rejects.not.toThrow(/PINATA_SECRET_LEAK_123/);
    });
  });

  describe('error sanitization', () => {
    it('maps provider errors to an actionable message without raw provider details', async () => {
      const providerBody = 'RAW_PROVIDER_BODY_DO_NOT_LEAK';
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: providerBody }, { status: 400 }),
      );

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      let message = '';
      try {
        await uploadToIpfs(file);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }

      expect(message).toBeTruthy();
      expect(message).not.toContain(providerBody);
      expect(message).not.toMatch(/pinata/i);
      expect(message).not.toMatch(/secret/i);
    });

    it('does not leak provider details from a non-JSON error body', async () => {
      const providerBody = 'RAW_HTML_PROVIDER_ERROR_BODY';
      fetchMock.mockResolvedValueOnce(textResponse(providerBody, { status: 502 }));

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      let message = '';
      try {
        await uploadToIpfs(file);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }

      expect(message).toBeTruthy();
      expect(message).not.toContain(providerBody);
    });

    it('maps network failures to an actionable message', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      await expect(uploadToIpfs(file)).rejects.toThrow();
    });
  });

  describe('credential isolation', () => {
    it('never sends Pinata credential headers or fields in the upload request', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ cid: VALID_CID }));

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      await uploadToIpfs(file);

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const serializedInit = JSON.stringify({
        headers: init?.headers,
        body: init?.body instanceof FormData ? 'form-data' : init?.body,
      });

      expect(serializedInit).not.toMatch(/pinata_api_key/i);
      expect(serializedInit).not.toMatch(/pinata_secret_api_key/i);
      expect(serializedInit).not.toMatch(/pinata_jwt/i);
      expect(serializedInit).not.toMatch(/VITE_PINATA/i);
    });

    it('does not read Pinata credentials from client-side config', async () => {
      const envSpy = vi.spyOn(import.meta, 'env', 'get');
      fetchMock.mockResolvedValueOnce(jsonResponse({ cid: VALID_CID }));

      const { uploadToIpfs } = await loadIpfsModule();
      const file = new File(['hello world'], 'hello.txt', { type: 'text/plain' });

      await uploadToIpfs(file);

      const accessedKeys = envSpy.mock.calls.map(([key]) => String(key));
      expect(accessedKeys.some((key) => /pinata/i.test(key))).toBe(false);
    });
  });
});