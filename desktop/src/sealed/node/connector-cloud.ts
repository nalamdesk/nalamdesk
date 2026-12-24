/**
 * The connector's cloud work: one NalamDesk Cloud link per facility, as on a
 * server, while the records name this device as the clinic computer. Its
 * reads are answered from memory, its saves go through the journal, and other
 * devices ask it for what they need through sealed calls.
 */
import { CloudLink } from '../../main/cloud/CloudLink';
import type { CloudDeviceRow } from '../../main/cloud/DeviceIdentity';
import { runWithContext } from '../../shared/request-context';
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

/** Booking requests and ABDM callbacks are left in the mailbox until the connector can apply them. */
const notYet = (): never => { throw new Error('The clinic computer cannot take this yet'); };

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

    /** A save by the connector itself, which it must then read back. */
    const save = async (facilityId: number, work: (records: DatabaseService) => void): Promise<void> => {
        await device.run((records) => runWithContext({ userId: 0, facilityId }, () => work(records)));
        await refresh();
    };

    function linkFor(facilityId: number): CloudLink {
        let link = links.get(facilityId);
        if (!link) {
            link = new CloudLink({
                store: {
                    getCloudDevice: () => known.rows.get(facilityId) ?? null,
                    saveCloudDevice: (row: CloudDeviceRow) => save(facilityId, (records) => { records.saveCloudDevice(row, facilityId); }),
                    clearCloudDevice: () => save(facilityId, (records) => records.clearCloudDevice(facilityId)),
                    saveAppointmentRequest: notYet,
                    saveAbdmInboxItem: notYet,
                    updateAppointmentRequestStatus: notYet,
                    acceptAppointmentRequest: notYet
                },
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

    const methods: Record<keyof typeof CONNECTOR_METHODS, (facilityId: number) => unknown> = {
        cloudGetStatus: status,
        cloudListFacilities: () => known.facilities.map((facility) => {
            const { state, hfrId, label, listingEnabled } = status(facility.id);
            return { facilityId: facility.id, code: facility.code, name: facility.name, state, hfrId: hfrId ?? null, label: label ?? null, listingEnabled };
        })
    };

    /** Runs what another device asks, if its person may, in this computer's own copy of the records. */
    const handle: CallHandler = async ({ method, actor }) => {
        // A newer page asking for what this code does not have.
        if (!Object.prototype.hasOwnProperty.call(CONNECTOR_METHODS, method)) throw new Error(OUTDATED_CONNECTOR);
        try {
            const refused = await device.run((records) => {
                if (records.getSealedConnector()?.device !== device.id) throw new Error(NOT_THE_CLINIC_COMPUTER);
                const role = records.getFacilityRole(actor.userId, actor.facilityId);
                if (role && connectorAllows(CONNECTOR_METHODS[method], role)) return false;
                records.auditDenial({ user: { id: actor.userId, role: role ?? 'no-access' }, method, channel: 'ipc' });
                return true;
            });
            if (refused) throw new Error('Your role does not allow that');
            await refresh();
            return methods[method](actor.facilityId);
        } catch (error: any) {
            throw error?.message === OUTDATED ? new Error(OUTDATED_CONNECTOR) : error;
        }
    };

    return {
        refresh,
        handle,
        stop() {
            stopped = true;
            for (const link of links.values()) link.stop();
            links.clear();
        }
    };
}
