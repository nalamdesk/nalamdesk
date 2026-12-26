// Turns operator CLI arguments into the shell command run on a clinic host.
// Pure, so tests can check the quoting.

export type CliRequest =
    | { command: 'add'; stage?: string; host: string; clinic: string; name: string }
    | { command: 'handoff'; stage?: string; host: string; clinic: string; delete: boolean }
    | { command: 'join-code'; stage?: string; host: string; clinic: string; reason: string; computer?: string; minutes?: string }
    | { command: 'devices'; stage?: string; host: string; clinic: string; reason: string; action: 'list' }
    | { command: 'devices'; stage?: string; host: string; clinic: string; reason: string; action: 'revoke'; device: string }
    | { command: 'list'; stage?: string; host: string }
    | { command: 'signups'; stage?: string; host: string; action: 'list' }
    | { command: 'signups'; stage?: string; host: string; action: 'approve' | 'reject'; request: string }
    | { command: 'upgrade'; stage?: string; host: string; clinic: string; reason: string; version: string }
    | { command: 'go-back'; stage?: string; host: string; clinic: string; reason: string; loseChanges: boolean }
    | { command: 'sealed-invite'; stage?: string; host: string; reason: string; cancel?: string }
    | { command: 'sealed-delete'; stage?: string; host: string; reason: string; clinic: string }
    | { command: 'update-host'; stage?: string; host: string };

const CLINIC_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
// A release, or the commit image of a test host.
const VERSION = /^(v\d+\.\d+\.\d+|commit-[0-9a-f]{40})$/;
const HOST = '/opt/nalamdesk-host/nalamdesk-host';

/** Single-quotes a value for bash. */
export function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function parseCli(argv: string[]): CliRequest {
    const [command, ...rest] = argv;
    const flags: Record<string, string | true> = {};
    const positional: string[] = [];
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]!;
        if (arg.startsWith('--')) {
            const next = rest[i + 1];
            if (next === undefined || next.startsWith('--')) flags[arg.slice(2)] = true;
            else { flags[arg.slice(2)] = next; i++; }
        } else {
            positional.push(arg);
        }
    }
    const text = (name: string): string | undefined => (typeof flags[name] === 'string' ? flags[name] as string : undefined);
    const required = (name: string): string => {
        const value = text(name)?.trim();
        if (!value) throw new Error(`--${name} is required.`);
        return value;
    };
    const clinic = (): string => {
        const value = required('clinic');
        if (!CLINIC_ID.test(value)) throw new Error('--clinic is 2 to 41 lowercase letters, digits and hyphens.');
        return value;
    };
    const base = { stage: text('stage'), host: text('host') ?? 'a' };
    switch (command) {
        case 'add': return { command, ...base, clinic: clinic(), name: required('name') };
        case 'handoff': return { command, ...base, clinic: clinic(), delete: flags['delete'] === true };
        case 'join-code': {
            const minutes = text('minutes');
            if (minutes !== undefined && !/^\d{1,4}$/.test(minutes)) throw new Error('--minutes is a whole number.');
            return { command, ...base, clinic: clinic(), reason: required('reason'), computer: text('computer'), minutes };
        }
        case 'devices': {
            const id = clinic();
            const reason = required('reason');
            if (positional[0] === 'list') return { command, ...base, clinic: id, reason, action: 'list' };
            if (positional[0] === 'revoke' && positional[1]) return { command, ...base, clinic: id, reason, action: 'revoke', device: positional[1] };
            throw new Error('devices takes list, or revoke <id>.');
        }
        case 'upgrade': {
            const id = clinic();
            const version = required('version');
            if (!VERSION.test(version)) throw new Error('--version is a release such as v0.0.16.');
            return { command, ...base, clinic: id, reason: required('reason'), version };
        }
        case 'go-back':
            return { command, ...base, clinic: clinic(), reason: required('reason'), loseChanges: flags['lose-changes'] === true };
        case 'list': return { command, ...base };
        case 'signups': {
            const [action = 'list', request] = positional;
            if (action === 'list') return { command, ...base, action };
            if ((action === 'approve' || action === 'reject') && /^[a-f0-9]{12}$/.test(request ?? '')) return { command, ...base, action, request: request! };
            throw new Error('signups takes list, approve <request> or reject <request>.');
        }
        case 'sealed-invite': {
            const cancel = text('cancel');
            if (flags['cancel'] !== undefined && !/^[A-Za-z0-9_-]{22}$/.test(cancel ?? '')) throw new Error('--cancel takes an invitation.');
            return { command, ...base, reason: required('reason'), cancel };
        }
        case 'sealed-delete': {
            const clinic = required('clinic');
            if (!/^clinic-[0-9a-f]{16}$/.test(clinic)) throw new Error('--clinic takes the number its devices show.');
            return { command, ...base, reason: required('reason'), clinic };
        }
        case 'update-host': return { command, ...base };
        default: throw new Error('Commands: add, handoff, join-code, devices, list, signups, sealed-invite, sealed-delete, upgrade, go-back, update-host.');
    }
}

