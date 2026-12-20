import type { TokenInfo } from "../types";

const STORAGE_KEY = "transaction_history";
const PENDING_TX_KEY = "pending_transactions";
const CURRENT_VERSION = "v1";

export type PendingTxType = "deploy" | "burn" | "campaign" | "governance";

/**
 * Minimal record persisted for an in-flight transaction so monitoring can
 * be resumed after a page refresh.
 */
export interface PersistedPendingTx {
  txHash: string;
  type: PendingTxType;
  walletAddress: string;
  /** ISO timestamp of when the tx was submitted */
  submittedAt: string;
  /** Optional: token/campaign/proposal address associated with the tx */
  entityAddress?: string;
  /** Optional: network identifier the transaction was submitted on */
  network?: string;
}

/**
 * Build a composite deduplication key from network and hash.
 * Returns null when either part is missing/empty so entries lacking a
 * usable key are never collapsed together.
 */
export function getTransactionCompositeKey(
  network: string | undefined | null,
  hash: string | undefined | null,
): string | null {
  const normalizedNetwork = typeof network === "string" ? network.trim() : "";
  const normalizedHash = typeof hash === "string" ? hash.trim() : "";
  if (!normalizedNetwork || !normalizedHash) {
    return null;
  }
  return `${normalizedNetwork}:${normalizedHash}`;
}
=======

/**
 * Extended TokenInfo with reconciliation metadata
 */
export interface StoredTokenInfo extends TokenInfo {
  syncedWithBackend?: boolean;
  lastSyncedAt?: number;
}

/**
 * Storage structure:
 * {
 *   "v1": {
 *     "GXXX...": [StoredTokenInfo, StoredTokenInfo, ...],
 *     "GYYY...": [StoredTokenInfo, ...]
 *   }
 * }
 */
interface StorageData {
  [version: string]: {
    [walletAddress: string]: StoredTokenInfo[];
  };
}

/**
 * Error thrown when storage quota is exceeded
 */
export class StorageQuotaExceededError extends Error {
  constructor(message = "LocalStorage quota exceeded") {
    super(message);
    this.name = "StorageQuotaExceededError";
  }
}

/**
 * TransactionHistoryStorage - Manages local storage for deployed token history
 *
 * Features:
 * - Versioned storage structure for future migrations
 * - Handles storage quota exceeded errors
 * - Automatic data migration support
 * - Persists across browser sessions
 */
export class TransactionHistoryStorage {
  private static instance: TransactionHistoryStorage | null = null;

  /**
   * Create a new instance (for testing)
   */
  static createInstance(): TransactionHistoryStorage {
    return new TransactionHistoryStorage();
  }

  private constructor() {
    // Private constructor for singleton pattern
  }

  /**
   * Get the singleton instance
   */
  static getInstance(): TransactionHistoryStorage {
    if (!TransactionHistoryStorage.instance) {
      TransactionHistoryStorage.instance = new TransactionHistoryStorage();
    }
    return TransactionHistoryStorage.instance;
  }

  /**
   * Load all data from localStorage and run migrations if needed
   */
  private loadData(): StorageData {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        return this.getDefaultData();
      }

      const data = JSON.parse(raw) as StorageData;

