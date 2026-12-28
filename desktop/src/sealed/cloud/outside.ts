import type { FideliusKeyMaterial } from '../../main/services/FideliusService';

export interface OutsideRecord {
    id: string;
    careContextRef: string | null;
    bundleJson: string;
    fetchedAt: string;
}

/** Whose records a file holds. */
export interface OutsideFile {
    artefactId: string;
    consentId: number;
    facilityId: number;
    /** How far the shared records had got on the device that wrote it: one behind that may not know the consent yet. */
    at?: number;
}

/** The key pair made for one records request. */
export interface RequestPair {
    privatePem: string;
    nonce: string;
}

/** Records are kept this long at most, and a request's keys two days. */
export const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
export const REQUEST_MS = 48 * 60 * 60 * 1000;

/** Where records from other hospitals are kept until their time is up; never in the shared records. */
export interface OutsideRecords {
    /** Adds what is not there yet, so that a second try adds nothing. */
    add(file: OutsideFile, records: Array<{ careContextRef: string | null; bundleJson: string }>): Promise<void>;
    files(): Promise<OutsideFile[]>;
    read(artefactId: string): Promise<OutsideRecord[]>;
    remove(artefactIds: string[]): Promise<void>;
    /** Records past their time, old requests' keys, and files with no key. */
    tidy(): Promise<void>;
    /** A fresh key pair and nonce for one records request, kept before it is sent. */
    newRequest(requestId: string): Promise<FideliusKeyMaterial>;
    request(requestId: string): Promise<RequestPair | null>;
    /** Notes a page as kept; the keys go once every page has been. */
    pageKept(requestId: string, page: number, count: number): Promise<void>;
    endRequest(requestId: string): Promise<void>;
}