/** The script for AWS-RunShellScript, and the comment CloudTrail records with it. */
export function buildHostCommand(request: Exclude<CliRequest, { command: 'handoff' }>, bucket: string): { script: string; comment: string } {
    const q = shellQuote;
    switch (request.command) {
        case 'add':
            return { script: `${HOST} add ${q(request.clinic)} ${q(request.name)}`, comment: `add ${request.clinic}` };
        case 'join-code': {
            const args = [HOST, 'join-code', q(request.clinic)];
            if (request.computer) args.push('--name', q(request.computer));
            if (request.minutes) args.push('--minutes', request.minutes);
            return { script: args.join(' '), comment: `join-code ${request.clinic}: ${request.reason}` };
        }
        case 'devices':
            return request.action === 'list'
                ? { script: `${HOST} devices ${q(request.clinic)} list`, comment: `devices list ${request.clinic}: ${request.reason}` }
                : { script: `${HOST} devices ${q(request.clinic)} revoke ${q(request.device)}`, comment: `devices revoke ${request.clinic}: ${request.reason}` };
        case 'upgrade':
            return { script: `${HOST} upgrade ${q(request.clinic)} ${q(request.version)}`, comment: `upgrade ${request.clinic} ${request.version}: ${request.reason}` };
        case 'go-back':
            return {
                script: `${HOST} go-back ${q(request.clinic)}${request.loseChanges ? ' --lose-changes' : ''}`,
                comment: `go-back ${request.clinic}${request.loseChanges ? ' losing changes' : ''}: ${request.reason}`
            };
        case 'list':
            return { script: `${HOST} list`, comment: 'list' };
        case 'signups':
            return request.action === 'list'
                ? { script: `${HOST} signups list`, comment: 'signups list' }
                : { script: `${HOST} signups ${request.action} ${q(request.request)}`, comment: `signups ${request.action} ${request.request}` };
        case 'sealed-invite':
            // The invitation is left out of the comment, which CloudTrail keeps.
            return {
                script: request.cancel ? `${HOST} sealed-invite --cancel ${q(request.cancel)}` : `${HOST} sealed-invite`,
                comment: `sealed-invite${request.cancel ? ' cancel' : ''}: ${request.reason}`
            };
        case 'sealed-delete':
            return { script: `${HOST} sealed-delete ${q(request.clinic)}`, comment: `sealed-delete ${request.clinic}: ${request.reason}` };
        case 'update-host':
            return {
                script: [
                    'set -euo pipefail',
                    'rm -rf /tmp/nalamdesk-host && mkdir -p /tmp/nalamdesk-host',
                    `aws s3 cp --recursive --only-show-errors s3://${bucket}/host/ /tmp/nalamdesk-host/`,
                    'bash /tmp/nalamdesk-host/install.sh'
                ].join('\n'),
                comment: 'update-host'
            };
    }
}
