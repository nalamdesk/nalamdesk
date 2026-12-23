// Runs the relay. Settings come from the environment:
//   NALAMDESK_RELAY_DOMAIN     required; clinics are <label>.<domain>
//   NALAMDESK_RELAY_DATA       data directory (default /var/lib/nalamdesk-relay):
//                              host_key (made once), approved, bindings.json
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
const hostKey = fs.readFileSync(keyFile, 'utf8');
const parsed = ssh2.utils.parseKey(hostKey);
if (parsed instanceof Error || Array.isArray(parsed) || parsed.type !== 'ssh-ed25519') {
    throw new Error(`${keyFile} is not an ssh-ed25519 private key.`);
}

const memory = Number(env['NALAMDESK_RELAY_MEMORY_MB'] || 0);
const open = env['NALAMDESK_RELAY_OPEN'] === '1';
const approvedFile = path.join(data, 'approved');
const relay = createRelay({
    domain,
    hostKey,
    approval: open ? openToAll : approvedFromFile(approvedFile),
    bindings: new Bindings(path.join(data, 'bindings.json')),
    limits: { bufferedBytes: memory > 0 ? memory * 1024 * 1024 : DEFAULT_LIMITS.bufferedBytes },
    log: (event, detail) => console.log(JSON.stringify({ time: new Date().toISOString(), event, ...detail }))
});

const port = Number(env['NALAMDESK_RELAY_PORT'] || 443);
await relay.listen(port, env['NALAMDESK_RELAY_HOST'] || undefined);
console.log(`Relay address: ${domain}${port === 443 ? '' : `:${port}`}#${hostKeyFingerprint(parsed.getPublicSSH())}`);
console.log(open ? 'Serving any clinic.' : `Serving the clinics listed in ${approvedFile}.`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void relay.close().then(() => process.exit(0)));
}
