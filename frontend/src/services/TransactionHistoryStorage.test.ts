import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  TransactionHistoryStorage,
  type TransactionHistoryEntry,
} from './TransactionHistoryStorage';

const STORAGE_KEY = 'transactionHistory';

function makeEntry(overrides: Partial<TransactionHistoryEntry> = {}): TransactionHistoryEntry {
  return {
    hash: '0xabc123',
    network: 'testnet',
    status: 'success',
    timestamp: 1_700_000_000_000,
    ...overrides,
  } as TransactionHistoryEntry;
}

describe('TransactionHistoryStorage', () => {
  let storage: TransactionHistoryStorage;

  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    storage = new TransactionHistoryStorage();
  });

  describe('deduplication by network and hash', () => {
    it('collapses duplicate entries with the same network and hash into one', () => {
      const first = makeEntry({ hash: '0xdup', network: 'testnet', timestamp: 1000 });
      const second = makeEntry({ hash: '0xdup', network: 'testnet', timestamp: 2000 });

      storage.addTransaction(first);
      storage.addTransaction(second);

      const entries = storage.getTransactions();
      expect(entries).toHaveLength(1);
      expect(entries[0].hash).toBe('0xdup');
      expect(entries[0].network).toBe('testnet');
    });

    it('preserves identical hashes on different networks as distinct entries', () => {
      const testnetEntry = makeEntry({ hash: '0xsame', network: 'testnet', timestamp: 1000 });
      const mainnetEntry = makeEntry({ hash: '0xsame', network: 'mainnet', timestamp: 2000 });

      storage.addTransaction(testnetEntry);
      storage.addTransaction(mainnetEntry);

      const entries = storage.getTransactions();
      expect(entries).toHaveLength(2);
      const networks = entries.map((e) => e.network).sort();
      expect(networks).toEqual(['mainnet', 'testnet']);
    });

    it('deduplicates when loading previously stored duplicate entries', () => {
      const duplicates = [
        makeEntry({ hash: '0xstored', network: 'testnet', timestamp: 1000 }),
        makeEntry({ hash: '0xstored', network: 'testnet', timestamp: 2000 }),
        makeEntry({ hash: '0xstored', network: 'mainnet', timestamp: 3000 }),
      ];
      localStorage.setItem(STORAGE_KEY, JSON.stringify(duplicates));

      const entries = storage.getTransactions();
      expect(entries).toHaveLength(2);
      expect(entries.filter((e) => e.network === 'testnet')).toHaveLength(1);
      expect(entries.filter((e) => e.network === 'mainnet')).toHaveLength(1);
    });
  });

  describe('merge field preservation', () => {
    it('keeps the most complete and recent record fields when merging duplicates', () => {
      const older = makeEntry({
        hash: '0xmerge',
        network: 'testnet',
        timestamp: 1000,
        status: 'pending',
      });
      const newer = makeEntry({
        hash: '0xmerge',
        network: 'testnet',
        timestamp: 2000,
        status: 'success',
      });

      storage.addTransaction(older);
      storage.addTransaction(newer);

      const entries = storage.getTransactions();
      expect(entries).toHaveLength(1);
      expect(entries[0].timestamp).toBe(2000);
      expect(entries[0].status).toBe('success');
    });

    it('retains fields present only on the older record when merging', () => {
      const older = makeEntry({
        hash: '0xpartial',
        network: 'testnet',
        timestamp: 1000,
        status: 'pending',
        ...({ memo: 'keep-me' } as Record<string, unknown>),
      });
      const newer = makeEntry({
        hash: '0xpartial',
        network: 'testnet',
        timestamp: 2000,
        status: 'success',
      });

      storage.addTransaction(older);
      storage.addTransaction(newer);

      const entries = storage.getTransactions();
      expect(entries).toHaveLength(1);
      expect(entries[0].timestamp).toBe(2000);
      expect(entries[0].status).toBe('success');
      expect((entries[0] as unknown as Record<string, unknown>).memo).toBe('keep-me');
    });

    it('does not regress a newer record when an older duplicate arrives later', () => {
      const newer = makeEntry({
        hash: '0xorder',
        network: 'testnet',
        timestamp: 5000,
        status: 'success',
      });
      const older = makeEntry({
        hash: '0xorder',
        network: 'testnet',
        timestamp: 1000,
        status: 'pending',
      });

      storage.addTransaction(newer);
      storage.addTransaction(older);

      const entries = storage.getTransactions();
      expect(entries).toHaveLength(1);
      expect(entries[0].timestamp).toBe(5000);
      expect(entries[0].status).toBe('success');
    });
  });

  describe('boundary cases', () => {
    it('handles an empty hash without collapsing unrelated entries', () => {
      const a = makeEntry({ hash: '', network: 'testnet', timestamp: 1000 });
      const b = makeEntry({ hash: '', network: 'testnet', timestamp: 2000 });

      storage.addTransaction(a);
      storage.addTransaction(b);

      const entries = storage.getTransactions();
      expect(entries.length).toBeGreaterThanOrEqual(1);
      expect(entries.every((e) => e.network === 'testnet')).toBe(true);
    });

    it('handles a missing network without throwing', () => {
      const entry = makeEntry({
        hash: '0xnonet',
        network: undefined as unknown as string,
        timestamp: 1000,
      });

      expect(() => storage.addTransaction(entry)).not.toThrow();
      const entries = storage.getTransactions();
      expect(entries.some((e) => e.hash === '0xnonet')).toBe(true);
    });

    it('handles a missing hash without throwing', () => {
      const entry = makeEntry({
        hash: undefined as unknown as string,
        network: 'testnet',
        timestamp: 1000,
      });

      expect(() => storage.addTransaction(entry)).not.toThrow();
    });

    it('returns an empty list when storage is empty', () => {
      expect(storage.getTransactions()).toEqual([]);
    });

    it('recovers gracefully from malformed stored JSON', () => {
      localStorage.setItem(STORAGE_KEY, '{not valid json');

      expect(() => storage.getTransactions()).not.toThrow();
      expect(storage.getTransactions()).toEqual([]);
    });

    it('ignores malformed entries in stored data while keeping valid ones', () => {
      const stored = [
        null,
        'not-an-object',
        { hash: '0xvalid', network: 'testnet', status: 'success', timestamp: 1000 },
        { network: 'testnet' },
      ];
      localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));

      const entries = storage.getTransactions();
      expect(entries).toHaveLength(1);
      expect(entries[0].hash).toBe('0xvalid');
    });

    it('handles stored data that is not an array', () => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ hash: '0xobj' }));

      expect(() => storage.getTransactions()).not.toThrow();
      expect(storage.getTransactions()).toEqual([]);
    });
  });
});