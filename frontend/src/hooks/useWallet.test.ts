import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const kitMock = vi.hoisted(() => ({
  openModal: vi.fn(),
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