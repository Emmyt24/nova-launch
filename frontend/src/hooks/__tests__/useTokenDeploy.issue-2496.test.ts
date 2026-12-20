import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeploymentRecoveryStorage } from '../../services/DeploymentRecoveryStorage';
import type { DeploymentCheckpoint } from '../../services/DeploymentRecoveryStorage';

vi.mock('../../services/analytics', () => ({ analytics: { track: vi.fn() }, AnalyticsEvent: { TOKEN_DEPLOYED: 'token_deployed', TOKEN_DEPLOY_FAILED: 'token_deploy_failed' } }));
describe('recovered deployment record validation (#2496)', () => {
  beforeEach(() => { localStorage.clear(); });

  it('rejects malformed recovered records before they can be resumed', () => {
    const malformed = {
      step: 'ipfs_uploaded', createdAt: new Date(Date.now() - 60_000).toISOString(),
      formData: { name: '', symbol: 'bad symbol', decimals: 99, initialSupply: '0', adminWallet: 'invalid' },
      ipfsCid: '../not-a-cid', network: 'testnet', walletAddress: 'GABCDEF1234567890ABCDEF1234567890ABCDEF1234567890ABCDEF12',
    } as unknown as DeploymentCheckpoint;
    DeploymentRecoveryStorage.saveCheckpoint(malformed);

    const recovered = DeploymentRecoveryStorage.getStaleCheckpoint();

    expect(recovered).toBeNull();
  });
});
