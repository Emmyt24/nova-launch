import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DeploymentResult, TokenDeployParams, WalletState } from '../../types';
import { useTokenDeploy } from '../../hooks/useTokenDeploy';
import { useFactoryFees } from '../../hooks/useFactoryFees';
import { getDeploymentFeeBreakdown } from '../../utils/feeCalculation';
import { useFactoryState } from '../../hooks/useFactoryState';
import { formatXLM, truncateAddress } from '../../utils/formatting';
import { BasicInfoStep, type BasicInfoData } from './BasicInfoStep';
import { TemplateSelector } from './TemplateSelector';
import { FeeDisplay } from './FeeDisplay';
import { Button, CopyButton, LoadingButton } from '../UI';
import { analytics } from '../../services/analytics';
import { Input } from '../UI/Input';
import type { TokenTemplate } from '../../config/tokenTemplates';
import { useErrorContext } from '../../providers/ErrorContextProvider';
import { ACTIVE_NETWORK } from '../../config/stellar';
import { deriveDeploySteps } from '../../utils/deploySteps';
import { DeploymentProgressStepper } from './DeploymentProgressStepper';
import { DeploymentRecoveryBanner } from './DeploymentRecoveryBanner';
import type { DeploymentCheckpoint } from '../../services/DeploymentRecoveryStorage';

interface TokenDeployFormProps {
    wallet: WalletState;
    onConnectWallet: () => Promise<void>;
    isConnectingWallet: boolean;
}

type FormStep = 'template' | 'basic' | 'review';
const DRAFT_KEY = 'nova_token_deploy_draft';
type SafeDraft = Omit<BasicInfoData, 'adminWallet'>;

function loadDraft(): SafeDraft | null {
    try {
        const value = localStorage.getItem(DRAFT_KEY);
        return value ? JSON.parse(value) as SafeDraft : null;
    } catch {
        return null;
    }
}

