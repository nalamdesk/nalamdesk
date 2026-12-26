import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
import type { RazorpayKeys } from './razorpay.js';

const CACHE_MS = 5 * 60 * 1000;

export interface KeyNames {
    keyId: string;
    keySecret: string;
    webhookSecret: string;
}

/**
 * The Razorpay keys from Parameter Store, kept five minutes, so changing
 * accounts takes no redeploy. Null until staff have made them. Production takes
 * only live keys, so a test payment cannot turn on a real plan, and every other
 * stage takes only test keys, so it cannot take real money.
 */
export function parameterKeys(names: KeyNames, live: boolean, client: Pick<SSMClient, 'send'> = new SSMClient({}),
    nowMs: () => number = Date.now): () => Promise<RazorpayKeys | null> {
    let cached: { keys: RazorpayKeys | null; at: number } | undefined;
    return async () => {
        if (cached && nowMs() - cached.at < CACHE_MS) return cached.keys;
        const result = await client.send(new GetParametersCommand({ Names: Object.values(names), WithDecryption: true }));
        const values = new Map((result.Parameters ?? []).map((p) => [p.Name, String(p.Value ?? '').trim()]));
        const keyId = values.get(names.keyId) ?? '';
        const keySecret = values.get(names.keySecret) ?? '';
        const webhookSecret = values.get(names.webhookSecret);
        const usable = keyId.startsWith(live ? 'rzp_live_' : 'rzp_test_') && !!keySecret;
        cached = { keys: usable ? { keyId, keySecret, ...(webhookSecret ? { webhookSecret } : {}) } : null, at: nowMs() };
        return cached.keys;
    };
}
