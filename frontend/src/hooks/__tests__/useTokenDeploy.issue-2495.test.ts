import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTokenDeploy } from '../useTokenDeploy';
import { StellarService } from '../../services/stellar.service';

const WALLET = 'GABCDEF1234567890ABCDEF1234567890ABCDEF12';
vi.mock('../../services/IPFSService', () => ({ IPFSService: vi.fn().mockImplementation(function (this: any) { this.uploadMetadata = vi.fn(); }), isValidIpfsUri: (uri: string) => /^ipfs:\/\/[a-zA-Z0-9]{10,}/.test(uri) }));
vi.mock('../../services/stellar.service', () => ({ StellarService: vi.fn().mockImplementation(function (this: any) { this.isPaused = vi.fn().mockResolvedValue(false); this.deployToken = vi.fn(); }) }));
vi.mock('../../services/analytics', () => ({ analytics: { track: vi.fn() }, AnalyticsEvent: { TOKEN_DEPLOYED: 'token_deployed', TOKEN_DEPLOY_FAILED: 'token_deploy_failed' } }));
vi.mock('../useAnalytics', () => ({ useAnalytics: () => ({ trackTokenDeployed: vi.fn(), trackTokenDeployFailed: vi.fn() }) }));
vi.mock('../useTransactionMonitor', () => ({ useTransactionMonitor: () => ({ startMonitoring: vi.fn(), stopMonitoring: vi.fn(), status: null, progress: undefined }) }));
vi.mock('../../services/TransactionHistoryStorage', () => ({ TransactionHistoryStorage: { getInstance: () => ({ addToken: vi.fn() }) }, transactionHistoryStorage: { addToken: vi.fn() } }));

describe('useTokenDeploy stale completion after reset (#2495)', () => {
  beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); vi.mocked(StellarService.prototype.isPaused).mockResolvedValue(false); });

  it('does not apply a deployment completion after reset', async () => {
    let resolveDeploy!: (value: { tokenAddress: string; transactionHash: string }) => void;
    vi.mocked(StellarService.prototype.deployToken).mockReturnValue(new Promise((resolve) => { resolveDeploy = resolve; }));
    const { result } = renderHook(() => useTokenDeploy({ connected: true, address: WALLET, network: 'testnet' }));
    let pending!: Promise<unknown>;
    act(() => { pending = result.current.deploy({ name: 'Test Token', symbol: 'TST', decimals: 7, initialSupply: '1000000', adminWallet: WALLET }); });
    await act(async () => { result.current.reset(); });
    await act(async () => { resolveDeploy({ tokenAddress: 'CTOKEN', transactionHash: 'tx-hash' }); await pending; });
    expect(result.current.status).toBe('idle');
    expect(result.current.error).toBeNull();
    expect(result.current.txHash).toBeNull();
  });
});
