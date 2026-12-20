import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const kitMock = vi.hoisted(() => ({
  init: vi.fn(),
  openModal: vi.fn(),
  closeModal: vi.fn(),
  getAddress: vi.fn(),
  getNetwork: vi.fn(),
  signTransaction: vi.fn(),
  signAuthEntry: vi.fn(),
  disconnect: vi.fn(),
  setWallet: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
}));

vi.mock('@creit.tech/stellar-wallets-kit', () => ({
  StellarWalletsKit: vi.fn(() => kitMock),
  WalletNetwork: {
    PUBLIC: 'PUBLIC',
    TESTNET: 'TESTNET',
    FUTURENET: 'FUTURENET',
    STANDALONE: 'STANDALONE',
  },
  FREIGHTER_ID: 'freighter',
  defaultModules: vi.fn(() => []),
}));

import { useWallet } from './useWallet';

const STORAGE_KEY = 'wallet';

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

describe('useWallet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    kitMock.getAddress.mockResolvedValue({ address: 'GABC123' });
    kitMock.getNetwork.mockResolvedValue({ network: 'TESTNET' });
    kitMock.signTransaction.mockResolvedValue({ signedTxXdr: 'signed-xdr' });
    kitMock.signAuthEntry.mockResolvedValue({ signedAuthEntry: 'signed-entry' });
    kitMock.disconnect.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it('retries a transient account read failure and succeeds without prompting to connect again', async () => {
    localStorage.setItem(STORAGE_KEY, 'freighter');

    kitMock.getAddress
      .mockRejectedValueOnce(new Error('transient read failure'))
      .mockResolvedValueOnce({ address: 'GABC123' });

    const { result } = renderHook(() => useWallet());

    await waitFor(() => {
      expect(result.current.address).toBe('GABC123');
    });

    expect(kitMock.getAddress).toHaveBeenCalledTimes(2);
    expect(kitMock.openModal).not.toHaveBeenCalled();
    expect(result.current.error).toBeNull();
  });

  it('surfaces an error when account read retries are exhausted', async () => {
    localStorage.setItem(STORAGE_KEY, 'freighter');

    kitMock.getAddress.mockRejectedValue(new Error('persistent read failure'));

    const { result } = renderHook(() => useWallet());

    await waitFor(() => {
      expect(result.current.error).toBeTruthy();
    });

    expect(kitMock.getAddress.mock.calls.length).toBeGreaterThan(1);
    expect(kitMock.openModal).not.toHaveBeenCalled();
    expect(result.current.address).toBeNull();
  });

  it('reports unsupported wallet capabilities before preparing a transaction', async () => {
    localStorage.setItem(STORAGE_KEY, 'freighter');

    kitMock.getAddress.mockResolvedValue({ address: 'GABC123' });
    kitMock.getNetwork.mockResolvedValue({ network: 'TESTNET' });
    kitMock.signTransaction.mockRejectedValue(
      new Error('Wallet does not support signing transactions'),
    );

    const { result } = renderHook(() => useWallet());

    await waitFor(() => {
      expect(result.current.address).toBe('GABC123');
    });

    await expect(
      act(async () => {
        await result.current.signTransaction('unsigned-xdr', {
          networkPassphrase: 'Test SDF Network ; September 2015',
        });
      }),
    ).rejects.toThrow(/does not support/i);

    expect(kitMock.signTransaction).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeTruthy();
  });

  it('does not restore an old address when a disconnect occurs during an in-flight read', async () => {
    localStorage.setItem(STORAGE_KEY, 'freighter');

    let resolveRead: ((value: { address: string }) => void) | undefined;
    const pendingRead = new Promise<{ address: string }>((resolve) => {
      resolveRead = resolve;
    });

    kitMock.getAddress.mockReturnValueOnce(pendingRead);

    const { result } = renderHook(() => useWallet());

    await act(async () => {
      await result.current.disconnect();
    });

    await flush();

    await act(async () => {
      resolveRead?.({ address: 'GOLD123' });
      await Promise.resolve();
    });

    await flush();

    expect(result.current.address).toBeNull();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });
});

