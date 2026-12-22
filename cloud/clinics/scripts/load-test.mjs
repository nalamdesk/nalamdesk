// Floods one demo clinic and measures another, to check that one clinic's
// traffic does not slow the rest of the host.
//   node scripts/load-test.mjs https://<flooded clinic> https://<measured clinic>
// Only for our own test host. Sends no credentials and reads no data.
// The flood runs on its own thread, so it does not slow the clock that measures.
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const [flooded, measured] = isMainThread ? process.argv.slice(2) : workerData;
if (!flooded || !measured) {
    console.error('usage: load-test.mjs <flooded clinic URL> <measured clinic URL>');
    process.exit(2);
}
const SECONDS = Number(process.env.LOAD_SECONDS ?? 60);
const QUIET_SECONDS = Math.min(SECONDS, 60);
const CONNECTIONS = Number(process.env.LOAD_CONNECTIONS ?? 100);

async function hello(url) {
    const started = performance.now();
    try {
        const response = await fetch(`${url}/api/server/hello`, {
            headers: { 'x-nalamdesk-protocol': '1' }, signal: AbortSignal.timeout(15_000)
        });
        await response.arrayBuffer();
        return { ok: response.ok, limited: response.status === 429, ms: performance.now() - started };
    } catch {
        return { ok: false, ms: performance.now() - started };
    }
}

// One request at a time, as a single front desk would.
async function measure(until) {
    const results = [];
    while (Date.now() < until) {
        results.push(await hello(measured));
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const times = results.map((r) => r.ms).sort((a, b) => a - b);
    const at = (p) => Math.round(times[Math.min(times.length - 1, Math.floor(times.length * p))]);
    return { requests: results.length, failed: results.filter((r) => !r.ok).length, p50: at(0.5), p95: at(0.95) };
}

async function flood(until) {
    let sent = 0;
    let limited = 0;
    let failed = 0;
    await Promise.all(Array.from({ length: CONNECTIONS }, async () => {
        while (Date.now() < until) {
            const result = await hello(flooded);
            sent++;
            if (result.limited) limited++;
            else if (!result.ok) failed++;
        }
    }));
    return { sent, limited, failed, perSecond: Math.round(sent / SECONDS) };
}

if (!isMainThread) {
    parentPort.postMessage(await flood(Date.now() + SECONDS * 1000));
} else {
    await report();
}

async function report() {
    const quiet = await measure(Date.now() + QUIET_SECONDS * 1000);
    const worker = new Worker(new URL(import.meta.url), { workerData: [flooded, measured] });
    const finished = new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
    const busy = await measure(Date.now() + SECONDS * 1000);
    const load = await finished;
    if (quiet.failed === quiet.requests) throw new Error(`${measured} did not answer at all.`);
    console.log('| Measured clinic | requests | failed | median ms | 95th percentile ms |');
    console.log('| --- | --- | --- | --- | --- |');
    for (const [label, r] of [['on its own', quiet], ['while the other is flooded', busy]]) {
        console.log(`| ${label} | ${r.requests} | ${r.failed} | ${r.p50} | ${r.p95} |`);
    }
    console.log(`\nFlood: ${load.sent} requests (${load.perSecond}/s, ${CONNECTIONS} at once for ${SECONDS}s), ${load.limited} refused by the rate limit, ${load.failed} failed.`);
}
