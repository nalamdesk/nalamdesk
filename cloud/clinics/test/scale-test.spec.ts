import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ScaleTestStack } from '../infra/scale-test-stack.js';

const props = {
    env: { account: '111111111111', region: 'ap-south-1' },
    instanceId: 'i-0123456789abcdef0',
    bucketName: 'backups',
    phases: '10:120 15:30',
    restoreClinic: 'demo-clinic'
};
const synth = (extra: Partial<typeof props> = {}) => Template.fromStack(new ScaleTestStack(new App(), 'Scale', { ...props, ...extra }));

describe('ScaleTestStack', () => {
    it('only runs a command on the existing host: no server, address or volume', () => {
        const template = synth();
        for (const type of ['AWS::EC2::Instance', 'AWS::EC2::EIP', 'AWS::EC2::Volume', 'AWS::S3::Bucket', 'AWS::Route53::RecordSet']) {
            template.resourceCountIs(type, 0);
        }
        template.resourceCountIs('AWS::SSM::Association', 1);
        const association = Object.values(template.findResources('AWS::SSM::Association'))[0] as any;
        const commands = JSON.stringify(association.Properties.Parameters.commands);
        expect(commands).toContain('PHASES=\\"10:120 15:30\\" RESTORE_CLINIC=\\"demo-clinic\\"');
        expect(commands).toContain('s3://backups/host/scale-test/');
    });

    it('refuses anything that would be read as shell', () => {
        expect(() => synth({ phases: '10:120"; reboot #' })).toThrow(/phases/);
        expect(() => synth({ restoreClinic: '$(reboot)' })).toThrow(/clinic id/);
        expect(() => synth({ instanceId: 'i-1;reboot' })).toThrow(/instance id/);
    });
});
