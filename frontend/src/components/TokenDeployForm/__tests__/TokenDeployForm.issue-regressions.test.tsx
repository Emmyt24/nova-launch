import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BasicInfoStep, type BasicInfoData } from '../BasicInfoStep';
import { TokenDeployForm } from '../TokenDeployForm';

vi.mock('../../../services/tokenSearchApi', () => ({ searchTokens: vi.fn() }));
vi.mock('../../../hooks/useFactoryFees', () => ({
  useFactoryFees: () => ({ baseFee: 7, metadataFee: 3, loading: false, error: null, isFallback: false, refresh: vi.fn() }),
}));
vi.mock('../../../hooks/useFactoryState', () => ({
  useFactoryState: () => ({ isPaused: false, loading: false, error: null, refresh: vi.fn() }),
}));
vi.mock('../../../hooks/useTokenDeploy', () => ({
  useTokenDeploy: () => ({ deploy: vi.fn(), reset: vi.fn(), status: 'idle', isDeploying: false, error: null }),
}));
vi.mock('../../../providers/ErrorContextProvider', () => ({ useErrorContext: () => ({ setTxContext: vi.fn() }) }));
vi.mock('../../../services/analytics', () => ({ analytics: { track: vi.fn() } }));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const wallet = { connected: true, address: `G${'A'.repeat(55)}`, network: 'testnet' } as const;

function openReview() {
  render(<TokenDeployForm wallet={wallet} onConnectWallet={vi.fn()} isConnectingWallet={false} />);
  fireEvent.click(screen.getByRole('button', { name: /skip templates/i }));
  fireEvent.change(screen.getByLabelText('Token Name'), { target: { value: 'Nova Token' } });
  fireEvent.change(screen.getByLabelText('Token Symbol'), { target: { value: 'NOVA' } });
  fireEvent.change(screen.getByLabelText('Initial Supply'), { target: { value: '1000000' } });
  fireEvent.change(screen.getByLabelText('Admin Wallet Address'), { target: { value: wallet.address } });
  fireEvent.click(screen.getByRole('button', { name: 'Next Step' }));
}

describe('issue #2526: focus on return to token details', () => {
  it('returns keyboard focus to a usable control after leaving review', () => {
    openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(document.activeElement).toBe(screen.getByLabelText('Token Name'));
  });
});

describe('issue #2527: preserve token details when moving backward', () => {
  it('restores entered values after moving from review back to basic info', () => {
    openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByLabelText('Token Name')).toHaveValue('Nova Token');
    expect(screen.getByLabelText('Token Symbol')).toHaveValue('NOVA');
    expect(screen.getByLabelText('Initial Supply')).toHaveValue('1000000');
    expect(screen.getByLabelText('Admin Wallet Address')).toHaveValue(wallet.address);
  });
});

describe('issue #2528: discard stale asynchronous symbol validation', () => {
  it('does not show matches from an earlier symbol after a newer value is entered', async () => {
    let resolveOld!: (value: { data: Array<{ symbol: string }> }) => void;
    const { searchTokens } = await import('../../../services/tokenSearchApi');
    vi.mocked(searchTokens).mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }) as never);
    const initial: BasicInfoData = { name: '', symbol: 'OLD', decimals: 7, initialSupply: '', adminWallet: '' };
    const onNext = vi.fn();
    render(<BasicInfoStep initialData={initial} onNext={onNext} />);
    fireEvent.change(screen.getByLabelText('Token Symbol'), { target: { value: 'NEW' } });
    resolveOld({ data: [{ symbol: 'OLDCOIN' }] });
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
  });
});

describe('issue #2524: keep fee preview in sync with form edits', () => {
  it('updates metadata fees when the description is edited and cleared', () => {
    openReview();
    const description = screen.getByLabelText('Description');
    fireEvent.change(description, { target: { value: 'Token metadata' } });
    expect(screen.getByText('10 XLM')).toBeInTheDocument();
    fireEvent.change(description, { target: { value: '' } });
    expect(screen.getByText('7 XLM')).toBeInTheDocument();
  });
});
