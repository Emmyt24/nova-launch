import axios, { AxiosInstance } from 'axios';

export interface PinataResponse {
  IpfsHash: string;
  PinSize: number;
  Timestamp: string;
}

/**
 * Default ordered list of IPFS gateways used for fetching metadata and logos.
 * Overridable via the REACT_APP_IPFS_GATEWAYS env var (comma-separated).
 */
export const DEFAULT_IPFS_GATEWAYS: string[] = [
  'https://ipfs.io/ipfs/',
  'https://cloudflare-ipfs.com/ipfs/',
  'https://gateway.pinata.cloud/ipfs/',
  'https://dweb.link/ipfs/',
];

/** Default per-gateway request timeout in milliseconds. */
export const DEFAULT_IPFS_GATEWAY_TIMEOUT_MS = 5000;

/** Default maximum size (in bytes) for IPFS logo/image downloads. */
export const DEFAULT_IPFS_LOGO_MAX_BYTES = 5 * 1024 * 1024;

const CID_V0_PATTERN = /^Qm[1-9A-HJ-NP-Za-km-z]{44}$/;
const CID_V1_PATTERN = /^b[a-z2-7]{58,}$/;

/**
 * Validates an IPFS content identifier (CID) or CID path before it is used to
 * build a gateway URL. Supports CIDv0 (base58btc, "Qm...") and CIDv1
 * (base32, "b...") identifiers, optionally followed by a sub-path of safe
 * segments. Rejects empty/whitespace values, path traversal, query/fragment
 * characters, and malformed identifiers.
 */
export function isValidCid(cid: string): boolean {
  if (typeof cid !== 'string') return false;
  const trimmed = cid.trim();
  if (!trimmed || trimmed !== cid) return false;
  if (/[\s?#\\]/.test(trimmed)) return false;

  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return false;
  }

  const [identifier, ...rest] = segments;
  if (!CID_V0_PATTERN.test(identifier) && !CID_V1_PATTERN.test(identifier)) {
    return false;
  }

  return rest.every((segment) => /^[A-Za-z0-9._~-]+$/.test(segment));
}

/**
 * Asserts that the given CID is valid, throwing a clear error otherwise.
 */
export function assertValidCid(cid: string): void {
  if (!isValidCid(cid)) {
    throw new Error(`Invalid IPFS content identifier: "${String(cid)}"`);
  }
}

/**
 * Normalizes a gateway base URL by trimming trailing slashes while preserving
 * any existing path prefix (e.g. "https://host/ipfs/" -> "https://host/ipfs").
 */
export function normalizeGatewayBase(gateway: string): string {
  const trimmed = gateway.trim();
  return trimmed.replace(/\/+$/, '');
}

/**
 * Parses the ordered gateway list from config.
 * Falls back to DEFAULT_IPFS_GATEWAYS when unset/empty.
 */
export function resolveGateways(raw?: string | null): string[] {
  if (!raw) return [...DEFAULT_IPFS_GATEWAYS];
  const parsed = raw
    .split(',')
    .map((g) => g.trim())
    .filter(Boolean)
    .map((g) => `${normalizeGatewayBase(g)}/`);
  return parsed.length > 0 ? parsed : [...DEFAULT_IPFS_GATEWAYS];
}

/**
 * Resolves the per-gateway timeout from config.
 */
export function resolveTimeout(raw?: string | null): number {
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_IPFS_GATEWAY_TIMEOUT_MS;
}

/**
 * Builds a full gateway URL for a given CID/path.
 * Validates the CID and normalizes the gateway base URL without altering the
 * CID path segments.
 */
export function buildGatewayUrl(gateway: string, cid: string): string {
  assertValidCid(cid);
  const base = normalizeGatewayBase(gateway);
  return `${base}/${cid}`;
}

/**
 * GatewayManager attempts an ordered list of IPFS gateways, falling back on
 * error or timeout, and caches the last successful gateway for subsequent
 * fetches.
 */
export class GatewayManager {
  private gateways: string[];
  private timeoutMs: number;
  private logoMaxBytes: number;
  private lastWorkingGateway: string | null = null;

  constructor(gateways?: string[], timeoutMs?: number, logoMaxBytes?: number) {
    this.gateways = gateways && gateways.length > 0 ? gateways : resolveGateways(
      typeof process !== 'undefined' ? process.env.REACT_APP_IPFS_GATEWAYS : undefined,
    );
    this.timeoutMs =
      timeoutMs ??
      resolveTimeout(
        typeof process !== 'undefined' ? process.env.REACT_APP_IPFS_GATEWAY_TIMEOUT_MS : undefined,
      );
    this.logoMaxBytes = logoMaxBytes ?? DEFAULT_IPFS_LOGO_MAX_BYTES;
  }

  /** Returns the currently cached working gateway, if any. */
  getCachedGateway(): string | null {
    return this.lastWorkingGateway;
  }

  /** Returns the configured ordered gateway list. */
  getGateways(): string[] {
    return [...this.gateways];
  }

  /** Returns the configured timeout in milliseconds. */
  getTimeout(): number {
    return this.timeoutMs;
  }

  /** Returns the configured maximum logo download size in bytes. */
  getLogoMaxBytes(): number {
    return this.logoMaxBytes;
  }

  /**
   * Returns the ordered list of gateways to try, putting the cached working
   * gateway first.
   */
  private orderedGateways(): string[] {
    if (!this.lastWorkingGateway) return [...this.gateways];
    return [
      this.lastWorkingGateway,
      ...this.gateways.filter((g) => g !== this.lastWorkingGateway),
    ];
  }

  /**
   * Fetches a resource from the first gateway that succeeds.
   * Falls back to the next gateway on error or timeout.
   * @param cid The IPFS CID / path to fetch.
   * @param init Optional fetch init.
   */
  async fetch(cid: string, init?: RequestInit): Promise<Response> {
    assertValidCid(cid);
    const gateways = this.orderedGateways();
    let lastError: unknown = null;

    for (const gateway of gateways) {
      const url = buildGatewayUrl(gateway, cid);
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeoutMs);

      try {
        const response = await fetch(url, { ...init, signal: controller.signal });
        if (!response.ok) {
          throw new Error(`Gateway ${gateway} responded with status ${response.status}`);
        }
        this.lastWorkingGateway = gateway;
        return response;
      } catch (error) {
        // Ensure a timed-out request is aborted before trying the next gateway.
        if (timedOut) {
          controller.abort();
        }
        lastError = error;
      } finally {
        clearTimeout(timer);
      }
    }

    throw new Error(
      `IPFS fetch failed for "${cid}" across all gateways: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  }

  /**
   * Fetches and parses JSON metadata from IPFS.
   * Rejects HTTP-successful responses whose body is not valid JSON.
   */
  async fetchJSON<T = unknown>(cid: string, init?: RequestInit): Promise<T> {
    const response = await this.fetch(cid, init);
    try {
      return (await response.json()) as T;
    } catch (error) {
      throw new Error(
        `IPFS response for "${cid}" was successful but contained invalid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Fetches a logo/image from IPFS and returns it as a Blob.
   * Enforces a byte cap before buffering the response body so oversized
   * payloads are rejected without being fully read into memory.
   */
  async fetchLogo(cid: string, init?: RequestInit): Promise<Blob> {
    const response = await this.fetch(cid, init);
    const maxBytes = this.logoMaxBytes;

    const contentLengthHeader = response.headers?.get?.('content-length');
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        try {
          await response.body?.cancel?.();
        } catch {
          // Ignore cancellation errors; the size violation is the primary failure.
        }
        throw new Error(
          `IPFS logo for "${cid}" exceeds maximum size of ${maxBytes} bytes (declared ${declared})`,
        );
      }
    }

    if (!response.body || typeof response.body.getReader !== 'function') {
      const blob = await response.blob();
      if (blob.size > maxBytes) {
        throw new Error(
          `IPFS logo for "${cid}" exceeds maximum size of ${maxBytes} bytes (received ${blob.size})`,
        );
      }
      return blob;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              // Ignore cancellation errors; the size violation is the primary failure.
            }
            throw new Error(
              `IPFS logo for "${cid}" exceeds maximum size of ${maxBytes} bytes`,
            );
          }
          chunks.push(value);
        }
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // Ignore release errors.
      }
    }

    const contentType = response.headers?.get?.('content-type') || undefined;
    return new Blob(chunks as BlobPart[], contentType ? { type: contentType } : undefined);
  }
}

