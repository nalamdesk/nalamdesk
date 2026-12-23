import { describe, expect, it } from 'vitest';
import { getCloudServiceUrl } from './runtime-config';

describe('cloud service addresses', () => {
    it('takes each service from the build, or the environment over it', () => {
        const stamped = { relayUrl: 'https://relay.example.in', backupApiUrl: 'https://backup.example.in/' };
        expect(getCloudServiceUrl('backup', stamped, {})).toBe('https://backup.example.in');
        expect(getCloudServiceUrl('backup', stamped, { NALAMDESK_BACKUP_API_URL: 'http://127.0.0.1:9' })).toBe('http://127.0.0.1:9');
        expect(getCloudServiceUrl('relay', stamped, {})).toBe('https://relay.example.in');
    });

    it('offers nothing without an HTTPS address', () => {
        expect(getCloudServiceUrl('backup', { relayUrl: 'https://relay.example.in' }, {})).toBeNull();
        expect(getCloudServiceUrl('backup', { backupApiUrl: 'http://backup.example.in' }, {})).toBeNull();
    });
});
