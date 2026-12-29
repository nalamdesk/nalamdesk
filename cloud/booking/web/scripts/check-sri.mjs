// A browser refuses a script whose hash differs from index.html's, which leaves
// a blank page, so the build fails instead.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const dist = new URL('../dist/', import.meta.url);
const html = readFileSync(new URL('index.html', dist), 'utf8');
const tags = [...html.matchAll(/<(?:script|link)\b[^>]*?\s(?:src|href)="(\/assets\/[^"]+)"[^>]*>/g)];
const wrong = tags.filter(([tag, url]) => {
    const hash = createHash('sha384').update(readFileSync(new URL(`.${url}`, dist))).digest('base64');
    return !tag.includes(`integrity="sha384-${hash}"`);
});
if (!tags.length || wrong.length) {
    console.error(`Subresource Integrity is wrong for: ${wrong.map(([, url]) => url).join(', ') || 'no assets found in index.html'}`);
    process.exit(1);
}
