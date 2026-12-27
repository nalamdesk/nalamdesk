import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const desktop = path.resolve(__dirname, '../..');
const { build } = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8'));

// Without these, installers and the window silently fall back to Electron's logo.
describe('app icon', () => {
    it.each(['win', 'mac', 'linux'])('%s installers use an icon that is in the repo', (platform) => {
        const icon = fs.readFileSync(path.join(desktop, build[platform].icon));
        expect(icon.subarray(1, 4).toString()).toBe('PNG');
        // electron-builder needs at least 512px to make the macOS icon set.
        expect(icon.readUInt32BE(16)).toBeGreaterThanOrEqual(512);
        expect(icon.readUInt32BE(20)).toBe(icon.readUInt32BE(16));
    });

    it('ships the icon inside the app for the window', () => {
        expect(build.files).toContain('build/icon.png');
    });
});