      // Run migrations if needed
      return this.migrateData(data);
    } catch (error) {
      console.error("Failed to load transaction history data:", error);
      // If data is corrupted, return default
      return this.getDefaultData();
    }
  }

  /**
   * Save data to localStorage with quota handling
   */
  private saveData(data: StorageData): void {
    try {
      const serialized = JSON.stringify(data);
      localStorage.setItem(STORAGE_KEY, serialized);
    } catch (error) {
      if (this.isQuotaExceededError(error)) {
        throw new StorageQuotaExceededError(
          "Unable to save token history: storage quota exceeded. Please clear some browser data.",
        );
      }
      throw error;
    }
  }

  /**
   * Check if error is a quota exceeded error
   */
  private isQuotaExceededError(error: unknown): boolean {
    if (error instanceof DOMException) {
      return (
        error.name === "QuotaExceededError" ||
        error.code === 22 ||
        // Some browsers use NS_ERROR_DOM_QUOTA_REACHED
        error.message.includes("quota")
      );
    }
    return false;
  }

  /**
   * Get default data structure
   */
  private getDefaultData(): StorageData {
    return {
      [CURRENT_VERSION]: {},
    };
  }

  /**
   * Migrate data from older versions to current version
   * This can be extended for future schema changes
   */
  private migrateData(data: StorageData): StorageData {
    // If no version exists, we need to migrate from legacy format
    // Legacy format was: tokens_{walletAddress} -> [TokenInfo, ...]
    if (!data[CURRENT_VERSION]) {
      // Check if there's legacy data to migrate
      const migratedData: StorageData = { [CURRENT_VERSION]: {} };

      // Try to find any existing data and migrate it
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith("tokens_")) {
          const walletAddress = key.replace("tokens_", "");
          try {
            const legacyData = localStorage.getItem(key);
            if (legacyData) {
              migratedData[CURRENT_VERSION][walletAddress] =
                JSON.parse(legacyData);
            }
          } catch {
            // Skip invalid legacy data
          }
        }
      }

      // Save migrated data
      this.saveData(migratedData);
      return migratedData;
    }

    return data;
  }

  /**
   * Get all tokens for a specific wallet address
   */
  getTokens(walletAddress: string): TokenInfo[] {
    const data = this.loadData();
    const versionedData = data[CURRENT_VERSION];

    if (!versionedData) {
      return [];
    }

    return (versionedData[walletAddress] || []).map(token => {
      // Strip reconciliation metadata when returning
      const { syncedWithBackend, lastSyncedAt, ...tokenInfo } = token as StoredTokenInfo;
      return tokenInfo;
    });
  }

  /**
   * Add a new token to the history with optional sync metadata
   */
  addToken(walletAddress: string, token: TokenInfo, syncedWithBackend = false): void {
    const data = this.loadData();

    if (!data[CURRENT_VERSION]) {
      data[CURRENT_VERSION] = {};
    }

    const walletTokens = data[CURRENT_VERSION][walletAddress] || [];

    const storedToken: StoredTokenInfo = {
      ...token,
      syncedWithBackend,
      lastSyncedAt: syncedWithBackend ? Date.now() : undefined,
    };

    // Check if token already exists (by address)
    const existingIndex = walletTokens.findIndex(
      (t) => t.address === token.address,
    );
    if (existingIndex !== -1) {
      // Update existing token, preserving sync status if already synced
      const existing = walletTokens[existingIndex];
      walletTokens[existingIndex] = {
        ...storedToken,
        syncedWithBackend: syncedWithBackend || existing.syncedWithBackend,
        lastSyncedAt: syncedWithBackend ? Date.now() : existing.lastSyncedAt,
      };
    } else {
      // Add new token at the beginning (most recent first)
      walletTokens.unshift(storedToken);
    }

    data[CURRENT_VERSION][walletAddress] = walletTokens;
    this.saveData(data);
  }

  /**
   * Mark a token as synced with backend
   */
  markTokenSynced(walletAddress: string, tokenAddress: string): void {
    const data = this.loadData();

    if (!data[CURRENT_VERSION] || !data[CURRENT_VERSION][walletAddress]) {
      return;
    }

    const walletTokens = data[CURRENT_VERSION][walletAddress];
    const tokenIndex = walletTokens.findIndex(t => t.address === tokenAddress);

    if (tokenIndex !== -1) {
      walletTokens[tokenIndex] = {
        ...walletTokens[tokenIndex],
        syncedWithBackend: true,
        lastSyncedAt: Date.now(),
      };
      data[CURRENT_VERSION][walletAddress] = walletTokens;
      this.saveData(data);
    }
  }

  /**
   * Get unsynced tokens (optimistic entries not yet confirmed by backend)
   */
  getUnsyncedTokens(walletAddress: string): TokenInfo[] {
    const data = this.loadData();
    const versionedData = data[CURRENT_VERSION];

    if (!versionedData || !versionedData[walletAddress]) {
      return [];
    }

    return versionedData[walletAddress]
      .filter(token => !token.syncedWithBackend)
      .map(token => {
        const { syncedWithBackend, lastSyncedAt, ...tokenInfo } = token;
        return tokenInfo;
      });
  }

  /**
   * Remove a token from history
   */
  removeToken(walletAddress: string, tokenAddress: string): void {
    const data = this.loadData();

    if (!data[CURRENT_VERSION] || !data[CURRENT_VERSION][walletAddress]) {
      return;
    }

    const walletTokens = data[CURRENT_VERSION][walletAddress];
    const filteredTokens = walletTokens.filter(
      (t) => t.address !== tokenAddress,
    );

    data[CURRENT_VERSION][walletAddress] = filteredTokens;
    this.saveData(data);
  }

  /**
   * Clear all tokens for a specific wallet address
   */
  clearWalletHistory(walletAddress: string): void {
    const data = this.loadData();

    if (data[CURRENT_VERSION]) {
      delete data[CURRENT_VERSION][walletAddress];
      this.saveData(data);
    }
  }

  /**
   * Clear all transaction history
   */
  clearAll(): void {
    localStorage.removeItem(STORAGE_KEY);
  }

  /**
   * Get storage size in bytes (approximate)
   */
  getStorageSize(): number {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return 0;
    return new Blob([raw]).size;
  }

  /**
   * Get all wallet addresses that have stored tokens
   */
  getAllWalletAddresses(): string[] {
    const data = this.loadData();
    const versionedData = data[CURRENT_VERSION];

    if (!versionedData) {
      return [];
    }

    return Object.keys(versionedData);
  }

  /**
   * Check if there's data for a wallet
   */
  hasWalletData(walletAddress: string): boolean {
    const tokens = this.getTokens(walletAddress);
    return tokens.length > 0;
  }

  // ── Pending transaction persistence ────────────────────────────────────────

  /**
   * Persist a pending (in-flight) transaction so it can be resumed after refresh.
   * Entries are deduplicated by network + hash; identical hashes on different
   * networks remain distinct. Entries lacking a usable network or hash are
   * never collapsed.
   */
  savePendingTx(tx: PersistedPendingTx): void {
    const all = this.loadPendingTxs();
    const incomingKey = getTransactionCompositeKey(tx.network, tx.txHash);

    if (incomingKey === null) {
      // No usable key — keep the entry as-is without collapsing others.
      all.push(tx);
    } else {
      const existingIndex = all.findIndex(
        (t) => getTransactionCompositeKey(t.network, t.txHash) === incomingKey,
      );
      if (existingIndex !== -1) {
        // Merge: preserve the most complete/recent fields.
        const existing = all[existingIndex];
        all[existingIndex] = {
          ...existing,
          ...tx,
          entityAddress: tx.entityAddress ?? existing.entityAddress,
          network: tx.network ?? existing.network,
          submittedAt: tx.submittedAt || existing.submittedAt,
        };
      } else {
        all.push(tx);
      }
    }

    try {
      localStorage.setItem(PENDING_TX_KEY, JSON.stringify(all));
    } catch {
      // Non-critical — silently ignore quota errors for pending tx store
    }
  }

  /**
   * Remove a pending transaction (call once it reaches a terminal state).
   * When `network` is provided, only the matching network+hash entry is removed;
   * otherwise all entries with the given hash are removed.
   */
  removePendingTx(txHash: string, network?: string): void {
    const all = this.loadPendingTxs();
    const targetKey =
      network !== undefined
        ? getTransactionCompositeKey(network, txHash)
        : null;
    const filtered = all.filter((t) => {
      if (targetKey !== null) {
        return getTransactionCompositeKey(t.network, t.txHash) !== targetKey;
      }
      return t.txHash !== txHash;
    });
    try {
      localStorage.setItem(PENDING_TX_KEY, JSON.stringify(filtered));
    } catch {
      // Non-critical — silently ignore quota errors for pending tx store
    }
  }
