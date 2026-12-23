import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.resolve(process.cwd(), 'src/renderer');
const read = (file: string) => fs.readFileSync(path.join(root, file));
const manifest = JSON.parse(read('manifest.webmanifest').toString('utf8'));

/** Width and height from the PNG header; throws on anything that is not a PNG. */
function pngSize(file: string): string {
    const bytes = read(file);
    if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error(`${file} is not a PNG`);
    return `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
}

describe('web app manifest', () => {
    it('has what a phone needs to install the app', () => {
        expect(manifest).toMatchObject({
            id: '/', name: 'NalamDesk', short_name: 'NalamDesk',
            start_url: './', scope: './', display: 'standalone',
            background_color: '#ffffff', theme_color: '#ffffff'
        });
    });

    it('names no patient, clinic or token anywhere, and offers no shortcuts', () => {
        expect(manifest.start_url).not.toMatch(/[?#]/);
        expect(manifest.shortcuts).toBeUndefined();
        for (const icon of manifest.icons) expect(icon.src).not.toMatch(/[?#]/);
    });

    it('ships real PNG icons of the stated sizes, including a maskable one', () => {
        for (const icon of manifest.icons) {
            expect(icon.type).toBe('image/png');
            expect(pngSize(icon.src)).toBe(icon.sizes);
        }
        const any = manifest.icons.filter((i: any) => !i.purpose).map((i: any) => i.sizes);
        expect(any).toEqual(['192x192', '512x512']);
        expect(manifest.icons.some((i: any) => i.purpose === 'maskable' && i.sizes === '512x512')).toBe(true);
        expect(pngSize('assets/icons/apple-touch-icon.png')).toBe('180x180');
    });

    it('is linked from the page, with the theme colour and the iPhone icon', () => {
        const html = read('index.html').toString('utf8');
        expect(html).toContain('<link rel="manifest" href="manifest.webmanifest">');
        expect(html).toContain('<meta name="theme-color" content="#ffffff">');
        expect(html).toContain('<link rel="apple-touch-icon" href="assets/icons/apple-touch-icon.png">');
    });
});
