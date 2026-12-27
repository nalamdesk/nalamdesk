/** The screens' Devices page, answered by the records worker. */
import type { SealedSettings } from '../../shared/sealed/devices-screen';
import type { AskRecords } from './clinic-computer';

export function sealedSettings(records: AskRecords, changed: () => void): SealedSettings {
    // No other device's save tells this page of its own change.
    const after = <T>(work: Promise<T>) => work.finally(changed);
    return {
        organisation: () => records('organisation', undefined),
        devices: () => records('devicesView', undefined),
        rename: (device, name) => after(records('nameDevice', { device, name })),
        remove: (device) => after(records('remove', { device })),
        waiting: () => records('waitingJoins', undefined),
        review: (request) => records('reviewJoin', { request }),
        number: (request) => records('joinNumber', { request }),
        allow: (request, name) => after(records('allowJoin', { request, name })),
        refuse: (request) => records('refuseJoin', { request }),
        newRecoveryCodes: (password) => after(records('replaceRecovery', { password })),
        codesSaved: () => records('wroteDown', undefined),
        exportRecords: (password) => records('exportRecords', { password }),
        accessLog: () => records('accessLog', undefined)
    };
}
