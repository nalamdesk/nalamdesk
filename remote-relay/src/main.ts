// Runs the relay. Settings come from the environment:
//   NALAMDESK_RELAY_DOMAIN     required; clinics are <label>.<domain>
//   NALAMDESK_RELAY_DATA       data directory (default /var/lib/nalamdesk-relay):
//                              host_key (made once), approved, bindings.json,
//                              and host_key.next while changing the host key
//   NALAMDESK_RELAY_OPEN=1     serve any clinic, not only those in `approved`
//   NALAMDESK_RELAY_PORT       default 443
//   NALAMDESK_RELAY_HOST       default all addresses
//   NALAMDESK_RELAY_MEMORY_MB  bytes allowed to wait for slow readers (default 128)

import * as fs from 'node:fs';
import * as path from 'node:path';
import ssh2 from 'ssh2';
import { hostKeyFingerprint } from './names.js';
import { approvedFromFile, Bindings, openToAll } from './registry.js';
import { createRelay, DEFAULT_LIMITS } from './relay.js';

const env = process.env;
const domain = env['NALAMDESK_RELAY_DOMAIN']?.trim();
if (!domain) throw new Error('Set NALAMDESK_RELAY_DOMAIN to the name clinics live under.');
const data = env['NALAMDESK_RELAY_DATA'] || '/var/lib/nalamdesk-relay';
fs.mkdirSync(data, { recursive: true, mode: 0o700 });

const keyFile = path.join(data, 'host_key');
if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, ssh2.utils.generateKeyPairSync('ed25519').private, { mode: 0o600, flag: 'wx' });
function readHostKey(file: string): { pem: string; fingerprint: string } {
    const pem = fs.readFileSync(file, 'utf8');
    const parsed = ssh2.utils.parseKey(pem);
    if (parsed instanceof Error || Array.isArray(parsed) || parsed.type !== 'ssh-ed25519') {
        throw new Error(`${file} is not an ssh-ed25519 private key.`);
    }
    return { pem, fingerprint: hostKeyFingerprint(parsed.getPublicSSH()) };
}
const hostKey = readHostKey(keyFile);
// The key the relay will change to: clinics add it to their address first.
const nextFile = `${keyFile}.next`;
const nextKey = fs.existsSync(nextFile) ? readHostKey(nextFile) : null;

const memory = Number(env['NALAMDESK_RELAY_MEMORY_MB'] || 0);
const open = env['NALAMDESK_RELAY_OPEN'] === '1';
const approvedFile = path.join(data, 'approved');
const log = (event: string, detail: Record<string, unknown>) =>
    console.log(JSON.stringify({ time: new Date().toISOString(), event, ...detail }));
const relay = createRelay({
    domain,
    hostKey: hostKey.pem,
    approval: open ? openToAll : approvedFromFile(approvedFile, (message) => log('approved-list-unreadable', { message })),
    bindings: new Bindings(path.join(data, 'bindings.json')),
    limits: { bufferedBytes: memory > 0 ? memory * 1024 * 1024 : DEFAULT_LIMITS.bufferedBytes },
    log
});

const port = Number(env['NALAMDESK_RELAY_PORT'] || 443);
await relay.listen(port, env['NALAMDESK_RELAY_HOST'] || undefined);
const fingerprints = [hostKey, nextKey].flatMap((key) => (key ? [key.fingerprint] : []));
console.log(`Relay address: ${domain}${port === 443 ? '' : `:${port}`}#${fingerprints.join(',')}`);
console.log(open ? 'Serving any clinic.' : `Serving the clinics listed in ${approvedFile}.`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void relay.close().then(() => process.exit(0)));
}
