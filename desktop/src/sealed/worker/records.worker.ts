/**
 * Runs the records code off the page's thread. The clinic's key and the
 * database live here and nowhere else in the page.
 */
import { toBase64Url } from '../../shared/sealed/bytes';
import { isRecoveryDevice } from '../../shared/sealed/recovery';
import { decodeJoinRequest, decodeTicket, encodeJoinRequest, encodeTicket } from '../../shared/sealed/ticket';
import { loadSqlite } from '../engine/load-sqlite';
import { importBoxKey, importSigningKey } from '../device/device-keys';
import { forgetIdentity, loadIdentity, newIdentity, updateIdentity, sessionKeeper } from '../device/identity';
import { assertRecoveryCodeOf, endUsedRecoveries, recover, replaceRecoveryCodes, restore, signUp } from '../device/sign-up';
import { JournalClient, JournalError } from '../device/journal-client';
import { deleteDatabase, IndexedDbStore } from '../device/local-store';
import { SealedDevice } from '../device/sealed-device';
import { screensApi } from '../device/screens-api';
import { StaffSession } from '../device/staff';
import type { DeviceList, OpenRequest, Operations, Reply, Request, Standing } from './protocol';
import { verify } from './shims/argon2';
import { cedarReady } from './shims/cedar';
import { hashReady } from './shims/crypto';
import { stopOnTrap, Trapped } from './traps';

/** Set by the build: `NALAMDESK_SEALED_OFFLINE=1`. */
declare const __SEALED_OFFLINE__: boolean;

const scope = self as unknown as { postMessage(reply: Reply): void; onmessage: ((event: MessageEvent<Request>) => void) | null; location: Location; navigator: any };

let device: SealedDevice | null = null;
/** Who is signed in. Not used by the check page, whose clinic has no accounts. */
let staff: StaffSession | null = null;
/** The screens' requests, answered for whoever signs in through them. */
let screens: ReturnType<typeof screensApi> | null = null;
let release: (() => void) | null = null;

/**
 * Two tabs writing one local copy would confuse what the device has seen, so
 * one holds the records at a time. Freed when the tab closes.
 */
function hold(name: string): Promise<void> {
    const locks = scope.navigator.locks;
    if (!locks) return Promise.resolve();
    return new Promise((resolve, reject) => {
        void locks.request(name, { ifAvailable: true }, (lock: unknown) => {
            if (!lock) {
                reject(new Error('NalamDesk is already open in another tab on this device'));
                return undefined;
            }
            resolve();
            return new Promise<void>((done) => { release = done; });
        });
    });
}

interface Membership {
    origin: string;
    ticket: string;
    device: string;
    signingKey: CryptoKey;
    boxKey: CryptoKey;
}

const engine = async () => {
    const sqlite3 = await loadSqlite(new URL('sqlite3.wasm', scope.location.href).href);
    await Promise.all([hashReady, cedarReady(new URL('cedar.wasm', scope.location.href).href)]);
    return sqlite3;
};

async function openDevice({ origin, ticket: code, device: id, signingKey, boxKey }: Membership) {
    if (device) throw new Error('The records are already open');
    const ticket = decodeTicket(code);
    const name = `nalamdesk-sealed-${ticket.clinic}-${id}`;
    await hold(name);
    try {
        const opening: SealedDevice = new SealedDevice({
            sqlite3: await engine(), signingKey, clinic: ticket.clinic, device: id, seen: ticket.seen,
            keys: ticket.keys, boxKey,
            devices: ticket.devices, former: ticket.former,
            journal: new JournalClient({ origin, clinic: ticket.clinic, device: id, signingKey }),
            offline: __SEALED_OFFLINE__,
            onApart: (apart) => scope.postMessage({ event: 'apart', ...apart }),
            store: await IndexedDbStore.open(name),
            onChange: () => scope.postMessage({ event: 'changed', n: opening.at.n }),
            onAlarm: (message) => scope.postMessage({ event: 'alarm', message })
        });
        const report = await opening.open();
        device = opening;
        void opening.listen();
        return report;
    } catch (error) {
        release?.();
        throw error;
    }
}

/** For the check page, whose links carry a device's private keys. */
let checking = false;
async function open(request: OpenRequest) {
    checking = true;
    return openDevice({
        ...request,
        signingKey: await importSigningKey(request.signingKey),
        boxKey: await importBoxKey(request.boxKey)
    });
}

