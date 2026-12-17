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
    .map((g) => (g.endsWith('/') ? g : `${g}/`));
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
 */
export function buildGatewayUrl(gateway: string, cid: string): string {
  const base = gateway.endsWith('/') ? gateway : `${gateway}/`;
  const path = cid.replace(/^\/+/, '');
  return `${base}${path}`;
}

/**
 * GatewayManager attempts an ordered list of IPFS gateways, falling back on
 * error or timeout, and caches the last successful gateway for subsequent
 * fetches.
 */
export class GatewayManager {
  private gateways: string[];
  private timeoutMs: number;
  private lastWorkingGateway: string | null = null;

  constructor(gateways?: string[], timeoutMs?: number) {
    this.gateways = gateways && gateways.length > 0 ? gateways : resolveGateways(
      typeof process !== 'undefined' ? process.env.REACT_APP_IPFS_GATEWAYS : undefined,
    );
    this.timeoutMs =
      timeoutMs ??
      resolveTimeout(
        typeof process !== 'undefined' ? process.env.REACT_APP_IPFS_GATEWAY_TIMEOUT_MS : undefined,
      );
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
    const gateways = this.orderedGateways();
    let lastError: unknown = null;

    for (const gateway of gateways) {
      const url = buildGatewayUrl(gateway, cid);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const response = await fetch(url, { ...init, signal: controller.signal });
        if (!response.ok) {
          throw new Error(`Gateway ${gateway} responded with status ${response.status}`);
        }
        this.lastWorkingGateway = gateway;
        return response;
      } catch (error) {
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
   */
  async fetchJSON<T = unknown>(cid: string, init?: RequestInit): Promise<T> {
    const response = await this.fetch(cid, init);
    return (await response.json()) as T;
  }

  /**
   * Fetches a logo/image from IPFS and returns it as a Blob.
   */
  async fetchLogo(cid: string, init?: RequestInit): Promise<Blob> {
    const response = await this.fetch(cid, init);
    return await response.blob();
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
