/**
 * Runs the records code off the page's thread. The clinic's key and the
 * database live here and nowhere else in the page.
 */
import type { SealedDevicesView, WaitingDevice } from '../../shared/sealed/devices-screen';
import { readOrganisationId } from '../../shared/sealed/join';
import { isRecoveryDevice } from '../../shared/sealed/recovery';
import { decodeJoinRequest, decodeTicket, encodeTicket, STAFF_DEVICE_NAME } from '../../shared/sealed/ticket';
import { loadSqlite } from '../engine/load-sqlite';
import { importBoxKey, importSigningKey } from '../device/device-keys';
import { JoinAttempt, JoinReview } from '../device/join';
import { forgetIdentity, loadIdentity, newIdentity, updateIdentity, sessionKeeper } from '../device/identity';
import { assertRecoveryCodeOf, endUsedRecoveries, recover, replaceRecoveryCodes, restore, signUp } from '../device/sign-up';
import { JournalClient, JournalError } from '../device/journal-client';
import { deleteDisks, openDisks } from '../device/browser-disks';
import { deleteDatabase, IndexedDbStore } from '../device/local-store';
import { SealedDevice, type SealedDeviceOptions } from '../device/sealed-device';
import { screensApi } from '../device/screens-api';
import { StaffSession } from '../device/staff';
import { browserCloud } from './browser-cloud';
import type { DeviceList, OpenRequest, Operations, Reply, Request, Standing } from './protocol';
import { verify } from './shims/argon2';
import { cedarReady } from './shims/cedar';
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
/** ABDM and online booking, while this page is open. */
let cloud: ReturnType<typeof browserCloud> | null = null;
const readCloud = () => void cloud?.refresh().catch((error) => console.warn('[sealed] the cloud settings could not be read', error));
const stopCloud = () => {
    cloud?.stop();
    cloud = null;
};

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
    await cedarReady(new URL('cedar.wasm', scope.location.href).href);
    return sqlite3;
};

/**
 * Coming back with a recovery code copies the records twice, to let this
 * device in and then as that device: one half of the bar for each.
 */
let half: 'none' | 'first' | 'second' = 'none';
const tellDownload: SealedDeviceOptions['onDownload'] = ({ done, of, waiting }) => scope.postMessage({
    event: 'download', done: half === 'second' ? of + done : done, of: half === 'none' ? of : 2 * of, waiting
});