const opened = () => {
    if (!device) throw new Error('The records are not open');
    return device;
};

async function standing(): Promise<Standing> {
    const me = await loadIdentity();
    if (!me) return { state: 'none' };
    if (!me.ticket) return { state: 'waiting', device: me.device, request: encodeJoinRequest(me) };
    return { state: 'member', device: me.device, recoveryCodes: me.recoveryCodes, usedCodeLive: !!me.usedRecoveries?.length };
}

const notYet = async () => {
    if ((await loadIdentity())?.ticket) throw new Error('This browser already belongs to a clinic');
};

async function start({ origin, invite, kind, admin, clinicName }: Operations['start']['arg']) {
    await notYet();
    const { identity, keep } = await newIdentity(kind);
    const { ticket, recoveryCodes } = await signUp({
        sqlite3: await engine(), origin, invite, admin, clinicName,
        device: { id: identity.device, publicKeys: identity.publicKeys, signingKey: identity.signingKey }
    });
    await keep({ ticket, recoveryCodes });
    return standing();
}

async function startFromFile({ origin, invite, kind, file, password }: Operations['restore']['arg']) {
    await notYet();
    const { identity, keep } = await newIdentity(kind);
    const { ticket, recoveryCodes } = await restore({
        sqlite3: await engine(), origin, invite, file, password,
        device: { id: identity.device, publicKeys: identity.publicKeys, signingKey: identity.signingKey }
    });
    await keep({ ticket, recoveryCodes });
    return standing();
}

async function join(code: string) {
    await notYet();
    const me = await loadIdentity();
    if (!me) throw new Error('Ask to join first');
    const listed = decodeTicket(code).devices[me.device];
    if (!listed || toBase64Url(listed) !== toBase64Url(me.publicKeys)) throw new Error('That join code was made for another device');
    await updateIdentity({ ticket: code });
    return standing();
}

async function recoverHere({ origin, code, kind }: Operations['recover']['arg']) {
    await notYet();
    const { identity, keep } = await newIdentity(kind);
    const { ticket, used } = await recover({ sqlite3: await engine(), origin, code, device: { id: identity.device, publicKeys: identity.publicKeys } });
    await keep({ ticket, usedRecoveries: [used] });
    return standing();
}

async function resume(origin: string) {
    const me = await loadIdentity();
    if (!me?.ticket) throw new Error('This browser does not belong to a clinic yet');
    const report = await openDevice({ origin, ticket: me.ticket, device: me.device, signingKey: me.signingKey, boxKey: me.boxKey });
    staff = new StaffSession(opened(), verify);
    screens = screensApi(staff, Date.now, sessionKeeper);
    await endUsedCodes();
    return report;
}

/**
 * Ends the recovery codes used here. One the service cannot be reached for is
 * kept, and tried again at the next opening. True when none is left.
 */
async function endUsedCodes(also?: string) {
    const pending = (await loadIdentity())?.usedRecoveries ?? [];
    const used = also && !pending.includes(also) ? [...pending, also] : pending;
    if (!used.length) return true;
    await updateIdentity({ usedRecoveries: used });
    const left = await endUsedRecoveries(opened(), used);
    await updateIdentity({ usedRecoveries: left.length ? left : undefined });
    return !left.length;
}

const signedIn = () => {
    if (!staff) throw new Error('The records are not open');
    return staff;
};

async function call({ method, args, actor }: Operations['call']['arg']) {
    if (checking) return opened().call(method, args, actor!);
    return signedIn().call(method, args);
}

async function forgotPassword({ origin, code, username, password }: Operations['forgotPassword']['arg']) {
    const me = await loadIdentity();
    const used = await assertRecoveryCodeOf(decodeTicket(me!.ticket!).clinic, opened().devices.current, origin, code);
    if (me!.usedRecoveries?.includes(used)) throw new Error('That recovery code has been used. Use another one.');
    await signedIn().replaceAdminPassword(username, password);
    return { codeEnded: await endUsedCodes(used) };
}

async function newRecovery(password: string) {
    await signedIn().assertMayReplaceRecovery(password);
    const me = (await loadIdentity())!;
    const { clinic } = decodeTicket(me.ticket!);
    await replaceRecoveryCodes({
        clinic, device: opened(),
        journal: new JournalClient({ origin: scope.location.origin, clinic, device: me.device, signingKey: me.signingKey }),
        keep: (recoveryCodes) => updateIdentity({ recoveryCodes })
    });
    await signedIn().noteRecoveryReplaced();
}