const mockWalletService = {
  connect: vi.fn(),
  disconnect: vi.fn(),
  getPublicKey: vi.fn(),
  getNetwork: vi.fn(),
  signTransaction: vi.fn(),
};

vi.mock('../services/wallet', () => ({
  WalletService: vi.fn(() => mockWalletService),
}));

// ---------------------------------------------------------------------------
// localStorage mock
// ---------------------------------------------------------------------------

const storage = new Map<string, string>();

const mockLocalStorage = {
  getItem: vi.fn((key: string) => (storage.has(key) ? storage.get(key)! : null)),
  setItem: vi.fn((key: string, value: string) => {
    storage.set(key, String(value));
  }),
  removeItem: vi.fn((key: string) => {
    storage.delete(key);
  }),
  clear: vi.fn(() => {
    storage.clear();
  }),
  key: vi.fn((index: number) => Array.from(storage.keys())[index] ?? null),
  get length() {
    return storage.size;
  },
};

Object.defineProperty(window, 'localStorage', {
  value: mockLocalStorage,
  writable: true,
});

// ---------------------------------------------------------------------------
// Import under test (after mocks are registered)
// ---------------------------------------------------------------------------

import { useWallet } from './useWallet';

const ADDRESS_A = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const ADDRESS_B = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBWHF';

const REMEMBERED_WALLET_KEY = 'stellar_remembered_wallet';

