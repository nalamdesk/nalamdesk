/**
 * Which device the connector is: its name, its keys and its clinic's join
 * code. The private keys and the join code, which holds the clinic's keys, are
 * wrapped by the computer's keychain before they reach the disk.
 */
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import { fromBase64Url, toBase64Url } from '../../shared/sealed/bytes';
import { CONNECTOR_PREFIX, KeyWrapper } from '../../shared/sealed/connector';
import { decodeTicket, encodeJoinRequest } from '../../shared/sealed/ticket';
import { importBoxKey, importSigningKey, newDeviceKeys } from '../device/device-keys';
import { readWhole, writeSafely } from './files';

interface Secrets {
    signingKey: string;
    boxKey: string;
    ticket?: string;
}

interface Kept {
    device: string;
    publicKeys: string;
    secrets: string;
}

const file = (dir: string) => path.join(dir, 'identity');

async function keep(dir: string, keyStore: KeyWrapper, device: string, publicKeys: Uint8Array, secrets: Secrets) {
    const wrapped = keyStore.protect(Buffer.from(JSON.stringify(secrets)));
    const kept: Kept = { device, publicKeys: toBase64Url(publicKeys), secrets: wrapped.toString('base64') };
    await writeSafely(file(dir), Buffer.from(JSON.stringify(kept)));
}

async function read(dir: string, keyStore: KeyWrapper) {
    const held = await readWhole(file(dir));
    if (!held) return null;
    const { device, publicKeys, secrets } = JSON.parse(held.toString('utf8')) as Kept;
    let opened: Secrets;
    try {
        opened = JSON.parse(keyStore.unprotect(Buffer.from(secrets, 'base64')).toString('utf8'));
    } catch {
        throw new Error('This computer cannot read its connector keys. Set it up again as the clinic computer.');
    }
    return { device, publicKeys: fromBase64Url(publicKeys), secrets: opened };
}

export async function loadIdentity(dir: string, keyStore: KeyWrapper) {
    const found = await read(dir, keyStore);
    if (!found) return null;
    const { device, publicKeys, secrets } = found;
    return {
        device, publicKeys, ticket: secrets.ticket,
        signingKey: await importSigningKey(fromBase64Url(secrets.signingKey)),
        boxKey: await importBoxKey(fromBase64Url(secrets.boxKey))
    };
}

export async function identity(dir: string, keyStore: KeyWrapper): Promise<{ device: string; joined: boolean } | null> {
    const found = await read(dir, keyStore);
    return found && { device: found.device, joined: !!found.secrets.ticket };
}

export async function joinRequest(dir: string, keyStore: KeyWrapper): Promise<string> {
    const found = await read(dir, keyStore);
    if (found) return encodeJoinRequest({ device: found.device, publicKeys: found.publicKeys });
    const keys = await newDeviceKeys(true);
    const exported = async (key: CryptoKey) => toBase64Url(new Uint8Array(await globalThis.crypto.subtle.exportKey('pkcs8', key)));
    const device = `${CONNECTOR_PREFIX}${randomBytes(3).toString('hex')}`;
    await keep(dir, keyStore, device, keys.publicKeys,
        { signingKey: await exported(keys.signingKey), boxKey: await exported(keys.boxKey) });
    return encodeJoinRequest({ device, publicKeys: keys.publicKeys });
}

export async function acceptJoinCode(dir: string, keyStore: KeyWrapper, code: string): Promise<string> {
    const found = await read(dir, keyStore);
    if (!found) throw new Error('Ask to join first');
    const { device, publicKeys, secrets } = found;
    if (secrets.ticket) throw new Error('This computer already belongs to an organisation');
    const listed = decodeTicket(code.trim()).devices[device];
    if (!listed || toBase64Url(listed) !== toBase64Url(publicKeys)) throw new Error('That join code was made for another device');
    await keep(dir, keyStore, device, publicKeys, { ...secrets, ticket: code.trim() });
    return device;
}
