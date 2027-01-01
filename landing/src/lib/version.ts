import { parseChannel } from './releases';

export const latestRelease = 'https://github.com/nalamdesk/nalamdesk/releases/latest';

/** "v0.0.19", from the feed the desktop app updates from, or undefined when it cannot be read. */
export async function latestVersion(origin = ''): Promise<string | undefined> {
  try {
    const feed = await fetch(`${origin}/updates/desktop/latest.yml`);
    const version = feed.ok ? parseChannel(await feed.text()).version : undefined;
    return version && `v${version}`;
  } catch {
    return undefined;
  }
}
