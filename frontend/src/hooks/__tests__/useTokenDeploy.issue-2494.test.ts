import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTokenDeploy } from '../useTokenDeploy';
import { IPFSService } from '../../services/IPFSService';
import { StellarService } from '../../services/stellar.service';

const WALLET = 'GABCDEF1234567890ABCDEF1234567890ABCDEF1234567890ABCDEF12';
vi.mock('../../services/IPFSService', () => ({ IPFSService: vi.fn().mockImplementation(function (this: any) { this.uploadMetadata = vi.fn(); }), isValidIpfsUri: (uri: string) => /^ipfs:\/\/[a-zA-Z0-9]{10,}/.test(uri) }));
vi.mock('../../services/stellar.service', () => ({ StellarService: vi.fn().mockImplementation(function (this: any) { this.isPaused = vi.fn().mockResolvedValue(false); this.deployToken = vi.fn(); }) }));
vi.mock('../../services/analytics', () => ({ analytics: { track: vi.fn() }, AnalyticsEvent: { TOKEN_DEPLOYED: 'token_deployed', TOKEN_DEPLOY_FAILED: 'token_deploy_failed' } }));
vi.mock('../useAnalytics', () => ({ useAnalytics: () => ({ trackTokenDeployed: vi.fn(), trackTokenDeployFailed: vi.fn() }) }));
vi.mock('../useTransactionMonitor', () => ({ useTransactionMonitor: () => ({ startMonitoring: vi.fn(), stopMonitoring: vi.fn(), status: null, progress: undefined }) }));
vi.mock('../../services/TransactionHistoryStorage', () => ({ TransactionHistoryStorage: { getInstance: () => ({ addToken: vi.fn() }) }, transactionHistoryStorage: { addToken: vi.fn() } }));

describe('useTokenDeploy IPFS failure separation (#2494)', () => {
  beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); vi.mocked(StellarService.prototype.isPaused).mockResolvedValue(false); });

  it('reports IPFS upload failures separately and never submits the contract', async () => {
    vi.mocked(IPFSService.prototype.uploadMetadata).mockRejectedValue(new Error('pinning unavailable'));
    const { result } = renderHook(() => useTokenDeploy({ connected: true, address: WALLET, network: 'testnet' }));
    const params = { name: 'Test Token', symbol: 'TST', decimals: 7, initialSupply: '1000000', adminWallet: WALLET, metadata: { image: new File(['image'], 'token.png', { type: 'image/png' }), description: 'Token description' } };
    await act(async () => { await expect(result.current.deploy(params)).rejects.toMatchObject({ code: 'IPFS_UPLOAD_FAILED' }); });
    expect(result.current.status).toBe('error');
    expect(result.current.error?.code).toBe('IPFS_UPLOAD_FAILED');
    expect(StellarService.prototype.deployToken).not.toHaveBeenCalled();
  });
});
