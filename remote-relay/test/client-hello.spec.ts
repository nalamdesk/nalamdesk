import { beforeAll, describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { MAX_HELLO_BYTES, readClientHello, MAX_RECORDS } from '../src/client-hello.js';

/** The first flight a real TLS client sends for `servername`. */
function captureHello(options: tls.ConnectionOptions): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const server = net.createServer((socket) => {
            const chunks: Buffer[] = [];
            socket.on('data', (chunk) => {
                chunks.push(chunk);
                const all = Buffer.concat(chunks);
                if (all.length >= 5 && all.length >= 5 + all.readUInt16BE(3)) {
                    socket.destroy();
                    server.close();
                    resolve(all);
                }
            });
        });
        server.listen(0, '127.0.0.1', () => {
            const client = tls.connect({ host: '127.0.0.1', port: (server.address() as net.AddressInfo).port, ...options });
            client.on('error', () => undefined);
        });
        server.on('error', reject);
    });
}

const u16 = (value: number) => Buffer.from([value >> 8, value & 0xff]);
const u8 = (value: number) => Buffer.from([value]);
const vector16 = (value: Buffer) => Buffer.concat([u16(value.length), value]);

/** A minimal hand-made ClientHello, so single fields can be broken. */
function build(extensions: Buffer[] | null): Buffer {
    const body = Buffer.concat([
        u16(0x0303), Buffer.alloc(32), u8(0), vector16(u16(0x1301)), u8(1), u8(0),
        ...(extensions ? [vector16(Buffer.concat(extensions))] : [])
    ]);
    return records(Buffer.concat([u8(1), Buffer.from([0]), u16(body.length), body]), [Number.MAX_SAFE_INTEGER]);
}

/** Splits a handshake message into records of the given sizes (the last repeats). */
function records(message: Buffer, sizes: number[]): Buffer {
    const out: Buffer[] = [];
    for (let offset = 0, i = 0; offset < message.length; i++) {
        const part = message.subarray(offset, offset + sizes[Math.min(i, sizes.length - 1)]!);
        out.push(u8(22), u16(0x0301), vector16(part));
        offset += part.length;
    }
    return Buffer.concat(out);
}

const sni = (name: string, type = 0) => Buffer.concat([u16(0), vector16(vector16(Buffer.concat([u8(type), vector16(Buffer.from(name, 'latin1'))])))]);

const NAME = 'k7q2m4xr5tb3n6dhw5c6p2yzva.relay.example.org';

describe('readClientHello', () => {
    let hello: Buffer;

    beforeAll(async () => {
        hello = await captureHello({ servername: NAME.toUpperCase() });
    });

    it('reads the name a real TLS client sends, in lower case', () => {
        expect(readClientHello(hello)).toEqual({ status: 'ok', serverName: NAME });
    });

    it('asks for more at every length short of the whole hello', () => {
        for (let length = 0; length < hello.length; length++) {
            expect(readClientHello(hello.subarray(0, length))).toEqual({ status: 'incomplete' });
        }
    });

    it('ignores bytes that follow the hello', () => {
        expect(readClientHello(Buffer.concat([hello, crypto.randomBytes(50)]))).toEqual({ status: 'ok', serverName: NAME });
    });

    it('joins a hello split across records', () => {
        const message = hello.subarray(5);
        for (const sizes of [[Math.ceil(message.length / MAX_RECORDS)], [3, 1, 400], [4, 200], [message.length - 1, 1]]) {
            expect(readClientHello(records(message, sizes))).toEqual({ status: 'ok', serverName: NAME });
        }
    });

    it('reports a hello without a name', async () => {
        expect(readClientHello(await captureHello({}))).toEqual({ status: 'ok', serverName: null });
        expect(readClientHello(build([]))).toEqual({ status: 'ok', serverName: null });
        expect(readClientHello(build(null))).toEqual({ status: 'ok', serverName: null });
    });

    it('drops a trailing dot', () => {
        expect(readClientHello(build([sni('A.Example.Org.')]))).toEqual({ status: 'ok', serverName: 'a.example.org' });
    });

    it.each([
        ['another protocol', Buffer.from('GET / HTTP/1.1\r\n\r\n')],
        ['SSH', Buffer.from('SSH-2.0-x\r\n')],
        ['an alert record', Buffer.from([21, 3, 3, 0, 2, 2, 40])],
        ['an empty record', Buffer.from([22, 3, 1, 0, 0])],
        ['a record over the limit', Buffer.from([22, 3, 1, 0xff, 0xff])],
        ['another handshake message', records(Buffer.from([2, 0, 0, 0]), [99])],
        ['a hello over the limit', records(Buffer.from([1, 0xff, 0xff, 0xff]), [99])],
        ['a repeated server_name', build([sni('a.example'), sni('b.example')])],
        ['a name of an unknown type', build([sni('a.example', 1)])],
        ['an empty name', build([sni('')])],
        ['a name with a null byte', build([sni('a.example\0.evil')])],
        ['a name with a space', build([sni('a example')])],
        ['a name with an empty part', build([sni('a..example')])],
        ['a name too long', build([sni(`${'a'.repeat(60)}.`.repeat(5) + 'x')])],
        ['an extension longer than the list', build([Buffer.from([0, 0, 0xff, 0xff])])]
    ])('refuses %s', (_label, data) => {
        expect(readClientHello(data)).toEqual({ status: 'invalid' });
    });

    it('refuses a hello spread over more records than a client would use', () => {
        const message = hello.subarray(5);
        const tiny = records(message, [1]);
        expect(readClientHello(tiny)).toEqual({ status: 'invalid' });
        // Already at the first byte of the seventeenth record, before the rest arrives.
        expect(readClientHello(tiny.subarray(0, MAX_RECORDS * 6 + 1))).toEqual({ status: 'invalid' });
    });

    it('gives up on a hello that never ends', () => {
        const endless = records(Buffer.concat([Buffer.from([1, 0, 0x3f, 0xf0]), Buffer.alloc(MAX_HELLO_BYTES)]), [1]);
        expect(readClientHello(endless.subarray(0, MAX_HELLO_BYTES))).toEqual({ status: 'invalid' });
    });

    it('never throws or asks for more than the limit, whatever arrives', () => {
        // A fixed seed: a failure can be repeated.
        let state = 0x2545f491;
        const random = (below: number) => {
            state ^= state << 13;
            state ^= state >>> 17;
            state ^= state << 5;
            return (state >>> 0) % below;
        };
        const check = (data: Buffer) => {
            const result = readClientHello(data);
            expect(['ok', 'invalid', 'incomplete']).toContain(result.status);
            if (data.length >= MAX_HELLO_BYTES) expect(result.status).not.toBe('incomplete');
            if (result.status === 'ok' && result.serverName !== null) expect(result.serverName).toMatch(/^[a-z0-9.-]{1,253}$/);
        };
        for (let round = 0; round < 20_000; round++) {
            const mutated = Buffer.from(hello);
            for (let change = 1 + random(6); change > 0; change--) mutated[random(mutated.length)] = random(256);
            check(mutated.subarray(0, 1 + random(mutated.length)));
            check(mutated);
        }
        for (let round = 0; round < 2_000; round++) {
            const noise = Buffer.from(Array.from({ length: random(600) }, () => random(256)));
            check(noise);
            // Noise behind a plausible start reaches the deeper fields.
            check(Buffer.concat([hello.subarray(0, 5 + random(80)), noise]));
        }
    });
});
