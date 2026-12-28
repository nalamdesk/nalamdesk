import prod from './config/prod.json' with { type: 'json' };
import test from './config/test.json' with { type: 'json' };

/**
 * What differs between the two clouds: `config/test.json` (the `sandbox` stage,
 * deployed from develop) and `config/prod.json` (`production`, from master).
 * Secrets, the account's role and its zone ID stay in the GitHub environment.
 */
export interface StageConfig {
    stage: 'sandbox' | 'production';
    zoneName: string;
    services: string[];
    /** Off until NHA approves NalamDesk for that ABDM environment. */
    abdm: { environment: 'sandbox' | 'production'; enabled: boolean };
    gatewayIssuer: string;
    autoApprove: boolean;
    planDefault: string;
    /** Addresses of the hosted app, whose pages call the relay and NalamBook from a browser; comma-separated. */
    webOrigins: string;
}

const SERVICES = ['relay', 'booking', 'backup', 'billing'];

export function stageConfig(stage: 'sandbox' | 'production'): StageConfig {
    const config = (stage === 'production' ? prod : test) as StageConfig;
    const unknown = config.services.filter((name) => !SERVICES.includes(name));
    if (unknown.length) throw new Error(`cloud/config: unknown service ${unknown.join(', ')}`);
    // The relay is the ABDM bridge.
    if (!config.abdm.enabled && config.services.includes('relay')) throw new Error(`cloud/config: ${stage} runs the relay with ABDM off.`);
    // Billing reads private backup's table name.
    if (config.services.includes('billing') && !config.services.includes('backup')) throw new Error(`cloud/config: billing needs backup on ${stage}.`);
    return config;
}