describe('useWallet', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    storage.clear();

    mockKit.init.mockResolvedValue(undefined);
    mockKit.openModal.mockResolvedValue({ address: ADDRESS_A });
    mockKit.closeModal.mockResolvedValue(undefined);
    mockKit.setWallet.mockResolvedValue(undefined);
    mockKit.getAddress.mockResolvedValue({ address: ADDRESS_A });
    mockKit.getNetwork.mockResolvedValue({ network: 'TESTNET' });
    mockKit.signTransaction.mockResolvedValue({ signedTxXdr: 'signed-xdr' });
    mockKit.on.mockImplementation(() => undefined);
    mockKit.off.mockImplementation(() => undefined);

    mockWalletService.connect.mockResolvedValue({ publicKey: ADDRESS_A });
    mockWalletService.disconnect.mockResolvedValue(undefined);
    mockWalletService.getPublicKey.mockResolvedValue(ADDRESS_A);
    mockWalletService.getNetwork.mockResolvedValue('TESTNET');
    mockWalletService.signTransaction.mockResolvedValue('signed-xdr');

    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // #2500 — Prevent stale wallet accounts from surviving provider changes
  // -------------------------------------------------------------------------

  describe('#2500 provider switch clears stale account state', () => {
    it('clears the previous account when switching providers', async () => {
      const { result } = renderHook(() => useWallet());

      // Connect with provider A
      mockKit.openModal.mockResolvedValueOnce({ address: ADDRESS_A });
      mockWalletService.connect.mockResolvedValueOnce({ publicKey: ADDRESS_A });

      await act(async () => {
        await result.current.connect('freighter');
      });

      await waitFor(() => {
        expect(result.current.address).toBe(ADDRESS_A);
      });

      // Switch to provider B — the new provider returns a different account
      mockKit.openModal.mockResolvedValueOnce({ address: ADDRESS_B });
      mockWalletService.connect.mockResolvedValueOnce({ publicKey: ADDRESS_B });

      await act(async () => {
        await result.current.connect('albedo');
      });

      await waitFor(() => {
        expect(result.current.address).toBe(ADDRESS_B);
      });

      // The stale account from provider A must not survive
      expect(result.current.address).not.toBe(ADDRESS_A);
    });

    it('clears the previous account when the new provider fails to connect', async () => {
      const { result } = renderHook(() => useWallet());

      mockKit.openModal.mockResolvedValueOnce({ address: ADDRESS_A });
      mockWalletService.connect.mockResolvedValueOnce({ publicKey: ADDRESS_A });

      await act(async () => {
        await result.current.connect('freighter');
      });

      await waitFor(() => {
        expect(result.current.address).toBe(ADDRESS_A);
      });

      // Provider switch fails
      mockKit.openModal.mockRejectedValueOnce(new Error('User rejected'));
      mockWalletService.connect.mockRejectedValueOnce(new Error('User rejected'));

      await act(async () => {
        await result.current.connect('albedo');
      });

      // Stale account must be cleared even on failure
      await waitFor(() => {
        expect(result.current.address).toBeNull();
      });
    });

    it('does not log the account address or any secret when switching providers', async () => {
      const { result } = renderHook(() => useWallet());

      mockKit.openModal.mockResolvedValueOnce({ address: ADDRESS_A });
      mockWalletService.connect.mockResolvedValueOnce({ publicKey: ADDRESS_A });

      await act(async () => {
        await result.current.connect('freighter');
      });

      mockKit.openModal.mockResolvedValueOnce({ address: ADDRESS_B });
      mockWalletService.connect.mockResolvedValueOnce({ publicKey: ADDRESS_B });

      await act(async () => {
        await result.current.connect('albedo');
      });

      const logged = consoleSpy.mock.calls.flat().map(String).join(' ');
      expect(logged).not.toContain(ADDRESS_A);
      expect(logged).not.toContain(ADDRESS_B);
    });
  });

  // -------------------------------------------------------------------------
  // #2501 — Handle wallet permission rejection without leaving loading state
  // -------------------------------------------------------------------------

  describe('#2501 permission rejection clears loading state', () => {
    it('clears isConnecting and surfaces an accessible error on rejection', async () => {
      const { result } = renderHook(() => useWallet());

      mockKit.openModal.mockRejectedValueOnce(new Error('User rejected the request'));
      mockWalletService.connect.mockRejectedValueOnce(new Error('User rejected the request'));

      await act(async () => {
        await result.current.connect('freighter');
      });

      await waitFor(() => {
        expect(result.current.isConnecting).toBe(false);
      });

      expect(result.current.error).toBeTruthy();
      expect(result.current.error).toMatch(/reject|denied|permission/i);
      expect(result.current.address).toBeNull();
    });

    it('recovers and connects successfully after a permission rejection', async () => {
      const { result } = renderHook(() => useWallet());

      // First attempt is rejected
      mockKit.openModal.mockRejectedValueOnce(new Error('User rejected the request'));
      mockWalletService.connect.mockRejectedValueOnce(new Error('User rejected the request'));

      await act(async () => {
        await result.current.connect('freighter');
      });

      await waitFor(() => {
        expect(result.current.isConnecting).toBe(false);
      });
      expect(result.current.error).toBeTruthy();

      // Retry succeeds
      mockKit.openModal.mockResolvedValueOnce({ address: ADDRESS_A });
      mockWalletService.connect.mockResolvedValueOnce({ publicKey: ADDRESS_A });

      await act(async () => {
        await result.current.connect('freighter');
      });

      await waitFor(() => {
        expect(result.current.address).toBe(ADDRESS_A);
      });
      expect(result.current.isConnecting).toBe(false);
      expect(result.current.error).toBeNull();
    });

    it('does not log sensitive payloads when permission is rejected', async () => {
      const { result } = renderHook(() => useWallet());

      mockKit.openModal.mockRejectedValueOnce(new Error('User rejected the request'));
      mockWalletService.connect.mockRejectedValueOnce(new Error('User rejected the request'));

      await act(async () => {
        await result.current.connect('freighter');
      });

      const logged = consoleSpy.mock.calls.flat().map(String).join(' ');
      expect(logged).not.toContain(ADDRESS_A);
      expect(logged).not.toMatch(/secret|private|seed/i);
    });
  });

  // -------------------------------------------------------------------------
  // #2502 — Clean up wallet event listeners across reconnect cycles
  // -------------------------------------------------------------------------

  describe('#2502 listener cleanup across reconnect cycles', () => {
    it('removes listeners before re-registering on reconnect', async () => {
      const { result } = renderHook(() => useWallet());

      mockKit.openModal.mockResolvedValue({ address: ADDRESS_A });
      mockWalletService.connect.mockResolvedValue({ publicKey: ADDRESS_A });

      await act(async () => {
        await result.current.connect('freighter');
      });

      const onCallsAfterFirst = mockKit.on.mock.calls.length;
      expect(onCallsAfterFirst).toBeGreaterThan(0);

      // Reconnect cycle
      await act(async () => {
        await result.current.disconnect();
      });

      await act(async () => {
        await result.current.connect('freighter');
      });

      // Every listener registered on the second cycle must have a matching off
      expect(mockKit.off.mock.calls.length).toBeGreaterThanOrEqual(onCallsAfterFirst);
    });

    it('cleans up listeners on unmount', async () => {
      const { result, unmount } = renderHook(() => useWallet());

      mockKit.openModal.mockResolvedValue({ address: ADDRESS_A });
      mockWalletService.connect.mockResolvedValue({ publicKey: ADDRESS_A });

      await act(async () => {
        await result.current.connect('freighter');
      });

      const onCalls = mockKit.on.mock.calls.length;
      expect(onCalls).toBeGreaterThan(0);

      unmount();

      expect(mockKit.off.mock.calls.length).toBeGreaterThanOrEqual(onCalls);
    });

    it('does not accumulate duplicate listeners across multiple reconnect cycles', async () => {
      const { result } = renderHook(() => useWallet());

      mockKit.openModal.mockResolvedValue({ address: ADDRESS_A });
      mockWalletService.connect.mockResolvedValue({ publicKey: ADDRESS_A });

      for (let i = 0; i < 3; i += 1) {
        await act(async () => {
          await result.current.connect('freighter');
        });
        await act(async () => {
          await result.current.disconnect();
        });
      }

      // Each cycle registers listeners and cleans them up; net active listeners
      // should not grow unboundedly.
      const onCount = mockKit.on.mock.calls.length;
      const offCount = mockKit.off.mock.calls.length;
      expect(offCount).toBeGreaterThanOrEqual(onCount);
    });
  });

  // -------------------------------------------------------------------------
  // #2504 — Avoid restoring a remembered wallet on the wrong Stellar network
  // -------------------------------------------------------------------------

  describe('#2504 remembered wallet restore respects selected network', () => {
    it('skips restoring a remembered wallet when the persisted network does not match', async () => {
      storage.set(
        REMEMBERED_WALLET_KEY,
        JSON.stringify({ walletId: 'freighter', network: 'PUBLIC' }),
      );

      const { result } = renderHook(() => useWallet({ network: 'TESTNET' }));

      await waitFor(() => {
        expect(result.current.isConnecting).toBe(false);
      });

      // Should not have attempted to restore on the mismatched network
      expect(mockWalletService.connect).not.toHaveBeenCalled();
      expect(result.current.address).toBeNull();
    });

    it('restores a remembered wallet when the persisted network matches', async () => {
      storage.set(
        REMEMBERED_WALLET_KEY,
        JSON.stringify({ walletId: 'freighter', network: 'TESTNET' }),
      );

      mockKit.getAddress.mockResolvedValueOnce({ address: ADDRESS_A });
      mockWalletService.connect.mockResolvedValueOnce({ publicKey: ADDRESS_A });

      const { result } = renderHook(() => useWallet({ network: 'TESTNET' }));

      await waitFor(() => {
        expect(result.current.address).toBe(ADDRESS_A);
      });

      expect(mockWalletService.connect).toHaveBeenCalled();
      expect(result.current.isConnecting).toBe(false);
    });

    it('does not log the remembered wallet address during restore checks', async () => {
      storage.set(
        REMEMBERED_WALLET_KEY,
        JSON.stringify({ walletId: 'freighter', network: 'TESTNET' }),
      );

      mockKit.getAddress.mockResolvedValueOnce({ address: ADDRESS_A });
      mockWalletService.connect.mockResolvedValueOnce({ publicKey: ADDRESS_A });

      renderHook(() => useWallet({ network: 'TESTNET' }));

      await waitFor(() => {
        expect(mockWalletService.connect).toHaveBeenCalled();
      });

      const logged = consoleSpy.mock.calls.flat().map(String).join(' ');
      expect(logged).not.toContain(ADDRESS_A);
    });
  });
});