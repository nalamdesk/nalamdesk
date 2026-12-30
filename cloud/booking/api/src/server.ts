import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { serve } from '@hono/node-server';
import { adaptersFromEnv, buildServerApp, dailyLimitsFromEnv, listenAddress, loginFromEnv, optionalParameter, reviewFromEnv } from './bootstrap.js';
import { documentClient, DynamoBookingStore, DynamoClinicStore, DynamoDirectoryStore, DynamoSlotStore } from './dynamo.js';

// Entry point for the Web Function, bundled to one CommonJS index.js by
// infra/bundle.ts. Until every adapter is configured it serves a 503
// holding app.

function required(name: string): string {
    const value = process.env[name];
    if (!value) throw new Error(`Booking API: ${name} is not set.`);
    return value;
}

async function main() {
    const adapters = adaptersFromEnv(process.env);
    const db = documentClient(process.env.AWS_REGION);
    // The phone pepper is a SecureString in Parameter Store (as the relay keeps
    // its vendor secret), read once at start-up so it never sits in the
    // function's environment. scripts/deploy.sh creates it on first deploy.
    const ssm = new SSMClient({});
    const parameter = await ssm.send(new GetParameterCommand({ Name: required('BOOKING_PHONE_PEPPER_PARAM'), WithDecryption: true }));
    const pepper = Buffer.from(parameter.Parameter?.Value ?? '', 'utf8');
    if (pepper.length < 32) throw new Error('Booking API: the phone pepper parameter must be at least 32 characters.');

    const limits = await dailyLimitsFromEnv(process.env, ssm);
    const whatsApp = await optionalParameter(process.env.BOOKING_WHATSAPP_PARAM, ssm);

    const google = await optionalParameter(process.env.BOOKING_GOOGLE_PARAM, ssm);

    const { app, missing } = buildServerApp({
        limits,
        clinics: new DynamoClinicStore(db, required('BOOKING_CLINICS_TABLE')),
        slots: new DynamoSlotStore(db, required('BOOKING_SLOTS_TABLE')),
        bookings: new DynamoBookingStore(db, required('BOOKING_REQUESTS_TABLE')),
        directory: new DynamoDirectoryStore(db, required('BOOKING_DIRECTORY_TABLE')),
        review: reviewFromEnv(process.env),
        login: loginFromEnv(process.env, db, whatsApp, google),
        phonePepper: pepper,
        webOrigins: (process.env.WEB_ORIGINS ?? '').split(',').filter(Boolean)
    }, adapters);
    const { hostname, port } = listenAddress(process.env);
    serve({ fetch: app.fetch, hostname, port }, () => {
        console.log(JSON.stringify({ msg: 'booking api listening', port, missing }));
    });
}

main().catch((error) => {
    console.error(JSON.stringify({ msg: 'booking api failed to start', error: (error as Error).message }));
    process.exit(1);
});
