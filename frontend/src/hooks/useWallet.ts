import { useState, useEffect, useCallback, useRef } from 'react';
import { analytics, AnalyticsEvent } from '../services/analytics';
import { ACTIVE_NETWORK, STELLAR_CONFIG } from '../config/stellar';
import { checkNetworkContractMismatch } from '../utils/validation';
import {
    StellarWalletsKit,
    initWalletKit,
    setKitNetwork,
    WALLET_ID_MAP,
} from '../services/walletKit';
import { WalletService } from '../services/wallet';
import type { WalletState, WalletType } from '../types';
import { authSyncService } from '../services/authSync.service';

export const WALLET_CONNECTED_KEY = 'nova_wallet_connected';
export const WALLET_STATE_KEY = 'nova_wallet_state';
export const WALLET_TYPE_KEY = 'nova_wallet_type';

interface PersistedWalletState {
    address: string;
    network: 'testnet' | 'mainnet';
    walletType?: WalletType;
}

function loadPersistedWalletState(): PersistedWalletState | null {
    try {
        const raw = localStorage.getItem(WALLET_STATE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as PersistedWalletState;
        if (!parsed.address || !parsed.network) return null;
        return parsed;
    } catch {
        return null;
    }
}

function saveWalletState(address: string, network: 'testnet' | 'mainnet', walletType?: WalletType): void {
    localStorage.setItem(WALLET_CONNECTED_KEY, 'true');
    localStorage.setItem(WALLET_STATE_KEY, JSON.stringify({ address, network, walletType }));
    if (walletType) localStorage.setItem(WALLET_TYPE_KEY, walletType);
}

function clearWalletState(): void {
    localStorage.removeItem(WALLET_CONNECTED_KEY);
    localStorage.removeItem(WALLET_STATE_KEY);
    localStorage.removeItem(WALLET_TYPE_KEY);
}

interface UseWalletOptions {
    network?: 'testnet' | 'mainnet';
}

export const useWallet = (options: UseWalletOptions = {}) => {
    const { network: externalNetwork = 'testnet' } = options;
    const [wallet, setWallet] = useState<WalletState>({
        connected: false,
        address: null,
        network: externalNetwork,
    });
    const [isConnecting, setIsConnecting] = useState(false);
    const [isRestoring, setIsRestoring] = useState(true);
    const [isSelectorOpen, setIsSelectorOpen] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [networkMismatchWarning, setNetworkMismatchWarning] = useState<string | null>(null);
    const isInitializedRef = useRef(false);
    const prevNetworkRef = useRef(externalNetwork);
    // Capture the network at mount time so the init effect can run exactly once
    // without depending on (and re-running for) later `externalNetwork` changes.
    const initialNetworkRef = useRef(externalNetwork);
    // Track the currently active provider so stale accounts cannot survive a provider change (#2500).
    const activeProviderRef = useRef<string | null>(null);
    // Track registered wallet change listeners so they can be cleaned up across reconnect cycles (#2502).
    const listenerCleanupsRef = useRef<Array<() => void>>([]);
    const listenersRegisteredRef = useRef(false);

    // Initialise the kit once on mount
    useEffect(() => {
        initWalletKit(initialNetworkRef.current);
    }, []);

    const cleanupListeners = useCallback(() => {
        const cleanups = listenerCleanupsRef.current;
        listenerCleanupsRef.current = [];
        listenersRegisteredRef.current = false;
        for (const cleanup of cleanups) {
            try {
                cleanup();
            } catch {}
        }
    }, []);

    const registerListeners = useCallback(() => {
        if (listenersRegisteredRef.current) return;
        listenersRegisteredRef.current = true;

        const kit = StellarWalletsKit as unknown as {
            watchChanges?: (cb: (changes: unknown) => void) => (() => void) | void;
        };
        if (typeof kit.watchChanges !== 'function') return;

        try {
            const unsubscribe = kit.watchChanges(() => {
                // Re-read the active account when the wallet reports a change.
                void updateWalletStateRef.current?.(activeProviderRef.current ?? undefined);
            });
            if (typeof unsubscribe === 'function') {
                listenerCleanupsRef.current.push(unsubscribe);
            }
        } catch {}
    }, []);

    // Clean up listeners on unmount (#2502)
    useEffect(() => {
        return () => {
            cleanupListeners();
        };
    }, [cleanupListeners]);

    const disconnect = useCallback(async () => {
        cleanupListeners();
        activeProviderRef.current = null;

        try {
            await StellarWalletsKit.disconnect();
        } catch {}

        setWallet((prev) => ({
            connected: false,
            address: null,
            network: prev.network,
            walletType: undefined,
        }));
        setError(null);
        setNetworkMismatchWarning(null);
        clearWalletState();

        // Invalidate server-side JWT session (#1371)
        void authSyncService.onDisconnect();

        try {
            analytics.track(AnalyticsEvent.WALLET_DISCONNECTED);
        } catch {}
    }, [cleanupListeners]);

    // Sync network changes
    useEffect(() => {
        if (prevNetworkRef.current !== externalNetwork) {
            prevNetworkRef.current = externalNetwork;
            setKitNetwork(externalNetwork);
            if (wallet.connected) {
                void disconnect();
            }
            setWallet((prev) => ({ ...prev, network: externalNetwork }));
        }
    }, [externalNetwork, wallet.connected, disconnect]);

    const resolveNetworkFromPassphrase = (passphrase: string): 'testnet' | 'mainnet' => {
        return passphrase.toLowerCase().includes('test') ? 'testnet' : 'mainnet';
    };

    const isPermissionRejection = (err: unknown): boolean => {
        const message = (err as { message?: string } | null)?.message?.toLowerCase() ?? '';
        return (
            message.includes('reject') ||
            message.includes('denied') ||
            message.includes('declined') ||
            message.includes('cancel') ||
            message.includes('permission')
        );
    };

    const updateWalletState = useCallback(
        async (walletType?: WalletType): Promise<boolean> => {
            try {
                const { address } = await StellarWalletsKit.getAddress();
                if (!address) {
                    await disconnect();
                    return false;
                }

                let network: 'testnet' | 'mainnet' = externalNetwork;
                try {
                    const { networkPassphrase } = await StellarWalletsKit.getNetwork();
                    network = resolveNetworkFromPassphrase(networkPassphrase);
                } catch {}

                const type = walletType ?? (loadPersistedWalletState()?.walletType);
                setWallet({ connected: true, address, network, walletType: type });
                saveWalletState(address, network, type);
                registerListeners();

                const { mismatch, message } = checkNetworkContractMismatch(
                    STELLAR_CONFIG.factoryContractId,
                    network,
                    ACTIVE_NETWORK
                );
                setNetworkMismatchWarning(mismatch ? (message ?? null) : null);

                try {
                    analytics.track(AnalyticsEvent.WALLET_CONNECTED, { network, walletType: type ?? 'unknown' });
                } catch {}

                return true;
            } catch (err) {
                if (isPermissionRejection(err)) {
                    setError('Connection request rejected by user');
                }
                await disconnect();
                return false;
            }
        },
        [disconnect, externalNetwork, registerListeners]
    );

    // Keep a ref to the latest updateWalletState for listener callbacks (#2502)
    const updateWalletStateRef = useRef<typeof updateWalletState | null>(null);
    useEffect(() => {
        updateWalletStateRef.current = updateWalletState;
    }, [updateWalletState]);

    /** Open the wallet selector modal */
    const openSelector = useCallback(() => {
        setError(null);
        setIsSelectorOpen(true);
    }, []);

    const closeSelector = useCallback(() => {
        setIsSelectorOpen(false);
    }, []);

    /**
     * Called when the user picks a wallet from the selector.
     * If the wallet is not installed, the caller should open the install URL instead.
     */
    const connectWithWallet = useCallback(
        async (walletId: string, walletType: WalletType) => {
            setIsConnecting(true);
            setError(null);

            // Provider change: clear the previous provider's account so a stale
            // account cannot survive the switch (#2500).
            if (activeProviderRef.current && activeProviderRef.current !== walletId) {
                cleanupListeners();
                setWallet((prev) => ({
                    connected: false,
                    address: null,
                    network: prev.network,
                    walletType: undefined,
                }));
                setNetworkMismatchWarning(null);
                clearWalletState();
            }

            try {
                StellarWalletsKit.setWallet(walletId);
                const { address } = await StellarWalletsKit.fetchAddress();
                if (!address) throw new Error('No address returned from wallet');

                let network: 'testnet' | 'mainnet' = externalNetwork;
                try {
                    const { networkPassphrase } = await StellarWalletsKit.getNetwork();
                    network = resolveNetworkFromPassphrase(networkPassphrase);
                } catch {}

                activeProviderRef.current = walletId;
                setWallet({ connected: true, address, network, walletType });
                saveWalletState(address, network, walletType);
                registerListeners();

                const { mismatch, message } = checkNetworkContractMismatch(
                    STELLAR_CONFIG.factoryContractId,
                    network,
                    ACTIVE_NETWORK
                );
                setNetworkMismatchWarning(mismatch ? (message ?? null) : null);

                try {
                    analytics.track(AnalyticsEvent.WALLET_CONNECTED, { network, walletType });
                } catch {}

                setIsSelectorOpen(false);
            } catch (err: any) {
                // Reset state explicitly when the new provider fails (#2500, #2501)
                activeProviderRef.current = null;
                cleanupListeners();
                setWallet((prev) => ({
                    connected: false,
                    address: null,
                    network: prev.network,
                    walletType: undefined,
                }));
                setNetworkMismatchWarning(null);
                clearWalletState();
                setError(
                    isPermissionRejection(err)
                        ? 'Connection request rejected by user'
                        : err?.message ?? 'Failed to connect wallet'
                );
            } finally {
                setIsConnecting(false);
            }
        },
        [externalNetwork, cleanupListeners, registerListeners]
    );

    /** Legacy direct-connect (falls back to Freighter for backwards compat) */
    const connect = useCallback(async () => {
        setIsConnecting(true);
        setError(null);

        try {
            const freighterId = WALLET_ID_MAP['freighter'];
            StellarWalletsKit.setWallet(freighterId);

            // Freighter check via original WalletService (keeps existing UX for non-selector flow)
            const isInstalled = await WalletService.isInstalled();
            if (!isInstalled) {
                throw new Error('Freighter wallet is not installed');
            }

            const { address } = await StellarWalletsKit.fetchAddress();
            if (!address) throw new Error('Connection request rejected by user');

            const success = await updateWalletState('freighter');
            if (!success) {
                if (!isPermissionRejection(new Error(error ?? ''))) {
                    // updateWalletState already surfaced a specific error when relevant
                }
                throw new Error('Connection request rejected by user');
            }

            activeProviderRef.current = freighterId;

            try {
                analytics.track('wallet_connect_initiated', { method: 'freighter' });
            } catch {}
        } catch (err: any) {
            setError(
                isPermissionRejection(err)
                    ? 'Connection request rejected by user'
                    : err?.message || 'Failed to connect wallet'
            );
        } finally {
            setIsConnecting(false);
        }
    }, [updateWalletState, error]);

    // Auto-reconnect on mount from persisted state
    useEffect(() => {
        if (isInitializedRef.current) return;
        isInitializedRef.current = true;

        const wasConnected = localStorage.getItem(WALLET_CONNECTED_KEY) === 'true';
        if (!wasConnected) {
            setIsRestoring(false);
            return;
        }

        const persisted = loadPersistedWalletState();

        // Never restore a remembered wallet on the wrong Stellar network (#2504).
        if (persisted && persisted.network !== externalNetwork) {
            clearWalletState();
            setError(
                `Remembered wallet was connected on ${persisted.network}; reconnect on ${externalNetwork} to continue.`
            );
            setIsRestoring(false);
            return;
        }

        if (persisted) {
            setWallet({
                connected: true,
                address: persisted.address,
                network: persisted.network,
                walletType: persisted.walletType,
            });
        }

        (async () => {
            if (persisted?.walletType) {
                const id = WALLET_ID_MAP[persisted.walletType];
                if (id) {
                    StellarWalletsKit.setWallet(id);
                    activeProviderRef.current = id;
                }
            }

            const success = await updateWalletState(persisted?.walletType);
            if (!success) {
                clearWalletState();
            }
        })()
            .catch(() => {
                clearWalletState();
            })
            .finally(() => setIsRestoring(false));
    }, [updateWalletState, externalNetwork]);

    return {
        wallet,
        connect,
        connectWithWallet,
        openSelector,
        closeSelector,
        isSelectorOpen,
        disconnect,
        isConnecting,
        isRestoring,
        error,
        networkMismatchWarning,
    };
};
