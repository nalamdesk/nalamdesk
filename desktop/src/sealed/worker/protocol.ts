/** Messages between a page and the records worker. */
import type { RequestContext } from '../../shared/request-context';
import type { SealedDevicesView, WaitingDevice } from '../../shared/sealed/devices-screen';
import type { TransportRequest, TransportResponse } from '../../shared/server-client';
import type { DeviceKind } from '../device/identity';
import type { OpenReport } from '../device/sealed-device';
import type { FirstAdmin } from '../device/sign-up';
import type { SignIn } from '../device/staff';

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

/** Where a browser stands: not a device of a clinic, or one. */
export type Standing =
    | { state: 'none' }
    | {
        state: 'member'; device: string; recoveryCodes?: string[];
        /** A code used here still works: the service has not yet been told to end it. */
        usedCodeLive?: boolean;
    };

export interface DeviceList {
    /** The clinic's number on the service, which is all the service knows it by. */
    clinic: string;
    self: string;
    /** Approved devices other than the recovery code. */
    current: string[];
    removed: string[];
    /** What staff call them, where they have been given a name. */
    names: Record<string, string>;
}

/** A save made without internet that did not fit, for someone to enter again. */
export interface ReviewRow {
    id: number;
    saved_at: string;
    by: string | null;
    /** Whose record it was for, when the save says by number. */
    patient: string | null;
    method: string | null;
    /** What was asked for, as JSON. */
    details: string | null;
}

export interface Operations {
    standing: { arg: undefined; result: Standing };
    /** Signs up a clinic with this browser as its first device. */
    start: { arg: { origin: string; invite: string; kind: DeviceKind; admin: FirstAdmin; clinicName: string }; result: Standing };
    /** Signs up a clinic that starts with the records in an export file. */
    restore: { arg: { origin: string; invite: string; kind: DeviceKind; file: Uint8Array; password: string }; result: Standing };
    /** A new device asks to be let in with the Organisation ID, then is asked about every few seconds. */
    askJoin: { arg: { origin: string; organisation: string; kind: DeviceKind }; result: void };
    /** The number to compare, once an administrator has taken the request up, and whether they have allowed it. */
    checkJoin: { arg: undefined; result: { number: string | null; allowed: boolean } };
    /** Only for after the person at this device has said the numbers match. */
    finishJoin: { arg: undefined; result: Standing };
    cancelJoin: { arg: undefined; result: void };
    recover: { arg: { origin: string; code: string; kind: DeviceKind }; result: Standing };
    /** Opens the clinic this browser belongs to. */
    resume: { arg: { origin: string }; result: OpenReport };
    /** Deletes this browser's copy and keys. Only for a device that was removed. */
    forget: { arg: undefined; result: void };
    /** `newPassword` replaces a temporary one. */
    signIn: { arg: { username: string; password: string; newPassword?: string }; result: SignIn };
    signOut: { arg: undefined; result: void };
    /** What the clinic's screens would ask a server, answered here. */
    http: { arg: TransportRequest; result: TransportResponse };
    /** By a signed-in administrator, for someone else. */
    resetPassword: { arg: { username: string; temporary: string }; result: void };
    /** For an administrator who forgot theirs, with a recovery code. */
    forgotPassword: { arg: { origin: string; code: string; username: string; password: string }; result: { codeEnded: boolean } };
    /** By an administrator: the whole records as a sealed file, and the access log as CSV. */
    exportRecords: { arg: { password: string }; result: Uint8Array };
    accessLog: { arg: undefined; result: string };
    /** The recovery codes are saved; stop keeping them. */
    wroteDown: { arg: undefined; result: void };
    /** By an administrator: new recovery codes, which `standing` then shows. */
    replaceRecovery: { arg: { password: string }; result: void };
    /** Approves the device behind a join request. */
    approve: { arg: { request: string; name: string }; result: { device: string; ticket: string; unnamed?: string } };
    nameDevice: { arg: { device: string; name: string }; result: void };
    remove: { arg: { device: string }; result: void };
    /** The clinic computer: see `StaffSession`. */
    connector: { arg: undefined; result: { device: string; label: string; removed: boolean } | null };
    chooseConnector: { arg: { device: string; label: string }; result: void };
    removeConnector: { arg: undefined; result: void };
    devices: { arg: undefined; result: DeviceList };
    /** This browser was woken for mail that this page is to answer. */
    mail: { arg: undefined; result: void };
    /** What to subscribe to pushes with; null while no facility is paired from these browsers. */
    wakeKey: { arg: undefined; result: string | null };
    /** By `endpoint` this browser is woken when ABDM asks and no page is open. */
    wake: { arg: { endpoint: string; on: boolean }; result: void };
    checkCode: { arg: undefined; result: { n: number; code: string } };
    /** The Organisation ID, which staff sign in with. */
    organisation: { arg: undefined; result: string };
    devicesView: { arg: undefined; result: SealedDevicesView };
    /** By an administrator: letting a new device in. */
    waitingJoins: { arg: undefined; result: WaitingDevice[] };
    reviewJoin: { arg: { request: string }; result: void };
    joinNumber: { arg: { request: string }; result: string | null };
    allowJoin: { arg: { request: string; name: string }; result: { unnamed?: string } };
    refuseJoin: { arg: { request: string }; result: void };
    apart: { arg: undefined; result: { cutOff: boolean; saves: number } };
    review: { arg: undefined; result: ReviewRow[] };
    reviewDone: { arg: { id: number }; result: void };
    open: { arg: OpenRequest; result: OpenReport };
    /** `actor` is for the check page's made-up staff; elsewhere the person signed in acts. */
    call: { arg: { method: string; args: unknown[]; actor?: RequestContext }; result: unknown };
    fingerprint: { arg: undefined; result: { n: number; database: string } };
    close: { arg: undefined; result: void };
}

export type Request = { [K in keyof Operations]: { id: number; op: K; arg: Operations[K]['arg'] } }[keyof Operations];

export type Reply =
    | { id: number; value: unknown }
    | { id: number; error: string; trapped?: boolean }
    | { event: 'changed'; n: number }
    | { event: 'download'; done: number; of: number; waiting: boolean }
    | { event: 'apart'; cutOff: boolean; saves: number }
    | { event: 'alarm'; message: string };
