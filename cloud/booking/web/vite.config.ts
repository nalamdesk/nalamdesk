/// <reference types="vitest/config" />
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * Adds Subresource Integrity to every script, module preload and stylesheet
 * that index.html loads, so a tampered asset in S3 or at the edge is refused
 * by the browser. Asset names are content-hashed and cached as immutable.
 */
function subresourceIntegrity(): Plugin {
    return {
        name: 'nalamdesk-sri',
        apply: 'build',
        // Hashed from the written files: Vite still edits chunks while bundling
        // (the list of files a lazy import preloads), after `generateBundle`.
        writeBundle: {
            order: 'post',
            sequential: true,
            handler({ dir }) {
                const index = join(dir!, 'index.html');
                const integrityOf = (url: string) => `sha384-${createHash('sha384').update(readFileSync(join(dir!, url))).digest('base64')}`;
                writeFileSync(index, readFileSync(index, 'utf8').replace(
                    /<(script|link)\b([^>]*?)\s(src|href)="([^"]+)"([^>]*)>/g,
                    (tag, name: string, before: string, attr: string, url: string, after: string) => {
                        if (!url.startsWith('/assets/')) return tag;
                        if (name === 'link' && !/rel="(stylesheet|modulepreload)"/.test(tag)) return tag;
                        const crossorigin = /\bcrossorigin\b/.test(tag) ? '' : ' crossorigin';
                        return `<${name}${before} ${attr}="${url}" integrity="${integrityOf(url)}"${crossorigin}${after}>`;
                    }
                ));
            }
        }
    };
}

export default defineConfig({
    plugins: [react(), tailwindcss(), subresourceIntegrity()],
    build: {
        target: 'es2022',
        sourcemap: false,
        assetsInlineLimit: 0
    },
    server: {
        // The list of places is shared with the API, one folder up.
        fs: { allow: ['..'] },
        // `npm run dev` in ../api serves an in-memory booking API here.
        proxy: { '/api': 'http://localhost:8787' }
    },
    test: {
        environment: 'happy-dom',
        include: ['test/**/*.spec.{ts,tsx}']
    }
});
