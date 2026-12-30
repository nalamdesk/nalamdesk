/**
 * An organisation's cloud work: one NalamDesk Cloud link per facility, as on a
 * server. Every open browser does it, unless the records name a clinic
 * computer, which then does it for them all. Reads are answered from memory
 * and saves go through the journal, where each item of mail counts once
 * however many devices fetched it.
 *
 * Nothing here holds a request context across an await: in a browser that
 * would leak into whatever else runs meanwhile. Each facility has services of
 * its own instead, and a context lasts only for a step of database work.
 */
import { createHash, createHmac } from 'node:crypto';
import type { AbdmInboxRow } from '../../main/cloud/AbdmInbox';
import {
    AbdmMailboxProcessor, SHARE_PATH, envelopesOf, MAX_RECORDS_PER_PUSH,
    type AbdmItemOutcome, type AbdmMailboxProcessorDeps, type AbdmMailboxStore
} from '../../main/cloud/AbdmMailboxProcessor';
import { CloudLink } from '../../main/cloud/CloudLink';
import { rawPublicKey, type CloudDeviceRow } from '../../main/cloud/DeviceIdentity';
import type { HandleResult } from '../../main/cloud/MailboxReader';
import { AbdmAbhaService } from '../../main/services/AbdmAbhaService';
import { abdmConfigView, AbdmRelayService } from '../../main/services/AbdmRelayService';
import { AccessPolicy } from '../../main/services/AccessPolicy';
import { FideliusService, parseKeyMaterial } from '../../main/services/FideliusService';
import { HIP_HI_REQUEST_PATH, HipService, type HipStore } from '../../main/services/HipService';
import { HIU_ON_REQUEST_PATH, HiuService, type HiuDeps, type HiuTransfer } from '../../main/services/HiuService';
import type { Unit } from '../../main/services/unit';
import { ABDM_IDENTITY_METHODS, abdmIdentityMethod } from '../../server/runtime/abdmIdentityMethods';
import { createCloudMethods, type ClinicMethod } from '../../server/runtime/cloudMethods';
import { publishHours } from '../../main/booking/publishHours';
import type { BookingProfile } from '../../shared/booking-profile';
import { parseClinicalBundle } from '../../shared/fhir/parser';
import { runWithContext } from '../../shared/request-context';
import {
    assertSandbox, CONNECTOR_METHODS, connectorAllows,
    NOT_THE_CLINIC_COMPUTER, OUTDATED_CONNECTOR, type ConnectorOptions, type KeyWrapper
} from '../../shared/sealed/connector';
import type { CallHandler } from '../device/calls';
import { JournalError } from '../device/journal-client';
import { OUTDATED, SealedDevice } from '../device/sealed-device';
import type { DatabaseService } from '../../main/services/DatabaseService';
import { keyEpochs, noteKeyEpoch } from './key-epoch';
import { KEEP_MS, type OutsideFile, type OutsideRecords } from './outside';

interface Known {
    /** Whether the cloud work is this device's to do. */
    chosen: boolean;
    facilities: Array<{ id: number; code: string; name: string }>;
    rows: Map<number, CloudDeviceRow | null>;
    settings: Map<number, any>;
    /** For each pairing, how many devices had been removed when its signing key was made. */
    epochs: Map<number, number>;
}

/** Only here to complete the store: the connector applies ABDM items itself. */
const notYet = (): never => { throw new Error('The clinic computer cannot take this yet'); };

/** Outside records whose consent ended go at start, hourly, after every callback and before every read. */
const SWEEP_MS = 60 * 60 * 1000;
/** A reply holds no more of them than this, the oldest left out. */
const MAX_OUTSIDE_BYTES = 6 * 1024 * 1024;
/** What our service answers when a file is too large, or the organisation has no space left. */
const NO_ROOM = [413, 507];
/** The file for records made up while no gateway is connected. */
const MOCK = 'mock-';

/** New mail is looked for this often while nothing announces it. */
const POLL_MS = 30000;
/** A failed save is tried again after this long, doubling up to the second. */
const PUBLISH_EVERY_MS = 60 * 60_000;
const RECHECK_MS = 2000;
const RECHECK_MAX_MS = 30000;
/** How often a gateway answer is tried while its item waits in the mailbox. */
const REPLY_TRIES = 5;
/** Mail that another device took is left to it this long, so that its answer can still be tried again. */
const TAKEN_MS = 2 * 60 * 1000;

/** A new signing key that is still not confirmed after this long was left by a device that closed. */
const UNFINISHED_MS = 60 * 1000;

