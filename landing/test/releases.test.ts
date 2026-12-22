import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assetUrl, isReleaseTag } from '../src/lib/releases.ts';

const releases = 'https://github.com/nalamdesk/releases/releases';

test('serves the channel file of the latest release, or of the one asked for', () => {
  assert.equal(assetUrl('latest.yml'), `${releases}/latest/download/latest.yml`);
  assert.equal(assetUrl('latest-mac.yml', 'v0.0.16'), `${releases}/download/v0.0.16/latest-mac.yml`);
});

test('serves a package from its own release, whichever feed named it', () => {
  assert.equal(assetUrl('NalamDesk-Setup-0.0.15.exe.blockmap', 'v0.0.16'), `${releases}/download/v0.0.15/NalamDesk-Setup-0.0.15.exe.blockmap`);
});

test('takes only a plain release tag', () => {
  assert.equal(isReleaseTag('v0.0.16'), true);
  for (const tag of ['0.0.16', 'latest', 'v0.0.16/..', 'v1']) assert.equal(isReleaseTag(tag), false, tag);
});
