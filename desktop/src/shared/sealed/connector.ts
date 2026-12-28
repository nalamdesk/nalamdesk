/**
 * The connector: a sealed device of its own that the desktop app runs outside
 * its window, on Node. These are the types the app and the bundled device
 * share; the code is in `src/sealed/node`.
 */

/** A connector's device is named so, which the clinic's list of devices shows. */
export const CONNECTOR_PREFIX = 'connector-';
export const isConnector = (device: string) => device.startsWith(CONNECTOR_PREFIX);

/**
 * What a device asks the clinic computer for, and who may ask: as on a server.
 * `policy` methods follow the clinic's own roles and overrides.
 */
export type ConnectorAccess = 'user' | 'desk' | 'admin' | 'policy';
export const CONNECTOR_METHODS: Readonly<Record<string, ConnectorAccess>> = {
    cloudGetStatus: 'user',
    cloudListFacilities: 'admin',
    cloudRequestPairing: 'admin',
    cloudCancelPairing: 'admin',
    cloudActivatePairing: 'admin',
    cloudForgetPairing: 'admin',
    cloudEnableListing: 'admin',
    cloudDisableListing: 'admin',
    cloudPublishSlots: 'admin',
    cloudGetPublishedSlots: 'user',
    cloudSyncNow: 'user',
    cloudDecide: 'desk',
    abdmGetConfig: 'policy',
    abdmTestConnectivity: 'policy',
    abdmSimulateShare: 'policy',
    abdmAbhaLookup: 'policy',
    abdmAbhaRequestOtp: 'policy',
    abdmAbhaConfirmOtp: 'policy',
    abdmAbhaRequestLoginOtp: 'policy',
    abdmAbhaConfirmLoginOtp: 'policy',
    abdmAbhaContactOtp: 'policy',
    abdmAbhaVerifyContact: 'policy',
    abdmAbhaSuggest: 'policy',
    abdmAbhaSetAddress: 'policy',
    abdmAbhaFindByMobile: 'policy',
    abdmAbhaFoundOtp: 'policy',
    abdmAbhaCard: 'policy',
    abdmHipLinkVisit: 'policy',
    abdmHipLinkCode: 'desk',
    abdmTransferBundle: 'policy',
    // A pasted recipient key can only be read where Node is.
    abdmReadRecipientKey: 'admin',
    abdmHiuRequestConsent: 'policy',
    abdmHiuFetchRecords: 'policy',
    abdmHiuGetExternalRecords: 'policy',
    abdmHiuClearExternalRecords: 'policy'
};
/** What a browser cannot do yet: only a clinic computer has somewhere to keep other hospitals' records. */
export const NEEDS_CLINIC_COMPUTER: readonly string[] = [
    'abdmHiuRequestConsent', 'abdmHiuFetchRecords', 'abdmHiuGetExternalRecords', 'abdmHiuClearExternalRecords'
];
/** The `policy` methods are decided by AccessPolicy, which needs the records. */
export const connectorAllows = (access: Exclude<ConnectorAccess, 'policy'>, role: string) =>
    access === 'user' || role === 'admin' || (access === 'desk' && (role === 'doctor' || role === 'receptionist'));

/** A device on older code than the records: it carries on only once it is updated. */
export const OUTDATED = 'NalamDesk has been updated. Reload this page to carry on.';
export const UPDATE_NEEDS_SERVICE = 'NalamDesk has been updated. Connect to the internet once, so that the records can be brought up to date.';

export const NO_CLINIC_COMPUTER = 'Asking other hospitals for records is not available for hosted organisations yet.';
export const NO_CLOUD = 'ABDM and online booking are not running on this device. Reload the page.';
export const NOT_THE_CLINIC_COMPUTER = 'That computer is not the clinic computer any more. Try again.';
export const OUTDATED_CONNECTOR = 'The clinic computer needs an update. Open NalamDesk on it.';

/**
 * While sealed records are being tried, ABDM and booking work only with the
 * sandbox: the relay and booking service of that stage, or ones on this computer.
 */
export function assertSandbox(address: string | null, stage: 'abdm-sandbox' | 'book-sandbox'): void {
    if (!address) return;
    const { hostname } = new URL(address);
    if (hostname.startsWith(`${stage}.`) || hostname === 'localhost' || hostname === '127.0.0.1') return;
    throw new Error(`ABDM and online booking work only with the ABDM sandbox for now. ${hostname} is not a sandbox address.`);
}

/** The NalamDesk Cloud addresses the connector uses; null where this build has none. */
export interface ConnectorCloud {
    relayUrl: string | null;
    bookingUrl: string | null;
    appVersion: string;
}

/** Where this computer's connector stands, as the desktop app reports it. */
export interface ConnectorStatus {
    /** This computer's connector device, once it has asked to join. */
    device: string | null;
    state: 'none' | 'waiting' | 'running' | 'offline' | 'failed';
    /** The computer's own name. */
    name: string;
    problem?: string;
}

/** All that the desktop app lets its pages do with the connector. No key reaches a page. */
export interface DesktopConnector {
    request(): Promise<string>;
    join(code: string): Promise<void>;
    status(): Promise<ConnectorStatus>;
    stop(): Promise<void>;
}

export interface ClinicComputerStatus {
    chosen: { device: string; label: string; removed: boolean } | null;
    /** Null where this is not the desktop app, so this computer cannot be chosen. */
    here: ConnectorStatus | null;
}

/** What the clinic's screens can do about the clinic computer. */
export interface ClinicComputer {
    status(): Promise<ClinicComputerStatus>;
    /** Makes this computer the clinic computer. */
    choose(): Promise<void>;
    remove(): Promise<void>;
}

/** Wraps the connector's private keys under the computer's keychain; `DeviceKeyStore` is one. */
export interface KeyWrapper {
    protect(value: Buffer): Buffer;
    unprotect(value: Buffer): Buffer;
}

export interface ConnectorOptions {
    /** The connector's own folder: its identity and its sealed copy of the records. */
    dir: string;
    keyStore: KeyWrapper;
    /** The journal service, for example `https://records.example.in`. */
    service: string;
    fetch?: typeof fetch;
    /** Another device's save has been applied. */
    onChange?: () => void;
    /** The journal offered something this device will not accept, or removed it. */
    onAlarm?: (message: string) => void;
    /** Without it the connector does no cloud work. */
    cloud?: ConnectorCloud & { fetch?: typeof fetch };
    /** How far ahead of this computer's clock a caller's may be. */
    aheadSeconds?: number;
    /** How often the mailbox is looked at while nothing announces new mail. */
    pollSeconds?: number;
}

export interface ConnectorDevice {
    readonly id: string;
    /** True when it opened from its own copy without reaching the service. */
    readonly offline: boolean;
    /** The number and hash of the last save it holds. */
    readonly at: { n: number; head: string };
    /** Runs one of the records methods and saves what it wrote. */
    call(method: string, args: unknown[], actor: { userId: number; facilityId: number }): Promise<unknown>;
    close(): void;
}

export interface ConnectorModule {
    /** This computer's connector device, and whether it holds a join code; null before it asks to join. */
    identity(dir: string, keyStore: KeyWrapper): Promise<{ device: string; joined: boolean } | null>;
    /** Makes this computer's connector keys on first use; returns what an approved device must approve. */
    joinRequest(dir: string, keyStore: KeyWrapper): Promise<string>;
    /** Keeps the join code made for that request, and returns the connector's device name. */
    acceptJoinCode(dir: string, keyStore: KeyWrapper, code: string): Promise<string>;
    openConnector(options: ConnectorOptions): Promise<ConnectorDevice>;
}
