// Builds the sealed records pages, their worker and the tools:
//   dist/sealed-web/    served by the journal (NALAMDESK_SEALED_WEB)
//   dist/sealed-tools/  the journal and the clinic tool, run with node
// Not part of the app's build or packaging.
const esbuild = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const source = path.join(root, 'src', 'sealed');
const web = path.join(root, 'dist', 'sealed-web');
const shim = (name) => path.join(source, 'worker', 'shims', `${name}.ts`);

async function build() {
    fs.rmSync(web, { recursive: true, force: true });
    fs.mkdirSync(web, { recursive: true });
    const browser = {
        bundle: true, platform: 'browser', format: 'esm', target: 'es2022', minify: true, logLevel: 'warning',
        absWorkingDir: root
    };
    await esbuild.build({
        ...browser,
        entryPoints: [path.join(source, 'worker', 'records.worker.ts')],
        outfile: path.join(web, 'records.worker.js'),
        alias: {
            'node:async_hooks': shim('async-hooks'), 'node:crypto': shim('crypto'), argon2: shim('argon2'), 'node:fs': shim('fs'),
            '@cedar-policy/cedar-wasm/nodejs': shim('cedar')
        }
    });
    await esbuild.build({ ...browser, entryPoints: [path.join(source, 'check', 'check.ts')], outfile: path.join(web, 'check.js') });
    for (const file of ['index.html', 'check.css']) fs.copyFileSync(path.join(source, 'check', file), path.join(web, file));
    await esbuild.build({ ...browser, entryPoints: [path.join(source, 'app', 'app.ts')], outfile: path.join(web, 'app.js') });
    fs.copyFileSync(path.join(source, 'app', 'index.html'), path.join(web, 'app.html'));
    fs.copyFileSync(path.join(source, 'app', 'app.css'), path.join(web, 'app.css'));
    fs.copyFileSync(require.resolve('@sqlite.org/sqlite-wasm/sqlite3.wasm'), path.join(web, 'sqlite3.wasm'));
    fs.copyFileSync(path.join(root, 'node_modules', '@cedar-policy', 'cedar-wasm', 'web', 'cedar_wasm_bg.wasm'), path.join(web, 'cedar.wasm'));
    await esbuild.build({
        entryPoints: {
            'make-check-clinic': path.join(source, 'tools', 'make-check-clinic.ts'),
            invite: path.join(source, 'tools', 'invite.ts'),
            journal: path.join(root, 'src', 'server', 'sealed-journal', 'main.ts')
        },
        outdir: path.join(root, 'dist', 'sealed-tools'),
        bundle: true, platform: 'node', format: 'cjs', target: 'node22', packages: 'external', logLevel: 'warning',
        absWorkingDir: root
    });
}

build().catch((error) => {
    console.error(error);
    process.exit(1);
});
