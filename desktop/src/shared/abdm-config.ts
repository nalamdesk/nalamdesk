/**
 * A facility's ABDM settings, as the screens read and write them. Used by the
 * server and by a sealed clinic's own devices, so it needs nothing of Node.
 */
export function abdmSettingsView(settings: any): Record<string, unknown> {
    const s = settings || {};
    return {
        hip_id: s.abdm_hip_id || '',
        counter_id: s.abdm_counter_id || '',
        hfr_id: s.abdm_hfr_id || '',
        hpr_id: s.abdm_hpr_id || '',
        hip_endpoint: s.abdm_hip_endpoint || '',
        has_recipient_key: !!s.abdm_recipient_key
    };
}

/** The settings a save changes. `parseKey` reads a pasted recipient key, where this machine can. */
export function abdmSettingsPatch(payload: Record<string, unknown>, parseKey?: (input: string) => unknown): Record<string, unknown> {
    const patch: Record<string, unknown> = {};
    if (typeof payload['hip_id'] === 'string') patch['abdm_hip_id'] = payload['hip_id'].trim();
    if (typeof payload['counter_id'] === 'string') patch['abdm_counter_id'] = payload['counter_id'].trim();
    for (const key of ['hfr_id', 'hpr_id']) {
        const value = payload[key];
        if (typeof value === 'string') {
            if (value.trim().length > 100) throw new Error('Registry IDs must be under 100 characters.');
            patch[`abdm_${key}`] = value.trim();
        }
    }
    if (typeof payload['hip_endpoint'] === 'string') {
        const endpoint = payload['hip_endpoint'].trim();
        if (endpoint && !/^https:\/\//.test(endpoint)) throw new Error('Transfer endpoint must be an https URL.');
        patch['abdm_hip_endpoint'] = endpoint;
    }
    if (typeof payload['recipient_key'] === 'string') {
        const key = payload['recipient_key'].trim();
        if (key) {
            if (!parseKey) throw new Error('A recipient key cannot be saved for hosted organisations yet.');
            patch['abdm_recipient_key'] = JSON.stringify(parseKey(key));
        }
    }
    if (payload['mock'] !== undefined) patch['abdm_mock'] = payload['mock'] ? 1 : 0;
    return patch;
}
