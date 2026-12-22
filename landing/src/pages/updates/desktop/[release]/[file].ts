import type { APIRoute } from 'astro';
import { isReleaseTag, isSafeFileName, notFound, proxyAsset } from '../../../../lib/releases';

export const prerender = false;

// The feed of one release, for a computer joined to a clinic server that runs
// it (desktop/src/main/updates/updateService.ts).
export const GET: APIRoute = async ({ params, request }) => {
  const release = params.release ?? '';
  const file = (params.file ?? '').replaceAll(/\s+/g, '-');
  if (!isReleaseTag(release) || !isSafeFileName(file)) return notFound();
  try {
    return await proxyAsset(file, false, request.headers.get('Range'), release);
  } catch {
    return new Response('Update feed unavailable', { status: 502, headers: { 'Cache-Control': 'no-store' } });
  }
};
