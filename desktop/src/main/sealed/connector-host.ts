/**
 * The desktop app's hold on its connector: at most one, opened at start when
 * this computer has one, and forgotten once it is removed from the organisation.
 */
import { rm } from 'node:fs/promises';
import {
    OUTDATED, UPDATE_NEEDS_SERVICE,
    type ConnectorCloud, type ConnectorDevice, type ConnectorModule, type ConnectorStatus, type DesktopConnector, type KeyWrapper
} from '../../shared/sealed/connector';

const REMOVED = 'This device was removed from the organisation';
/** A connector that could not open, offline at start or the like, is tried again. */
const RETRY_MS = 60000;

export interface ConnectorHostOptions {
    dir: string;
    keyStore: KeyWrapper;
    service: string;
    /** The computer's own name, shown to the clinic. */
    name: string;
    load(): Promise<ConnectorModule>;
    fetch?: typeof fetch;
    /** The NalamDesk Cloud addresses, when this run has any. */
    cloud?: ConnectorCloud & { fetch?: typeof fetch };
    aheadSeconds?: number;
    /** Whether this computer is a clinic computer, as far as is known here. */
    onHold?(held: boolean): void;
    /** The records need a newer NalamDesk than this one. */
    onOutdated?(): void;
    retryMs?: number;
}

export interface ConnectorHost extends DesktopConnector {
    /** Opens the connector this computer already has, if any. */
    start(): Promise<void>;
    close(): Promise<void>;
}

export function connectorHost({
    dir, keyStore, service, name, load, fetch: send, cloud, aheadSeconds, onHold, onOutdated, retryMs = RETRY_MS
}: ConnectorHostOptions): ConnectorHost {
    let open: ConnectorDevice | null = null;
    let problem: string | undefined;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const stopRetrying = () => {
        if (retry) clearTimeout(retry);
        retry = null;
    };
    let tail: Promise<unknown> = Promise.resolve();

    /** One thing at a time: each reads or writes the connector's folder. */
    const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
        const result = tail.then(work);
        tail = result.catch(() => undefined);
        return result;
    };

    const forget = async () => {
        stopRetrying();
        open?.close();
        open = null;
        problem = undefined;
        await rm(dir, { recursive: true, force: true });
        onHold?.(false);
    };
    const outdated = (message: string) => message === OUTDATED || message === UPDATE_NEEDS_SERVICE;

    const tryAgain = (error: unknown) => {
        problem = String((error as Error)?.message ?? error);
        retry = setTimeout(() => void inTurn(start).catch(() => undefined), retryMs);
    };

    const start = async () => {
        if (open) return;
        stopRetrying();
        let module: ConnectorModule;
        try {
            module = await load();
            if (!(await module.identity(dir, keyStore))?.joined) return;
        } catch (error) {
            // Such as a keychain that is not ready just after login.
            return tryAgain(error);
        }
        // A tray that cannot be made does not stop ABDM and online booking.
        try {
            onHold?.(true);
        } catch (error) {
            console.warn('[sealed] could not set up to run unattended', error);
        }
        problem = undefined;
        try {
            open = await module.openConnector({
                dir, keyStore, service, fetch: send, cloud, aheadSeconds,
                onAlarm: (message) => {
                    // Removed from the clinic: nothing of it is kept here.
                    if (message === REMOVED) return void inTurn(forget);
                    problem = message;
                    if (outdated(message)) onOutdated?.();
                }
            });
        } catch (error: any) {
            if (error?.message === REMOVED) return forget();
            if (!outdated(String(error?.message))) return tryAgain(error);
            problem = error.message;
            onOutdated?.();
        }
    };

    return {
        start: () => inTurn(start),
        request: () => inTurn(async () => (await load()).joinRequest(dir, keyStore)),
        join: (code) => inTurn(async () => {
            await (await load()).acceptJoinCode(dir, keyStore, code);
            await start();
        }),
        stop: () => inTurn(forget),
        close: () => inTurn(async () => {
            stopRetrying();
            open?.close();
            open = null;
        }),
        status: () => inTurn(async (): Promise<ConnectorStatus> => {
            let found: { device: string; joined: boolean } | null;
            try {
                found = await (await load()).identity(dir, keyStore);
            } catch (error: any) {
                return { device: null, state: 'failed', name, problem: String(error?.message ?? error) };
            }
            if (!found) return { device: null, state: 'none', name };
            const device = found.device;
            if (!found.joined) return { device, state: 'waiting', name };
            if (problem || !open) return { device, state: 'failed', name, problem };
            return { device, state: open.offline ? 'offline' : 'running', name };
        })
    };
}
