import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assetUrl, isReleaseTag, proxyAsset } from '../src/lib/releases.ts';

const releases = 'https://github.com/nalamdesk/nalamdesk/releases';
const oldReleases = 'https://github.com/nalamdesk/releases/releases';

test('serves the channel file of the latest release, or of the one asked for', () => {
  assert.equal(assetUrl('latest.yml'), `${releases}/latest/download/latest.yml`);
  assert.equal(assetUrl('latest-mac.yml', 'v0.0.20'), `${releases}/download/v0.0.20/latest-mac.yml`);
  assert.equal(assetUrl('latest-mac.yml', 'v0.0.16'), `${oldReleases}/download/v0.0.16/latest-mac.yml`);
});

test('serves a package from its own release, whichever feed named it', () => {
  assert.equal(assetUrl('NalamDesk-Setup-0.0.15.exe.blockmap', 'v0.0.16'), `${oldReleases}/download/v0.0.15/NalamDesk-Setup-0.0.15.exe.blockmap`);
});

test('takes only a plain release tag', () => {
  assert.equal(isReleaseTag('v0.0.16'), true);
  for (const tag of ['0.0.16', 'latest', 'v0.0.16/..', 'v1']) assert.equal(isReleaseTag(tag), false, tag);
});

test('serves the old repository until this one has a newer release', async (t) => {
  const old = 'version: 0.0.19\n';
  for (const [status, body, expected] of [
    [200, 'version: 0.0.11\n', old],
    [404, '', old],
    [200, 'version: 0.0.20\n', 'version: 0.0.20\n'],
    [500, '', undefined],
  ] as const) {
    t.mock.method(globalThis, 'fetch', async (url: string) =>
      url.startsWith(oldReleases) ? new Response(old) : new Response(body, { status }));
    const response = await proxyAsset('latest.yml');
    assert.equal(response.ok ? await response.text() : undefined, expected, `${status} ${body}`);
    t.mock.restoreAll();
  }
});
