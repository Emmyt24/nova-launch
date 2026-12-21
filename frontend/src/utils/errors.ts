import type { AppError } from '../types';
import { ErrorCode } from '../types';
import { LoggingService } from '../services/logging';
import type { ErrorContext } from '../services/logging';
import { decodeSimulationError } from '../services/stellarErrors';
import type { SimulationDecodeResult } from '../services/stellarErrors';

export type { SimulationDecodeResult };

/**
 * Convert a Soroban simulation failure into a user-facing AppError.
 * Preserves raw debug detail separately from the UI message.
 */
export function simulationFailureToAppError(simulationResponse: any): AppError & { debugDetail: string } {
    const decoded = decodeSimulationError(simulationResponse);
    return {
        code: decoded.code,
        message: decoded.userMessage,
        details: decoded.retrySuggestion,
        debugDetail: decoded.debugDetail,
    };
}

/**
 * Error handling utilities
 */

/**
 * Error messages aligned with docs/CONTRACT_ERROR_MATRIX.md
 * These messages must not drift independently from error codes
 */
export const ERROR_MESSAGES: Record<ErrorCode, string> = {
    [ErrorCode.WALLET_NOT_CONNECTED]: 'Please connect your wallet to continue',
    [ErrorCode.INSUFFICIENT_BALANCE]: 'Insufficient XLM balance for transaction fees',
    [ErrorCode.INVALID_INPUT]: 'Please check your input and try again',
    [ErrorCode.IPFS_UPLOAD_FAILED]: 'Failed to upload image to IPFS. Please try again',
    [ErrorCode.TRANSACTION_FAILED]: 'Transaction failed. Please try again',
    [ErrorCode.WALLET_REJECTED]: 'Transaction was cancelled',
    [ErrorCode.NETWORK_ERROR]: 'Network error. Please check your connection',
    [ErrorCode.SIMULATION_FAILED]: 'Transaction simulation failed',
    [ErrorCode.CONTRACT_ERROR]: 'Smart contract error occurred',
    [ErrorCode.TIMEOUT_ERROR]: 'Transaction confirmation timeout',
    [ErrorCode.ACCOUNT_NOT_FOUND]: 'Account not found on network',
    [ErrorCode.INVALID_SIGNATURE]: 'Invalid transaction signature',
    [ErrorCode.BURN_FAILED]: 'Token burn operation failed',
    [ErrorCode.INVALID_AMOUNT]: 'Invalid amount specified',
    [ErrorCode.UNAUTHORIZED]: 'You are not authorized to perform this action',
};

/**
 * Recovery suggestions aligned with docs/CONTRACT_ERROR_MATRIX.md
 */
export const ERROR_RECOVERY_SUGGESTIONS: Record<ErrorCode, string> = {
    [ErrorCode.WALLET_NOT_CONNECTED]: 'Install Freighter extension and connect your wallet',
    [ErrorCode.INSUFFICIENT_BALANCE]: 'Add more XLM to your wallet and try again',
    [ErrorCode.INVALID_INPUT]: 'Review all fields and fix validation errors',
    [ErrorCode.IPFS_UPLOAD_FAILED]: 'Use a smaller image or reduce metadata size',
    [ErrorCode.TRANSACTION_FAILED]: 'Review transaction details and try again',
    [ErrorCode.WALLET_REJECTED]: 'Try again and approve the transaction in your wallet',
    [ErrorCode.NETWORK_ERROR]: 'Check your internet connection and try again',
    [ErrorCode.SIMULATION_FAILED]: 'Check your parameters and try again',
    [ErrorCode.CONTRACT_ERROR]: 'Please try again or contact support',
    [ErrorCode.TIMEOUT_ERROR]: 'The network may be congested. Try again in a few moments',
    [ErrorCode.ACCOUNT_NOT_FOUND]: 'Ensure your wallet is funded with XLM',
    [ErrorCode.INVALID_SIGNATURE]: 'Re-sign with the connected wallet and retry',
    [ErrorCode.BURN_FAILED]: 'Verify burn parameters and try again',
    [ErrorCode.INVALID_AMOUNT]: 'Enter a valid amount and try again',
    [ErrorCode.UNAUTHORIZED]: 'You do not have permission for this operation',
};

export type ErrorSeverity = 'low' | 'medium' | 'high';

/**
 * Sanitized IPFS failure categories.
 * These are intentionally coarse so that raw provider responses (which may
 * contain request bodies, tokens, or internal diagnostics) never reach the UI
 * or logs.
 */
