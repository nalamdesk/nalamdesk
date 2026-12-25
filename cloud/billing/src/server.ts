import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDeviceRegistry, DynamoNonceStore, planFloor, PlanStore } from '@nalamdesk/cloud-shared';
import { serve } from '@hono/node-server';
import { createBillingApp } from './app.js';
import { backupKeys, clinicRegistry } from './identity.js';
import { parameterKeys } from './keys.js';
import { OrderStore } from './orders.js';
import { razorpay } from './razorpay.js';

// Entry point for the Web Function, bundled to one CommonJS index.js by
// infra/bundle.ts.

function required(name: string): string {
    const value = process.env[name];
    if (!value) throw new Error(`Billing API: ${name} is not set.`);
    return value;
}

const client = new DynamoDBClient({});
const stage = required('STAGE');
const parameter = (name: string) => `/nalamdesk/${stage}/billing/${name}`;
const accounts = required('ACCOUNTS_TABLE');

const app = createBillingApp({
    keys: parameterKeys({
        keyId: parameter('razorpay-key-id'),
        keySecret: parameter('razorpay-key-secret'),
        webhookSecret: parameter('razorpay-webhook-secret')
    }, stage === 'production'),
    provider: razorpay(),
    plans: new PlanStore(accounts, client),
    orders: new OrderStore(accounts, client),
    client,
    clinics: clinicRegistry(backupKeys(required('BACKUP_TABLE'), client), new DynamoDeviceRegistry(required('DEVICES_TABLE'), { client })),
    nonces: new DynamoNonceStore(required('NONCES_TABLE'), { client }),
    floor: planFloor(process.env['PLAN_DEFAULT'])
});

const endpoint = String(process.env['AWS_LAMBDA_HTTP_ENDPOINT'] || '').replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '');
const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(endpoint);
const hostname = match ? match[1]!.replace(/^\[|\]$/g, '') : '127.0.0.1';
const port = match ? Number(match[2]) : Number(process.env['PORT']) || 8080;
serve({ fetch: app.fetch, hostname, port }, () => console.log(JSON.stringify({ msg: 'billing api listening', port })));
