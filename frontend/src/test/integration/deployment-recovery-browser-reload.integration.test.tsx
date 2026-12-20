/**
 * Deployment recovery across browser reloads — integration tests
 *
 * Exercises the real `TokenDeployForm` + `useTokenDeploy` + recovery storage
 * flow. Only network boundaries (IPFS, Stellar, backend status APIs,
 * transaction monitor) are mocked. Browser reloads are simulated by
 * unmounting the tree, advancing the clock, and mounting a fresh tree while
 * preserving localStorage.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { TokenDeployForm } from '../../components/TokenDeployForm/TokenDeployForm';
import { DeploymentRecoveryStorage, type DeploymentCheckpoint } from '../../services/DeploymentRecoveryStorage';
import type { WalletState } from '../../types';

const WALLET_ADDR = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const STUCK_HASH = 'a'.repeat(64);

const monitorState = vi.hoisted(() => ({
    instances: [] as Array<{
        startMonitoring: ReturnType<typeof vi.fn>;
        onStatus?: (update: { hash: string; status: 'pending' | 'success' | 'failed' | 'timeout'; timestamp: number; ledger?: number; error?: string }) => void;
        onError?: (error: Error) => void;
    }>,
}));

const statusApi = vi.hoisted(() => ({
    getDeploymentStatus: vi.fn(),
    getConfirmationStep: vi.fn(),
}));

vi.mock('../../hooks/useFactoryFees');
vi.mock('../../hooks/useFactoryState');
vi.mock('../../services/analytics', () => ({
    analytics: { track: vi.fn(), trackPageView: vi.fn(), init: vi.fn() },
    AnalyticsEvent: {},
}));
vi.mock('../../services/deploymentStatusApi', () => statusApi);
vi.mock('../../services/IPFSService', () => ({
    IPFSService: vi.fn(),
    isValidIpfsUri: (uri: string) => /^ipfs:\/\/[a-zA-Z0-9]{10,}/.test(uri),
}));
vi.mock('../../services/stellar.service', () => ({
    StellarService: vi.fn(),
}));
vi.mock('../../services/transactionMonitor', () => {
    class MockTransactionMonitor {
        startMonitoring: ReturnType<typeof vi.fn>;
        resumeMonitoring: ReturnType<typeof vi.fn>;
        stopMonitoring: ReturnType<typeof vi.fn>;
        destroy: ReturnType<typeof vi.fn>;
        onStatus?: (update: { hash: string; status: 'pending' | 'success' | 'failed' | 'timeout'; timestamp: number; ledger?: number; error?: string }) => void;
        onError?: (error: Error) => void;

        constructor() {
            this.startMonitoring = vi.fn((hash: string, onStatus?: typeof this.onStatus, onError?: typeof this.onError) => {
                this.onStatus = onStatus;
                this.onError = onError;
                monitorState.instances.push(this as never);
            });
            this.resumeMonitoring = vi.fn();
            this.stopMonitoring = vi.fn();
            this.destroy = vi.fn();
        }
    }

    return { TransactionMonitor: MockTransactionMonitor, DEFAULT_MONITORING_CONFIG: {} };
});

import { useFactoryFees } from '../../hooks/useFactoryFees';
import { useFactoryState } from '../../hooks/useFactoryState';
import { IPFSService } from '../../services/IPFSService';
import { StellarService } from '../../services/stellar.service';

const connectedWallet: WalletState = {
    connected: true,
    address: WALLET_ADDR,
    network: 'testnet',
};

const defaultFees = {
    baseFee: 7,
    metadataFee: 3,
    loading: false,
    error: null,
    isFallback: false,
    refresh: vi.fn(),
};

const defaultFactoryState = {
    isPaused: false,
    loading: false,
    error: null,
    lastChecked: null,
    refresh: vi.fn(),
};

let uploadMetadata: ReturnType<typeof vi.fn>;
let deployToken: ReturnType<typeof vi.fn>;
let isPaused: ReturnType<typeof vi.fn>;

function makeCheckpoint(overrides: Partial<DeploymentCheckpoint> = {}): DeploymentCheckpoint {
    return {
        step: 'ipfs_uploaded',
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        formData: {
            name: 'Recovered Token',
            symbol: 'RCT',
            decimals: 7,
            initialSupply: '2500000',
            adminWallet: WALLET_ADDR,
        },
        ipfsCid: 'QmRecoveredMetadataCid123',
        network: 'testnet',
        walletAddress: WALLET_ADDR,
        ...overrides,
    };
}

function renderForm() {
    return render(
        <TokenDeployForm
            wallet={connectedWallet}
            onConnectWallet={vi.fn().mockResolvedValue(undefined)}
            isConnectingWallet={false}
        />
    );
}

async function advanceToReviewWithMetadata() {
    fireEvent.click(screen.getByText(/Skip — start with a blank form/i));

    fireEvent.change(screen.getByPlaceholderText(/My Awesome Token/i), { target: { value: 'Recovered Token' } });
    fireEvent.change(screen.getByPlaceholderText(/MAT/i), { target: { value: 'RCT' } });
    fireEvent.change(screen.getByPlaceholderText(/1000000/i), { target: { value: '2500000' } });
    fireEvent.change(screen.getByPlaceholderText(/GXXXXXXX/i), { target: { value: WALLET_ADDR } });
    fireEvent.click(screen.getByRole('button', { name: /Next Step/i }));

    await waitFor(() => expect(screen.getByText('Review & Deploy')).toBeInTheDocument());

    fireEvent.change(screen.getByPlaceholderText(/Describe your token/i), {
        target: { value: 'Recovered token metadata' },
    });
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const image = new File(['token-image'], 'token.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [image] } });
}

function clickDeploy() {
    fireEvent.click(screen.getByRole('button', { name: /Deploy Token/i }));
}

/** Pretend a reload happened: advance wall clock past the stale threshold. */
function advanceClockBy(ms: number) {
    const base = Date.now();
    return vi.spyOn(Date, 'now').mockReturnValue(base + ms);
}

beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    monitorState.instances.length = 0;

    vi.mocked(useFactoryFees).mockReturnValue(defaultFees);
    vi.mocked(useFactoryState).mockReturnValue(defaultFactoryState);

    uploadMetadata = vi.fn().mockResolvedValue('ipfs://QmUploadedMetadataCid123');
    vi.mocked(IPFSService).mockImplementation(function MockIPFSService() {
        return {
            uploadMetadata,
            getMetadata: vi.fn(),
        } as unknown as IPFSService;
    } as unknown as typeof IPFSService);

    deployToken = vi.fn().mockImplementation(async (_params, onProgress?: (event: { step: 'confirm'; txHash: string }) => void) => {
        onProgress?.({ step: 'confirm', txHash: STUCK_HASH });
        return {
            tokenAddress: 'CTOKENADDRESSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
            transactionHash: STUCK_HASH,
        };
    });
    isPaused = vi.fn().mockResolvedValue(false);
    vi.mocked(StellarService).mockImplementation(function MockStellarService() {
        return {
            deployToken,
            isPaused,
        } as unknown as StellarService;
    } as unknown as typeof StellarService);

    statusApi.getDeploymentStatus.mockResolvedValue({
        txHash: STUCK_HASH,
        status: 'CONFIRMED',
        ledger: 1234,
    });
    statusApi.getConfirmationStep.mockResolvedValue({
        txHash: STUCK_HASH,
        step: 'finalized',
        totalConfirmations: 7,
    });

    vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) })
    );
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('Deployment recovery across browser reloads (integration)', () => {
    it('persists IPFS and contract-submission checkpoints and restores them after a reload', async () => {
        deployToken.mockImplementation((_params, onProgress?: (event: { step: 'confirm'; txHash: string }) => void) => {
            onProgress?.({ step: 'confirm', txHash: STUCK_HASH });
            return new Promise(() => {
                // Simulate a page unload while waiting for on-chain confirmation.
            });
        });

        const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        const first = renderForm();
        await advanceToReviewWithMetadata();
        await clickDeploy();

        await waitFor(() => {
            expect(DeploymentRecoveryStorage.loadCheckpoint()).toMatchObject({
                step: 'contract_submitted',
                transactionHash: STUCK_HASH,
                ipfsCid: 'QmUploadedMetadataCid123',
                walletAddress: WALLET_ADDR,
                network: 'testnet',
            });
        });

        const checkpoint = DeploymentRecoveryStorage.loadCheckpoint()!;
        expect(checkpoint.formData).toEqual({
            name: 'Recovered Token',
            symbol: 'RCT',
            decimals: 7,
            initialSupply: '2500000',
            adminWallet: WALLET_ADDR,
        });
        expect(checkpoint.feePaidXlm).toBe('10');
        // The stored checkpoint must never contain private keys or metadata payloads.
        const stored = localStorage.getItem('nova_deployment_checkpoint') ?? '';
        expect(stored).not.toMatch(/secret|private.?key/i);
        expect(stored).not.toContain('Recovered token metadata');
        expect(stored).not.toContain('token-image');

        first.unmount();

        statusApi.getDeploymentStatus.mockResolvedValue({
            txHash: STUCK_HASH,
            status: 'PENDING',
        });
        const clock = advanceClockBy(60_000);
        try {
            renderForm();

            expect(await screen.findByText(/Incomplete Deployment Detected/i)).toBeInTheDocument();
            expect(screen.getByText(/contract_submitted/)).toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: /Resume/i }));

            await waitFor(() => {
                expect(screen.getByText('Review & Deploy')).toBeInTheDocument();
            });

            // Resuming a submitted transaction immediately hides the banner but
            // keeps the checkpoint so a second reload can recover it again.
            expect(screen.queryByText(/Incomplete Deployment Detected/i)).not.toBeInTheDocument();
            expect(DeploymentRecoveryStorage.loadCheckpoint()).not.toBeNull();
            expect(screen.getByTestId('deployment-progress-stepper')).toBeInTheDocument();
            expect(
                document.querySelector('[data-tutorial="deploy-button"]')
            ).toBeDisabled();
        } finally {
            clock.mockRestore();
        }

        // No secret material or metadata payload should ever be logged.
        const logged = [
            ...consoleSpy.mock.calls.flat(),
            ...errorSpy.mock.calls.flat(),
        ].map(String);
        expect(logged.join(' ')).not.toMatch(/secret|private.?key/i);
        expect(logged.join(' ')).not.toContain('Recovered token metadata');
    });

    it('completes PENDING recovery when the transaction monitor reports success', async () => {
        DeploymentRecoveryStorage.saveCheckpoint(
            makeCheckpoint({
                step: 'contract_submitted',
                transactionHash: STUCK_HASH,
            })
        );

        statusApi.getDeploymentStatus
            .mockResolvedValueOnce({ txHash: STUCK_HASH, status: 'PENDING' })
            .mockResolvedValue({ txHash: STUCK_HASH, status: 'CONFIRMED', ledger: 1234 });

        renderForm();

        await screen.findByText(/Incomplete Deployment Detected/i);
        fireEvent.click(screen.getByRole('button', { name: /Resume/i }));

        await waitFor(() => {
            expect(screen.getByText('Review & Deploy')).toBeInTheDocument();
        });

        expect(DeploymentRecoveryStorage.loadCheckpoint()).not.toBeNull();

        const monitor = monitorState.instances.at(-1);
        expect(monitor?.startMonitoring.mock.calls[0]?.[0]).toBe(STUCK_HASH);

        await act(async () => {
            monitor?.onStatus?.({
                hash: STUCK_HASH,
                status: 'success',
                timestamp: Date.now(),
                ledger: 1234,
            });
        });

        await waitFor(() => {
            expect(DeploymentRecoveryStorage.loadCheckpoint()).toBeNull();
        });
        await waitFor(() => {
            expect(screen.getByText('Index').closest('li')).toHaveAttribute('data-state', 'complete');
        });
    });

    it('surfaces a FAILED transaction on resume without clearing the checkpoint', async () => {
        DeploymentRecoveryStorage.saveCheckpoint(
            makeCheckpoint({
                step: 'contract_submitted',
                transactionHash: STUCK_HASH,
            })
        );
        statusApi.getDeploymentStatus.mockResolvedValue({
            txHash: STUCK_HASH,
            status: 'FAILED',
            reason: 'Insufficient balance',
        });

        renderForm();

        await screen.findByText(/Incomplete Deployment Detected/i);
        fireEvent.click(screen.getByRole('button', { name: /Resume/i }));

        expect(await screen.findByText(/Insufficient balance/)).toBeInTheDocument();
        expect(DeploymentRecoveryStorage.loadCheckpoint()).not.toBeNull();
        expect(screen.queryByText('Review & Deploy')).not.toBeInTheDocument();
    });

    it('surfaces a monitor failure while resuming a PENDING transaction and keeps the checkpoint', async () => {
        DeploymentRecoveryStorage.saveCheckpoint(
            makeCheckpoint({
                step: 'contract_submitted',
                transactionHash: STUCK_HASH,
            })
        );
        statusApi.getDeploymentStatus.mockResolvedValue({
            txHash: STUCK_HASH,
            status: 'PENDING',
        });

        renderForm();

        await screen.findByText(/Incomplete Deployment Detected/i);
        fireEvent.click(screen.getByRole('button', { name: /Resume/i }));

        await waitFor(() => {
            expect(screen.getByText('Review & Deploy')).toBeInTheDocument();
        });

        const monitor = monitorState.instances.at(-1);
        await act(async () => {
            monitor?.onStatus?.({
                hash: STUCK_HASH,
                status: 'failed',
                timestamp: Date.now(),
                error: 'Ledger rejected transaction',
            });
        });

        expect(await screen.findByText(/Ledger rejected transaction/)).toBeInTheDocument();
        expect(screen.getByText(/Confirm failed/)).toBeInTheDocument();
        expect(DeploymentRecoveryStorage.loadCheckpoint()).not.toBeNull();
    });

    it('resumes a CONFIRMED transaction, clears the checkpoint, and starts indexing recovery', async () => {
        DeploymentRecoveryStorage.saveCheckpoint(
            makeCheckpoint({
                step: 'contract_submitted',
                transactionHash: STUCK_HASH,
            })
        );
        statusApi.getDeploymentStatus.mockResolvedValue({
            txHash: STUCK_HASH,
            status: 'CONFIRMED',
            ledger: 1234,
        });

        renderForm();

        await screen.findByText(/Incomplete Deployment Detected/i);
        fireEvent.click(screen.getByRole('button', { name: /Resume/i }));

        await waitFor(() => {
            expect(screen.getByText('Review & Deploy')).toBeInTheDocument();
        });

        expect(DeploymentRecoveryStorage.loadCheckpoint()).toBeNull();
        await waitFor(() => {
            expect(screen.getByText('Index').closest('li')).toHaveAttribute('data-state', 'complete');
        });
        // Monitor is not restarted for an already-confirmed transaction.
        expect(
            monitorState.instances.every(
                (monitor) => monitor.startMonitoring.mock.calls.length === 0
            )
        ).toBe(true);
    });

    it('resumes an IPFS-only checkpoint and reuses the uploaded metadata without re-uploading', async () => {
        DeploymentRecoveryStorage.saveCheckpoint(makeCheckpoint({ step: 'ipfs_uploaded' }));

        renderForm();

        await screen.findByText(/Incomplete Deployment Detected/i);
        fireEvent.click(screen.getByRole('button', { name: /Resume/i }));

        await waitFor(() => {
            expect(screen.getByText('Review & Deploy')).toBeInTheDocument();
        });
        expect(screen.queryByText(/Incomplete Deployment Detected/i)).not.toBeInTheDocument();
        expect(screen.getByText(/Previously uploaded metadata will be reused/i)).toBeInTheDocument();
        expect(DeploymentRecoveryStorage.loadCheckpoint()).not.toBeNull();

        // Restored form data is still available if the user goes back to edit.
        fireEvent.click(screen.getByRole('button', { name: /^Back$/i }));
        await waitFor(() => {
            expect(screen.getByPlaceholderText(/My Awesome Token/i)).toHaveValue('Recovered Token');
        });
        expect(screen.getByPlaceholderText(/MAT/i)).toHaveValue('RCT');
        expect(screen.getByPlaceholderText(/1000000/i)).toHaveValue('2500000');
        fireEvent.click(screen.getByRole('button', { name: /Next Step/i }));
        await waitFor(() => {
            expect(screen.getByText('Review & Deploy')).toBeInTheDocument();
        });

        deployToken.mockImplementation(async () => ({
            tokenAddress: 'CTOKENADDRESSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
            transactionHash: STUCK_HASH,
        }));

        clickDeploy();

        await waitFor(() => {
            expect(screen.getByTestId('deployment-success')).toBeInTheDocument();
        });

        expect(uploadMetadata).not.toHaveBeenCalled();
        expect(deployToken).toHaveBeenCalledTimes(1);
        expect(deployToken.mock.calls[0][0]).toMatchObject({
            metadataUri: 'ipfs://QmRecoveredMetadataCid123',
            name: 'Recovered Token',
            symbol: 'RCT',
        });
        expect(DeploymentRecoveryStorage.loadCheckpoint()).toBeNull();
    });

    it('discards a stale checkpoint and returns to a clean deployment flow', async () => {
        DeploymentRecoveryStorage.saveCheckpoint(makeCheckpoint());

        renderForm();

        await screen.findByText(/Incomplete Deployment Detected/i);
        fireEvent.click(screen.getByRole('button', { name: /Discard/i }));

        expect(DeploymentRecoveryStorage.loadCheckpoint()).toBeNull();
        await waitFor(() => {
            expect(screen.queryByText(/Incomplete Deployment Detected/i)).not.toBeInTheDocument();
        });
        expect(DeploymentRecoveryStorage.getStaleCheckpoint()).toBeNull();
    });

    it('enforces the 30-second stale boundary strictly', () => {
        const createdAt = Date.now() - 30_000;
        DeploymentRecoveryStorage.saveCheckpoint(
            makeCheckpoint({ createdAt: new Date(createdAt).toISOString() })
        );

        const clock = vi.spyOn(Date, 'now').mockReturnValue(createdAt + 30_000);
        try {
            expect(DeploymentRecoveryStorage.getStaleCheckpoint()).toBeNull();
        } finally {
            clock.mockRestore();
        }

        const staleClock = vi.spyOn(Date, 'now').mockReturnValue(createdAt + 30_001);
        try {
            expect(DeploymentRecoveryStorage.getStaleCheckpoint()).not.toBeNull();
        } finally {
            staleClock.mockRestore();
        }
    });

    it('does not show the recovery banner for a fresh checkpoint after reload but keeps it persisted', async () => {
        DeploymentRecoveryStorage.saveCheckpoint(
            makeCheckpoint({ createdAt: new Date(Date.now() - 5_000).toISOString() })
        );

        renderForm();

        expect(await screen.findByText(/Skip — start with a blank form/i)).toBeInTheDocument();
        expect(screen.queryByText(/Incomplete Deployment Detected/i)).not.toBeInTheDocument();
        expect(DeploymentRecoveryStorage.loadCheckpoint()).not.toBeNull();
    });

    it('ignores corrupt or structurally invalid checkpoints without crashing or logging payloads', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        localStorage.setItem('nova_deployment_checkpoint', '{"step":"contract_submitted","secret":"super-secret"');
        const first = renderForm();

        expect(screen.queryByText(/Incomplete Deployment Detected/i)).not.toBeInTheDocument();
        expect(warnSpy).toHaveBeenCalledWith('Unable to load deployment checkpoint; ignoring corrupted data.');
        expect(errorSpy).not.toHaveBeenCalled();
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('super-secret');

        first.unmount();

        localStorage.setItem(
            'nova_deployment_checkpoint',
            JSON.stringify({
                step: 'contract_submitted',
                createdAt: 'not-a-date',
                formData: { name: 'Bad' },
                network: 'testnet',
                walletAddress: WALLET_ADDR,
            })
        );

        renderForm();
        expect(screen.queryByText(/Incomplete Deployment Detected/i)).not.toBeInTheDocument();
        expect(DeploymentRecoveryStorage.loadCheckpoint()).toBeNull();
        expect(errorSpy).not.toHaveBeenCalled();
    });
});