export type IpfsErrorCategory =
    | 'auth'
    | 'rate_limit'
    | 'payload_too_large'
    | 'timeout'
    | 'provider_unavailable'
    | 'invalid_response'
    | 'unknown';

export interface IpfsErrorMessages {
    message: string;
    recoverySuggestion: string;
}

const IPFS_ERROR_MESSAGES: Record<IpfsErrorCategory, IpfsErrorMessages> = {
    auth: {
        message: 'IPFS upload was rejected by the storage provider. Please try again later',
        recoverySuggestion: 'The upload service is temporarily unavailable. Retry in a few moments or contact support',
    },
    rate_limit: {
        message: 'Too many IPFS uploads right now. Please wait a moment and try again',
        recoverySuggestion: 'Wait a few seconds before retrying the upload',
    },
    payload_too_large: {
        message: 'The file is too large to upload to IPFS',
        recoverySuggestion: 'Use a smaller image or reduce metadata size, then try again',
    },
    timeout: {
        message: 'The IPFS upload timed out. Please try again',
        recoverySuggestion: 'Check your internet connection and retry the upload',
    },
    provider_unavailable: {
        message: 'The IPFS storage provider is currently unavailable. Please try again',
        recoverySuggestion: 'Retry in a few moments. If the problem persists, contact support',
    },
    invalid_response: {
        message: 'The IPFS upload returned an unexpected response. Please try again',
        recoverySuggestion: 'Retry the upload. If the problem persists, contact support',
    },
    unknown: {
        message: ERROR_MESSAGES[ErrorCode.IPFS_UPLOAD_FAILED],
        recoverySuggestion: ERROR_RECOVERY_SUGGESTIONS[ErrorCode.IPFS_UPLOAD_FAILED],
    },
};

/**
 * Error raised for IPFS failures. Only carries a sanitized category and a
 * stable user-facing message — never raw provider response bodies or secrets.
 */
export class IpfsError extends Error {
    readonly category: IpfsErrorCategory;
    readonly code: ErrorCode;
    readonly recoverySuggestion: string;

    constructor(category: IpfsErrorCategory) {
        const resolved = IPFS_ERROR_MESSAGES[category] ?? IPFS_ERROR_MESSAGES.unknown;
        super(resolved.message);
        this.name = 'IpfsError';
        this.category = category;
        this.code = ErrorCode.IPFS_UPLOAD_FAILED;
        this.recoverySuggestion = resolved.recoverySuggestion;
    }
}

/**
 * Create a sanitized IPFS error for a known failure category.
 * The returned error never embeds provider response details.
 */
export function createIpfsError(category: IpfsErrorCategory): IpfsError {
    return new IpfsError(category);
}

export function isIpfsError(error: unknown): error is IpfsError {
    return error instanceof IpfsError;
}

/**
 * Map an HTTP status code from the IPFS provider to a sanitized category.
 */
export function ipfsCategoryFromStatus(status: number): IpfsErrorCategory {
    if (status === 401 || status === 403) return 'auth';
    if (status === 413) return 'payload_too_large';
    if (status === 429) return 'rate_limit';
    if (status === 408 || status === 504) return 'timeout';
    if (status >= 500) return 'provider_unavailable';
    if (status >= 400) return 'invalid_response';
    return 'unknown';
}
=======

export interface HandledError extends AppError {
    severity: ErrorSeverity;
    recoverySuggestion: string;
    troubleshootingUrl: string;
}

/**
 * Base URL for the deployment troubleshooting FAQ.
 * Anchors are derived from stable error codes only — never from raw error
 * messages or provider payloads.
 */
export const TROUBLESHOOTING_DOCS_URL = 'docs/user-guides/troubleshooting-faq.md';

/**
 * Build a link to the troubleshooting FAQ entry for a given error code.
 * Falls back to the FAQ top-level page when no code is supplied.
 */
export function getTroubleshootingUrl(code?: ErrorCode): string {
    if (!code) {
        return TROUBLESHOOTING_DOCS_URL;
    }
    const anchor = String(code).toLowerCase().replace(/[^a-z0-9]+/g, '-');
    return `${TROUBLESHOOTING_DOCS_URL}#${anchor}`;
}

let globalErrorListenersAttached = false;

export class ErrorHandler {
    static handle(error: Error, context?: ErrorContext): void {
        const severity = this.resolveSeverity(error);
        this.log(error, severity, context);
        this.report(error, context);
    }

