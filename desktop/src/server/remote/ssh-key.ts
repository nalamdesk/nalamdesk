// The clinic's SSH key is kept as PKCS#8 PEM, which ssh2 cannot read for
// Ed25519, so it is handed over in OpenSSH's own format (PROTOCOL.key).

import * as crypto from 'node:crypto';

const uint32 = (value: number): Buffer => {
    const out = Buffer.alloc(4);
    out.writeUInt32BE(value);
    return out;
};

const string = (value: Buffer | string): Buffer => {
    const data = Buffer.from(value);
    return Buffer.concat([uint32(data.length), data]);
};

export function sshKeyPair(pkcs8Pem: string): { privateKey: string; publicKey: Buffer } {
    const jwk = crypto.createPrivateKey(pkcs8Pem).export({ format: 'jwk' });
    if (jwk.crv !== 'Ed25519') throw new Error('The relay key is not an Ed25519 key.');
    const seed = Buffer.from(jwk.d!, 'base64url');
    const publicKey = Buffer.from(jwk.x!, 'base64url');
    const blob = Buffer.concat([string('ssh-ed25519'), string(publicKey)]);
    const check = crypto.randomBytes(4);
    let secret = Buffer.concat([check, check, blob, string(Buffer.concat([seed, publicKey])), string('')]);
    const padding = (8 - (secret.length % 8)) % 8;
    secret = Buffer.concat([secret, Buffer.from(Array.from({ length: padding }, (_, i) => i + 1))]);
    const body = Buffer.concat([
        Buffer.from('openssh-key-v1\0'), string('none'), string('none'), string(''), uint32(1), string(blob), string(secret)
    ]).toString('base64');
    const lines = body.match(/.{1,70}/g)!.join('\n');
    return { privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines}\n-----END OPENSSH PRIVATE KEY-----\n`, publicKey };
}