/** What differs between a browser and the clinic computer. */
export interface CloudHost {
    cloud: ConnectorOptions['cloud'];
    /** The clinic computer works while it is the chosen one; a browser while there is none. */
    role: 'clinic-computer' | 'browser';
    keyStore: KeyWrapper;
    outside: OutsideRecords;
    /** Clears what is kept for the cloud work once it is another device's. */
    replaced?: () => Promise<void>;
    /** Sends encrypted records to their requester; through the relay when not given. */
    post?: (url: string, body: string) => Promise<boolean>;
    encrypt?: (value: string, publicKeyPem: string) => Promise<string>;
    /** Whether the service can announce new mail to this device. */
    doorbell: boolean;
    pollSeconds?: number;
}

export function checkCloud({ cloud }: Pick<ConnectorOptions, 'cloud'>): void {
    assertSandbox(cloud?.relayUrl ?? null, 'abdm-sandbox');
    assertSandbox(cloud?.bookingUrl ?? null, 'book-sandbox');
}

export function clinicCloud(device: SealedDevice, host: CloudHost) {
    const { keyStore, cloud, outside, pollSeconds } = host;
    checkCloud({ cloud });
    /** Whether the cloud work is this device's, by the records as they are now. */
    const mine = (records: DatabaseService): boolean => {
        const chosen = records.getSealedConnector()?.device;
        return host.role === 'browser' ? !chosen : chosen === device.id;
    };
    /** For which state of the choice the outside records were last looked through. */
    let swept: boolean | null = null;
    let known: Known = { chosen: false, facilities: [], rows: new Map(), settings: new Map(), epochs: new Map() };
    const links = new Map<number, CloudLink>();
    let reading: Promise<unknown> = Promise.resolve();
    let stopped = false;
    /** The records while a step is open; the step's work reads and writes them. */
    let open: DatabaseService | null = null;
    const rechecks = new Map<number, ReturnType<typeof setTimeout>>();
    const delays = new Map<number, number>();

    const inStep = <T>(work: (records: DatabaseService) => T): T => {
        if (!open) throw new Error('No step of database work is open');
        return work(open);
    };

    /** A mailbox item whose save failed waits in the mailbox: fetched again soon. */
    const recheck = (facilityId: number) => {
        if (stopped || rechecks.has(facilityId)) return;
        const wait = delays.get(facilityId) ?? RECHECK_MS;
        delays.set(facilityId, Math.min(wait * 2, RECHECK_MAX_MS));
        rechecks.set(facilityId, setTimeout(() => {
            rechecks.delete(facilityId);
            links.get(facilityId)?.checkMailbox().catch(() => undefined);
        }, wait));
    };

    /** One save through the journal, which the connector then reads back. */
    const unitFor = (facilityId: number): Unit => async <T>(work: () => T): Promise<T> => {
        let result: T;
        try {
            result = await device.run((records) => runWithContext({ userId: 0, facilityId }, () => {
                // The choice may have changed since this was begun.
                if (!mine(records)) throw new Error(NOT_THE_CLINIC_COMPUTER);
                open = records;
                try {
                    return work();
                } finally {
                    open = null;
                }
            }));
        } catch (error) {
            recheck(facilityId);
            throw error;
        }
        delays.delete(facilityId);
        await refresh();
        return result;
    };

    const read = (records: DatabaseService): Known => {
        const facilities = records.listFacilitiesForCloud();
        return {
            chosen: mine(records),
            facilities,
            rows: new Map(facilities.map(({ id }) => [id, records.getCloudDevice(id)])),
            settings: new Map(facilities.map(({ id }) => [id, records.getSettings(id)])),
            epochs: keyEpochs(records)
        };
    };

    /** Made once, on first use. */
    const perFacility = <T>(make: (facilityId: number) => T) => {
        const made = new Map<number, T>();
        const get = (facilityId: number): T => {
            let one = made.get(facilityId);
            if (!one) made.set(facilityId, one = make(facilityId));
            return one;
        };
        return { get, clear: () => made.clear() };
    };

    // What these hold in memory (codes under way, patients' own tokens) goes nowhere else.
    const { get: relayFor } = perFacility((facilityId) => new AbdmRelayService({
        getSettings: () => known.settings.get(facilityId),
        relay: () => linkFor(facilityId).abdmRelay(),
        pairedHfrId: () => linkFor(facilityId).pairing.status().hfrId ?? null
    }));
    const { get: abhaFor } = perFacility((facilityId) => new AbdmAbhaService({ relay: relayFor(facilityId), encrypt: host.encrypt }));

    /** The records' own methods, inside the open step. */
    const inRecords = new Proxy({}, {
        get: (_, name: string) => (...args: unknown[]) => inStep((records) => (records as any)[name](...args))
    });

    /**
     * The code the desk reads to a patient who is linking records. Worked out
     * from the facility's own private key, so that any of the organisation's
     * devices can show it, and nothing but them.
     */
    const linkCode = (facilityId: number, linkRef: string): string => {
        const key = linkFor(facilityId).pairing.sealingKey().privateKey().export({ type: 'pkcs8', format: 'der' });
        const digest = createHmac('sha256', key).update(`nalamdesk-link-code:${linkRef}`).digest();
        return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0');
    };
    /** Null once it has been used, given up or run out. */
    const liveLinkCode = (facilityId: number, linkRef: string) => readIn(facilityId, (records) => {
        const request = records.getHipLinkRequest(linkRef);
        return request?.status === 'pending' && Number(request.expires_at) > Date.now() ? linkCode(facilityId, linkRef) : null;
    });

    const postFor = (facilityId: number) => host.post ?? ((url: string, body: string) => linkFor(facilityId).deliver(url, body));
    const hips = perFacility((facilityId) => new HipService({
        store: inRecords as HipStore,
        unit: unitFor(facilityId),
        relay: relayFor(facilityId),
        hipId: () => linkFor(facilityId).pairing.status().hfrId ?? null,
        newOtp: (linkRef) => linkCode(facilityId, linkRef),
        deliver: (url, body) => postFor(facilityId)(url, body)
    }));
    const hipFor = hips.get;
    const { get: fideliusFor } = perFacility((facilityId) => new FideliusService({
        fetchFn: async (url, init) => ({ ok: await postFor(facilityId)(url, init.body) })
    }));

    // Asking other hospitals for records. Each request has a key pair of its
    // own, and what arrives never enters the shared records.
    const hius = perFacility((facilityId) => new HiuService({
        unit: unitFor(facilityId),
        store: inRecords as HiuDeps['store'],
        relay: relayFor(facilityId),
        getSettings: () => known.settings.get(facilityId),
        hiuId: () => linkFor(facilityId).pairing.status().hfrId ?? null,
        dataPushUrl: () => known.rows.get(facilityId)?.data_push_url ?? null,
        requester: (userId) => inStep((records) => records.getHiuRequester(userId)),
        requestKeys: (requestId) => outside.newRequest(requestId),
        detailsFirst: true
    }));
    const hiuFor = hius.get;

    /** A step of reading; nothing changes, so nothing is saved. */
    const readIn = <T>(facilityId: number, work: (records: DatabaseService) => T): Promise<T> =>
        device.run((records) => runWithContext({ userId: 0, facilityId }, () => work(records)));

    /** When the records under a consent artefact must be gone; nothing while they may stay. */
    const ended = (records: DatabaseService, file: OutsideFile): boolean => {
        if (!mine(records)) return true;
        const consent = records.getConsentById(file.consentId);
        if (!consent || consent.status !== 'granted') return true;
        if (file.artefactId.startsWith(MOCK)) return false;
        const artefact = records.findHiuArtefact('id', file.artefactId) as any;
        if (!artefact || artefact.status !== 'granted') return true;
        return !!artefact.data_erase_at && !(Date.parse(artefact.data_erase_at) > device.now());
    };

    /** Drops what no consent covers any more. Worked out from the records as they are now. */
    const dropEnded = async (): Promise<void> => {
        const gone: string[] = [];
        for (const file of await outside.files()) {
            const at = file.at ?? 0;
            if (device.at.n < at) await device.reach(at);
            // Still behind the device that wrote it: its consent may be news here.
            if (device.at.n < at) continue;
            if (await readIn(file.facilityId, (records) => ended(records, file))) gone.push(file.artefactId);
        }
        await outside.remove(gone);
    };
    const quietly = (work: Promise<void>) => work.catch((error) => console.warn('[sealed] outside records were not swept', error));
    /** Also what is past its time whatever the consent says, and what was left behind. */
    const sweep = () => quietly(dropEnded().then(() => outside.tidy()));
    const sweeping = setInterval(sweep, SWEEP_MS);

    /** Takes in the records as they are now, and starts or stops links to match. */
    const refresh = (): Promise<void> => {
        const next = reading.then(async () => {
            if (stopped) return;
            known = await device.run(read);
            if (!known.chosen) {
                for (const link of links.values()) link.stop();
                links.clear();
                hips.clear();
                hius.clear();
                await host.replaced?.();
            } else {
                for (const { id } of known.facilities) if (known.rows.get(id)) linkFor(id);
                replaceOldKeys();
            }
            if (swept !== known.chosen) {
                swept = known.chosen;
                void sweep();
            }
        });
        reading = next.catch(() => undefined);
        return next;
    };

    function linkFor(facilityId: number): CloudLink {
        let link = links.get(facilityId);
        if (!link) {
            const unit = unitFor(facilityId);
            /**
             * A change is worked out from the row in memory. If another device
             * has changed it since, saving would undo that: a new signing key,
             * say, which nothing could then sign with.
             */
            const changeRow = (change: (records: DatabaseService) => void): Promise<void> => {
                const base = known.rows.get(facilityId) ?? null;
                return unit(() => inStep((records) => {
                    const now = records.getCloudDevice(facilityId);
                    if (now?.signing_public !== base?.signing_public || now?.updated_at !== base?.updated_at) {
                        throw new Error('Another device has just changed the pairing. Try again.');
                    }
                    change(records);
                }));
            };
            link = new CloudLink({
                store: {
                    getCloudDevice: () => known.rows.get(facilityId) ?? null,
                    saveCloudDevice: (row: CloudDeviceRow) => changeRow((records) => {
                        const before = records.getCloudDevice(facilityId);
                        records.saveCloudDevice(row, facilityId);
                        if (before?.signing_public !== row.signing_public) noteKeyEpoch(records, facilityId, device.epoch);
                    }),
                    clearCloudDevice: () => changeRow((records) => records.clearCloudDevice(facilityId)),
                    saveAppointmentRequest: (request) => inStep((records) => records.saveAppointmentRequest(request)),
                    getAppointmentRequest: (id) => inStep((records) => records.getAppointmentRequest(id)),
                    cancelAppointmentRequest: (id, status) => inStep((records) => records.cancelAppointmentRequest(id, status)),
                    updateAppointmentRequestStatus: (id, status) => inStep((records) => records.updateAppointmentRequestStatus(id, status)),
                    acceptAppointmentRequest: (id, slot) => inStep((records) => records.acceptAppointmentRequest(id, slot)),
                    saveAbdmInboxItem: notYet
                },
                unit,
                applyAbdm: (row) => applyAbdm(facilityId, row),
                onPairingChange: () => abhaFor(facilityId).invalidateCert(),
                doorbell: host.doorbell,
                keyDue: () => keyIsOld(facilityId),
                keyStore: {
                    status: () => ({ available: true, provider: host.role }),
                    protect: (value) => keyStore.protect(value),
                    unprotect: (value) => keyStore.unprotect(value)
                },
                appVersion: cloud?.appVersion ?? '',
                baseUrl: (audience) => (audience === 'relay' ? cloud?.relayUrl : audience === 'booking' ? cloud?.bookingUrl : null) ?? null,
                fetchFn: cloud?.fetch
            });
            links.set(facilityId, link);
            if (known.chosen) link.start();
        }
        return link;
    }

    /** A removed device may have seen the signing key, so a removal calls for a new one. */
    const keyIsOld = (facilityId: number) => (known.epochs.get(facilityId) ?? 0) < device.epoch;
    /** Also finishes what a device began and did not. Tried again with the next look for mail. */
    const replaceOldKeys = () => {
        for (const [facilityId, link] of links) {
            const row = known.rows.get(facilityId);
            const unfinished = !!row?.previous_signing_public && Date.now() - row.updated_at > UNFINISHED_MS;
            if (link.pairing.status().state !== 'paired' || !(unfinished || keyIsOld(facilityId))) continue;
            link.pairing.rotateSigningKeyIfDue().catch((error) => console.warn('[sealed] the signing key was not replaced', error));
        }
    };

    const { get: processorFor } = perFacility((facilityId) => new AbdmMailboxProcessor({
        store: inRecords as AbdmMailboxStore,
        hiu: {
            handleNotify: (kind, payload) => hiuFor(facilityId).handleNotify(kind, payload),
            // Pushes are kept by `applyPush`, which opens them with their own request's keys.
            decryptRecord: () => { throw new Error('Not here'); },
            applyCallback: (path, body) => hiuFor(facilityId).applyCallback(path, body),
            acknowledgeNotify: (requestId, ids) => hiuFor(facilityId).acknowledgeNotify(requestId, ids),
            fetchArtefactDetails: (consentId) => hiuFor(facilityId).fetchArtefactDetails(consentId)
        },
        hip: { applyCallback: (path, body, requestId) => hipFor(facilityId).applyCallback(path, body, requestId) },
        relay: () => linkFor(facilityId).abdmRelay()
    }));

    /** Records on their way to who asked for them. */
    const sending = new Set<Promise<void>>();

    /** An answer the gateway has not taken, by mailbox item. */
    const unanswered = new Map<string, { reply: () => Promise<void>; tries: number }>();
    /** When mail that another device took was first found still waiting. */
    const taken = new Map<string, number>();
    /** Left for the device that took it, which acknowledges it once it has answered. */
    const leave = (id: string): HandleResult => {
        const since = taken.get(id) ?? Date.now();
        taken.set(id, since);
        if (Date.now() - since < TAKEN_MS) return 'retry';
        taken.delete(id);
        return 'saved';
    };
    /** Applied here, so waiting for nobody else. */
    const applied = new Set<string>();

    /** The item stays in the mailbox until its answer goes through, or has been tried often enough. */
    const answer = async (facilityId: number, id: string, reply: () => Promise<void>): Promise<HandleResult> => {
        try {
            await reply();
            delays.delete(facilityId);
        } catch (error) {
            const tries = (unanswered.get(id)?.tries ?? 0) + 1;
            console.warn('[sealed] the gateway was not answered', error);
            if (tries < REPLY_TRIES) {
                unanswered.set(id, { reply, tries });
                recheck(facilityId);
                return 'retry';
            }
        }
        unanswered.delete(id);
        return 'saved';
    };

    /**
     * One callback, applied once: in the same save as a note of it with nothing
     * of what it carried. The gateway is answered after that save counts.
     */
    const applyAbdm = async (facilityId: number, row: AbdmInboxRow): Promise<HandleResult> => {
        // Applied before: only its answer is still owed.
        const owed = unanswered.get(row.id);
        if (owed) return answer(facilityId, row.id, owed.reply);
        if (row.type === 'abdm-data-push') return applyPush(facilityId, row);
        let outcome: AbdmItemOutcome | null;
        try {
            outcome = await unitFor(facilityId)(() => {
                if (inStep((records) => records.hasAbdmMailboxItem(row.id))) return null;
                const done = processorFor(facilityId).applyItem({ ...row, status: 'new', facility_id: facilityId });
                inStep((records) => {
                    records.saveAbdmInboxItem({ ...row, payload: '' });
                    records.setAbdmMailboxStatus(row.id, done.status);
                });
                return done;
            });
        } catch (error) {
            console.warn('[sealed] an ABDM callback was not saved', error);
            return 'retry';
        }
        if (!outcome) return applied.has(row.id) ? 'saved' : leave(row.id);
        applied.add(row.id);
        outcome.onSaved?.();
        // Records are sent once, as a server sends them: sending a transfer
        // again would hand them over twice. Every other answer is tried again.
        const once = row.path === HIP_HI_REQUEST_PATH;
        if (once && outcome.reply) {
            const sent: Promise<void> = outcome.reply().catch((error) => console.warn('[sealed] the records were not sent', error))
                .finally(() => { sending.delete(sent); });
            sending.add(sent);
        }
        // A consent may have just ended; and a push may have been waiting for this.
        await quietly(dropEnded());
        if (row.path === HIU_ON_REQUEST_PATH) setTimeout(() => links.get(facilityId)?.checkMailbox().catch(() => undefined), 0);
        return outcome.reply && !once ? answer(facilityId, row.id, outcome.reply) : 'saved';
    };

    /** What a push answers, or why it is not taken. */
    const pushFor = (facilityId: number, row: AbdmInboxRow, body: any, transactionId: string) =>
        readIn(facilityId, (records): { done: true } | { early: boolean } | { transfer: HiuTransfer } => {
            if (records.hasAbdmMailboxItem(row.id)) return { done: true };
            let transfer: HiuTransfer | null = null;
            try {
                transfer = hiuTransfer(facilityId, records, transactionId, body);
            } catch {
                return { early: false };
            }
            if (transfer) return { transfer };
            // It may have overtaken the answer that names its transaction.
            const early = (records.getConsents() as any[]).some((consent) => consent.status === 'granted'
                && (records.getHiuArtefacts(consent.id) as any[]).some((artefact) => artefact.transfer_status === 'requested'));
            return { early };
        });
    const hiuTransfer = (facilityId: number, records: DatabaseService, transactionId: string, body: any) => {
        open = records;
        try {
            return hiuFor(facilityId).transferFor(transactionId, body);
        } finally {
            open = null;
        }
    };

    /**
     * A page of records: opened with its request's keys, written to the outside
     * files, and only then marked as received in the records. Nothing of what
     * it held is logged or saved there. Every open browser may do it at once:
     * the files take it once, and so do the records.
     */
    const applyPush = async (facilityId: number, row: AbdmInboxRow): Promise<HandleResult> => {
        let body: any = null;
        try { body = JSON.parse(row.payload); } catch { /* refused below */ }
        const transactionId = String(body?.transactionId ?? '').trim();
        try {
            const found = await pushFor(facilityId, row, body, transactionId);
            if ('done' in found) return applied.has(row.id) ? 'saved' : leave(row.id);
            if ('early' in found) {
                if (found.early) return 'retry';
                await noted(facilityId, row, 'failed', () => null);
                return 'saved';
            }
            const { transfer } = found;
            const pair = transfer.requestId ? await outside.request(transfer.requestId) : null;
            const envelopes = envelopesOf(body);
            const refs = envelopes.map((envelope) => envelope.careContextRef);
            let records: Array<{ careContextRef: string | null; bundleJson: string }> | null = null;
            try {
                if (!pair || envelopes.length === 0 || envelopes.length > MAX_RECORDS_PER_PUSH) throw new Error('unreadable');
                const sums = (Array.isArray(body.entries) ? body.entries : []).filter((e: any) => typeof e?.content === 'string');
                records = envelopes.map((envelope, at) => {
                    const text = fideliusFor(facilityId).decryptPlaintext(envelope.envelope, pair.privatePem, pair.nonce);
                    const sum = sums[at]?.checksum;
                    // Noted only: AES-GCM already shows the record arrived as it was sealed.
                    if (sum && sum !== createHash('md5').update(text, 'utf8').digest('hex')) { // NOSONAR
                        console.warn('[sealed] a record did not match its checksum');
                    }
                    return { careContextRef: envelope.careContextRef, bundleJson: JSON.stringify(JSON.parse(text)) };
                });
            } catch {
                console.warn('[sealed] a data push could not be opened');
            }
            if (records) {
                const file = { artefactId: transfer.artefactId, consentId: Number(transfer.consent.id), facilityId, at: device.at.n };
                try {
                    await outside.add(file, records);
                } catch (error) {
                    // There is no room for it, and trying again would not make any.
                    if (!(error instanceof JournalError && NO_ROOM.includes(error.status))) throw error;
                    console.warn('[sealed] there was no room for a data push');
                    records = null;
                }
            }
            const tell = await noted(facilityId, row, records ? 'processed' : 'failed',
                () => hiuFor(facilityId).completeTransfer(transfer, refs, !!records, transactionId));
            if (transfer.requestId) {
                const count = Number(body?.pageCount) || 1;
                if (records) await outside.pageKept(transfer.requestId, Number(body?.pageNumber) || 1, count);
                else await outside.endRequest(transfer.requestId);
            }
            await quietly(dropEnded());
            if (tell === undefined) return leave(row.id);
            applied.add(row.id);
            // Saying how it went can be said again, so it is until the gateway takes it.
            return tell ? answer(facilityId, row.id, tell) : 'saved';
        } catch (error) {
            console.warn('[sealed] a data push was not saved', (error as Error).name);
            recheck(facilityId);
            return 'retry';
        }
    };

    /** Notes a push as taken; returns what then tells the consent manager how it went, or undefined if another device had taken it. */
    const noted = async (
        facilityId: number, row: AbdmInboxRow, status: 'processed' | 'failed', finish: () => (() => Promise<void>) | null
    ) => {
        return unitFor(facilityId)(() => {
            if (inStep((records) => records.hasAbdmMailboxItem(row.id))) return undefined;
            const after = finish();
            inStep((records) => {
                records.saveAbdmInboxItem({ ...row, payload: '' });
                records.setAbdmMailboxStatus(row.id, status);
            });
            return after;
        });
    };

    /** The files of a patient's consents, looked up now so that merged charts keep working. */
    const filesOf = async (facilityId: number, patientId: number) => {
        // One written further on than this device has got may be of a consent that has ended since.
        const files = (await outside.files()).filter((file) => file.facilityId === facilityId && (file.at ?? 0) <= device.at.n);
        return readIn(facilityId, (records) => {
            const consents = new Set((records.getConsents(patientId) as any[]).map((consent) => Number(consent.id)));
            return files.filter((file) => consents.has(file.consentId)).map((file) => ({
                ...file,
                eraseAt: file.artefactId.startsWith(MOCK)
                    ? null : (records.findHiuArtefact('id', file.artefactId) as any)?.data_erase_at as string | null
            }));
        });
    };

    const externalRecords = async (facilityId: number, patientId: number) => {
        await dropEnded();
        const found: any[] = [];
        for (const file of await filesOf(facilityId, patientId)) {
            for (const record of await outside.read(file.artefactId)) {
                const keep = Date.parse(record.fetchedAt) + KEEP_MS;
                const erase = file.eraseAt ? Date.parse(file.eraseAt) : Number.NaN;
                const shown = {
                    id: record.id, consentId: file.consentId, fetchedAt: record.fetchedAt,
                    expiresAt: new Date(erase < keep ? erase : keep).toISOString(), status: 'cached'
                };
                try {
                    found.push({ ...shown, parsed: parseClinicalBundle(record.bundleJson) });
                } catch {
                    found.push({ ...shown, parsed: null, error: 'Unreadable record.' });
                }
            }
        }
        found.sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt));
        let size = 0;
        const fits = found.filter((record) => (size += Buffer.byteLength(JSON.stringify(record))) <= MAX_OUTSIDE_BYTES);
        return fits.length === found.length ? fits : [...fits, { omitted: found.length - fits.length }];
    };

    const clearExternalRecords = async (facilityId: number, patientId: number, userId: number) => {
        const files = await filesOf(facilityId, patientId);
        await outside.remove(files.map((file) => file.artefactId));
        await unitFor(facilityId)(() => inStep((records) =>
            records.logAudit('DELETE', 'abdm_fetched_records', patientId, userId, 'HIU external-records cache cleared')));
        return { changes: files.length };
    };

    const fetchRecords = async (facilityId: number, consentId: number, userId: number) => {
        if (!relayFor(facilityId).isMockMode()) return hiuFor(facilityId).fetchForConsent(consentId, userId);
        const consent = await readIn(facilityId, (records) => records.getConsentById(consentId));
        if (!consent) throw new Error('Consent request not found.');
        if (consent.status !== 'granted') throw new Error('Records can only be fetched for a granted consent.');
        const bundleJson = JSON.stringify(hiuFor(facilityId).buildMockClinicalBundle(consent));
        await outside.add({ artefactId: `${MOCK}${consentId}`, consentId, facilityId, at: device.at.n }, [{ careContextRef: null, bundleJson }]);
        return { stored: 1 };
    };

    const status = (facilityId: number) => {
        const link = linkFor(facilityId);
        return {
            ...link.pairing.status(),
            facilityId,
            // Screens show neither where this build cannot reach it.
            offered: { pairing: !!cloud?.relayUrl, booking: !!cloud?.bookingUrl },
            listingEnabled: !!known.settings.get(facilityId)?.cloud_enabled,
            mailbox: link.mailboxStatus()
        };
    };

    const facilities = () => known.facilities.map((facility) => {
        const { state, hfrId, label, listingEnabled } = status(facility.id);
        return { facilityId: facility.id, code: facility.code, name: facility.name, state, hfrId: hfrId ?? null, label: label ?? null, listingEnabled };
    });

    /** What the open times are worked out from, read inside a step. */
    const hoursStore = {
        getBookingProfile: () => inStep((records) => records.getBookingProfile()),
        getAppointments: (date: string) => inStep((records) => records.getAppointments(date) as { time?: string; status?: string }[])
    };

    /** A server's cloud methods, on this device's links; what they write goes in a step. */
    const { get: methodsFor } = perFacility((facilityId): Record<string, ClinicMethod> => createCloudMethods({
        saveSettings: (settings: unknown) => inStep((records) => records.saveSettings(settings)),
        updateAppointmentRequestStatus: (id: string, value: string) => inStep((records) => records.updateAppointmentRequestStatus(id, value)),
        acceptAppointmentRequest: (id: string, slot: { date: string; time: string }) => inStep((records) => records.acceptAppointmentRequest(id, slot)),
        ...hoursStore,
        saveBookingProfile: (profile: BookingProfile) => inStep((records) => records.saveBookingProfile(profile))
    } as unknown as DatabaseService, {
        get cloudLink() { return linkFor(facilityId); },
        cloudStatus: (id = facilityId) => status(id),
        cloudFacilities: facilities,
        unit: unitFor(facilityId)
    }));

    const { get: identityFor } = perFacility((facilityId) => ({
        db: {
            receiveAbhaShare: (payload: unknown, userId?: number) => inStep((records) => records.receiveAbhaShare(payload as any, userId)),
            logAudit: (action: string, table: string, recordId: any, userId: any, details: string) =>
                inStep((records) => records.logAudit(action, table, recordId, userId, details))
        },
        relay: relayFor(facilityId),
        abha: abhaFor(facilityId),
        unit: unitFor(facilityId)
    }));
    const transfer = (facilityId: number, bundle: unknown) => {
        const settings = known.settings.get(facilityId) || {};
        if (!settings.abdm_recipient_key) throw new Error('No recipient key configured. Add one under Settings → ABDM first.');
        if (!bundle) throw new Error('A health record bundle is required.');
        return fideliusFor(facilityId).pushBundle(bundle, settings.abdm_recipient_key, settings.abdm_hip_endpoint || '');
    };
    const run = (facilityId: number, method: string, args: unknown[], user: { id: number; role: string }): unknown => {
        if (method === 'abdmGetConfig') return abdmConfigView(known.settings.get(facilityId), relayFor(facilityId));
        const payload = (args[0] || {}) as Record<string, any>;
        if (method === 'abdmHipLinkVisit') return hipFor(facilityId).linkVisit(Number(payload['visitId']));
        if (method === 'abdmHipLinkCode') return liveLinkCode(facilityId, String(args[0] ?? ''));
        if (method === 'abdmTransferBundle') return transfer(facilityId, payload['bundle']);
        if (method === 'abdmReadRecipientKey') return parseKeyMaterial(String(args[0] ?? ''));
        if (method === 'abdmHiuRequestConsent') {
            const { patientId = null, abhaAddress, hiTypes, dateFrom = null, dateTo = null, doctorId = null } = payload;
            return hiuFor(facilityId).requestConsent({ patientId, abhaAddress, hiTypes, dateFrom, dateTo, doctorId }, user.id);
        }
        if (method === 'abdmHiuFetchRecords') return fetchRecords(facilityId, Number(payload['consentId']), user.id);
        if (method === 'abdmHiuGetExternalRecords') return externalRecords(facilityId, Number(payload['patientId']));
        if (method === 'abdmHiuClearExternalRecords') return clearExternalRecords(facilityId, Number(payload['patientId']), user.id);
        if (ABDM_IDENTITY_METHODS.includes(method)) {
            return abdmIdentityMethod(method, payload, user, identityFor(facilityId));
        }
        return methodsFor(facilityId)[method].run(args, user);
    };

    /** Runs what a device asks, this one included, if its person may. */
    const handle: CallHandler = async ({ method, args, actor }) => {
        // A newer page asking for what this code does not have.
        if (!Object.prototype.hasOwnProperty.call(CONNECTOR_METHODS, method)) throw new Error(OUTDATED_CONNECTOR);
        try {
            const role = await device.run((records) => {
                if (!mine(records)) throw new Error(NOT_THE_CLINIC_COMPUTER);
                const held = records.getFacilityRole(actor.userId, actor.facilityId);
                const access = CONNECTOR_METHODS[method];
                const allowed = !!held && (access === 'policy'
                    ? new AccessPolicy({
                        getRoles: () => records.getAllRoles(),
                        getAllOverrides: () => records.getAllOverrides() as any
                    }).allows(held, method, actor.userId)
                    : connectorAllows(access, held));
                if (allowed) return held;
                records.auditDenial({ user: { id: actor.userId, role: held ?? 'no-access' }, method, channel: 'ipc' });
                return null;
            });
            if (!role) throw new Error('Your role does not allow that');
            await refresh();
            return await run(actor.facilityId, method, args, { id: actor.userId, role });
        } catch (error: any) {
            throw error?.message === OUTDATED ? new Error(OUTDATED_CONNECTOR) : error;
        }
    };

    // The doorbell may be unable to connect, or slow to come back after the
    // network does; and after a sleep it can seem live when it is not.
    const every = pollSeconds ? pollSeconds * 1000 : POLL_MS;
    let looked = Date.now();
    let published = 0;
    const look = async () => {
        const slept = Date.now() - looked > 2 * every;
        looked = Date.now();
        // What this device's own screens saved is not announced to it. This replaces old keys too.
        await refresh();
        for (const link of links.values()) {
            if (link.pairing.status().state !== 'paired') continue;
            if (slept || link.mailboxStatus().doorbell !== 'live') link.checkMailbox().catch(() => undefined);
        }
        // Days pass and appointments are booked here, so the open times go out again.
        if (Date.now() - published < PUBLISH_EVERY_MS) return;
        published = Date.now();
        for (const [facilityId, link] of links) {
            if (link.pairing.status().state !== 'paired' || !known.settings.get(facilityId)?.cloud_enabled) continue;
            publishHours(link.booking, hoursStore, unitFor(facilityId))
                .catch((error) => console.warn('[sealed] the open times were not published', error));
        }
    };
    const watch = setInterval(() => void look().catch((error) => console.warn('[sealed] mail was not looked for', error)), every);

    const pairedLinks = () => [...links.values()].filter((link) => link.pairing.status().state === 'paired');

    /** Looks for mail now, and resolves once what it found has been answered. */
    const answerMail = async (): Promise<void> => {
        await refresh();
        await Promise.all(pairedLinks().map((link) => link.checkMailbox()));
        // Also what is being tried again, or waits for the item before it.
        while (!stopped && (sending.size || rechecks.size)) {
            if (sending.size) await Promise.all(sending);
            else await new Promise((resolve) => setTimeout(resolve, 200));
        }
    };

    /** A signed call to the relay for each facility: they pair, and are asked about, one by one. */
    const eachPairing = async (method: 'GET' | 'POST', path: string, body?: object) => {
        await refresh();
        const answers = [];
        for (const link of pairedLinks()) {
            const response = await link.client.signed('relay', method, path, body);
            if (response.status === 409) throw new Error('Too many phones already answer ABDM for this organisation. Turn it off on another one first.');
            if (response.status < 200 || response.status >= 300) throw new Error('NalamDesk Cloud could not be reached. Try again.');
            answers.push(response.body);
        }
        return answers;
    };

    return {
        refresh,
        handle,
        answerMail,
        /** Being woken when there is mail and no page is open: `endpoint` is where this browser is reached. */
        waking: {
            /** Null while there is nothing to be woken for. */
            key: async (): Promise<string | null> => (await eachPairing('GET', '/device/wake'))[0]?.key ?? null,
            start: async (endpoint: string) => { await eachPairing('POST', '/device/wake', { endpoint }); },
            stop: async (endpoint: string) => { await eachPairing('POST', '/device/wake/stop', { endpoint }); }
        },
        stop() {
            stopped = true;
            clearInterval(watch);
            clearInterval(sweeping);
            for (const timer of rechecks.values()) clearTimeout(timer);
            rechecks.clear();
            for (const link of links.values()) link.stop();
            links.clear();
        }
    };
}

export type ClinicCloud = ReturnType<typeof clinicCloud>;
