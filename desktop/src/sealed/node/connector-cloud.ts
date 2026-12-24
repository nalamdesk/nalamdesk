/**
 * The connector's cloud work: one NalamDesk Cloud link per facility, as on a
 * server, while the records name this device as the clinic computer. Its
 * reads are answered from memory, its saves go through the journal, and other
 * devices ask it for what they need through sealed calls.
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type { AbdmInboxRow } from '../../main/cloud/AbdmInbox';
import {
    AbdmMailboxProcessor, SHARE_PATH, envelopesOf, MAX_RECORDS_PER_PUSH,
    type AbdmItemOutcome, type AbdmMailboxProcessorDeps, type AbdmMailboxStore
} from '../../main/cloud/AbdmMailboxProcessor';
import { CloudLink } from '../../main/cloud/CloudLink';
import type { CloudDeviceRow } from '../../main/cloud/DeviceIdentity';
import type { HandleResult } from '../../main/cloud/MailboxReader';
import { AbdmAbhaService } from '../../main/services/AbdmAbhaService';
import { abdmConfigView, AbdmRelayService } from '../../main/services/AbdmRelayService';
import { AccessPolicy } from '../../main/services/AccessPolicy';
import { FideliusService, parseKeyMaterial } from '../../main/services/FideliusService';
import { checkedPushUrl, HIP_HI_REQUEST_PATH, HipService, pinnedPost, type HipStore } from '../../main/services/HipService';
import { HIU_ON_REQUEST_PATH, HiuService, type HiuDeps, type HiuTransfer } from '../../main/services/HiuService';
import type { Unit } from '../../main/services/unit';
import { ABDM_IDENTITY_METHODS, abdmIdentityMethod } from '../../server/runtime/abdmIdentityMethods';
import { createCloudMethods } from '../../server/runtime/clinicMethods';
import { parseClinicalBundle } from '../../shared/fhir/parser';
import { currentContext, currentFacilityId, runWithContext } from '../../shared/request-context';
import {
    assertSandbox, CONNECTOR_METHODS, connectorAllows, ConnectorOptions,
    NOT_THE_CLINIC_COMPUTER, OUTDATED_CONNECTOR
} from '../../shared/sealed/connector';
import type { CallHandler } from '../device/calls';
import { OUTDATED, SealedDevice } from '../device/sealed-device';
import type { DatabaseService } from '../../main/services/DatabaseService';
import { KEEP_MS, outsideRecords, type OutsideFile } from './outside-records';

interface Known {
    chosen: boolean;
    facilities: Array<{ id: number; code: string; name: string }>;
    rows: Map<number, CloudDeviceRow | null>;
    settings: Map<number, any>;
}

/** Only here to complete the store: the connector applies ABDM items itself. */
const notYet = (): never => { throw new Error('The clinic computer cannot take this yet'); };

const PUSH_TIMEOUT_MS = 30000;
/** Outside records past their time go at start, hourly and before every read. */
const SWEEP_MS = 60 * 60 * 1000;
/** A reply holds no more of them than this, the oldest left out. */
const MAX_OUTSIDE_BYTES = 6 * 1024 * 1024;
/** The file for records made up while no gateway is connected. */
const MOCK = 'mock-';

/** A record goes only to an HTTPS address whose host resolves to public ones. */
const publicPost = async (url: string, init: { body: string }) => {
    const ok = await pinnedPost(checkedPushUrl(url), init.body, PUSH_TIMEOUT_MS);
    return { ok };
};

/** New mail is looked for this often while nothing announces it. */
const POLL_MS = 30000;
/** A failed save is tried again after this long, doubling up to the second. */
const RECHECK_MS = 2000;
const RECHECK_MAX_MS = 30000;
/** How often a gateway answer is tried while its item waits in the mailbox. */
const REPLY_TRIES = 5;

export function checkCloud({ cloud }: Pick<ConnectorOptions, 'cloud'>): void {
    assertSandbox(cloud?.relayUrl ?? null, 'abdm-sandbox');
    assertSandbox(cloud?.bookingUrl ?? null, 'book-sandbox');
}

