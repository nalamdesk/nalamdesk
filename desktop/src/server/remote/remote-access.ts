// Remote access for NalamDesk Server: off until an admin turns it on. Settings
// are read again every few seconds, so `remote-access on` and `off` apply
// without a restart.

import type * as tls from 'node:tls';
import type { ServerAuthStore } from '../auth-store';
import { ensureRelayKeys, readRelayKeys } from '../relay-keys';
import { RelayConnector, type ConnectorState } from './connector';
import { RelayGate } from './gate';
import { clinicLabel, parseRelayAddress } from './relay-address';
import { moveDone, readSettings, readState, writeState, type RemoteAccessState } from './settings';
import { sshKeyPair } from './ssh-key';

export interface RemoteAccessOptions {
    dataDir: string;
    store: ServerAuthStore;
    /** A server we host never has remote-access keys. */
    hosted: boolean;
    accept(socket: tls.TLSSocket): void;
    audit(action: string, details: string): void;
    log?: (message: string) => void;
    intervalMs?: number;
    retryDelayMs?: (attempt: number) => number;
}

/**
 * How computers reach this server from outside, or null while remote access is
 * off. `certificate` is the one its relay connections are served with.
 */
export function remoteEndpoint(dataDir: string, store: ServerAuthStore): { host: string; certificate: string } | null {
    const settings = readSettings(dataDir);
    const address = settings?.on ? parseRelayAddress(settings.address) : null;
    const keys = address ? readRelayKeys(store) : null;
    if (!address || !keys) return null;
    const name = `${clinicLabel(sshKeyPair(keys.sshKey).publicKey)}.${address.domain}`;
    return { host: address.port === 443 ? name : `${name}:${address.port}`, certificate: keys.tls.cert };
}

const REASONS: Record<string, string> = {
    'not-approved': 'The relay serves only clinics its operator approved. Send the operator this clinic\'s name.',
    'other-installation': 'Another computer is using this clinic\'s name on the relay. If this computer replaces it, run `remote-access on <address> --move` here.',
    unknown: 'The relay refused this clinic.'
};

export class RemoteAccess {
    private connector: RelayConnector | null = null;
    private connectorFor = '';
    /** The connector was started to take the name over. */
    private moving = false;
    /** The relay took the move, but it is not written down yet. */
    private moveTaken = false;
    private material: { cert: string; key: string } | null = null;
    private timer: NodeJS.Timeout | null = null;
    private failure = '';
    private readonly gate: RelayGate;
    private readonly log: (message: string) => void;

    constructor(private readonly options: RemoteAccessOptions) {
        this.log = options.log ?? ((message) => console.log(`[Remote access] ${message}`));
        this.gate = new RelayGate({
            tls: () => this.material!,
            allowed: (key) => options.store.hasDeviceKey(key) || options.store.isWaitingJoinKey(key),
            accept: options.accept
        });
    }

    start(): void {
        this.apply();
        this.timer = setInterval(() => this.apply(), this.options.intervalMs ?? 5000);
        this.timer.unref();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        this.disconnect();
    }

    private apply(): void {
        try {
            this.applySettings();
            this.gate.sweep();
            this.failure = '';
        } catch (error) {
            const message = (error as Error).message;
            if (message !== this.failure) this.log(`Not working: ${message}`);
            this.failure = message;
        }
    }

    private applySettings(): void {
        const { dataDir, store, hosted } = this.options;
        // Before the settings are read, so they no longer ask for a saved move.
        if (this.moveTaken) this.finishMove();
        const settings = readSettings(dataDir);
        const address = settings?.on ? parseRelayAddress(settings.address) : null;
        const before = readState(dataDir);
        const by = settings?.changedBy ? ` by ${settings.changedBy}` : '';
        if (!settings || !address || hosted) {
            this.disconnect();
            if (before?.on) this.options.audit('REMOTE_ACCESS_OFF', `Remote access turned off${by}`);
            if (before?.on || (settings?.on && before?.reason === undefined)) {
                const reason = settings?.on ? (hosted ? 'A hosted server has no remote access.' : 'The relay address is not valid.') : undefined;
                writeState(dataDir, { on: false, address: null, name: null, state: 'off', reason, updatedAt: Date.now() });
                if (reason) this.log(reason);
            }
            return;
        }
        const keys = ensureRelayKeys(store, { hosted });
        const pair = sshKeyPair(keys.sshKey);
        const label = clinicLabel(pair.publicKey);
        const name = `${label}.${address.domain}`;
        this.material = keys.tls;
        const wanted = JSON.stringify([settings.address, settings.installationId, keys.sshKey]);
        // A move asked for while connected, or refused, needs a new connection.
        if (wanted === this.connectorFor && !(settings.move && !this.moving)) return;
        this.disconnect();
        if (!before?.on || before.address !== settings.address) {
            this.options.audit('REMOTE_ACCESS_ON', `Remote access turned on through ${address.domain} as ${name}${by}`);
        }
        const base = { on: true, address: settings.address, name };
        this.connectorFor = wanted;
        this.moving = settings.move;
        this.connector = new RelayConnector({
            address,
            privateKey: pair.privateKey,
            label,
            installationId: settings.installationId,
            move: settings.move,
            onVisitor: (channel, originator) => this.gate.admit(channel, originator),
            onState: (state) => this.report(base, state),
            retryDelayMs: this.options.retryDelayMs
        });
        this.connector.start();
    }

    private report(base: Pick<RemoteAccessState, 'on' | 'address' | 'name'>, state: ConnectorState): void {
        const reason = state.state === 'refused' ? REASONS[state.reason] : state.state === 'unreachable' ? state.reason : undefined;
        try {
            const before = readState(this.options.dataDir);
            if (state.state === 'connected' && this.moving) {
                this.moveTaken = true;
                this.finishMove();
            }
            if (state.state === 'connected') this.log(`Connected. This clinic is ${base.name}`);
            else if (reason && before?.reason !== reason) this.log(`${reason} (${base.name})`);
            // Retries keep the last problem on show instead of flickering to "connecting".
            if (state.state === 'connecting' && before?.address === base.address && before?.reason) return;
            writeState(this.options.dataDir, { ...base, state: state.state, reason, updatedAt: Date.now() });
        } catch (error) {
            this.log(`Could not record the state: ${(error as Error).message}`);
        }
    }

    /**
     * Ends the move once the relay has it. Until it can be saved, the move is
     * still under way, so it is not asked for again on a new connection.
     */
    private finishMove(): void {
        try {
            moveDone(this.options.dataDir);
        } catch {
            return; // The disk may be full. The next pass tries again.
        }
        this.moveTaken = false;
        this.moving = false;
        this.options.audit('REMOTE_ACCESS_MOVED', 'This computer took over the clinic\'s name at the relay');
    }

    private disconnect(): void {
        this.connector?.stop();
        this.connector = null;
        this.connectorFor = '';
        this.moving = false;
        this.moveTaken = false;
        this.gate.closeAll();
    }
}
