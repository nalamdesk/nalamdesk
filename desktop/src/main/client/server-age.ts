// A joined computer can be updated before its clinic server (#194). A server
// older than v0.0.15 accepts a visit and silently drops its review date and
// test orders, so such a save is stopped here, and the user is told at launch.

import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../../shared/protocol';
import type { ServerTransport, TransportRequest } from '../../shared/server-client';

/** The first server release that stores review dates and test orders. */
export const FIRST_SERVER_WITH_VISIT_PLAN = '0.0.15';

export const VISIT_PLAN_REFUSED = 'Not saved: the clinic server is older than this computer and would lose the review date and tests. '
    + 'Ask whoever runs the server to update it. To save now, clear the review date and tests and note them elsewhere.';

const VISIT_WRITES = new Set(['completeConsultation', 'saveConsultationProgress', 'postponeConsultation', 'saveVisit']);

/** True only for a readable version below the first one that keeps the plan. */
export function isTooOld(serverVersion: unknown): boolean {
    const parts = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(serverVersion ?? ''));
    if (!parts) return false;
    const needed = FIRST_SERVER_WITH_VISIT_PLAN.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
        const have = Number(parts[i + 1]);
        if (have !== needed[i]) return have < needed[i];
    }
    return false;
}

/** What the server calls its release; a server that no longer speaks this computer's protocol still says it. */
async function helloVersion(transport: ServerTransport): Promise<unknown> {
    try {
        const res = await transport.request({ method: 'GET', path: '/api/server/hello', headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) } });
        return JSON.parse(res.body)?.serverVersion;
    } catch {
        return null;
    }
}

/** The server's release, for updates to follow, or null when it can't be told. */
export async function serverRelease(transport: ServerTransport): Promise<string | null> {
    const version = await helloVersion(transport);
    return typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) ? version : null;
}

/** The server's version when it is too old, else null (also when it can't be asked). */
export async function olderServerVersion(transport: ServerTransport): Promise<string | null> {
    const version = await helloVersion(transport);
    return isTooOld(version) ? String(version) : null;
}

function carriesVisitPlan(req: TransportRequest): boolean {
    const method = /^\/api\/ipc\/([A-Za-z]+)$/.exec(req.path)?.[1];
    if (req.method !== 'POST' || !method || !VISIT_WRITES.has(method)) return false;
    try {
        const input = JSON.parse(req.body ?? '')?.[0];
        const visit = input?.visit ?? input;
        return !!visit?.follow_up_date || (Array.isArray(visit?.investigations) && visit.investigations.length > 0);
    } catch {
        return false;
    }
}

/** Sends a renderer request, refusing a visit whose plan this server would drop. */
export async function sendUnlessPlanWouldBeLost(transport: ServerTransport, req: TransportRequest) {
    if (carriesVisitPlan(req) && await olderServerVersion(transport)) {
        return { status: 409, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: VISIT_PLAN_REFUSED }) };
    }
    return transport.request(req);
}
