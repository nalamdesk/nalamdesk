/**
 * The connector's cloud work: one NalamDesk Cloud link per facility, as on a
 * server, while the records name this device as the clinic computer. Its
 * reads are answered from memory, its saves go through the journal, and other
 * devices ask it for what they need through sealed calls.
 */
import type { AbdmInboxRow } from '../../main/cloud/AbdmInbox';
import {
    AbdmMailboxProcessor, SHARE_PATH,
    type AbdmItemOutcome, type AbdmMailboxProcessorDeps, type AbdmMailboxStore
} from '../../main/cloud/AbdmMailboxProcessor';
import { CloudLink } from '../../main/cloud/CloudLink';
import type { CloudDeviceRow } from '../../main/cloud/DeviceIdentity';
import type { HandleResult } from '../../main/cloud/MailboxReader';
import { AbdmAbhaService } from '../../main/services/AbdmAbhaService';
import { abdmConfigView, AbdmRelayService } from '../../main/services/AbdmRelayService';
import { AccessPolicy } from '../../main/services/AccessPolicy';
import { FideliusService, parseKeyMaterial } from '../../main/services/FideliusService';
import { checkedPushUrl, HIP_HI_REQUEST_PATH, HIP_CALLBACK_PATHS, HipService, pinnedPost, type HipStore } from '../../main/services/HipService';
import type { Unit } from '../../main/services/unit';
import { ABDM_IDENTITY_METHODS, abdmIdentityMethod } from '../../server/runtime/abdmIdentityMethods';
import { createCloudMethods } from '../../server/runtime/clinicMethods';
import { currentContext, currentFacilityId, runWithContext } from '../../shared/request-context';
import {
    assertSandbox, CONNECTOR_METHODS, connectorAllows, ConnectorOptions,
    NOT_THE_CLINIC_COMPUTER, OUTDATED_CONNECTOR
} from '../../shared/sealed/connector';
import type { CallHandler } from '../device/calls';
import { OUTDATED, SealedDevice } from '../device/sealed-device';
import type { DatabaseService } from '../../main/services/DatabaseService';

interface Known {
    chosen: boolean;
    facilities: Array<{ id: number; code: string; name: string }>;
    rows: Map<number, CloudDeviceRow | null>;
    settings: Map<number, any>;
}

/** Only here to complete the store: the connector applies ABDM items itself. */
const notYet = (): never => { throw new Error('The clinic computer cannot take this yet'); };

const PUSH_TIMEOUT_MS = 30000;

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

export function connectorCloud(device: SealedDevice, { keyStore, cloud, pollSeconds }: Pick<ConnectorOptions, 'keyStore' | 'cloud' | 'pollSeconds'>) {
    checkCloud({ cloud });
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

    // Linking and sending records, one service a facility: the codes and link
    // tokens it holds are that facility's, and stay in this computer's memory.
    const hips = new Map<number, HipService>();
    const hipStore = new Proxy({}, {
        get: (_, name: string) => (...args: unknown[]) => inStep((records) => (records as any)[name](...args))
    }) as HipStore;
    const hipFor = (facilityId: number): HipService => {
        let hip = hips.get(facilityId);
        if (!hip) {
            hip = new HipService({
                store: hipStore,
                unit: unitFor(facilityId),
                relay,
                hipId: () => linkFor(facilityId).pairing.status().hfrId ?? null
            });
            hips.set(facilityId, hip);
        }
        return hip;
    };
    const fidelius = new FideliusService({ fetchFn: publicPost });

    /** Takes in the records as they are now, and starts or stops links to match. */
    const refresh = (): Promise<void> => {
        const next = reading.then(async () => {
            if (stopped) return;
            known = await device.run(read);
            if (!known.chosen) {
                for (const link of links.values()) link.stop();
                links.clear();
                hips.clear();
                return;
            }
            for (const { id } of known.facilities) if (known.rows.get(id)) linkFor(id);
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
        store: {
            abdmMailboxRequestSeen: (path, requestId, exceptId) => inStep((records) => records.abdmMailboxRequestSeen(path, requestId, exceptId)),
            receiveAbhaShare: (payload) => inStep((records) => records.receiveAbhaShare(payload))
        } as AbdmMailboxStore,
        hiu: {} as AbdmMailboxProcessorDeps['hiu'],
        hip: { applyCallback: (path, body, requestId) => hipFor(currentFacilityId()).applyCallback(path, body, requestId) },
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
     * One item, applied once: in the same save as a note of it with nothing of
     * what it carried. The gateway is answered after that save counts. So far
     * only a profile shared at the counter and the linking and sending of
     * records; what concerns outside records waits in the mailbox.
     */
    const applyAbdm = async (facilityId: number, row: AbdmInboxRow): Promise<HandleResult> => {
        const takes = row.type === 'abdm-callback' && !!row.path && (row.path === SHARE_PATH || HIP_CALLBACK_PATHS.has(row.path));
        if (!takes) return 'retry';
        // Applied before: only its answer is still owed.
        const owed = unanswered.get(row.id);
        if (owed) return answer(facilityId, row.id, owed.reply);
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
        if (!outcome?.reply) return 'saved';
        // Records are sent once, as a server sends them: sending a transfer
        // again would hand them over twice. Every other answer is tried again.
        if (row.path !== HIP_HI_REQUEST_PATH) return answer(facilityId, row.id, outcome.reply);
        void outcome.reply().catch((error) => console.warn('[sealed] the records were not sent', error));
        return 'saved';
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
            for (const timer of rechecks.values()) clearTimeout(timer);
            rechecks.clear();
            for (const link of links.values()) link.stop();
            links.clear();
        }
    };
}
