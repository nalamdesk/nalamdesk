// The one connection out to the relay, over which visitors arrive
// (docs/architecture/remote-access-relay.md). It reconnects by itself.

import { Client } from 'ssh2';
import type { ClientChannel } from 'ssh2';
import { hostKeyFingerprint, type RelayAddress } from './relay-address';

export type RefusalReason = 'not-approved' | 'other-installation' | 'unknown';

export type ConnectorState =
    | { state: 'connecting' }
    | { state: 'connected' }
    | { state: 'refused'; reason: RefusalReason }
    | { state: 'unreachable'; reason: string };

export interface ConnectorOptions {
    address: RelayAddress;
    /** OpenSSH format. */
    privateKey: string;
    label: string;
    installationId: string;
    /** Take the name over from another installation, until the relay has once. */
    move: boolean;
    /** A visitor's connection, and the address the relay says it came from. */
    onVisitor(channel: ClientChannel, originator: string): void;
    onState(state: ConnectorState): void;
    /** Before the next try; doubles from 1 to 60 seconds, with jitter. */
    retryDelayMs?: (attempt: number) => number;
}

const MAX_RETRY_MS = 60_000;
/** A connection that held this long starts the doubling again. */
const STEADY_MS = 60_000;
const STATUS_MS = 10_000;

const backoff = (attempt: number) => Math.min(MAX_RETRY_MS, 1000 * 2 ** attempt) * (0.5 + Math.random() / 2);

export class RelayConnector {
    private client: Client | null = null;
    private retry: NodeJS.Timeout | null = null;
    private attempt = 0;
    private stopped = false;
    private move: boolean;

    constructor(private readonly options: ConnectorOptions) {
        this.move = options.move;
    }

    start(): void {
        this.connect();
    }

    stop(): void {
        this.stopped = true;
        if (this.retry) clearTimeout(this.retry);
        this.client?.end();
        this.client?.destroy();
    }

    private connect(): void {
        const { address, label, onState } = this.options;
        const client = new Client();
        this.client = client;
        let forwardedAt = 0;
        let refused = false;
        let failure = 'The relay closed the connection.';
        let answer: NodeJS.Timeout | null = null;
        const report = (state: ConnectorState) => {
            if (!this.stopped && this.client === client) onState(state);
        };
        report({ state: 'connecting' });

        client.on('error', (error) => {
            if (failure.startsWith('The relay closed')) failure = error.message;
        });
        client.on('ready', () => {
            client.forwardIn(label, 443, (error) => {
                if (!error) {
                    forwardedAt = Date.now();
                    // Asking again could push out whoever took over after this computer.
                    this.move = false;
                    return report({ state: 'connected' });
                }
                refused = true;
                const give = (reason: RefusalReason) => {
                    if (answer) clearTimeout(answer);
                    report({ state: 'refused', reason });
                    client.end();
                };
                answer = setTimeout(() => give('unknown'), STATUS_MS);
                client.exec('status', (execError, stream) => {
                    if (execError) return give('unknown');
                    let text = '';
                    stream.on('data', (chunk: Buffer) => { text = (text + chunk.toString()).slice(0, 100); });
                    stream.on('close', () => {
                        const line = text.trim();
                        give(line === 'not-approved' || line === 'other-installation' ? line : 'unknown');
                    });
                });
            });
        });
        client.on('tcp connection', (details, accept, reject) => {
            if (details.destIP !== label || details.destPort !== 443) return reject();
            const channel = accept();
            channel.on('error', () => undefined);
            this.options.onVisitor(channel, details.srcIP);
        });
        client.on('close', () => {
            if (answer) clearTimeout(answer);
            if (this.stopped) return;
            if (!refused) report({ state: 'unreachable', reason: failure });
            if (forwardedAt && Date.now() - forwardedAt >= STEADY_MS) this.attempt = 0;
            // Nothing changes quickly for a clinic the relay refused.
            const delay = refused ? MAX_RETRY_MS : (this.options.retryDelayMs ?? backoff)(this.attempt++);
            this.retry = setTimeout(() => this.connect(), delay);
        });

        client.connect({
            host: address.domain,
            port: address.port,
            username: this.move ? `${this.options.installationId}+move` : this.options.installationId,
            privateKey: this.options.privateKey,
            algorithms: { serverHostKey: ['ssh-ed25519'] },
            keepaliveInterval: 30_000,
            keepaliveCountMax: 3,
            readyTimeout: 20_000,
            hostVerifier: (key: Buffer) => {
                const known = address.hostKeys.includes(hostKeyFingerprint(key));
                if (!known) failure = 'The relay has a different host key from the one in its address.';
                return known;
            }
        });
    }
}
