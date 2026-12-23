import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

// electron-builder copies every entry of `dependencies` into the installer.
// Screen libraries are bundled by the Angular build, so they belong in
// devDependencies; `dependencies` holds only what main and server load.
const root = path.resolve(__dirname, '../../..');
const PROVIDED = new Set(['electron']);
// Not imported by our code.
const NOT_IMPORTED = new Set(['tslib']); // compiler helpers (importHelpers)

function sources(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) return entry.name === 'testing' ? [] : sources(file);
        return /\.ts$/.test(entry.name) && !/\.(spec|d)\.ts$/.test(entry.name) ? [file] : [];
    });
}

function runtimeImports(): Set<string> {
    const found = new Set<string>();
    // `import type` is erased, so it does not count.
    const specifier = /(?:^\s*(?:import|export)\s+(?!type\s)(?:[\w*{}\s,]+?\s+from\s+)?|\b(?:require|import)\(\s*)['"]([^'".][^'"]*)['"]/gm;
    for (const dir of ['src/main', 'src/server', 'src/shared']) {
        for (const file of sources(path.join(root, dir))) {
            for (const [, name] of fs.readFileSync(file, 'utf8').matchAll(specifier)) {
                if (name.startsWith('node:') || require('node:module').builtinModules.includes(name)) continue;
                found.add(name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/'));
            }
        }
    }
    return found;
}

describe('production dependencies', () => {
    const { dependencies } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const imported = runtimeImports();

    it('declares every package the main process and server load', () => {
        expect([...imported].filter((name) => !PROVIDED.has(name) && !(name in dependencies))).toEqual([]);
    });

    it('ships no package they do not load', () => {
        expect(Object.keys(dependencies).filter((name) => !imported.has(name) && !NOT_IMPORTED.has(name))).toEqual([]);
    });
});