class IPFSService {
  private client: AxiosInstance;
  private gatewayManager: GatewayManager;

  constructor() {
    // 1. Requirement: Configure Pinata API client & Auth
    const apiKey = process.env.REACT_APP_PINATA_API_KEY;
    const apiSecret = process.env.REACT_APP_PINATA_API_SECRET;

    if (!apiKey || !apiSecret) {
      console.warn('IPFSService: Pinata credentials missing from environment.');
    }

    this.client = axios.create({
      baseURL: 'https://api.pinata.cloud',
      headers: {
        pinata_api_key: apiKey,
        pinata_secret_api_key: apiSecret,
      },
    });

    this.gatewayManager = new GatewayManager();
  }

  /** Returns the gateway manager used for metadata/logo fetching. */
  getGatewayManager(): GatewayManager {
    return this.gatewayManager;
  }

  /**
   * Fetches JSON metadata from IPFS with gateway fallback.
   */
  async fetchMetadata<T = unknown>(cid: string): Promise<T> {
    return this.gatewayManager.fetchJSON<T>(cid);
  }

  /**
   * Fetches a logo/image from IPFS with gateway fallback.
   */
  async fetchLogo(cid: string): Promise<Blob> {
    return this.gatewayManager.fetchLogo(cid);
  }

  /**
   * Uploads JSON metadata to IPFS
   * @param metadata The object to pin (e.g., Token metadata)
   */
  async uploadJSON(metadata: object): Promise<string> {
    try {
      const response = await this.client.post<PinataResponse>('/pinning/pinJSONToIPFS', {
        pinataContent: metadata,
      });
      return response.data.IpfsHash;
    } catch (error) {
      this.handleError(error);
      throw error;
    }
  }

  // 2. Requirement: Handle API errors
  private handleError(error: any) {
    if (axios.isAxiosError(error)) {
      const message = error.response?.data?.error || error.message;
      console.error(`IPFS Service Error: ${message}`);
    } else {
      console.error('An unexpected error occurred in IPFSService');
    }
  }
}

export const ipfsService = new IPFSService();
export const gatewayManager = ipfsService.getGatewayManager();
