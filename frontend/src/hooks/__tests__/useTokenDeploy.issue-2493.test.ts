import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTokenDeploy } from '../useTokenDeploy';
import { IPFSService } from '../../services/IPFSService';
import { StellarService } from '../../services/stellar.service';

const WALLET = 'GABCDEF1234567890ABCDEF1234567890ABCDEF12';
const METADATA_URI = 'ipfs://QmMetadataHash1234567890';
vi.mock('../../services/IPFSService', () => ({ IPFSService: vi.fn().mockImplementation(function (this: any) { this.uploadMetadata = vi.fn(); }), isValidIpfsUri: (uri: string) => /^ipfs:\/\/[a-zA-Z0-9]{10,}/.test(uri) }));
vi.mock('../../services/stellar.service', () => ({ StellarService: vi.fn().mockImplementation(function (this: any) { this.isPaused = vi.fn().mockResolvedValue(false); this.deployToken = vi.fn(); }) }));
vi.mock('../../services/analytics', () => ({ analytics: { track: vi.fn() }, AnalyticsEvent: { TOKEN_DEPLOYED: 'token_deployed', TOKEN_DEPLOY_FAILED: 'token_deploy_failed' } }));
vi.mock('../useAnalytics', () => ({ useAnalytics: () => ({ trackTokenDeployed: vi.fn(), trackTokenDeployFailed: vi.fn() }) }));
vi.mock('../useTransactionMonitor', () => ({ useTransactionMonitor: () => ({ startMonitoring: vi.fn(), stopMonitoring: vi.fn(), status: null, progress: undefined }) }));
vi.mock('../../services/TransactionHistoryStorage', () => ({ TransactionHistoryStorage: { getInstance: () => ({ addToken: vi.fn() }) }, transactionHistoryStorage: { addToken: vi.fn() } }));

describe('useTokenDeploy metadata recovery after reload (#2493)', () => {
  beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); vi.mocked(StellarService.prototype.isPaused).mockResolvedValue(false); });

  it('preserves recovered metadata URI in contract submission without uploading again', async () => {
    vi.mocked(StellarService.prototype.deployToken).mockResolvedValue({ tokenAddress: 'CTOKEN', transactionHash: 'tx-hash' });
    const { result } = renderHook(() => useTokenDeploy({ connected: true, address: WALLET, network: 'testnet' }));
    const params = { name: 'Test Token', symbol: 'TST', decimals: 7, initialSupply: '1000000', adminWallet: WALLET, metadataUri: METADATA_URI };
    await act(async () => { await result.current.deploy(params); });
    expect(IPFSService.prototype.uploadMetadata).not.toHaveBeenCalled();
    expect(StellarService.prototype.deployToken).toHaveBeenCalledWith(expect.objectContaining({ metadataUri: METADATA_URI }), expect.any(Function));
  });
});
