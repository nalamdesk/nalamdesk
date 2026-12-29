import type { DirectoryItem, Listing } from './ports.js';

/** `<state>#<district>#<name>#<id>`: listings read by area, then by name. */
export const listingKey = (l: Listing) => `${l.state}#${l.district}#${l.name.toLowerCase()}#${l.id}`;

/** Waiting for the reviewer: every report and claim, and a listing not yet published. */
export const isQueued = (item: DirectoryItem) => item.kind !== 'listing' || item.status === 'new';
