// A stand-in for remote-relay/ in tests: one clinic, and every visitor goes to it.

import * as net from 'node:net';
import ssh2 from 'ssh2';
import type { Connection } from 'ssh2';
import { clinicLabel, hostKeyFingerprint } from '../../server/remote/relay-address';

/** Enough of a relay: one clinic, and every visitor goes to it. */
export async function startFakeRelay() {
    const hostKey = ssh2.utils.generateKeyPairSync('ed25519').private;
    const parsed = ssh2.utils.parseKey(hostKey) as ssh2.ParsedKey;
    const seen = { users: [] as string[], refuse: null as string | null, label: '', visitors: 0 };
    let clinic: Connection | null = null;
    const ssh = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
        let label = '';
        client.on('error', () => undefined);
        client.on('authentication', (ctx) => {
            if (ctx.method !== 'publickey') return ctx.reject(['publickey']);
            const key = ssh2.utils.parseKey(`ssh-ed25519 ${ctx.key.data.toString('base64')}`) as ssh2.ParsedKey;
            if (ctx.signature && key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject(['publickey']);
            label = clinicLabel(ctx.key.data.subarray(ctx.key.data.length - 32));
            if (ctx.signature) seen.users.push(ctx.username);
            ctx.accept();
        });
        client.on('ready', () => {
            client.on('request', (accept, reject, name, info) => {
                const moving = seen.refuse === 'other-installation' && seen.users[seen.users.length - 1]!.endsWith('+move');
                if (name !== 'tcpip-forward' || (seen.refuse && !moving) || (info as { bindAddr: string }).bindAddr !== label) return reject?.();
                clinic = client;
                seen.label = label;
                accept?.();
            });
            client.on('session', (acceptSession) => {
                acceptSession().on('exec', (accept) => {
                    const stream = accept();
                    stream.write(`${seen.refuse ?? 'ok'}\n`);
                    stream.exit(0);
                    stream.end();
                });
            });
        });
        client.on('close', () => { if (clinic === client) clinic = null; });
    });
    const carried = new Set<net.Socket>();
    const visitors = net.createServer((socket) => {
        seen.visitors++;
        carried.add(socket);
        socket.on('close', () => carried.delete(socket));
        socket.on('error', () => undefined);
        if (!clinic) return void socket.destroy();
        clinic.forwardOut(seen.label, 443, '198.51.100.7', 5000, (error, channel) => {
            if (error) return void socket.destroy();
            channel.on('error', () => undefined);
            channel.on('close', () => socket.destroy());
            socket.on('close', () => channel.close());
            socket.pipe(channel).pipe(socket);
        });
    });
    await new Promise<void>((resolve) => ssh.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => visitors.listen(0, '127.0.0.1', resolve));
    return {
        seen,
        address: `127.0.0.1:${(ssh.address() as net.AddressInfo).port}#${hostKeyFingerprint(parsed.getPublicSSH())}`,
        visitorPort: (visitors.address() as net.AddressInfo).port,
        dropClinic: () => clinic?.end(),
        /** The open connections stay open but carry nothing further, as after a lost link. */
        swallow: () => {
            for (const socket of carried) {
                socket.unpipe();
                socket.resume();
            }
        },
        close: () => {
            clinic?.end();
            ssh.close();
            visitors.close();
        }
    };
}