    static log(error: Error, severity: ErrorSeverity, context?: ErrorContext): void {
        LoggingService.logError(error, severity, context);
    }

    static report(error: Error, context?: ErrorContext): void {
        LoggingService.reportToMonitoring(error, context);
    }

    static getUserMessage(error: Error): string {
        const appError = this.toAppError(error);
        return appError.details ? `${appError.message}: ${appError.details}` : appError.message;
    }

    static getRecoverySuggestion(error: Error): string {
        if (error instanceof IpfsError) {
            return error.recoverySuggestion;
        }
        const appError = this.toAppError(error);
        return (ERROR_RECOVERY_SUGGESTIONS as Record<string, string>)[appError.code] || 'Please try again.';
    }

    static toHandledError(error: unknown): HandledError {
        const normalizedError = toNativeError(error);
        const appError = this.toAppError(normalizedError);

        return {
            ...appError,
            severity: this.resolveSeverity(normalizedError),
            recoverySuggestion: this.getRecoverySuggestion(normalizedError),
            troubleshootingUrl: getTroubleshootingUrl(appError.code),
        };
    }

    private static toAppError(error: Error): AppError {
        if (error instanceof IpfsError) {
            return createError(error.code, error.message);
        }

        const loweredMessage = error.message.toLowerCase();

        if (loweredMessage.includes('wallet') && loweredMessage.includes('connect')) {
            return createError(ErrorCode.WALLET_NOT_CONNECTED, error.message);
        }

        if (loweredMessage.includes('insufficient') || loweredMessage.includes('balance')) {
            return createError(ErrorCode.INSUFFICIENT_BALANCE, error.message);
        }

        if (loweredMessage.includes('network') || loweredMessage.includes('fetch')) {
            return createError(ErrorCode.NETWORK_ERROR, error.message);
        }

        if (loweredMessage.includes('timeout')) {
            return createError(ErrorCode.TIMEOUT_ERROR, error.message);
        }

        if (loweredMessage.includes('reject') || loweredMessage.includes('decline')) {
            return createError(ErrorCode.WALLET_REJECTED, error.message);
        }

        if (loweredMessage.includes('simulation')) {
            return createError(ErrorCode.SIMULATION_FAILED, error.message);
        }

        if (loweredMessage.includes('ipfs')) {
            return createError(ErrorCode.IPFS_UPLOAD_FAILED, error.message);
        }

        return createError(ErrorCode.TRANSACTION_FAILED, error.message);
    }

    private static resolveSeverity(error: Error): ErrorSeverity {
        const loweredMessage = error.message.toLowerCase();

        if (loweredMessage.includes('timeout') || loweredMessage.includes('network')) {
            return 'medium';
        }

        if (loweredMessage.includes('failed') || loweredMessage.includes('critical')) {
            return 'high';
        }

        return 'low';
    }
}

export function setupGlobalErrorHandling(): void {
    if (globalErrorListenersAttached || typeof window === 'undefined') {
        return;
    }

    globalErrorListenersAttached = true;
    LoggingService.init();

    window.addEventListener('error', (event) => {
        const error = event.error instanceof Error
            ? event.error
            : new Error(event.message || 'Unhandled script error');

        ErrorHandler.handle(error, {
            action: 'window.error',
            feature: 'global-runtime',
            metadata: {
                filename: event.filename,
                line: event.lineno,
                column: event.colno,
            },
        });
    });

    window.addEventListener('unhandledrejection', (event) => {
        const error = toNativeError(event.reason);
        ErrorHandler.handle(error, {
            action: 'window.unhandledrejection',
            feature: 'global-runtime',
        });
    });
}

export function createError(code: ErrorCode, details?: string): AppError {
    return {
        code,
        message: ERROR_MESSAGES[code],
        details,
    };
}

export function isAppError(error: unknown): error is AppError {
    return (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        'message' in error
    );
}

export function getErrorMessage(error: unknown): string {
    const nativeError = toNativeError(error);
    return ErrorHandler.getUserMessage(nativeError);
}

function toNativeError(error: unknown): Error {
    if (error instanceof IpfsError) {
        return error;
    }
    if (isAppError(error)) {
        return new Error(error.details ? `${error.message}: ${error.details}` : error.message);
    }
    if (error instanceof Error) {
        return error;
    }
    if (typeof error === 'string') {
        return new Error(error);
    }
    return new Error('An unknown error occurred');
}
