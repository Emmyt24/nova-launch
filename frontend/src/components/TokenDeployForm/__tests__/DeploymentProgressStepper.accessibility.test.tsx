import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DeploymentProgressStepper } from '../DeploymentProgressStepper';
import { deriveDeploySteps } from '../../../utils/deploySteps';

describe('DeploymentProgressStepper announcements', () => {
    it('announces each active deployment step as progress advances', () => {
        const { rerender } = render(
            <DeploymentProgressStepper
                steps={deriveDeploySteps({ currentStep: 'build', failedStep: null })}
                network="testnet"
            />
        );

        const status = screen.getByRole('status');
        expect(status).toHaveTextContent(/^Build: Preparing and simulating the deployment transaction$/);

        rerender(
            <DeploymentProgressStepper
                steps={deriveDeploySteps({ currentStep: 'sign', failedStep: null })}
                network="testnet"
            />
        );

        expect(status).toHaveTextContent(/^Sign: Approve the transaction in your wallet$/);
    });

    it('announces a failed step and does not announce an upcoming step', () => {
        render(
            <DeploymentProgressStepper
                steps={deriveDeploySteps({ currentStep: 'submit', failedStep: 'submit' })}
                network="testnet"
            />
        );

        expect(screen.getByRole('status')).toHaveTextContent('Submit step failed.');
        expect(screen.getByRole('alert')).toHaveTextContent('Submit failed');
    });
});
