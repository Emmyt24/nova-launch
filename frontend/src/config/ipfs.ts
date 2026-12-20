/**
 * Browser-facing IPFS configuration.
 *
 * Pinata credentials are intentionally NOT part of this object. They must be
 * configured server-side via `PINATA_API_KEY` / `PINATA_API_SECRET` and must
 * never be exposed to the client bundle. The frontend uploads through the
 * backend proxy endpoint instead of calling Pinata directly.
 */
export const IPFS_CONFIG = {
    pinataGateway: 'https://gateway.pinata.cloud/ipfs',
} as const;

/**
 * Default ordered list of IPFS gateways to try when fetching metadata.
 * The first gateway is tried first; on failure the next is tried, and so on.
 * Pinata is listed first because it is the upload target and is most likely
 * to have the content immediately available.
 */
export const DEFAULT_IPFS_GATEWAYS: readonly string[] = [
    'https://gateway.pinata.cloud/ipfs',
    'https://ipfs.io/ipfs',
    'https://cloudflare-ipfs.com/ipfs',
    'https://dweb.link/ipfs',
];

/**
 * Normalize a gateway base URL by trimming surrounding whitespace and any
 * trailing slashes, while preserving any path prefix (e.g. `/ipfs`).
 * Returns an empty string for blank input.
 */
function normalizeGatewayBaseUrl(raw: string): string {
    return raw.trim().replace(/\/+$/, '');
}

/**
 * Parse the optional `VITE_IPFS_GATEWAYS` env override.
 * The value is expected to be a comma-separated list of gateway base URLs,
 * e.g. `https://gateway.pinata.cloud/ipfs,https://ipfs.io/ipfs`.
 * Empty entries and surrounding whitespace are ignored. If the override is
 * missing or contains no valid entries, the default list is used.
 */
function parseGatewayOverride(raw: string | undefined): readonly string[] {
    if (!raw) {
        return DEFAULT_IPFS_GATEWAYS;
    }
    const parsed = raw
        .split(',')
        .map((entry) => normalizeGatewayBaseUrl(entry))
        .filter((entry) => entry.length > 0);
    return parsed.length > 0 ? parsed : DEFAULT_IPFS_GATEWAYS;
}

/**
 * Ordered list of IPFS gateways to try when fetching metadata.
 * Can be overridden at build time via `VITE_IPFS_GATEWAYS` (comma-separated).
 * Entries are normalized by trimming whitespace and trailing slashes while
 * preserving any path prefix (e.g. `https://gateway.pinata.cloud/ipfs`), so
 * they can be combined directly with a content identifier path.
 */
export const IPFS_GATEWAYS: readonly string[] = parseGatewayOverride(
    import.meta.env.VITE_IPFS_GATEWAYS,
);

/** Per-gateway fetch timeout in milliseconds. */
export const IPFS_GATEWAY_TIMEOUT_MS = 5_000;

/**
 * Maximum number of bytes buffered for an IPFS logo download. Downloads that
 * exceed this limit are aborted before the full image content is buffered.
 */
export const IPFS_LOGO_MAX_BYTES = 2 * 1024 * 1024;