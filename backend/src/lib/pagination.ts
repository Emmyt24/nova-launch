/**
 * Shared helpers for parsing numeric pagination query parameters.
 *
 * All helpers parse with an explicit radix of 10 and guard against `NaN`
 * so that malformed input (e.g. `?limit=abc`) falls back to a safe default
 * instead of propagating `NaN` into downstream queries.
 */

/**
 * Parse a `limit`-style query parameter.
 *
 * - Parses with radix 10.
 * - Returns `defaultValue` when the input is `undefined`, empty, or `NaN`.
 * - Rejects negatives by falling back to `defaultValue`.
 * - Caps the result at `max` via `Math.min`.
 *
 * @param value Raw query parameter value.
 * @param defaultValue Fallback used for missing/invalid/negative input.
 * @param max Upper bound applied to the parsed value.
 */
export function parseLimit(
  value: unknown,
  defaultValue: number,
  max: number,
): number {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }

  const parsed = parseInt(String(value), 10);

  if (Number.isNaN(parsed) || parsed < 0) {
    return defaultValue;
  }

  return Math.min(parsed, max);
}

/**
 * Keyset position for the `created` sort: the `createdAt` and `id` of the last
 * row on a page. `id` is the tie-breaker so rows sharing a timestamp are never
 * skipped or repeated.
 */
export interface CreatedAtCursorPosition {
  createdAt: string;
  id: string;
}

/**
 * Keyset cursor helpers. Cursors are opaque to clients: base64-encoded JSON of
 * `{ createdAt, id }`.
 *
 * Because the cursor pins a concrete `(createdAt, id)` position rather than an
 * offset, rows inserted while a client is paging do not shift the pages that
 * follow, so existing rows are neither skipped nor duplicated.
 */
export class CursorPagination {
  static encodeCursor(position: CreatedAtCursorPosition): string {
    return Buffer.from(JSON.stringify(position), "utf-8").toString("base64");
  }

  /**
   * Decode a keyset cursor. Throws on anything that is not base64-encoded JSON
   * of `{ createdAt: <parseable date string>, id: <non-empty string> }`, so
   * callers can report a 400 instead of querying with an invalid position.
   */
  static decodeCreatedAtCursor(cursor: string): CreatedAtCursorPosition {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64").toString("utf-8"));

    if (parsed === null || typeof parsed !== "object") {
      throw new Error("Cursor must be an object");
    }

    const { createdAt, id } = parsed as Record<string, unknown>;

    if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt))) {
      throw new Error("Cursor createdAt must be a valid date string");
    }

    if (typeof id !== "string" || id.length === 0) {
      throw new Error("Cursor id must be a non-empty string");
    }

    return { createdAt, id };
  }
}

/**
 * Parse a non-negative integer query parameter (e.g. `offset`).
 *
 * - Parses with radix 10.
 * - Returns `defaultValue` when the input is `undefined`, empty, or `NaN`.
 * - Clamps negatives to `0`.
 *
 * @param value Raw query parameter value.
 * @param defaultValue Fallback used for missing/invalid input.
 */
export function parseNonNegativeInt(
  value: unknown,
  defaultValue: number,
): number {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }

  const parsed = parseInt(String(value), 10);

  if (Number.isNaN(parsed)) {
    return defaultValue;
  }

  return Math.max(parsed, 0);
}