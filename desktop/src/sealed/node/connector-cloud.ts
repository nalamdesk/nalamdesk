/**
 * The connector's cloud work: one NalamDesk Cloud link per facility, as on a
 * server, while the records name this device as the clinic computer. Its
 * reads are answered from memory, its saves go through the journal, and other
 * devices ask it for what they need through sealed calls.
 */
import { CloudLink } from '../../main/cloud/CloudLink';
import type { CloudDeviceRow } from '../../main/cloud/DeviceIdentity';
import type { Unit } from '../../main/services/unit';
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
    listed: Set<number>;
}

/** ABDM callbacks and records are left in the mailbox until the connector can apply them. */
const notYet = (): never => { throw new Error('The clinic computer cannot take this yet'); };

/** A failed save is tried again after this long, doubling up to the second. */
const RECHECK_MS = 2000;
const RECHECK_MAX_MS = 30000;

export function checkCloud({ cloud }: Pick<ConnectorOptions, 'cloud'>): void {
    assertSandbox(cloud?.relayUrl ?? null, 'abdm-sandbox');
    assertSandbox(cloud?.bookingUrl ?? null, 'book-sandbox');
}

export function connectorCloud(device: SealedDevice, { keyStore, cloud }: Pick<ConnectorOptions, 'keyStore' | 'cloud'>) {
    checkCloud({ cloud });
    let known: Known = { chosen: false, facilities: [], rows: new Map(), listed: new Set() };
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
            listed: new Set(facilities.filter(({ id }) => !!(records.getSettings(id) as any)?.cloud_enabled).map(({ id }) => id))
        };
    };

    /** Takes in the records as they are now, and starts or stops links to match. */
    const refresh = (): Promise<void> => {
        const next = reading.then(async () => {
            if (stopped) return;
            known = await device.run(read);
            if (!known.chosen) {
                for (const link of links.values()) link.stop();
                links.clear();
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

    const status = (facilityId: number) => {
        const link = linkFor(facilityId);
        return {
            ...link.pairing.status(),
            facilityId,
            listingEnabled: known.listed.has(facilityId),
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

    /** Runs what another device asks, if its person may, in this computer's own copy of the records. */
    const handle: CallHandler = async ({ method, args, actor }) => {
        // A newer page asking for what this code does not have.
        if (!Object.prototype.hasOwnProperty.call(CONNECTOR_METHODS, method)) throw new Error(OUTDATED_CONNECTOR);
        try {
            const role = await device.run((records) => {
                if (records.getSealedConnector()?.device !== device.id) throw new Error(NOT_THE_CLINIC_COMPUTER);
                const held = records.getFacilityRole(actor.userId, actor.facilityId);
                if (held && connectorAllows(CONNECTOR_METHODS[method], held)) return held;
                records.auditDenial({ user: { id: actor.userId, role: held ?? 'no-access' }, method, channel: 'ipc' });
                return null;
            });
            if (!role) throw new Error('Your role does not allow that');
            await refresh();
            return await runWithContext(actor, async () => methods[method].run(args, { id: actor.userId, role }));
        } catch (error: any) {
            throw error?.message === OUTDATED ? new Error(OUTDATED_CONNECTOR) : error;
        }
    };

    return {
        refresh,
        handle,
        stop() {
            stopped = true;
            for (const timer of rechecks.values()) clearTimeout(timer);
            rechecks.clear();
            for (const link of links.values()) link.stop();
            links.clear();
        }
    };
}
