import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTokenDeploy } from '../useTokenDeploy';
import { StellarService } from '../../services/stellar.service';
import { getConfirmationStep } from '../../services/deploymentStatusApi';

const WALLET = 'GABCDEF1234567890ABCDEF1234567890ABCDEF12';
const params = { name: 'Test Token', symbol: 'TST', decimals: 7, initialSupply: '1000000', adminWallet: WALLET };

vi.mock('../../services/IPFSService', () => ({ IPFSService: vi.fn().mockImplementation(function (this: any) { this.uploadMetadata = vi.fn(); }), isValidIpfsUri: (uri: string) => /^ipfs:\/\/[a-zA-Z0-9]{10,}/.test(uri) }));
vi.mock('../../services/stellar.service', () => ({ StellarService: vi.fn().mockImplementation(function (this: any, network: string) { this.network = network; this.isPaused = vi.fn().mockResolvedValue(false); this.deployToken = vi.fn(); }) }));
vi.mock('../../services/analytics', () => ({ analytics: { track: vi.fn() }, AnalyticsEvent: { TOKEN_DEPLOYED: 'token_deployed', TOKEN_DEPLOY_FAILED: 'token_deploy_failed' } }));
vi.mock('../useAnalytics', () => ({ useAnalytics: () => ({ trackTokenDeployed: vi.fn(), trackTokenDeployFailed: vi.fn() }) }));
vi.mock('../useTransactionMonitor', () => ({ useTransactionMonitor: () => ({ startMonitoring: vi.fn(), stopMonitoring: vi.fn(), status: null, progress: undefined }) }));
vi.mock('../../services/TransactionHistoryStorage', () => ({ TransactionHistoryStorage: { getInstance: () => ({ addToken: vi.fn() }) }, transactionHistoryStorage: { addToken: vi.fn() } }));
vi.mock('../../services/deploymentStatusApi', () => ({ getConfirmationStep: vi.fn().mockResolvedValue({ step: 'pending', totalConfirmations: 3 }), getDeploymentStatus: vi.fn().mockResolvedValue({ status: 'PENDING' }) }));

describe('useTokenDeploy network reconciliation coverage (#2490)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.mocked(StellarService.prototype.isPaused).mockResolvedValue(false);
    vi.mocked(getConfirmationStep).mockResolvedValue({ step: 'pending', totalConfirmations: 3 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
  });

  it('submits deployment on the selected network and reports progress through indexing', async () => {
    vi.mocked(StellarService.prototype.deployToken).mockResolvedValue({ tokenAddress: 'CTOKEN', transactionHash: 'tx-testnet' });
    const { result } = renderHook(() => useTokenDeploy({ connected: true, address: WALLET, network: 'testnet' }));

    await act(async () => { await result.current.deploy(params); });

    expect(StellarService).toHaveBeenCalledWith('testnet');
    expect(result.current.status).toBe('success');
    expect(result.current.deployStep).toBe('index');
    expect(result.current.txHash).toBe('tx-testnet');
    expect(result.current.indexStatus).toBe('pending');
    expect(getConfirmationStep).toHaveBeenCalledWith('tx-testnet', 'testnet');
  });

  it('uses the newly selected network for a deployment started after a switch', async () => {
    vi.mocked(StellarService.prototype.deployToken).mockResolvedValue({ tokenAddress: 'CTOKEN', transactionHash: 'tx-mainnet' });
    const { result, rerender } = renderHook(({ network }) => useTokenDeploy({ connected: true, address: WALLET, network }), { initialProps: { network: 'testnet' as const } });

    rerender({ network: 'mainnet' });
    await act(async () => { await result.current.deploy(params); });

    expect(StellarService).toHaveBeenCalledWith('mainnet');
    expect(getConfirmationStep).toHaveBeenCalledWith('tx-mainnet', 'mainnet');
  });

  it('retains the submitting network for a deployment already in flight during a switch', async () => {
    let resolveDeploy!: (value: { tokenAddress: string; transactionHash: string }) => void;
    vi.mocked(StellarService.prototype.deployToken).mockReturnValue(new Promise((resolve) => { resolveDeploy = resolve; }));
    const { result, rerender } = renderHook(({ network }) => useTokenDeploy({ connected: true, address: WALLET, network }), { initialProps: { network: 'testnet' as const } });
    let pending!: Promise<unknown>;

    act(() => { pending = result.current.deploy(params); });
    rerender({ network: 'mainnet' });
    await act(async () => { resolveDeploy({ tokenAddress: 'CTOKEN', transactionHash: 'tx-testnet-in-flight' }); await pending; });

    expect(result.current.status).toBe('success');
    expect(result.current.txHash).toBe('tx-testnet-in-flight');
    expect(getConfirmationStep).toHaveBeenCalledWith('tx-testnet-in-flight', 'testnet');
  });

  it('reports an in-flight rejection against the network where submission started', async () => {
    let rejectDeploy!: (reason: Error) => void;
    vi.mocked(StellarService.prototype.deployToken).mockReturnValue(new Promise((_resolve, reject) => { rejectDeploy = reject; }));
    const { result, rerender } = renderHook(({ network }) => useTokenDeploy({ connected: true, address: WALLET, network }), { initialProps: { network: 'testnet' as const } });
    let pending!: Promise<unknown>;

    act(() => { pending = result.current.deploy(params); });
    rerender({ network: 'mainnet' });
    await act(async () => { rejectDeploy(new Error('Network unavailable')); await expect(pending).rejects.toThrow('Network unavailable'); });

    expect(result.current.status).toBe('error');
    expect(result.current.error?.message).toBe('Network unavailable');
    expect(result.current.txHash).toBeNull();
  });

  it('keeps the deployment error and failed progress step when submission fails', async () => {
    vi.mocked(StellarService.prototype.deployToken).mockRejectedValue(new Error('Network unavailable'));
    const { result } = renderHook(() => useTokenDeploy({ connected: true, address: WALLET, network: 'mainnet' }));

    await act(async () => { await expect(result.current.deploy(params)).rejects.toThrow('Network unavailable'); });

    expect(result.current.status).toBe('error');
    expect(result.current.error?.message).toBe('Network unavailable');
    expect(result.current.failedStep).toBe('build');
    expect(result.current.txHash).toBeNull();
  });
});
