import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf8');

/** The names the bundled @fontsource-variable packages register. */
function registeredFamily(pkg: string): string {
    const match = read(`node_modules/@fontsource-variable/${pkg}/index.css`).match(/font-family:\s*'([^']+)'/);
    expect(match).not.toBeNull();
    return match![1];
}

describe('bundled fonts', () => {
    const inter = registeredFamily('inter');
    const jakarta = registeredFamily('plus-jakarta-sans');
    const css = read('src/tailwind.css');
    const config = read('tailwind.config.js');

    it('are the first choice wherever the styles name a font', () => {
        const stacks = [...css.matchAll(/(?:font-family|--ag-font-family):\s*'([^']+)'/g)].map((m) => m[1]);
        expect(stacks.length).toBeGreaterThan(0);
        expect(stacks.filter((name) => name !== inter && name !== jakarta)).toEqual([]);
    });

    it('are the first choice in the Tailwind theme', () => {
        expect(config).toContain(`sans: ['"${inter}"'`);
        expect(config).toContain(`display: ['"${jakarta}"'`);
    });
});