export function connectorCloud(
    device: SealedDevice,
    { dir, keyStore, cloud, pollSeconds }: Pick<ConnectorOptions, 'dir' | 'keyStore' | 'cloud' | 'pollSeconds'>
) {
    checkCloud({ cloud });
    const outside = outsideRecords(path.join(dir, 'outside'), keyStore);
    let swept = false;
    let known: Known = { chosen: false, facilities: [], rows: new Map(), settings: new Map() };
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
        const userId = currentContext()?.userId ?? 0;
        let result: T;
        try {
            result = await device.run((records) => runWithContext({ userId, facilityId }, () => {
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
            chosen: records.getSealedConnector()?.device === device.id,
            facilities,
            rows: new Map(facilities.map(({ id }) => [id, records.getCloudDevice(id)])),
            settings: new Map(facilities.map(({ id }) => [id, records.getSettings(id)]))
        };
    };

    // The ABDM services of the facility whoever is asking acts in. What they
    // hold in memory (codes under way, patients' own tokens) goes nowhere else.
    const relay = new AbdmRelayService({
        getSettings: () => known.settings.get(currentFacilityId()),
        relay: () => linkFor(currentFacilityId()).abdmRelay(),
        pairedHfrId: () => linkFor(currentFacilityId()).pairing.status().hfrId ?? null
    });
    const abha = new AbdmAbhaService({ relay });

    /** The records' own methods, inside the open step. */
    const inRecords = new Proxy({}, {
        get: (_, name: string) => (...args: unknown[]) => inStep((records) => (records as any)[name](...args))
    });

    // Linking and sending records, one service a facility: the codes and link
    // tokens it holds are that facility's, and stay in this computer's memory.
    const hips = new Map<number, HipService>();
    const hipFor = (facilityId: number): HipService => {
        let hip = hips.get(facilityId);
        if (!hip) {
            hip = new HipService({
                store: inRecords as HipStore,
                unit: unitFor(facilityId),
                relay,
                hipId: () => linkFor(facilityId).pairing.status().hfrId ?? null
            });
            hips.set(facilityId, hip);
        }
        return hip;
    };
    const fidelius = new FideliusService({ fetchFn: publicPost });

    // Asking other hospitals for records. Its keys are this computer's alone,
    // one pair a request, and what arrives never enters the shared records.
    const hius = new Map<number, HiuService>();
    const hiuFor = (facilityId: number): HiuService => {
        let hiu = hius.get(facilityId);
        if (!hiu) {
            hiu = new HiuService({
                unit: unitFor(facilityId),
                store: inRecords as HiuDeps['store'],
                relay,
                getSettings: () => known.settings.get(facilityId),
                hiuId: () => linkFor(facilityId).pairing.status().hfrId ?? null,
                dataPushUrl: () => known.rows.get(facilityId)?.data_push_url ?? null,
                requester: (userId) => inStep((records) => records.getHiuRequester(userId)),
                requestKeys: (requestId) => outside.newRequest(requestId),
                detailsFirst: true
            });
            hius.set(facilityId, hiu);
        }
        return hiu;
    };

    /** A step of reading; nothing changes, so nothing is saved. */
    const readIn = <T>(facilityId: number, work: (records: DatabaseService) => T): Promise<T> =>
        device.run((records) => runWithContext({ userId: 0, facilityId }, () => work(records)));

    /** When the records under a consent artefact must be gone; nothing while they may stay. */
    const ended = (records: DatabaseService, file: OutsideFile): boolean => {
        if (records.getSealedConnector()?.device !== device.id) return true;
        const consent = records.getConsentById(file.consentId);
        if (!consent || consent.status !== 'granted') return true;
        if (file.artefactId.startsWith(MOCK)) return false;
        const artefact = records.findHiuArtefact('id', file.artefactId) as any;
        if (!artefact || artefact.status !== 'granted') return true;
        return !!artefact.data_erase_at && !(Date.parse(artefact.data_erase_at) > Date.now());
    };

    /** Drops what is past its time. Worked out from the records as they are now. */
    const sweep = async (): Promise<void> => {
        const files = await outside.files();
        const gone: string[] = [];
        for (const file of files) {
            if (await readIn(file.facilityId, (records) => ended(records, file))) gone.push(file.artefactId);
        }
        await outside.remove(gone);
        await outside.tidy();
    };
    const sweepQuietly = () => sweep().catch((error) => console.warn('[sealed] outside records were not swept', error));
    const sweeping = setInterval(sweepQuietly, SWEEP_MS);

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
                // Another computer does this now, or none does.
                await outside.clear();
                return;
            }
            for (const { id } of known.facilities) if (known.rows.get(id)) linkFor(id);
            if (!swept) {
                swept = true;
                void sweepQuietly();
            }
        });
        reading = next.catch(() => undefined);
        return next;
    };

    function linkFor(facilityId: number): CloudLink {
        let link = links.get(facilityId);
        if (!link) {
            const unit = unitFor(facilityId);
            link = new CloudLink({
                store: {
                    getCloudDevice: () => known.rows.get(facilityId) ?? null,
                    saveCloudDevice: (row: CloudDeviceRow) => unit(() => { inStep((records) => records.saveCloudDevice(row, facilityId)); }),
                    clearCloudDevice: () => unit(() => { inStep((records) => records.clearCloudDevice(facilityId)); }),
                    saveAppointmentRequest: (request) => inStep((records) => records.saveAppointmentRequest(request)),
                    updateAppointmentRequestStatus: (id, status) => inStep((records) => records.updateAppointmentRequestStatus(id, status)),
                    acceptAppointmentRequest: (id, slot) => inStep((records) => records.acceptAppointmentRequest(id, slot)),
                    saveAbdmInboxItem: notYet
                },
                unit,
                applyAbdm: (row) => applyAbdm(facilityId, row),
                onPairingChange: () => abha.invalidateCert(),
                keyStore: {
                    status: () => ({ available: true, provider: 'connector' }),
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

    const processor = new AbdmMailboxProcessor({
        store: inRecords as AbdmMailboxStore,
        hiu: {
            handleNotify: (kind, payload) => hiuFor(currentFacilityId()).handleNotify(kind, payload),
            // Pushes are kept by `applyPush`, which opens them with their own request's keys.
            decryptRecord: () => { throw new Error('Not here'); },
            applyCallback: (path_, body) => hiuFor(currentFacilityId()).applyCallback(path_, body),
            acknowledgeNotify: (requestId, ids) => hiuFor(currentFacilityId()).acknowledgeNotify(requestId, ids),
            fetchArtefactDetails: (consentId) => hiuFor(currentFacilityId()).fetchArtefactDetails(consentId)
        },
        hip: { applyCallback: (path_, body, requestId) => hipFor(currentFacilityId()).applyCallback(path_, body, requestId) },
        relay: () => linkFor(currentFacilityId()).abdmRelay(),
        inFacility: (facilityId, run) => runWithContext({ userId: 0, facilityId }, run)
    });

    /** An answer the gateway has not taken, by mailbox item. */
    const unanswered = new Map<string, { reply: () => Promise<void>; tries: number }>();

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
                const applied = processor.applyItem({ ...row, status: 'new', facility_id: facilityId });
                inStep((records) => {
                    records.saveAbdmInboxItem({ ...row, payload: '' });
                    records.setAbdmMailboxStatus(row.id, applied.status);
                });
                return applied;
            });
        } catch (error) {
            console.warn('[sealed] an ABDM callback was not saved', error);
            return 'retry';
        }
        outcome?.onSaved?.();
        // Records are sent once, as a server sends them: sending a transfer
        // again would hand them over twice. Every other answer is tried again.
        const once = row.path === HIP_HI_REQUEST_PATH;
        if (once) void outcome?.reply?.().catch((error) => console.warn('[sealed] the records were not sent', error));
        // A consent may have just ended; and a push may have been waiting for this.
        await sweepQuietly();
        if (row.path === HIU_ON_REQUEST_PATH) setTimeout(() => links.get(facilityId)?.checkMailbox().catch(() => undefined), 0);
        return outcome?.reply && !once ? answer(facilityId, row.id, outcome.reply) : 'saved';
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
     * A page of records: opened with its request's keys, written to this
     * computer's files, and only then marked as received in the records.
     * Nothing of what it held is logged or saved there.
     */
    const applyPush = async (facilityId: number, row: AbdmInboxRow): Promise<HandleResult> => {
        let body: any = null;
        try { body = JSON.parse(row.payload); } catch { /* refused below */ }
        const transactionId = String(body?.transactionId ?? '').trim();
        try {
            const found = await pushFor(facilityId, row, body, transactionId);
            if ('done' in found) return 'saved';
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
                    const text = fidelius.decryptPlaintext(envelope.envelope, pair.privatePem, pair.nonce);
                    const sum = sums[at]?.checksum;
                    // Noted only, until the document that names the checksum has been checked.
                    if (sum && sum !== createHash('md5').update(text, 'utf8').digest('hex')) { // NOSONAR
                        console.warn('[sealed] a record did not match its checksum');
                    }
                    return { careContextRef: envelope.careContextRef, bundleJson: JSON.stringify(JSON.parse(text)) };
                });
            } catch {
                console.warn('[sealed] a data push could not be opened');
            }
            if (records) {
                await outside.add({ artefactId: transfer.artefactId, consentId: Number(transfer.consent.id), facilityId }, records);
            }
            const tell = await noted(facilityId, row, records ? 'processed' : 'failed',
                () => hiuFor(facilityId).completeTransfer(transfer, refs, !!records, transactionId));
            if (transfer.requestId) {
                const count = Number(body?.pageCount) || 1;
                if (records) await outside.pageKept(transfer.requestId, Number(body?.pageNumber) || 1, count);
                else await outside.endRequest(transfer.requestId);
            }
            await sweepQuietly();
            // Saying how it went can be said again, so it is until the gateway takes it.
            return tell ? answer(facilityId, row.id, tell) : 'saved';
        } catch (error) {
            console.warn('[sealed] a data push was not saved', (error as Error).name);
            recheck(facilityId);
            return 'retry';
        }
    };

    /** Notes a push as taken; returns what then tells the consent manager how it went. */
    const noted = async (
        facilityId: number, row: AbdmInboxRow, status: 'processed' | 'failed', finish: () => (() => Promise<void>) | null
    ) => {
        const reply = await unitFor(facilityId)(() => {
            if (inStep((records) => records.hasAbdmMailboxItem(row.id))) return null;
            const after = finish();
            inStep((records) => {
                records.saveAbdmInboxItem({ ...row, payload: '' });
                records.setAbdmMailboxStatus(row.id, status);
            });
            return after;
        });
        return reply && (() => runWithContext({ userId: 0, facilityId }, reply));
    };

    /** The files of a patient's consents, looked up now so that merged charts keep working. */
    const filesOf = async (facilityId: number, patientId: number) => {
        const files = (await outside.files()).filter((file) => file.facilityId === facilityId);
        return readIn(facilityId, (records) => {
            const consents = new Set((records.getConsents(patientId) as any[]).map((consent) => Number(consent.id)));
            return files.filter((file) => consents.has(file.consentId)).map((file) => ({
                ...file,
                eraseAt: file.artefactId.startsWith(MOCK)
                    ? null : (records.findHiuArtefact('id', file.artefactId) as any)?.data_erase_at as string | null
            }));
        });
    };

    const externalRecords = async (patientId: number) => {
        await sweep();
        const found: any[] = [];
        for (const file of await filesOf(currentFacilityId(), patientId)) {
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

    const clearExternalRecords = async (patientId: number, userId: number) => {
        const files = await filesOf(currentFacilityId(), patientId);
        await outside.remove(files.map((file) => file.artefactId));
        await unitFor(currentFacilityId())(() => inStep((records) =>
            records.logAudit('DELETE', 'abdm_fetched_records', patientId, userId, 'HIU external-records cache cleared')));
        return { changes: files.length };
    };

    const fetchRecords = async (consentId: number, userId: number) => {
        const facilityId = currentFacilityId();
        if (!relay.isMockMode()) return hiuFor(facilityId).fetchForConsent(consentId, userId);
        const consent = await readIn(facilityId, (records) => records.getConsentById(consentId));
        if (!consent) throw new Error('Consent request not found.');
        if (consent.status !== 'granted') throw new Error('Records can only be fetched for a granted consent.');
        const bundleJson = JSON.stringify(hiuFor(facilityId).buildMockClinicalBundle(consent));
        await outside.add({ artefactId: `${MOCK}${consentId}`, consentId, facilityId }, [{ careContextRef: null, bundleJson }]);
        return { stored: 1 };
    };

    const status = (facilityId: number) => {
        const link = linkFor(facilityId);
        return {
            ...link.pairing.status(),
            facilityId,
            listingEnabled: !!known.settings.get(facilityId)?.cloud_enabled,
            mailbox: link.mailboxStatus()
        };
    };

    const facilities = () => known.facilities.map((facility) => {
        const { state, hfrId, label, listingEnabled } = status(facility.id);
        return { facilityId: facility.id, code: facility.code, name: facility.name, state, hfrId: hfrId ?? null, label: label ?? null, listingEnabled };
    });

    /** A server's cloud methods, on this computer's links; what they write goes in a step. */
    const methods = createCloudMethods({
        saveSettings: (settings: unknown) => inStep((records) => records.saveSettings(settings)),
        updateAppointmentRequestStatus: (id: string, value: string) => inStep((records) => records.updateAppointmentRequestStatus(id, value)),
        acceptAppointmentRequest: (id: string, slot: { date: string; time: string }) => inStep((records) => records.acceptAppointmentRequest(id, slot))
    } as unknown as DatabaseService, {
        get cloudLink() { return linkFor(currentFacilityId()); },
        cloudStatus: (facilityId = currentFacilityId()) => status(facilityId),
        cloudFacilities: facilities,
        unit: (work) => unitFor(currentFacilityId())(work)
    });

    const identity = {
        db: {
            receiveAbhaShare: (payload: unknown, userId?: number) => inStep((records) => records.receiveAbhaShare(payload as any, userId)),
            logAudit: (action: string, table: string, recordId: any, userId: any, details: string) =>
                inStep((records) => records.logAudit(action, table, recordId, userId, details))
        },
        relay,
        abha,
        unit: <T>(work: () => T) => unitFor(currentFacilityId())(work)
    };
    const transfer = (bundle: unknown) => {
        const settings = known.settings.get(currentFacilityId()) || {};
        if (!settings.abdm_recipient_key) throw new Error('No recipient key configured. Add one under Settings → ABDM first.');
        if (!bundle) throw new Error('A health record bundle is required.');
        return fidelius.pushBundle(bundle, settings.abdm_recipient_key, settings.abdm_hip_endpoint || '');
    };
    const run = (method: string, args: unknown[], user: { id: number; role: string }): unknown => {
        if (method === 'abdmGetConfig') return abdmConfigView(known.settings.get(currentFacilityId()), relay);
        const payload = (args[0] || {}) as Record<string, any>;
        if (method === 'abdmHipLinkVisit') return hipFor(currentFacilityId()).linkVisit(Number(payload['visitId']));
        if (method === 'abdmHipLinkCode') return hipFor(currentFacilityId()).linkCode(String(args[0] ?? ''));
        if (method === 'abdmTransferBundle') return transfer(payload['bundle']);
        if (method === 'abdmReadRecipientKey') return parseKeyMaterial(String(args[0] ?? ''));
        if (method === 'abdmHiuRequestConsent') {
            const { patientId = null, abhaAddress, hiTypes, dateFrom = null, dateTo = null } = payload;
            return hiuFor(currentFacilityId()).requestConsent({ patientId, abhaAddress, hiTypes, dateFrom, dateTo }, user.id);
        }
        if (method === 'abdmHiuFetchRecords') return fetchRecords(Number(payload['consentId']), user.id);
        if (method === 'abdmHiuGetExternalRecords') return externalRecords(Number(payload['patientId']));
        if (method === 'abdmHiuClearExternalRecords') return clearExternalRecords(Number(payload['patientId']), user.id);
        if (ABDM_IDENTITY_METHODS.includes(method)) {
            return abdmIdentityMethod(method, payload, user, identity);
        }
        return methods[method].run(args, user);
    };

    /** Runs what another device asks, if its person may, in this computer's own copy of the records. */
    const handle: CallHandler = async ({ method, args, actor }) => {
        // A newer page asking for what this code does not have.
        if (!Object.prototype.hasOwnProperty.call(CONNECTOR_METHODS, method)) throw new Error(OUTDATED_CONNECTOR);
        try {
            const role = await device.run((records) => {
                if (records.getSealedConnector()?.device !== device.id) throw new Error(NOT_THE_CLINIC_COMPUTER);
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
            return await runWithContext(actor, async () => run(method, args, { id: actor.userId, role }));
        } catch (error: any) {
            throw error?.message === OUTDATED ? new Error(OUTDATED_CONNECTOR) : error;
        }
    };

    // The doorbell may be unable to connect, or slow to come back after the
    // network does; and after a sleep it can seem live when it is not.
    const every = pollSeconds ? pollSeconds * 1000 : POLL_MS;
    let looked = Date.now();
    const watch = setInterval(() => {
        const slept = Date.now() - looked > 2 * every;
        looked = Date.now();
        for (const link of links.values()) {
            if (link.pairing.status().state !== 'paired') continue;
            if (slept || link.mailboxStatus().doorbell !== 'live') link.checkMailbox().catch(() => undefined);
        }
    }, every);

    return {
        refresh,
        handle,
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
