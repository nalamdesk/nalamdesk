// Builds the sealed records pages, their worker and the tools:
//   dist/sealed-web/    served by the journal (NALAMDESK_SEALED_WEB)
//   dist/sealed-tools/  the journal and the clinic tool, run with node
//   dist/sealed-connector/  the connector's device, loaded by the desktop app
// Not part of the app's build or packaging.
const esbuild = require('esbuild');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const source = path.join(root, 'src', 'sealed');
const web = path.join(root, 'dist', 'sealed-web');
const connector = path.join(root, 'dist', 'sealed-connector');
const shim = (name) => path.join(source, 'worker', 'shims', `${name}.ts`);

/** Whether the pages open and save without internet: off until the outside review has covered it. */
const offline = String(process.env.NALAMDESK_SEALED_OFFLINE === '1');

function buildScreens() {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const shell = process.platform === 'win32';
    const run = (script) => execFileSync(npm, ['run', script], { cwd: root, stdio: 'inherit', shell });
    run('stamp:build-identity');
    run('build:css');
    const temp = fs.mkdtempSync(path.join(root, 'dist', 'sealed-screens-'));
    try {
        execFileSync(process.execPath, [
            path.join(root, 'node_modules', '@angular', 'cli', 'bin', 'ng.js'),
            'build', '--base-href', '/screens/', '--output-path', temp
        ], { cwd: root, stdio: 'inherit' });
        fs.cpSync(path.join(temp, 'browser'), path.join(web, 'screens'), { recursive: true });
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }

    const screens = path.join(web, 'screens');
    const index = path.join(screens, 'index.html');
    let html = fs.readFileSync(index, 'utf8');

    // Move the theme script out of the page so the policy can block inline scripts.
    const inline = /<script\b(?![^>]*\bsrc\s*=)([^>]*)>([\s\S]*?)<\/script>/i;
    const theme = inline.exec(html);
    if (!theme) throw new Error('The screens index.html has no inline theme script');
    fs.writeFileSync(path.join(screens, 'theme.js'), `${theme[2].trim()}\n`);
    html = html.replace(inline, '<script src="theme.js"></script>');

    // The server sends the policy as a header.
    html = html.replace(/<meta\b[^>]*\bhttp-equiv\s*=\s*["']?Content-Security-Policy["']?[^>]*>\s*/i, '');

    // The bridge must be in place before Angular starts.
    const bridge = '<script src="bridge.js"></script>';
    const moduleScript = /<script\b[^>]*\btype\s*=\s*["']?module["']?[^>]*>/i;
    html = moduleScript.test(html)
        ? html.replace(moduleScript, `${bridge}\n    $&`)
        : html.replace(/<\/body>/i, `    ${bridge}\n</body>`);

    if (inline.test(html)) throw new Error('The screens index.html still has an inline script');
    if (/<[^>]*\son[a-z]+\s*=/i.test(html)) throw new Error('The screens index.html still has an inline event handler');
    fs.writeFileSync(index, html);
}

/** Lists every built file for the service worker, under a name that changes with any of them. */
async function buildServiceWorker(browser) {
    const hash = require('node:crypto').createHash('sha256');
    const files = fs.readdirSync(web, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name !== 'sw.js')
        .map((entry) => path.join(entry.parentPath, entry.name)).sort();
    for (const file of files) hash.update(path.relative(web, file)).update(fs.readFileSync(file));
    await esbuild.build({
        ...browser, format: 'iife', entryPoints: [path.join(source, 'app', 'sw.ts')], outfile: path.join(web, 'sw.js'),
        define: {
            __SEALED_OFFLINE__: offline,
            __FILES__: JSON.stringify(files.map((file) => `/${path.relative(web, file).split(path.sep).join('/')}`)),
            __BUILD__: JSON.stringify(hash.digest('hex').slice(0, 16))
        }
    });
}

/** Where the pages reach ABDM and online booking. Without an address a build has neither. */
function cloudAddresses() {
    const read = (name, stage) => {
        const value = process.env[name];
        if (!value) return null;
        const url = new URL(value);
        const local = ['localhost', '127.0.0.1'].includes(url.hostname);
        if (!local && (url.protocol !== 'https:' || !url.hostname.startsWith(`${stage}.`))) throw new Error(`${name} must be a sandbox address for now`);
        return url.origin;
    };
    return {
        relayUrl: read('NALAMDESK_RELAY_URL', 'abdm-sandbox'),
        bookingUrl: read('NALAMDESK_BOOKING_API_URL', 'book-sandbox'),
        appVersion: require('../package.json').version
    };
}

async function build() {
    const cloud = JSON.stringify(cloudAddresses());
    fs.rmSync(web, { recursive: true, force: true });
    fs.mkdirSync(web, { recursive: true });
    buildScreens();
    const browser = {
        bundle: true, platform: 'browser', format: 'esm', target: 'es2022', minify: true, logLevel: 'warning',
        absWorkingDir: root
    };
    await esbuild.build({
        ...browser, format: 'iife',
        entryPoints: [path.join(source, 'screens', 'bridge.ts')],
        define: { __SEALED_OFFLINE__: offline },
        outfile: path.join(web, 'screens', 'bridge.js')
    });
    // The records code, in a page's worker and in the service worker of a phone woken for ABDM.
    const records = {
        ...browser,
        // Saving without internet, off until the outside review has covered it.
        define: { __SEALED_OFFLINE__: offline, __CLOUD__: cloud },
        inject: [shim('buffer')],
        alias: {
            'electron-log': shim('electron-log'), 'node:dns': shim('network'), 'node:https': shim('network'), 'node:net': shim('network'),
            mqtt: shim('network'), 'node:async_hooks': shim('async-hooks'), 'node:crypto': shim('crypto'), argon2: shim('argon2'), 'node:fs': shim('fs'),
            '@cedar-policy/cedar-wasm/nodejs': shim('cedar')
        }
    };
    await esbuild.build({ ...records, entryPoints: [path.join(source, 'worker', 'records.worker.ts')], outfile: path.join(web, 'records.worker.js') });
    await esbuild.build({
        ...records, format: 'iife', entryPoints: [path.join(source, 'worker', 'answer.ts')], outfile: path.join(web, 'answer.js'),
        define: { ...records.define, 'import.meta.url': 'location.href' }
    });
    await esbuild.build({ ...browser, entryPoints: [path.join(source, 'check', 'check.ts')], outfile: path.join(web, 'check.js') });
    fs.copyFileSync(path.join(source, 'check', 'check.html'), path.join(web, 'check.html'));
    await esbuild.build({ ...browser, entryPoints: [path.join(source, 'app', 'app.ts')], outfile: path.join(web, 'app.js'),
        define: { __SEALED_OFFLINE__: offline } });
    fs.copyFileSync(path.join(source, 'app', 'index.html'), path.join(web, 'app.html'));
    // With NalamDesk's own type and mark.
    await esbuild.build({ ...browser, entryPoints: [path.join(source, 'app', 'app.css')], outfile: path.join(web, 'app.css'), loader: { '.woff2': 'file' } });
    fs.copyFileSync(path.join(root, 'src', 'renderer', 'assets', 'icon.png'), path.join(web, 'logo.png'));
    fs.copyFileSync(require.resolve('@sqlite.org/sqlite-wasm/sqlite3.wasm'), path.join(web, 'sqlite3.wasm'));
    fs.copyFileSync(path.join(root, 'node_modules', '@cedar-policy', 'cedar-wasm', 'web', 'cedar_wasm_bg.wasm'), path.join(web, 'cedar.wasm'));
    // Last, so that it lists every file of the pages.
    await buildServiceWorker(browser);
    fs.rmSync(connector, { recursive: true, force: true });
    await esbuild.build({
        entryPoints: [path.join(source, 'node', 'connector-device.ts')],
        outfile: path.join(connector, 'device.mjs'),
        bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'warning', absWorkingDir: root,
        // SQLite's build is a development dependency, so it goes inside; the app's own packages stay outside.
        external: Object.keys(require('../package.json').dependencies).concat('electron'),
        banner: { js: "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);" }
    });
    fs.copyFileSync(require.resolve('@sqlite.org/sqlite-wasm/sqlite3.wasm'), path.join(connector, 'sqlite3.wasm'));
    const tool = {
        outdir: path.join(root, 'dist', 'sealed-tools'),
        bundle: true, platform: 'node', format: 'cjs', target: 'node22', logLevel: 'warning', absWorkingDir: root
    };
    await esbuild.build({ ...tool, packages: 'external', entryPoints: { 'make-check-clinic': path.join(source, 'tools', 'make-check-clinic.ts') } });
    // The journal and its invitations carry their packages with them, so that
    // their image needs nothing but node (packaging/sealed/Dockerfile).
    await esbuild.build({
        ...tool,
        entryPoints: {
            invite: path.join(source, 'tools', 'invite.ts'),
            journal: path.join(root, 'src', 'server', 'sealed-journal', 'main.ts')
        }
    });
}

build().catch((error) => {
    console.error(error);
    process.exit(1);
});