=======

  /**
   * Return all persisted pending transactions.
   */
  getPendingTxs(): PersistedPendingTx[] {
    return this.loadPendingTxs();
  }

  /**
   * Return pending transactions for a specific wallet.
   */
  getPendingTxsForWallet(walletAddress: string): PersistedPendingTx[] {
    return this.loadPendingTxs().filter(
      (t) => t.walletAddress === walletAddress,
    );
  }

  private loadPendingTxs(): PersistedPendingTx[] {
    try {
      const raw = localStorage.getItem(PENDING_TX_KEY);
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return [];
      }
      // Tolerate malformed entries and deduplicate by network + hash.
      const valid = parsed.filter(
        (entry): entry is PersistedPendingTx =>
          entry !== null &&
          typeof entry === "object" &&
          typeof (entry as PersistedPendingTx).txHash === "string",
      );
      return this.deduplicatePendingTxs(valid);
    } catch {
      return [];
    }
  }

  /**
   * Collapse duplicate pending transactions by network + hash, keeping the
   * most complete/recent record. Entries without a usable key are preserved.
   */
  private deduplicatePendingTxs(
    entries: PersistedPendingTx[],
  ): PersistedPendingTx[] {
    const result: PersistedPendingTx[] = [];
    const indexByKey = new Map<string, number>();

    for (const entry of entries) {
      const key = getTransactionCompositeKey(entry.network, entry.txHash);
      if (key === null) {
        result.push(entry);
        continue;
      }
      const existingIndex = indexByKey.get(key);
      if (existingIndex === undefined) {
        indexByKey.set(key, result.length);
        result.push(entry);
      } else {
        const existing = result[existingIndex];
        result[existingIndex] = {
          ...existing,
          ...entry,
          entityAddress: entry.entityAddress ?? existing.entityAddress,
          network: entry.network ?? existing.network,
          submittedAt: entry.submittedAt || existing.submittedAt,
        };
      }
    }

    return result;
  }
=======
}

// Export singleton instance
export const transactionHistoryStorage =
  TransactionHistoryStorage.getInstance();