async function openDevice({ origin, ticket: code, device: id, signingKey, boxKey }: Membership) {
    if (device) throw new Error('The records are already open');
    const ticket = decodeTicket(code);
    const name = `nalamdesk-sealed-${ticket.clinic}-${id}`;
    await hold(name);
    let opening: SealedDevice | undefined;
    try {
        opening = new SealedDevice({
            sqlite3: await engine(), signingKey, clinic: ticket.clinic, device: id, seen: ticket.seen,
            keys: ticket.keys, boxKey,
            devices: ticket.devices, former: ticket.former,
            journal: new JournalClient({ origin, clinic: ticket.clinic, device: id, signingKey }),
            offline: __SEALED_OFFLINE__,
            onDownload: tellDownload,
            onApart: (apart) => scope.postMessage({ event: 'apart', ...apart }),
            store: await IndexedDbStore.open(name, await openDisks(name)),
            onChange: () => {
                scope.postMessage({ event: 'changed', n: opening!.at.n });
                readCloud();
            },
            onAlarm: (message) => scope.postMessage({ event: 'alarm', message })
        });
        const report = await opening.open();
        device = opening;
        void opening.listen();
        return report;
    } catch (error) {
        // Its hold on the database would keep a removed device from being cleared.
        opening?.close();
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
    if (!me?.ticket) return { state: 'none' };
    return { state: 'member', device: me.device, recoveryCodes: me.recoveryCodes, usedCodeLive: !!me.usedRecoveries?.length };
}

const notYet = async () => {
    if ((await loadIdentity())?.ticket) throw new Error('This browser already belongs to an organisation');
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

/** A request to be let in. Its keys are kept only once it is allowed, so a reload asks again. */
let joining: {
    attempt: JoinAttempt;
    keep: (details: { ticket: string; organisation: string }) => Promise<void>;
    organisation: string;
    number?: string;
    ticket?: string;
} | null = null;

async function cancelJoin() {
    await joining?.attempt.cancel();
    joining = null;
}

async function askJoin({ origin, organisation, kind }: Operations['askJoin']['arg']) {
    await notYet();
    await cancelJoin();
    const id = readOrganisationId(organisation);
    const { identity, keep } = await newIdentity(kind);
    const attempt = await JoinAttempt.ask({
        origin, organisation: id, device: { device: identity.device, publicKeys: identity.publicKeys, boxKey: identity.boxKey }
    });
    joining = { attempt, keep, organisation: id };
}

async function checkJoin() {
    if (!joining) throw new Error('Ask again');
    if (!joining.ticket) {
        const found = await joining.attempt.check();
        if (found.state === 'compare') joining.number = found.number;
        if (found.state === 'allowed') joining.ticket = found.ticket;
    }
    return { number: joining.number ?? null, allowed: !!joining.ticket };
}

async function finishJoin() {
    await notYet();
    if (!joining?.ticket) throw new Error('No administrator has allowed this device yet');
    await joining.keep({ ticket: joining.ticket, organisation: joining.organisation });
    joining = null;
    return standing();
}

async function recoverHere({ origin, code, kind }: Operations['recover']['arg']) {
    await notYet();
    const { identity, keep } = await newIdentity(kind);
    half = 'first';
    const { ticket, used } = await recover({
        sqlite3: await engine(), origin, code, device: { id: identity.device, publicKeys: identity.publicKeys }, onDownload: tellDownload
    }).catch((error) => {
        half = 'none';
        throw error;
    });
    half = 'second';
    await keep({ ticket, usedRecoveries: [used] });
    return standing();
}

async function resume(origin: string) {
    const me = await loadIdentity();
    if (!me?.ticket) throw new Error('This browser does not belong to an organisation yet');
    const report = await openDevice({ origin, ticket: me.ticket, device: me.device, signingKey: me.signingKey, boxKey: me.boxKey });
    staff = new StaffSession(opened(), verify);
    screens = screensApi(staff, Date.now, sessionKeeper);
    cloud = browserCloud(opened());
    staff.cloud = cloud.handle;
    readCloud();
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

/** This device's way to the service, outside the records it holds open. */
async function asMember() {
    const me = (await loadIdentity())!;
    const { clinic } = decodeTicket(me.ticket!);
    const journal = new JournalClient({ origin: scope.location.origin, clinic, device: me.device, signingKey: me.signingKey });
    return { me, clinic, journal };
}

/** Not a secret, and shown before anyone has signed in, so it asks for no sign-in. */
async function organisation(): Promise<string> {
    const { me, journal } = await asMember();
    if (me.organisation) return me.organisation;
    const id = await journal.organisation();
    await updateIdentity({ organisation: id });
    return id;
}

async function devicesView(): Promise<SealedDevicesView> {
    const root = await signedIn().isRoot();
    const id = await organisation();
    const names = await signedIn().deviceNames();
    const self = opened().id;
    const current = Object.keys(opened().devices.current);
    const { clinic } = decodeTicket((await loadIdentity())!.ticket!);
    const at = await opened().checkCode();
    const behind = await opened().behind();
    return {
        support: { clinic, save: at.n, check: at.code },
        organisation: id,
        devices: current.filter((one) => !isRecoveryDevice(one)).sort((a, b) => Number(b === self) - Number(a === self) || a.localeCompare(b))
            .map((one) => ({ device: one, name: names[one] ?? null, self: one === self, behind: behind.includes(one) })),
        recoveryCodes: current.filter(isRecoveryDevice).length,
        root,
        newCodes: root ? (await loadIdentity())!.recoveryCodes : undefined
    };
}

/** New devices this one has taken up, until it answers them. */
const reviews = new Map<string, JoinReview>();

async function waitingJoins(): Promise<WaitingDevice[]> {
    await signedIn().requireAdmin();
    const { journal } = await asMember();
    return (await journal.joins())
        // One that another screen has taken up is that screen's to answer.
        .filter((one) => STAFF_DEVICE_NAME.test(one.device) && (!one.approver || reviews.has(one.request)))
        .map(({ request, device }) => ({ request, device }));
}

async function reviewJoin(request: string): Promise<void> {
    await signedIn().requireAdmin();
    if (reviews.has(request)) return;
    const { me, clinic, journal } = await asMember();
    const waiting = (await journal.joins()).find((one) => one.request === request);
    if (!waiting) throw new Error('The new device stopped waiting');
    reviews.set(request, await JoinReview.start(
        { journal, clinic, me: { device: me.device, publicKeys: me.publicKeys, signingKey: me.signingKey } }, waiting));
}

const reviewOf = (request: string) => {
    const review = reviews.get(request);
    if (!review) throw new Error('Ask again on the new device');
    return review;
};

async function joinNumberOf(request: string) {
    await signedIn().requireAdmin();
    return reviewOf(request).number();
}

async function allowJoin(request: string, name: string) {
    await signedIn().requireAdmin();
    const device = await reviewOf(request).allow(opened());
    reviews.delete(request);
    await signedIn().noteDeviceAllowed(device);
    // The device is allowed whether or not the name is taken.
    const unnamed = name.trim() ? await signedIn().nameDevice(device, name).then(() => undefined, (error) => String(error.message)) : undefined;
    return { unnamed };
}

async function refuseJoin(request: string) {
    await signedIn().requireAdmin();
    const review = reviews.get(request);
    reviews.delete(request);
    await (review ? review.refuse() : (await asMember()).journal.refuseJoin(request));
}

/** Only once the service has said this device is out: nothing else can bring its keys back. */
async function forget() {
    const me = await loadIdentity();
    if (!me?.ticket) return;
    const { clinic } = decodeTicket(me.ticket);
    const journal = new JournalClient({ origin: scope.location.origin, clinic, device: me.device, signingKey: me.signingKey });
    const removed = await journal.entry(1).then(() => false, (error) => error instanceof JournalError && error.status === 403);
    if (!removed) throw new Error('This device still belongs to the organisation');
    stopCloud();
    device?.close();
    device = null;
    staff = null;
    screens = null;
    release?.();
    await deleteDisks(`nalamdesk-sealed-${clinic}-${me.device}`);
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
        case 'askJoin': return askJoin(request.arg);
        case 'checkJoin': return checkJoin();
        case 'finishJoin': return finishJoin();
        case 'cancelJoin': return cancelJoin();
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
        case 'organisation': return organisation();
        case 'devicesView': return devicesView();
        case 'waitingJoins': return waitingJoins();
        case 'reviewJoin': return reviewJoin(request.arg.request);
        case 'joinNumber': return joinNumberOf(request.arg.request);
        case 'allowJoin': return allowJoin(request.arg.request, request.arg.name);
        case 'refuseJoin': return refuseJoin(request.arg.request);
        case 'checkCode': return opened().checkCode();
        case 'apart': return opened().apart;
        case 'review': return signedIn().review();
        case 'reviewDone': return signedIn().closeReview(request.arg.id);
        case 'call': return call(request.arg);
        case 'fingerprint': return opened().fingerprint();
        case 'close':
            stopCloud();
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
