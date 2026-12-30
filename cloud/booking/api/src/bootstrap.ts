import { DeleteItemCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createDeviceAuthenticator, DynamoDeviceRegistry, DynamoMailbox, DynamoNonceStore, IotDoorbell } from '@nalamdesk/cloud-shared';
import { Hono } from 'hono';
import { createOpsTokenVerifier } from '@nalamdesk/cloud-shared/ops-auth';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { GetParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';
import { createBookingApp, type BookingDeps } from './app.js';
import { DynamoAccountStore } from './dynamo.js';
import { googleClientId, googleSignIn } from './google.js';
import { dailyLimits, type DailyLimits } from './limits.js';
import type { LoginDeps } from './login.js';
import { SnsCodeSender } from './sms.js';
import { WhatsAppCodeSender, whatsAppConfig } from './whatsapp.js';
import type { ReviewDeps } from './directory.js';
import type { ActiveDevices, DeviceAuthenticator, Doorbell, Mailbox } from './ports.js';

export interface Adapters {
    devices?: DeviceAuthenticator;
    activeDevices?: ActiveDevices;
    mailbox?: Mailbox;
    doorbell?: Doorbell;
}

/** The signed-request verifier (#154), from the Core table names. */
export function deviceAuthenticatorFromEnv(env: NodeJS.ProcessEnv): DeviceAuthenticator | undefined {
    if (!env.DEVICES_TABLE || !env.NONCES_TABLE) return undefined;
    return createDeviceAuthenticator({
        audience: 'booking',
        devices: new DynamoDeviceRegistry(env.DEVICES_TABLE),
        nonces: new DynamoNonceStore(env.NONCES_TABLE)
    });
}

/** Consistent reads of a device's status in the Core devices table. */
export function activeDevicesFromEnv(env: NodeJS.ProcessEnv): ActiveDevices | undefined {
    if (!env.DEVICES_TABLE) return undefined;
    const registry = new DynamoDeviceRegistry(env.DEVICES_TABLE);
    return {
        isActive: async (deviceId, clinicId) => {
            const device = await registry.get(deviceId, { fresh: true });
            return device?.status === 'active' && device.clinicId === clinicId;
        }
    };
}

/**
 * The shared mailbox, put and remove. Booking bodies are far below the
 * mailbox's inline limit, so their items never have an S3 object and a
 * row delete removes them; that keeps the API's grant to DeleteItem.
 */
export function mailboxFromEnv(env: NodeJS.ProcessEnv, dynamo: Pick<DynamoDBClient, 'send'> = new DynamoDBClient({})): Mailbox | undefined {
    if (!env.MAILBOX_TABLE || !env.MAILBOX_BUCKET) return undefined;
    const table = env.MAILBOX_TABLE;
    const store = new DynamoMailbox({ table, bucket: env.MAILBOX_BUCKET, dynamo: dynamo as never });
    return {
        put: (item) => store.put(item),
        remove: async (clinicId, itemIds) => {
            for (const itemId of itemIds) {
                await dynamo.send(new DeleteItemCommand({ TableName: table, Key: { clinicId: { S: clinicId }, itemId: { S: itemId } } }));
            }
        }
    };
}

/** The review page's sign-in, on the ops user pool. Absent until Core publishes its app client. */
export function reviewFromEnv(env: NodeJS.ProcessEnv, send: typeof fetch = fetch): ReviewDeps | undefined {
    const { OPS_USER_POOL_ID: userPoolId, REVIEW_CLIENT_ID: clientId, OPS_AUTH_DOMAIN: authDomain } = env;
    if (!userPoolId || !clientId || !authDomain) return undefined;
    return {
        verify: createOpsTokenVerifier({ region: userPoolId.split('_')[0] as string, userPoolId, clientId }),
        clientId,
        authDomain,
        exchange: (body) => send(`https://${authDomain}/oauth2/token`, {
            method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body
        })
    };
}

/**
 * Patient login: on when the stack names its table and there is a way to sign in,
 * which is a complete Google or WhatsApp setting. SMS stays off unless
 * `LOGIN_SMS` is `sns`; the stack does not set it until the SMS sender is
 * registered (DLT).
 */
export function loginFromEnv(env: NodeJS.ProcessEnv, db: DynamoDBDocumentClient, whatsApp?: string, google?: string): LoginDeps | undefined {
    const config = whatsAppConfig(whatsApp);
    if (whatsApp && !config) console.warn(JSON.stringify({ msg: 'booking whatsapp setting ignored' }));
    const clientId = googleClientId(google);
    if (google && !clientId) console.warn(JSON.stringify({ msg: 'booking google setting ignored' }));
    const sender = config ? new WhatsAppCodeSender(config) : env.LOGIN_SMS === 'sns' ? new SnsCodeSender() : undefined;
    if (!env.BOOKING_ACCOUNTS_TABLE || (!sender && !clientId)) return undefined;
    return {
        store: new DynamoAccountStore(db, env.BOOKING_ACCOUNTS_TABLE),
        ...(sender ? { sender } : {}),
        ...(clientId ? { google: googleSignIn(clientId) } : {})
    };
}

/**
 * A setting kept by hand in Parameter Store, which may not exist. Any other
 * failure stops start-up, as for the phone pepper.
 */
export async function optionalParameter(name: string | undefined, ssm: Pick<SSMClient, 'send'>): Promise<string | undefined> {
    if (!name) return undefined;
    try {
        return (await ssm.send(new GetParameterCommand({ Name: name }))).Parameter?.Value;
    } catch (error) {
        if ((error as Error).name !== 'ParameterNotFound') throw error;
        return undefined;
    }
}

/** The deployment's own daily caps. */
export async function dailyLimitsFromEnv(env: NodeJS.ProcessEnv, ssm: Pick<SSMClient, 'send'>): Promise<DailyLimits> {
    const { limits, ignored } = dailyLimits(await optionalParameter(env.BOOKING_LIMITS_PARAM, ssm));
    if (ignored.length) console.warn(JSON.stringify({ msg: 'booking limits ignored', names: ignored }));
    return limits;
}

/** Every adapter the environment names: the verifier, the mailbox and the doorbell (#155). */
export function adaptersFromEnv(env: NodeJS.ProcessEnv): Adapters {
    return {
        devices: deviceAuthenticatorFromEnv(env),
        activeDevices: activeDevicesFromEnv(env),
        mailbox: mailboxFromEnv(env),
        doorbell: env.IOT_DATA_ENDPOINT && env.DOORBELL_TOPIC_PREFIX ? new IotDoorbell(env.IOT_DATA_ENDPOINT, env.DOORBELL_TOPIC_PREFIX) : undefined
    };
}

/**
 * The booking app when every adapter exists; otherwise a holding app that
 * answers 503 on every route and names what is missing on /api/health, so
 * the API never accepts a booking it cannot deliver or a clinic call it
 * cannot verify.
 */
export function buildServerApp(base: Omit<BookingDeps, 'devices' | 'activeDevices' | 'mailbox' | 'doorbell'>, adapters: Adapters): { app: Hono; missing: string[] } {
    const missing = [
        adapters.devices && adapters.activeDevices ? null : 'device authenticator (DEVICES_TABLE, NONCES_TABLE)',
        adapters.mailbox ? null : 'mailbox (MAILBOX_TABLE, MAILBOX_BUCKET)',
        adapters.doorbell ? null : 'doorbell (IOT_DATA_ENDPOINT, DOORBELL_TOPIC_PREFIX)'
    ].filter((name): name is string => name !== null);
    if (adapters.devices && adapters.activeDevices && adapters.mailbox && adapters.doorbell) {
        const { devices, activeDevices, mailbox, doorbell } = adapters;
        return { app: createBookingApp({ ...base, devices, activeDevices, mailbox, doorbell }), missing };
    }
    const holding = new Hono();
    holding.get('/api/health', (c) => c.json({ ok: false, missing }, 503));
    holding.all('*', (c) => c.json({ error: 'not_ready' }, 503));
    return { app: holding, missing };
}

/**
 * The Web Function runtime sets AWS_LAMBDA_HTTP_ENDPOINT and only forwards
 * requests there; locally the API falls back to PORT or 127.0.0.1:8080.
 * Same rule as cloud/relay/src/bootstrap.ts.
 */
export function listenAddress(env: NodeJS.ProcessEnv): { hostname: string; port: number } {
    const endpoint = String(env.AWS_LAMBDA_HTTP_ENDPOINT || '').replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '');
    const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(endpoint);
    if (match) return { hostname: (match[1] as string).replace(/^\[|\]$/g, ''), port: Number(match[2]) };
    return { hostname: '127.0.0.1', port: Number(env.PORT) || 8080 };
}
