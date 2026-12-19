import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { TokenDeployForm } from '../TokenDeployForm';
import type { WalletState } from '../../../types';

vi.mock('../../../hooks/useTokenDeploy', () => ({
    useTokenDeploy: () => ({ deploy: vi.fn(), reset: vi.fn(), status: 'idle', statusMessage: '', isDeploying: false, error: null }),
}));
vi.mock('../../../hooks/useFactoryFees', () => ({
    useFactoryFees: () => ({ baseFee: 7, metadataFee: 3, loading: false, error: null, isFallback: false, refresh: vi.fn() }),
}));
vi.mock('../../../hooks/useFactoryState', () => ({
    useFactoryState: () => ({ isPaused: false, loading: false, error: null, refresh: vi.fn() }),
}));
vi.mock('../../../services/analytics', () => ({ analytics: { track: vi.fn() } }));

const wallet: WalletState = { connected: false, address: null, network: 'testnet' };

 describe('TokenDeployForm validation error associations', () => {
    it('clears the decimals error and associates the helper description after correction', () => {
        render(<TokenDeployForm wallet={wallet} onConnectWallet={vi.fn()} isConnectingWallet={false} />);
        fireEvent.click(screen.getByRole('button', { name: /skip templates/i }));
        const decimals = screen.getByLabelText('Decimals');

        fireEvent.change(decimals, { target: { value: '19' } });
        fireEvent.blur(decimals);
        expect(decimals).toHaveAttribute('aria-invalid', 'true');
        expect(decimals).toHaveAccessibleDescription('Decimals must be between 0 and 18');

        fireEvent.change(decimals, { target: { value: '18' } });
        fireEvent.blur(decimals);
        expect(decimals).not.toHaveAttribute('aria-invalid', 'true');
        expect(decimals).toHaveAccessibleDescription('Number of decimal places (0-18, typically 7)');
    });
});
