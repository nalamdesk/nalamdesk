import { describe, expect, it } from 'vitest';
import { buildHostCommand, parseCli, shellQuote } from '../scripts/commands.js';

describe('operator CLI', () => {
    it('quotes names so they cannot run anything on the host', () => {
        expect(shellQuote(`O'Brien $(reboot)`)).toBe(`'O'\\''Brien $(reboot)'`);
        const request = parseCli(['add', '--stage', 'sandbox', '--clinic', 'sunrise', '--name', 'Sunrise; rm -rf /']);
        expect(buildHostCommand(request as never, 'bucket').script)
            .toBe(`/opt/nalamdesk-host/nalamdesk-host add 'sunrise' 'Sunrise; rm -rf /'`);
    });

    it('refuses a clinic id outside the allowed shape', () => {
        expect(() => parseCli(['add', '--clinic', 'Sun Rise', '--name', 'x'])).toThrow(/--clinic/);
        expect(() => parseCli(['add', '--clinic', "a'b", '--name', 'x'])).toThrow(/--clinic/);
    });

    it('needs a reason for anything that touches a clinic\'s computers, and records it', () => {
        expect(() => parseCli(['join-code', '--clinic', 'sunrise'])).toThrow(/--reason/);
        const request = parseCli(['join-code', '--clinic', 'sunrise', '--reason', 'Ticket 42', '--computer', 'Front desk', '--minutes', '60']);
        expect(buildHostCommand(request as never, 'b')).toEqual({
            script: `/opt/nalamdesk-host/nalamdesk-host join-code 'sunrise' --name 'Front desk' --minutes 60`,
            comment: 'join-code sunrise: Ticket 42'
        });
        expect(() => parseCli(['join-code', '--clinic', 'sunrise', '--reason', 'x', '--minutes', '60;reboot'])).toThrow(/--minutes/);
    });

    it('lists and revokes devices', () => {
        expect(buildHostCommand(parseCli(['devices', '--clinic', 'sunrise', '--reason', 'r', 'list']) as never, 'b').script)
            .toBe(`/opt/nalamdesk-host/nalamdesk-host devices 'sunrise' list`);
        expect(buildHostCommand(parseCli(['devices', '--clinic', 'sunrise', '--reason', 'r', 'revoke', 'd1']) as never, 'b').script)
            .toBe(`/opt/nalamdesk-host/nalamdesk-host devices 'sunrise' revoke 'd1'`);
        expect(() => parseCli(['devices', '--clinic', 'sunrise', '--reason', 'r'])).toThrow(/list, or revoke/);
    });

    it('lists and answers sign-up requests', () => {
        const run = (...argv: string[]) => buildHostCommand(parseCli(argv) as never, 'b').script;
        expect(run('signups', '--stage', 'sandbox', 'list')).toBe('/opt/nalamdesk-host/nalamdesk-host signups list');
        expect(run('signups', 'approve', '0123456789ab')).toBe(`/opt/nalamdesk-host/nalamdesk-host signups approve '0123456789ab'`);
        expect(() => parseCli(['signups', 'approve', 'x; reboot'])).toThrow(/approve <request>/);
    });

    it('updates the host from the scripts the last deploy put in S3', () => {
        const { script } = buildHostCommand(parseCli(['update-host', '--stage', 'sandbox']) as never, 'my-bucket');
        expect(script).toContain('s3://my-bucket/host/');
        expect(script).toContain('bash /tmp/nalamdesk-host/install.sh');
    });

    it('upgrades or returns one clinic, with a reason CloudTrail records', () => {
        const run = (...argv: string[]) => buildHostCommand(parseCli(argv) as never, 'b');
        expect(run('upgrade', '--clinic', 'sunrise', '--version', 'v0.0.16', '--reason', 'Ticket 42')).toEqual({
            script: `/opt/nalamdesk-host/nalamdesk-host upgrade 'sunrise' 'v0.0.16'`,
            comment: 'upgrade sunrise v0.0.16: Ticket 42'
        });
        expect(run('go-back', '--clinic', 'sunrise', '--reason', 'r').script).toBe(`/opt/nalamdesk-host/nalamdesk-host go-back 'sunrise'`);
        expect(run('go-back', '--clinic', 'sunrise', '--reason', 'r', '--lose-changes')).toEqual({
            script: `/opt/nalamdesk-host/nalamdesk-host go-back 'sunrise' --lose-changes`,
            comment: 'go-back sunrise losing changes: r'
        });
        expect(() => parseCli(['upgrade', '--clinic', 'sunrise', '--version', 'v0.0.16'])).toThrow(/--reason/);
        expect(() => parseCli(['upgrade', '--clinic', 'sunrise', '--reason', 'r', '--version', 'latest'])).toThrow(/--version/);
    });

    it('defaults to the first host', () => {
        expect(parseCli(['list'])).toEqual({ command: 'list', stage: undefined, host: 'a' });
        expect(parseCli(['list', '--host', 'b']).host).toBe('b');
    });
});
