/**
 * A TLS-terminating proxy in front of the server, as for a hosted clinic: a
 * certificate from a certificate authority, which the join code does not pin.
 * The authority is made for this run and trusted through NODE_EXTRA_CA_CERTS.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as path from 'node:path';
import { tempDir } from './harness';

export function makeCertificates(): { caFile: string; cert: Buffer; key: Buffer } {
    const dir = tempDir('ca');
    const file = (name: string) => path.join(dir, name);
    const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
    fs.writeFileSync(file('ca.cnf'), [
        '[req]', 'distinguished_name=dn', 'x509_extensions=ca', 'prompt=no',
        '[dn]', 'CN=NalamDesk test authority',
        '[ca]', 'basicConstraints=critical,CA:true', 'keyUsage=critical,keyCertSign,cRLSign',
        'subjectKeyIdentifier=hash'
    ].join('\n'));
    fs.writeFileSync(file('leaf.cnf'), [
        'basicConstraints=CA:false', 'keyUsage=critical,digitalSignature', 'extendedKeyUsage=serverAuth',
        'subjectAltName=DNS:localhost', 'authorityKeyIdentifier=keyid'
    ].join('\n'));
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', 'ca.cnf', '-keyout', 'ca.key', '-out', 'ca.crt');
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-keyout', 'leaf.key', '-out', 'leaf.csr');
    openssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'leaf.cnf', '-out', 'leaf.crt');
    return { caFile: file('ca.crt'), cert: fs.readFileSync(file('leaf.crt')), key: fs.readFileSync(file('leaf.key')) };
}

export async function startTlsProxy(upstreamPort: number, tls: { cert: Buffer; key: Buffer }) {
    const proxy = https.createServer(tls, (req, res) => {
        const upstream = http.request(
            { host: '127.0.0.1', port: upstreamPort, method: req.method, path: req.url, headers: req.headers },
            (answer) => {
                res.writeHead(answer.statusCode ?? 502, answer.headers);
                answer.pipe(res);
            }
        );
        upstream.on('error', () => res.destroy());
        res.on('close', () => upstream.destroy());
        req.pipe(upstream);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    return {
        port: (proxy.address() as net.AddressInfo).port,
        stop: () => new Promise<void>((resolve) => {
            proxy.closeAllConnections();
            proxy.close(() => resolve());
        })
    };
}
