/**
 * The real add-on on this computer: downloads it (about 415 MB), starts it and
 * asks for one summary. Skipped unless asked for; the "AI add-on" workflow
 * runs it on Windows, macOS and Linux when the add-on changes.
 *
 *   AI_ADDON_SMOKE=1 npx vitest run -c vitest.config.main.js src/main/ai/smoke.spec.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AiAddon } from './AiAddon';
import { AI_MANIFEST } from './aiManifest';
import { LlamaServer } from './LlamaServer';
import { acceptSummary, buildMessages } from './visitSummary';

const notes = 'lower back pain after lifting a water can two days ago, pain does not go down the legs, no numbness, '
    + 'able to walk but bending is painful, has tried a balm at home with little relief\n'
    + 'Examination: paraspinal muscle spasm, straight leg raise negative on both sides';

describe.skipIf(!process.env['AI_ADDON_SMOKE'])('the real AI add-on', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nalam-ai-smoke-'));
    const addon = new AiAddon({ dir, manifest: AI_MANIFEST });
    const server = new LlamaServer();

    afterAll(async () => {
        await server.stop();
        await addon.remove();
    });

    it('downloads, starts and answers', async () => {
        addon.startInstall();
        await addon.settled();
        expect(addon.status().error).toBeNull();
        const install = addon.installed()!;
        expect(install).not.toBeNull();

        const started = Date.now();
        const answer = await server.complete(install, buildMessages(notes));
        console.log(`Answered in ${((Date.now() - started) / 1000).toFixed(1)}s: ${answer}`);
        console.log(`Shown to the doctor: ${acceptSummary(notes, answer) ?? '(the notes as written)'}`);
        expect(answer.toLowerCase()).toContain('back pain');
    }, 15 * 60_000);
});