async function approve(text: string, name: string) {
    await signedIn().requireAdmin();
    const request = decodeJoinRequest(text.trim());
    const join = await opened().addDevice(request.device, request.publicKeys);
    // The device is approved whether or not the name is taken.
    const unnamed = name.trim() ? await signedIn().nameDevice(request.device, name).then(() => undefined, (error) => String(error.message)) : undefined;
    const { clinic } = decodeTicket((await loadIdentity())!.ticket!);
    return { device: request.device, ticket: encodeTicket({ clinic, ...join }), unnamed };
}

async function remove(id: string) {
    await signedIn().requireAdmin();
    await opened().removeDevice(id);
}

async function devices(): Promise<DeviceList> {
    await signedIn().role();
    const { current, former } = opened().devices;
    const real = (map: object) => Object.keys(map).filter((id) => !isRecoveryDevice(id)).sort();
    const { clinic } = decodeTicket((await loadIdentity())!.ticket!);
    return { clinic, self: opened().id, current: real(current), removed: real(former), names: await signedIn().deviceNames() };
}

/** Only once the service has said this device is out: nothing else can bring its keys back. */
async function forget() {
    const me = await loadIdentity();
    if (!me?.ticket) return;
    const { clinic } = decodeTicket(me.ticket);
    const journal = new JournalClient({ origin: scope.location.origin, clinic, device: me.device, signingKey: me.signingKey });
    const removed = await journal.entry(1).then(() => false, (error) => error instanceof JournalError && error.status === 403);
    if (!removed) throw new Error('This device still belongs to the clinic');
    device?.close();
    device = null;
    staff = null;
    screens = null;
    release?.();
    await deleteDatabase(`nalamdesk-sealed-${clinic}-${me.device}`);
    await forgetIdentity();
}

function run(request: Request): unknown {
    switch (request.op) {
        case 'open': return open(request.arg);
        case 'standing': return standing();
        case 'start': return start(request.arg);
        case 'restore': return startFromFile(request.arg);
        case 'exportRecords': return signedIn().exportRecords(request.arg.password);
        case 'accessLog': return signedIn().accessLog();
        case 'askToJoin': return notYet()
            .then(async () => { if (!await loadIdentity()) await (await newIdentity(request.arg.kind)).keep(); })
            .then(standing);
        case 'join': return join(request.arg.ticket.trim());
        case 'recover': return recoverHere(request.arg);
        case 'resume': return resume(request.arg.origin);
        case 'forget': return forget();
        case 'wroteDown': return updateIdentity({ recoveryCodes: undefined });
        case 'approve': return approve(request.arg.request, request.arg.name);
        case 'nameDevice': return signedIn().nameDevice(request.arg.device, request.arg.name);
        case 'replaceRecovery': return newRecovery(request.arg.password);
        // Signing in or out here ends what the screens would pick up after a reload.
        case 'signIn': return sessionKeeper.save(null).then(() => signedIn().signIn(request.arg.username, request.arg.password, request.arg.newPassword));
        case 'signOut': return sessionKeeper.save(null).then(() => signedIn().signOut());
        case 'http':
            if (!screens) throw new Error('The records are not open');
            return screens(request.arg);
        case 'resetPassword': return signedIn().resetPassword(request.arg.username, request.arg.temporary);
        case 'forgotPassword': return forgotPassword(request.arg);
        case 'remove': return remove(request.arg.device);
        case 'connector': return signedIn().connector();
        case 'chooseConnector': return signedIn().chooseConnector(request.arg.device, request.arg.label);
        case 'removeConnector': return signedIn().removeConnector();
        case 'devices': return devices();
        case 'checkCode': return opened().checkCode();
        case 'apart': return opened().apart;
        case 'review': return signedIn().review();
        case 'reviewDone': return signedIn().closeReview(request.arg.id);
        case 'call': return call(request.arg);
        case 'fingerprint': return opened().fingerprint();
        case 'close':
            device?.close();
            device = null;
            staff = null;
            screens = null;
            release?.();
            return;
    }
}

const guarded = stopOnTrap(run);

scope.onmessage = async ({ data }) => {
    try {
        scope.postMessage({ id: data.id, value: await guarded(data) });
    } catch (error: any) {
        scope.postMessage({ id: data.id, error: String(error?.message ?? error), trapped: error instanceof Trapped });
    }
};
