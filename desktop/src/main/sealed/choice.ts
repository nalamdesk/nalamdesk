/**
 * The hosted organisation this computer was connected to from the first screen.
 * Only the service's address is kept: who may open the records is decided by
 * the organisation, as for any device. No Electron imports, so that plain Node
 * can test it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { serviceOrigin } from './shell';

const CHOICE_FILE = 'hosted-organisation.json';
const choicePath = (userData: string) => path.join(userData, CHOICE_FILE);

export type ConnectError = 'INVALID_ADDRESS' | 'UNREACHABLE' | 'NOT_HOSTED' | 'ALREADY_SET_UP' | 'NOT_AVAILABLE';

/** The saved address, or null. A file that cannot be read starts NalamDesk as usual. */
export function readChoice(userData: string): string | null {
    try {
        return serviceOrigin(String(JSON.parse(fs.readFileSync(choicePath(userData), 'utf8')).service));
    } catch {
        return null;
    }
}

export function forgetChoice(userData: string): void {
    fs.rmSync(choicePath(userData), { force: true });
}

export interface ConnectDeps {
    userData: string;
    fetch: typeof globalThis.fetch;
    /** This build carries the hosted screens. */
    available: boolean;
    /** False once this computer holds its own records or joined a server: connecting would hide them. */
    canConnect: () => boolean;
}

/** Checks that a hosted service answers at the address, then remembers it. */
export async function connect(input: unknown, deps: ConnectDeps): Promise<{ ok: true; service: string } | { ok: false; error: ConnectError }> {
    const fail = (error: ConnectError) => ({ ok: false as const, error });
    if (!deps.available) return fail('NOT_AVAILABLE');
    if (!deps.canConnect()) return fail('ALREADY_SET_UP');
    const typed = String((input as { address?: unknown } | null)?.address ?? '').trim();
    // People paste what their browser shows, without or with the scheme and page.
    const service = typed ? serviceOrigin(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`) : null;
    if (!service) return fail('INVALID_ADDRESS');
    let answer: Response;
    try {
        answer = await deps.fetch(`${service}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
    } catch {
        return fail('UNREACHABLE');
    }
    const body = await answer.json().catch(() => null) as { ok?: unknown } | null;
    if (typeof body?.ok !== 'boolean') return fail('NOT_HOSTED');
    if (!body.ok) return fail('UNREACHABLE');
    fs.writeFileSync(choicePath(deps.userData), JSON.stringify({ service }), { mode: 0o600 });
    return { ok: true, service };
}