export function TokenDeployForm({
    wallet,
    onConnectWallet,
    isConnectingWallet,
}: TokenDeployFormProps) {
    const [step, setStep] = useState<FormStep>('template');
    const [basicInfo, setBasicInfo] = useState<BasicInfoData | null>(null);
    const [selectedTemplate, setSelectedTemplate] = useState<TokenTemplate | null>(null);
    const [templateDefaults, setTemplateDefaults] = useState<Omit<BasicInfoData, 'adminWallet'> | null>(null);
    const [metadataDescription, setMetadataDescription] = useState('');
    const [metadataImage, setMetadataImage] = useState<File | null>(null);
    const [localError, setLocalError] = useState<string | null>(null);
    const [result, setResult] = useState<DeploymentResult | null>(null);
    const [recoveryMetadataUri, setRecoveryMetadataUri] = useState<string | null>(null);
    const [showRecoveryBanner, setShowRecoveryBanner] = useState(true);
    const [draft, setDraft] = useState<SafeDraft | null>(loadDraft);

    useEffect(() => {
        if (!draft) return;
        const timer = window.setTimeout(() => localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)), 400);
        return () => window.clearTimeout(timer);
    }, [draft]);

    const updateDraft = useCallback((data: BasicInfoData) => {
        const { adminWallet: _excluded, ...safeDraft } = data;
        setDraft(safeDraft);
    }, []);

    const { baseFee, metadataFee, loading: feesLoading, error: feesError, isFallback, refresh: refreshFees } =
        useFactoryFees(wallet.network);

    const {
        deploy,
        reset,
        resume,
        status,
        isDeploying,
        error,
        deployStep,
        failedStep,
        indexStatus,
        txHash,
        monitorStatus,
        monitorProgress,
    } = useTokenDeploy(wallet, { baseFee, metadataFee });

    const deploySteps = useMemo(
        () =>
            deriveDeploySteps({
                currentStep: deployStep,
                failedStep,
                monitorStatus,
                monitorProgress,
                indexStatus,
                uploadingMetadata: status === 'uploading',
            }),
        [deployStep, failedStep, monitorStatus, monitorProgress, indexStatus, status]
    );
    const showStepFailure = status === 'error' && failedStep !== null;

    const { setTxContext } = useErrorContext();
    
    const { isPaused, loading: pauseLoading, error: pauseError, refresh: refreshPauseState } = 
        useFactoryState({ network: wallet.network, pollingInterval: 30000 });

    const hasNewMetadataInput = Boolean(metadataDescription.trim() || metadataImage);
    const hasMetadataInput = hasNewMetadataInput || Boolean(recoveryMetadataUri);
    const hasNetworkMismatch = wallet.connected && wallet.network !== ACTIVE_NETWORK;
    const isRecoveredTxInProgress = Boolean(txHash) && status !== 'error' && !result;
    const feeBreakdown = useMemo(
        () => getDeploymentFeeBreakdown(hasMetadataInput, baseFee, metadataFee),
        [hasMetadataInput, baseFee, metadataFee]
    );

    const handleBasicNext = (data: BasicInfoData) => {
        if (
            recoveryMetadataUri &&
            basicInfo &&
            (basicInfo.name !== data.name ||
                basicInfo.symbol !== data.symbol ||
                basicInfo.decimals !== data.decimals ||
                basicInfo.initialSupply !== data.initialSupply ||
                basicInfo.adminWallet !== data.adminWallet)
        ) {
            setRecoveryMetadataUri(null);
        }
        setBasicInfo(data);
        setStep('review');
        setResult(null);
        setLocalError(null);
        reset();
    };

    const handleRecoveryResume = (checkpoint: DeploymentCheckpoint) => {
        setShowRecoveryBanner(false);
        setBasicInfo({ ...checkpoint.formData });
        setSelectedTemplate(null);
        setTemplateDefaults(null);
        setMetadataDescription('');
        setMetadataImage(null);
        setRecoveryMetadataUri(
            checkpoint.ipfsCid ? `ipfs://${checkpoint.ipfsCid}` : null
        );
        setLocalError(null);
        setResult(null);
        setStep('review');
        resume?.(checkpoint);
    };

    const handleRecoveryDiscard = () => {
        setShowRecoveryBanner(false);
        setRecoveryMetadataUri(null);
        reset();
    };

    const handleDeploy = async () => {
        if (!basicInfo) {
            return;
        }

        if (!wallet.connected || !wallet.address) {
            setLocalError('Connect your wallet before deploying.');
            return;
        }

        if (wallet.address !== basicInfo.adminWallet) {
            setLocalError('Admin wallet must match the connected wallet address.');
            return;
        }

        if (hasNewMetadataInput && (!metadataImage || !metadataDescription.trim())) {
            setLocalError('Provide both metadata image and description, or leave both empty.');
            return;
        }

        setLocalError(null);

        const params: TokenDeployParams = {
            ...basicInfo,
            metadata: hasNewMetadataInput
                ? {
                    image: metadataImage as File,
                    description: metadataDescription.trim(),
                }
                : undefined,
            metadataUri:
                !hasNewMetadataInput && recoveryMetadataUri
                    ? recoveryMetadataUri
                    : undefined,
        };

        // So a render error during the deploy confirmation step is reported
        // with the Stellar context that was in flight, not a blank slate.
        setTxContext({
            walletAddress: wallet.address,
            network: wallet.network,
            route: window.location.pathname,
        });

        try {
            try {
                analytics.track('deploy_button_click', { network: wallet.network });
            } catch {}

            const deployment = await deploy(params);
            setTxContext({ txHash: deployment.transactionHash });
            setResult(deployment);
            localStorage.removeItem(DRAFT_KEY);
            setDraft(null);
        } catch {
            setResult(null);
        }
    };

    const handleRetry = async () => {
        reset();
        try {
            analytics.track('deploy_retry', { network: wallet.network });
        } catch {}
        await handleDeploy();
    };

    const resetForm = () => {
        setStep('template');
        setBasicInfo(null);
        setSelectedTemplate(null);
        setTemplateDefaults(null);
        setMetadataDescription('');
        setMetadataImage(null);
        setRecoveryMetadataUri(null);
        setLocalError(null);
        setResult(null);
        reset();
        try {
            analytics.track('deploy_another_reset');
        } catch {}
    };

    const handleTemplateSelect = (defaults: Omit<BasicInfoData, 'adminWallet'>, template: TokenTemplate) => {
        setTemplateDefaults(defaults);
        setSelectedTemplate(template);
        setStep('basic');
        try {
            analytics.track('template_selected', { templateId: template.id });
        } catch {}
    };

    const handleTemplateSkip = () => {
        setTemplateDefaults(null);
        setSelectedTemplate(null);
        setStep('basic');
        try {
            analytics.track('template_skipped');
        } catch {}
    };

    if (result && status === 'success') {
        return (
            <div className="space-y-6" data-testid="deployment-success">
                <div className="rounded-lg border border-green-200 bg-green-50 p-4">
                    <h3 className="text-lg font-semibold text-green-800">Token Deployed</h3>
                    <p className="mt-2 text-sm text-green-700">
                        Deployment completed successfully on {wallet.network}.
                    </p>
                </div>

                <DeploymentProgressStepper
                    steps={deploySteps}
                    network={wallet.network}
                    txHash={txHash ?? result.transactionHash}
                />

                <div className="space-y-3 rounded-lg border border-gray-200 p-4">
                    <div>
                        <p className="text-xs uppercase tracking-wide text-gray-500">Token Address</p>
                        <p className="break-all text-sm font-medium text-gray-900">{result.tokenAddress}</p>
                        <CopyButton value={result.tokenAddress} label="Copy token address" />
                    </div>
                    <div>
                        <p className="text-xs uppercase tracking-wide text-gray-500">Transaction Hash</p>
                        <p className="break-all text-sm text-gray-900">{result.transactionHash}</p>
                        <CopyButton value={result.transactionHash} label="Copy transaction hash" />
                    </div>
                    <div>
                        <p className="text-xs uppercase tracking-wide text-gray-500">Total Fee</p>
                        <p className="text-sm text-gray-900">{formatXLM(feeBreakdown.totalFee)} XLM</p>
                    </div>
                </div>

                <Button onClick={resetForm} className="w-full">
                    Deploy Another Token
                </Button>
            </div>
        );
    }

    if (step === 'template') {
        return (
            <div data-tutorial="token-form">
                {showRecoveryBanner && (
                    <DeploymentRecoveryBanner
                        onResume={handleRecoveryResume}
                        onDiscard={handleRecoveryDiscard}
                    />
                )}
                {draft && (
                    <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
                        <p>A saved deployment draft is available.</p>
                        <div className="mt-2 flex gap-2">
                            <Button size="sm" onClick={() => setStep('basic')}>Restore draft</Button>
                            <Button size="sm" variant="outline" onClick={() => { localStorage.removeItem(DRAFT_KEY); setDraft(null); }}>Discard</Button>
                        </div>
                    </div>
                )}
                <TemplateSelector
                    onSelect={handleTemplateSelect}
                    onSkip={handleTemplateSkip}
                    selectedId={selectedTemplate?.id}
                />
            </div>
        );
    }

    if (step === 'basic') {
        const defaults = templateDefaults
            ? {
                name: basicInfo?.name ?? templateDefaults.name,
                symbol: basicInfo?.symbol ?? templateDefaults.symbol,
                decimals: basicInfo?.decimals ?? templateDefaults.decimals,
                initialSupply: basicInfo?.initialSupply ?? templateDefaults.initialSupply,
                adminWallet: basicInfo?.adminWallet ?? wallet.address ?? '',
              }
            : wallet.address
            ? {
                name: basicInfo?.name || '',
                symbol: basicInfo?.symbol || '',
                decimals: basicInfo?.decimals ?? 7,
                initialSupply: basicInfo?.initialSupply || '',
                adminWallet: basicInfo?.adminWallet || wallet.address,
              }
            : basicInfo || undefined;
        const draftDefaults = draft ? { ...draft, adminWallet: wallet.address ?? '' } : defaults;

        return (
            <div data-tutorial="token-form">
                {showRecoveryBanner && (
                    <DeploymentRecoveryBanner
                        onResume={handleRecoveryResume}
                        onDiscard={handleRecoveryDiscard}
                    />
                )}
                {selectedTemplate && (
                    <div className="mb-4 flex items-center justify-between rounded-lg bg-blue-50 border border-blue-200 px-3 py-2 text-sm">
                        <span className="text-blue-700">
                            Template: <strong>{selectedTemplate.label}</strong>
                        </span>
                        <button
                            type="button"
                            onClick={() => setStep('template')}
                            className="text-xs text-blue-500 hover:text-blue-700 underline focus:outline-none"
                            aria-label="Change template"
                        >
                            Change
                        </button>
                    </div>
                )}
                <BasicInfoStep
                    onNext={handleBasicNext}
                    initialData={draftDefaults}
                    onChange={updateDraft}
                />
            </div>
        );
    }

    return (
        <div className="space-y-6">
            {showRecoveryBanner && (
                <DeploymentRecoveryBanner
                    onResume={handleRecoveryResume}
                    onDiscard={handleRecoveryDiscard}
                />
            )}
            <div className="rounded-lg border border-gray-200 bg-gray-50 p-4">
                <h3 className="text-base font-semibold text-gray-900">Review & Deploy</h3>
                <p className="mt-2 text-sm text-gray-600">
                    Wallet:{' '}
                    {wallet.connected && wallet.address
                        ? `${truncateAddress(wallet.address)} (${wallet.network})`
                        : 'Not connected'}
                </p>
                {selectedTemplate && (
                    <p className="mt-1 text-xs text-blue-600">
                        Based on: <strong>{selectedTemplate.label}</strong>
                    </p>
                )}
            </div>

            {isPaused && !pauseLoading && (
                <div className="rounded-lg border border-orange-200 bg-orange-50 p-4">
                    <div className="flex items-start">
                        <div className="flex-shrink-0">
                            <svg className="h-5 w-5 text-orange-400" viewBox="0 0 20 20" fill="currentColor">
                                <path fillRule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clipRule="evenodd" />
                            </svg>
                        </div>
                        <div className="ml-3 flex-1">
                            <h3 className="text-sm font-medium text-orange-800">Protocol Maintenance</h3>
                            <p className="mt-2 text-sm text-orange-700">
                                The factory contract on <span className="font-semibold">{wallet.network}</span> is currently paused for maintenance. 
                                Token deployment and admin actions are temporarily disabled.
                            </p>
                            <p className="mt-2 text-sm text-orange-700">
                                Please check back later or contact support for more information.
                            </p>
                            <button
                                onClick={() => void refreshPauseState()}
                                className="mt-3 text-sm font-medium text-orange-800 hover:text-orange-900 underline"
                            >
                                Check Status Again
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {pauseError && !pauseLoading && (
                <div className="rounded-lg border border-yellow-200 bg-yellow-50 p-4">
                    <p className="text-sm text-yellow-800">
                        Unable to verify protocol status. You may proceed, but deployment might fail if the protocol is paused.
                    </p>
                    <button
                        onClick={() => void refreshPauseState()}
                        className="mt-2 text-sm font-medium text-yellow-800 hover:text-yellow-900 underline"
                    >
                        Retry Status Check
                    </button>
                </div>
            )}

            {!wallet.connected ? (
                <div className="rounded-lg border border-yellow-200 bg-yellow-50 p-4">
                    <p className="text-sm text-yellow-800">Connect your wallet to continue deployment.</p>
                    <Button
                        className="mt-3"
                        onClick={() => void onConnectWallet()}
                        loading={isConnectingWallet}
                    >
                        Connect Wallet
                    </Button>
                </div>
            ) : null}

            {hasNetworkMismatch && (
                <div className="rounded-lg border border-red-300 bg-red-50 p-4 text-sm text-red-800" role="alert">
                    Wallet network is <strong>{wallet.network}</strong>, but Nova Launch is configured for <strong>{ACTIVE_NETWORK}</strong>. Switch networks before deploying.
                </div>
            )}

            <div className="space-y-4 rounded-lg border border-gray-200 p-4">
                <h4 className="font-medium text-gray-900">Optional Metadata</h4>
                {recoveryMetadataUri && !hasNewMetadataInput ? (
                    <p className="rounded border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-800">
                        Previously uploaded metadata will be reused for this deployment.
                    </p>
                ) : null}
                <Input
                    value={metadataDescription}
                    onChange={(event) => {
                        const v = event.target.value;
                        setMetadataDescription(v);
                        try {
                            if (v.trim()) analytics.track('metadata_description_added', { length: v.length });
                        } catch {}
                    }}
                    label="Description"
                    placeholder="Describe your token"
                    maxLength={500}
                />
                <div>
                    <label className="mb-1 block text-sm font-medium text-gray-700">Token Image</label>
                    <input
                        type="file"
                        accept="image/png,image/jpeg,image/jpg,image/svg+xml"
                        onChange={(event) => {
                            const file = event.target.files?.[0] ?? null;
                            setMetadataImage(file);
                            try {
                                if (file) analytics.track('metadata_image_added', { size: file.size, type: file.type });
                            } catch {}
                        }}
                        className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                    />
                    <p className="mt-1 text-xs text-gray-500">PNG, JPG, SVG up to 5MB.</p>
                </div>
            </div>

            <FeeDisplay
                feeBreakdown={feeBreakdown}
                hasMetadata={hasMetadataInput}
                network={wallet.network}
                loading={feesLoading}
                error={feesError}
                isFallback={isFallback}
                onRetry={refreshFees}
            />

            {(isDeploying || showStepFailure || isRecoveredTxInProgress) ? (
                <DeploymentProgressStepper
                    steps={deploySteps}
                    network={wallet.network}
                    txHash={txHash}
                    errorMessage={showStepFailure && error ? error.message : undefined}
                    onRetry={showStepFailure ? () => void handleRetry() : undefined}
                    retryDisabled={isDeploying}
                />
            ) : null}

            {status === 'error' && error && !showStepFailure ? (
                <div className="mb-4 p-4 bg-red-50 border border-red-200 rounded-md">
                    <h3 className="font-semibold text-red-800 mb-2">Deployment Failed</h3>
                    <p className="text-red-700 mb-3">{typeof error === 'string' ? error : error.message || 'An error occurred during deployment'}</p>
                    <button
                        onClick={() => void handleRetry()}
                        className="px-4 py-2 bg-red-600 text-white rounded hover:bg-red-700 transition-colors"
                    >
                        Retry Deployment
                    </button>
                </div>
            ) : null}

            {localError ? (
                <div className="mb-4 p-4 bg-red-50 border border-red-200 rounded-md text-red-700">
                    {typeof localError === 'string' ? localError : 'An error occurred'}
                </div>
            ) : null}

            <div className="flex gap-3">
                <Button 
                    variant="outline" 
                    onClick={() => setStep('basic')} 
                    className="w-full"
                    disabled={isDeploying || isRecoveredTxInProgress}
                >
                    Back
                </Button>
                <LoadingButton
                    onClick={() => void handleDeploy()}
                    loading={isDeploying}
                    loadingText={status === 'uploading' ? 'Uploading...' : 'Deploying...'}
                    className="w-full"
                    disabled={
                        !wallet.connected ||
                        isPaused ||
                        pauseLoading ||
                        hasNetworkMismatch ||
                        isRecoveredTxInProgress
                    }
                    data-tutorial="deploy-button"
                    title={hasNetworkMismatch ? 'Switch the wallet to the app network' : isPaused ? 'Protocol is paused for maintenance' : undefined}
                >
                    {isPaused ? 'Protocol Paused' : 'Deploy Token'}
                </LoadingButton>
            </div>
        </div>
    );
}
