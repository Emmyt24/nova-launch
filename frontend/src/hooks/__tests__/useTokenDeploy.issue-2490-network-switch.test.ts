import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useTokenDeploy } from '../useTokenDeploy';
import { StellarService } from '../../services/stellar.service';
import { getConfirmationStep } from '../../services/deploymentStatusApi';

const WALLET = 'GABCDEF1234567890ABCDEF1234567890ABCDEF12';
const params = { name: 'Switch Test', symbol: 'SWT', decimals: 7, initialSupply: '1000000', adminWallet: WALLET };

vi.mock('../../services/IPFSService', () => ({ IPFSService: vi.fn().mockImplementation(function (this: any) { this.uploadMetadata = vi.fn(); }), isValidIpfsUri: (uri: string) => /^ipfs:\/\/[a-zA-Z0-9]{10,}/.test(uri) }));
vi.mock('../../services/stellar.service', () => ({ StellarService: vi.fn().mockImplementation(function (this: any) { this.isPaused = vi.fn().mockResolvedValue(false); this.deployToken = vi.fn(); }) }));
vi.mock('../../services/analytics', () => ({ analytics: { track: vi.fn() }, AnalyticsEvent: { TOKEN_DEPLOYED: 'token_deployed', TOKEN_DEPLOY_FAILED: 'token_deploy_failed' } }));
vi.mock('../useAnalytics', () => ({ useAnalytics: () => ({ trackTokenDeployed: vi.fn(), trackTokenDeployFailed: vi.fn() }) }));
vi.mock('../useTransactionMonitor', () => ({ useTransactionMonitor: () => ({ startMonitoring: vi.fn(), stopMonitoring: vi.fn(), status: null, progress: undefined }) }));
vi.mock('../../services/TransactionHistoryStorage', () => ({ TransactionHistoryStorage: { getInstance: () => ({ addToken: vi.fn() }) }, transactionHistoryStorage: { addToken: vi.fn() } }));
vi.mock('../../services/deploymentStatusApi', () => ({ getConfirmationStep: vi.fn().mockResolvedValue({ step: 'pending', totalConfirmations: 3 }), getDeploymentStatus: vi.fn().mockResolvedValue({ status: 'PENDING' }) }));

describe('useTokenDeploy network switch regression (#2490)', () => {
  it('keeps confirmation reconciliation on the network selected when submission began', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    vi.mocked(StellarService.prototype.deployToken).mockResolvedValue({ tokenAddress: 'CTOKEN', transactionHash: 'tx-testnet' });
    const { result, rerender } = renderHook(({ network }) => useTokenDeploy({ connected: true, address: WALLET, network }), { initialProps: { network: 'testnet' as const } });
    let pending!: Promise<unknown>;

    act(() => { pending = result.current.deploy(params); });
    rerender({ network: 'mainnet' });
    await act(async () => { await pending; });

    expect(result.current.status).toBe('success');
    expect(result.current.txHash).toBe('tx-testnet');
    expect(getConfirmationStep).toHaveBeenCalledWith('tx-testnet', 'testnet');
  });

  it('retains a recoverable failure state when submission rejects after a network switch', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    vi.mocked(StellarService.prototype.deployToken).mockRejectedValue(new Error('Network unavailable'));
    const { result, rerender } = renderHook(({ network }) => useTokenDeploy({ connected: true, address: WALLET, network }), { initialProps: { network: 'testnet' as const } });
    let pending!: Promise<unknown>;

    act(() => { pending = result.current.deploy(params); });
    rerender({ network: 'mainnet' });
    await act(async () => { await expect(pending).rejects.toThrow('Network unavailable'); });

    expect(result.current.status).toBe('error');
    expect(result.current.error?.message).toBe('Network unavailable');
    expect(result.current.txHash).toBeNull();
  });
});
