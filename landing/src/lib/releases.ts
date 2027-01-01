// Desktop installers live on the GitHub releases of nalamdesk/nalamdesk.
// v0.0.12 to v0.0.19 were published to nalamdesk/releases, which is kept as is.
// nalamdesk.com streams them through this worker, so
// visitors and the desktop app never leave nalamdesk.com and hosting can move
// without a new app release: the app's default update feed is
// https://nalamdesk.com/updates/desktop (desktop/src/main/updates/updateFeed.ts).
// A computer joined to a clinic server asks .../updates/desktop/vX.Y.Z instead,
// the feed of the release its server runs.

const REPO = 'https://github.com/nalamdesk/nalamdesk';
const OLD_REPO = 'https://github.com/nalamdesk/releases';
const LAST_OLD_PATCH = 19; // v0.0.19

const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// Release tags are plain vX.Y.Z (build.yml bumps the patch version).
const FILE_VERSION = /\d+\.\d+\.\d+/;
const CHANNEL_FILE = /^latest(-[a-z]+)?\.yml$/;

export function isReleaseTag(tag: string): boolean {
  return /^v\d+\.\d+\.\d+$/.test(tag);
}

export function isSafeFileName(name: string): boolean {
  return SAFE_FILE.test(name) && !name.includes('..');
}

/** True for a release that only nalamdesk/releases holds. */
export function isOldRelease(version: string): boolean {
  const [major, minor, patch] = version.replace(/^v/, '').split('.').map(Number);
  return major === 0 && minor === 0 && patch <= LAST_OLD_PATCH;
}

/**
 * Where a feed file lives. Versioned packages and blockmaps resolve to their
 * own tagged release, so differential updates can still fetch an old
 * version's blockmap. Channel files (`latest*.yml`) follow the latest release,
 * or the one `release` names.
 */
export function assetUrl(file: string, release?: string): string {
  const version = CHANNEL_FILE.test(file) ? null : FILE_VERSION.exec(file)?.[0];
  const tag = version ? `v${version}` : release;
  if (!tag) return `${REPO}/releases/latest/download/${file}`;
  return `${isOldRelease(tag) ? OLD_REPO : REPO}/releases/download/${tag}/${file}`;
}

/**
 * The latest channel file. Until this repository has a release newer than
 * v0.0.19, its "latest" is an old one (or none), so the old repository's is
 * served. Any other failure is passed on, so a feed never goes back a version.
 */
async function latestChannel(file: string, init: RequestInit): Promise<Response> {
  const current = await fetch(assetUrl(file), init);
  if (current.ok) {
    const yml = await current.text();
    const version = parseChannel(yml).version;
    if (version && !isOldRelease(version)) return new Response(yml);
  } else if (current.status !== 404) {
    return current;
  }
  return fetch(`${OLD_REPO}/releases/latest/download/${file}`, init);
}

/** Reads `version:` and `path:` from an electron-builder channel file. */
export function parseChannel(yml: string): { version?: string; path?: string } {
  const field = (key: string) => yml.match(new RegExp(`^${key}:\\s*['"]?([^'"\\r\\n]+?)['"]?\\s*$`, 'm'))?.[1];
  return { version: field('version'), path: field('path') };
}

/**
 * Streams a release asset from GitHub as a nalamdesk.com response. Versioned
 * files never change, so Cloudflare caches them; channel files are never
 * cached, so a new release shows up on the next update check.
 */
export async function proxyAsset(file: string, download = false, range?: string | null, release?: string): Promise<Response> {
  const channel = CHANNEL_FILE.test(file);
  const init = {
    redirect: 'follow',
    // electron-updater's differential download asks for byte ranges of the package.
    headers: range && !channel ? { Range: range } : undefined,
    cf: channel ? { cacheTtl: 0 } : { cacheTtl: 31536000, cacheEverything: true },
  } as RequestInit;
  const upstream = channel && !release ? await latestChannel(file, init) : await fetch(assetUrl(file, release), init);
  if (!upstream.ok) return notFound();
  const partial = upstream.status === 206;
  const headers = new Headers({
    'Content-Type': channel
      ? 'text/yaml; charset=utf-8'
      : (partial && upstream.headers.get('Content-Type')) || 'application/octet-stream',
    'Cache-Control': channel ? 'no-store' : 'public, max-age=31536000, immutable',
  });
  const length = upstream.headers.get('Content-Length');
  if (length) headers.set('Content-Length', length);
  const contentRange = upstream.headers.get('Content-Range');
  if (contentRange) headers.set('Content-Range', contentRange);
  if (!channel) headers.set('Accept-Ranges', 'bytes');
  if (download) headers.set('Content-Disposition', `attachment; filename="${file}"`);
  return new Response(upstream.body, { status: partial ? 206 : 200, headers });
}

export function notFound(message = 'Not found'): Response {
  return new Response(message, { status: 404, headers: { 'Cache-Control': 'no-store' } });
}
