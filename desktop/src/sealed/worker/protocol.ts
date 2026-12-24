/** Messages between a page and the records worker. */
import type { RequestContext } from '../../shared/request-context';
import type { OpenReport } from '../device/sealed-device';

export interface OpenRequest {
    origin: string;
    /** The clinic's join code. */
    ticket: string;
    device: string;
    /** The device's Ed25519 signing key, PKCS#8. */
    signingKey: Uint8Array;
    /** The device's X25519 key for receiving a new clinic key, PKCS#8. */
    boxKey: Uint8Array;
}

export interface Operations {
    open: { arg: OpenRequest; result: OpenReport };
    call: { arg: { method: string; args: unknown[]; actor: RequestContext }; result: unknown };
    fingerprint: { arg: undefined; result: { n: number; database: string } };
    close: { arg: undefined; result: void };
}

export type Request = { [K in keyof Operations]: { id: number; op: K; arg: Operations[K]['arg'] } }[keyof Operations];

export type Reply =
    | { id: number; value: unknown }
    | { id: number; error: string }
    | { event: 'changed'; n: number }
    | { event: 'alarm'; message: string };
