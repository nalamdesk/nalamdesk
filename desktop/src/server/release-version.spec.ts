import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let root: string;

beforeEach(() => {
    vi.resetModules();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-release-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const releaseAt = async (packageName: string) => {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: packageName, version: '9.8.7' }));
    const inside = path.join(root, 'dist', 'server', 'server');
    fs.mkdirSync(inside, { recursive: true });
    const { serverReleaseVersion } = await import('./release-version');
    return serverReleaseVersion(inside);
};

describe('serverReleaseVersion', () => {
    it.each(['nalamdesk-desktop', 'nalamdesk-server'])('reads the release from the %s package', async (name) => {
        expect(await releaseAt(name)).toBe('9.8.7');
    });

    it('is named in the package the server is packaged with', () => {
        const script = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'package-server.js'), 'utf8');
        expect(script).toContain("name: 'nalamdesk-server', version: pkg.version");
    });
});
