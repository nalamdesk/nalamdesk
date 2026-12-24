import { ConditionalCheckFailedException, DynamoDBClient, GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';

/**
 * Limits on the calls a paired desktop sends on to ABDM, under NalamDesk's
 * one shared client ID. A clinic desk makes a few calls a minute; these
 * leave room for that and stop one leaked or broken desktop from flooding
 * ABDM and getting the client ID throttled for every clinic.
 */
export const ABDM_LIMITS = {
    /** Sustained ABDM calls per device per second (each relay environment keeps its own bucket). */
    perDevicePerSecond: 2,
    /** Calls a device may send at once before the sustained rate applies. */
    perDeviceBurst: 10
};

/** Clinics count their days in India Standard Time (UTC+5:30). */
const IST_OFFSET_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;

/** The IST calendar day of an instant, as YYYY-MM-DD. */
export function istDay(nowMs: number): string {
    return new Date(nowMs + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Seconds until the next IST midnight, at least 1: the Retry-After for a spent quota. */
export function secondsUntilIstMidnight(nowMs: number): number {
    const shifted = nowMs + IST_OFFSET_MS;
    return Math.max(1, Math.ceil((DAY_MS - (shifted % DAY_MS)) / 1000));
}

export interface ClinicQuota {
    /**
     * Counts one ABDM call for the clinic; false once today's `cap` is spent.
     * The cap is shared with `peers`, the other clinics on its plan account.
     */
    take(clinicId: string, nowMs: number, cap: number, peers?: string[]): Promise<boolean>;
}

type Client = Pick<DynamoDBClient, 'send'>;

/**
 * Daily per-clinic counters in the Core nonces table (`rl#abdm-clinic#...`
 * keys, beside the pairing counters), with their own TTL. The conditional
 * update refuses once the cap is reached, so a refused call is not counted
 * and the counter never passes the cap.
 */
export class DynamoClinicQuota implements ClinicQuota {
    private readonly client: Client;
    constructor(private readonly noncesTable: string, options: { client?: Client } = {}) {
        this.client = options.client ?? new DynamoDBClient({});
    }

    async take(clinicId: string, nowMs: number, cap: number, peers: string[] = []): Promise<boolean> {
        const day = istDay(nowMs);
        const key = (id: string) => ({ nonceKey: { S: `rl#abdm-clinic#${id}#${day}` } });
        // What the account's other clinics spent today. Two calls from two
        // clinics at the very end of the cap may both get through.
        const others = await Promise.all(peers.filter((id) => id !== clinicId).map(async (id) =>
            Number((await this.client.send(new GetItemCommand({ TableName: this.noncesTable, Key: key(id), ConsistentRead: true }))).Item?.['hits']?.N ?? 0)));
        const left = cap - others.reduce((sum, hits) => sum + hits, 0);
        if (left <= 0) return false;
        // Kept two days past the day it counts, then removed by TTL.
        const expiresAt = Math.ceil((nowMs + 2 * DAY_MS) / 1000);
        try {
            await this.client.send(new UpdateItemCommand({
                TableName: this.noncesTable,
                Key: key(clinicId),
                UpdateExpression: 'ADD hits :one SET expiresAt = if_not_exists(expiresAt, :ttl)',
                ConditionExpression: 'attribute_not_exists(hits) OR hits < :cap',
                ExpressionAttributeValues: { ':one': { N: '1' }, ':ttl': { N: String(expiresAt) }, ':cap': { N: String(left) } }
            }));
            return true;
        } catch (error) {
            if (error instanceof ConditionalCheckFailedException || (error as { name?: string })?.name === 'ConditionalCheckFailedException') {
                return false;
            }
            throw error;
        }
    }
}
