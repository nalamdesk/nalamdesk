import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { hostedAvailable } from './available';
import { connect, forgetChoice, readChoice } from './choice';

let userData: string;
beforeEach(() => { userData = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-choice-')); });
afterEach(() => { fs.rmSync(userData, { recursive: true, force: true }); });

const answering = (body: string, status = 200) => vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;
const deps = (over: Partial<Parameters<typeof connect>[1]> = {}) =>
    ({ userData, fetch: answering('{"ok":true}'), available: true, canConnect: () => true, ...over });

describe('connecting to a hosted organisation', () => {
    it('remembers the service that answers, however the address was pasted', async () => {
        for (const address of ['records.example.in', ' https://records.example.in/screens/#/dashboard ']) {
            const send = answering('{"ok":true}');
            expect(await connect({ address }, deps({ fetch: send }))).toEqual({ ok: true, service: 'https://records.example.in' });
            expect((send as any).mock.calls[0][0]).toBe('https://records.example.in/healthz');
            expect(readChoice(userData)).toBe('https://records.example.in');
        }
        forgetChoice(userData);
        expect(readChoice(userData)).toBeNull();
    });

    it.each([
        ['an empty address', '', deps, 'INVALID_ADDRESS'],
        ['plain http to another computer', 'http://records.example.in', deps, 'INVALID_ADDRESS'],
        ['another website', 'example.in', () => deps({ fetch: answering('<!doctype html>', 404) }), 'NOT_HOSTED'],
        ['a service that cannot save', 'example.in', () => deps({ fetch: answering('{"ok":false}', 503) }), 'UNREACHABLE'],
        ['no answer', 'example.in', () => deps({ fetch: vi.fn(async () => { throw new TypeError('offline'); }) as unknown as typeof fetch }), 'UNREACHABLE'],
        ['a computer with its own records', 'example.in', () => deps({ canConnect: () => false }), 'ALREADY_SET_UP'],
        ['a build without the hosted screens', 'example.in', () => deps({ available: false }), 'NOT_AVAILABLE']
    ])('refuses %s, and remembers nothing', async (_what, address, using, error) => {
        expect(await connect({ address }, using())).toEqual({ ok: false, error });
        expect(readChoice(userData)).toBeNull();
    });

    it('starts as usual when the saved file is damaged or names an unsafe address', () => {
        const file = path.join(userData, 'hosted-organisation.json');
        for (const content of ['not json', '{}', '{"service":"http://records.example.in"}']) {
            fs.writeFileSync(file, content);
            expect(readChoice(userData)).toBeNull();
        }
    });

    it('is offered only by a test build or a source run that has the screens', () => {
        expect(hostedAvailable(false, false, userData)).toBe(false);
        fs.writeFileSync(path.join(userData, 'app.html'), '');
        expect(hostedAvailable(false, false, userData)).toBe(true);
        expect(hostedAvailable(true, false, userData)).toBe(false);
        expect(hostedAvailable(true, true, userData)).toBe(true);
    });
});
