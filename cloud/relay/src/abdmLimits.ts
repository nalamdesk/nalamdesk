import { ConditionalCheckFailedException, DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';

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
    perDeviceBurst: 10,
    /** ABDM calls per clinic per day, counted across environments in DynamoDB. */
    clinicDailyCalls: 2000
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
    /** Counts one ABDM call for the clinic; false once today's quota is spent. */
    take(clinicId: string, nowMs: number): Promise<boolean>;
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
    private readonly cap: number;

    constructor(private readonly noncesTable: string, options: { client?: Client; cap?: number } = {}) {
        this.client = options.client ?? new DynamoDBClient({});
        this.cap = options.cap ?? ABDM_LIMITS.clinicDailyCalls;
    }

    async take(clinicId: string, nowMs: number): Promise<boolean> {
        const day = istDay(nowMs);
        // Kept two days past the day it counts, then removed by TTL.
        const expiresAt = Math.ceil((nowMs + 2 * DAY_MS) / 1000);
        try {
            await this.client.send(new UpdateItemCommand({
                TableName: this.noncesTable,
                Key: { nonceKey: { S: `rl#abdm-clinic#${clinicId}#${day}` } },
                UpdateExpression: 'ADD hits :one SET expiresAt = if_not_exists(expiresAt, :ttl)',
                ConditionExpression: 'attribute_not_exists(hits) OR hits < :cap',
                ExpressionAttributeValues: { ':one': { N: '1' }, ':ttl': { N: String(expiresAt) }, ':cap': { N: String(this.cap) } }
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
