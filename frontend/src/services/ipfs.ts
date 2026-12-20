import axios, { AxiosInstance } from 'axios';

export interface PinataResponse {
  IpfsHash: string;
  PinSize: number;
  Timestamp: string;
}

/**
 * Stable, actionable error codes surfaced by the IPFS service.
 * Provider response bodies, headers and credentials are never forwarded.
 */
export type IpfsErrorCode =
  | 'IPFS_AUTH_FAILED'
  | 'IPFS_RATE_LIMITED'
  | 'IPFS_PAYLOAD_TOO_LARGE'
  | 'IPFS_TIMEOUT'
  | 'IPFS_UNAVAILABLE'
  | 'IPFS_INVALID_RESPONSE'
  | 'IPFS_UPLOAD_FAILED';

/** Typed error thrown by IPFSService upload operations. */
export class IpfsServiceError extends Error {
  readonly code: IpfsErrorCode;
  readonly status?: number;

  constructor(code: IpfsErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'IpfsServiceError';
    this.code = code;
    this.status = status;
  }
}

/** Default backend proxy endpoint used for uploads (no credentials in the browser). */
export const DEFAULT_IPFS_UPLOAD_ENDPOINT = '/api/ipfs/upload';

/**
 * Resolves the upload proxy endpoint from config, falling back to the default.
 */
export function resolveUploadEndpoint(raw?: string | null): string {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : DEFAULT_IPFS_UPLOAD_ENDPOINT;
}

const CID_V0_PATTERN = /^Qm[1-9A-HJ-NP-Za-km-z]{44}$/;
const CID_V1_PATTERN = /^b(?:afy|afk)[1-9A-HJ-NP-Za-km-z]{20,}$/;

/**
 * Validates that a value is a well-formed IPFS CID (v0 or v1).
 */
export function isValidCid(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const cid = value.trim();
  if (!cid) return false;
  return CID_V0_PATTERN.test(cid) || CID_V1_PATTERN.test(cid);
}

/**
 * Maps an HTTP status code to a stable, actionable IPFS error.
 */
export function mapIpfsStatusToError(status?: number): IpfsServiceError {
  if (status === 401 || status === 403) {
    return new IpfsServiceError(
      'IPFS_AUTH_FAILED',
      'IPFS upload was rejected by the service. Please try again later or contact support.',
      status,
    );
  }
  if (status === 429) {
    return new IpfsServiceError(
      'IPFS_RATE_LIMITED',
      'IPFS upload is temporarily rate limited. Please wait a moment and retry.',
      status,
    );
  }
  if (status === 413) {
    return new IpfsServiceError(
      'IPFS_PAYLOAD_TOO_LARGE',
      'The content is too large to upload to IPFS. Reduce its size and try again.',
      status,
    );
  }
  if (status === 408 || status === 504) {
    return new IpfsServiceError(
      'IPFS_TIMEOUT',
      'The IPFS upload timed out. Please check your connection and retry.',
      status,
    );
  }
  if (status !== undefined && status >= 500) {
    return new IpfsServiceError(
      'IPFS_UNAVAILABLE',
      'The IPFS service is currently unavailable. Please try again later.',
      status,
    );
  }
  return new IpfsServiceError(
    'IPFS_UPLOAD_FAILED',
    'IPFS upload failed. Please verify your content and try again.',
    status,
  );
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
  private uploadEndpoint: string;

  constructor() {
    // Uploads are proxied through the backend so Pinata credentials never
    // reach the browser bundle. No credential headers are attached here.
    this.uploadEndpoint = resolveUploadEndpoint(
      typeof process !== 'undefined' ? process.env.REACT_APP_IPFS_UPLOAD_ENDPOINT : undefined,
    );

    this.client = axios.create({
      headers: {
        'Content-Type': 'application/json',
      },
    });

    this.gatewayManager = new GatewayManager();
  }

  /** Returns the configured upload proxy endpoint. */
  getUploadEndpoint(): string {
    return this.uploadEndpoint;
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
   * Uploads JSON metadata to IPFS via the backend proxy.
   * Validates the response and returns a well-formed CID.
   * @param metadata The object to pin (e.g., Token metadata)
   */
  async uploadJSON(metadata: object): Promise<string> {
    let response;
    try {
      response = await this.client.post(this.uploadEndpoint, {
        pinataContent: metadata,
      });
    } catch (error) {
      throw this.handleError(error);
    }

    const status = response?.status;
    if (typeof status !== 'number' || status < 200 || status >= 300) {
      throw this.handleError({ response: { status } });
    }

    let data: unknown = response.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        throw new IpfsServiceError(
          'IPFS_INVALID_RESPONSE',
          'The IPFS service returned an unreadable response. Please try again.',
          status,
        );
      }
    }

    const cid =
      data && typeof data === 'object'
        ? (data as { IpfsHash?: unknown; cid?: unknown }).IpfsHash ??
          (data as { cid?: unknown }).cid
        : undefined;

    if (!isValidCid(cid)) {
      throw new IpfsServiceError(
        'IPFS_INVALID_RESPONSE',
        'The IPFS service returned an invalid content identifier. Please try again.',
        status,
      );
    }

    return cid.trim();
  }

  /**
   * Maps any upload failure to a stable, actionable error without leaking
   * provider response bodies, headers or credentials.
   */
  private handleError(error: unknown): IpfsServiceError {
    if (error instanceof IpfsServiceError) {
      console.error(`IPFS Service Error [${error.code}]`);
      return error;
    }

    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      const mapped =
        status !== undefined
          ? mapIpfsStatusToError(status)
          : error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT'
            ? new IpfsServiceError(
                'IPFS_TIMEOUT',
                'The IPFS upload timed out. Please check your connection and retry.',
              )
            : new IpfsServiceError(
                'IPFS_UNAVAILABLE',
                'Unable to reach the IPFS service. Please check your connection and retry.',
              );
      console.error(`IPFS Service Error [${mapped.code}]`);
      return mapped;
    }

    const mapped = new IpfsServiceError(
      'IPFS_UPLOAD_FAILED',
      'IPFS upload failed. Please try again.',
    );
    console.error(`IPFS Service Error [${mapped.code}]`);
    return mapped;
  }
}

export const ipfsService = new IPFSService();
export const gatewayManager = ipfsService.getGatewayManager();
