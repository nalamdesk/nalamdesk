/**
 * The connector: a sealed device of its own that the desktop app runs outside
 * its window, on Node. These are the types the app and the bundled device
 * share; the code is in `src/sealed/node`.
 */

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
    /** Makes this computer's connector keys on first use; returns what an approved device must approve. */
    joinRequest(dir: string, keyStore: KeyWrapper): Promise<string>;
    /** Keeps the join code made for that request, and returns the connector's device name. */
    acceptJoinCode(dir: string, keyStore: KeyWrapper, code: string): Promise<string>;
    openConnector(options: ConnectorOptions): Promise<ConnectorDevice>;
}
