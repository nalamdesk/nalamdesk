import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { describe, expect, it } from 'vitest';
import { ClinicBackupsStack } from '../infra/backups-stack.js';
import { ClinicsStack } from '../infra/clinics-stack.js';
import { DemoEdgeStack, siteFunctionCode } from '../infra/demo-edge-stack.js';

function synth(host = 'a', extra: Partial<ConstructorParameters<typeof ClinicsStack>[2]> = {}, app = new App()) {
    const env = { account: '111111111111', region: 'ap-south-1' };
    const backups: s3.IBucket = new ClinicBackupsStack(app, `Backups-${host}`, { env }).bucket;
    const stack = new ClinicsStack(app, `Test-${host}`, {
        env,
        backups,
        stage: 'sandbox',
        zoneName: 'example.in',
        host,
        machineImage: ec2.MachineImage.genericLinux({ 'ap-south-1': 'ami-12345678' }),
        ...extra
    });
    return Template.fromStack(stack);
}

describe('ClinicsStack', () => {
    const template = synth();

    it('runs one small arm64 server with no NAT gateway or load balancer', () => {
        template.resourceCountIs('AWS::EC2::Instance', 1);
        template.hasResourceProperties('AWS::EC2::Instance', { InstanceType: 't4g.micro' });
        template.resourceCountIs('AWS::EC2::NatGateway', 0);
        template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 0);
        template.resourceCountIs('AWS::EC2::EIP', 1);
    });

    it('opens only HTTPS and HTTP, never SSH', () => {
        const groups = template.findResources('AWS::EC2::SecurityGroup');
        const ingress = Object.values(groups).flatMap((g: any) => g.Properties.SecurityGroupIngress ?? []);
        expect(ingress.map((rule: any) => rule.FromPort).sort()).toEqual([443, 80]);
    });

    it('keeps clinic data on its own encrypted volume with daily snapshots', () => {
        template.hasResourceProperties('AWS::EC2::Volume', {
            Encrypted: true,
            VolumeType: 'gp3',
            Size: 20,
            Tags: Match.arrayWith([{ Key: 'nalamdesk:snapshot', Value: 'nalamdesk-clinics-sandbox-a' }])
        });
        template.hasResource('AWS::EC2::Volume', { DeletionPolicy: 'Snapshot' });
        template.hasResourceProperties('AWS::DLM::LifecyclePolicy', {
            PolicyDetails: Match.objectLike({
                TargetTags: [{ Key: 'nalamdesk:snapshot', Value: 'nalamdesk-clinics-sandbox-a' }],
                Schedules: [Match.objectLike({ RetainRule: { Count: 7 } })]
            })
        });
        template.resourceCountIs('AWS::EC2::VolumeAttachment', 1);
    });

    it('lets the host read and add clinic keys only under its stage, and never delete them', () => {
        const policies = Object.values(template.findResources('AWS::IAM::Policy'));
        const statements = policies.flatMap((p: any) => p.Properties.PolicyDocument.Statement);
        const ssm = statements.filter((s: any) => [s.Action].flat().some((a: string) => a.startsWith('ssm:')));
        expect(ssm).toHaveLength(1);
        expect([ssm[0].Action].flat().sort()).toEqual(['ssm:GetParameter', 'ssm:PutParameter']);
        expect(JSON.stringify(ssm[0].Resource)).toContain('parameter/nalamdesk/sandbox/clinics/*');
        expect(JSON.stringify(statements)).not.toContain('ssm:DeleteParameter');
        template.hasResourceProperties('AWS::IAM::Role', {
            ManagedPolicyArns: Match.arrayWith([Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith([':iam::aws:policy/AmazonSSMManagedInstanceCore'])]) })])
        });
    });

    it('can tell us when an upgrade is undone, by email when an address is given', () => {
        template.resourceCountIs('AWS::SNS::Topic', 1);
        template.resourceCountIs('AWS::SNS::Subscription', 0);
        const statements = Object.values(template.findResources('AWS::IAM::Policy')).flatMap((p: any) => p.Properties.PolicyDocument.Statement);
        expect(statements.filter((s: any) => [s.Action].flat().includes('sns:Publish'))).toHaveLength(1);
        synth('a', { alertEmail: 'ops@example.in' }).hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.in' });
    });

    it('requires IMDSv2', () => {
        template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
            LaunchTemplateData: { MetadataOptions: { HttpTokens: 'required' } }
        });
    });

    it('keeps settings out of the user data, so a script or version change never restarts the server', () => {
        const instance = Object.values(template.findResources('AWS::EC2::Instance'))[0] as any;
        const userData = JSON.stringify(instance.Properties.UserData);
        expect(userData).toContain('install.sh');
        expect(userData).not.toContain('SERVER_IMAGE');
        expect(JSON.stringify(synth('a', { serverVersion: 'v9.9.9' }).findResources('AWS::EC2::Instance'))).toContain(userData.slice(1, -1).slice(0, 40));
    });

    it('points *.clinics-sandbox.<zone> at the first host', () => {
        template.hasResourceProperties('AWS::Route53::RecordSet', { Name: '*.clinics-sandbox.example.in.', Type: 'A' });
        synth('b').resourceCountIs('AWS::Route53::RecordSet', 0);
    });

    it('takes a bigger instance when asked', () => {
        synth('a', { instanceType: 't4g.small' }).hasResourceProperties('AWS::EC2::Instance', { InstanceType: 't4g.small' });
    });

    it('turns the sign-up page on only when asked, on the first host', () => {
        expect(template.findOutputs('SignupUrl')).toEqual({});
        expect(synth('a', { signup: { approval: 'manual' } }).findOutputs('SignupUrl').SignupUrl!.Value).toBe('https://signup.clinics-sandbox.example.in');
        expect(() => synth('b', { signup: { approval: 'manual' } })).toThrow(/first host/);
        expect(() => synth('a', { signup: { approval: 'auto', maxClinics: 0 } })).toThrow(/maxClinics/);
    });

    it('runs the sealed records trial only on a sandbox test host', () => {
        const image = path.join(os.tmpdir(), 'nd-sealed-image.tar.gz');
        fs.writeFileSync(image, 'image');
        const trial = { sealedImageArchive: image, sourceRef: 'a'.repeat(40), test: { stopAt: '2027-01-31T18:00:00Z' } };
        const stack = synth('a', trial);
        expect(stack.findOutputs('SealedUrl').SealedUrl!.Value).toBe('https://sealed.clinics-sandbox.example.in/app.html');
        const statements = Object.values(stack.findResources('AWS::IAM::Policy')).flatMap((p: any) => p.Properties.PolicyDocument.Statement);
        expect(JSON.stringify(statements)).toContain('/sealed/*');
        // Where the pages fetch large mail from.
        expect(JSON.stringify(stack.findParameters('*'))).toContain('/nalamdesk/sandbox/core/mailbox-bucket-name');
        expect(JSON.stringify(template.findParameters('*'))).not.toContain('mailbox-bucket-name');
        // The server can remove what is there, and not the versions kept of it.
        const hostStatements = Object.entries(stack.findResources('AWS::IAM::Policy')).filter(([name]) => name.startsWith('HostRole'))
            .flatMap(([, p]: [string, any]) => p.Properties.PolicyDocument.Statement) as Array<{ Action: string | string[] }>;
        const deletes = hostStatements.flatMap((statement) => [statement.Action].flat()).filter((action) => action.startsWith('s3:Delete'));
        expect(deletes).toEqual(['s3:DeleteObject']);
        // The service's own role reaches its copy and nothing else.
        const storeStatements = Object.entries(stack.findResources('AWS::IAM::Policy')).filter(([name]) => name.startsWith('SealedStoreRole'))
            .flatMap(([, p]: [string, any]) => p.Properties.PolicyDocument.Statement);
        expect(storeStatements).toHaveLength(1);
        expect(storeStatements[0].Action).toEqual(['s3:PutObject', 's3:GetObject', 's3:DeleteObject']);
        expect(JSON.stringify(storeStatements[0].Resource)).toContain('/sealed/*');
        expect(synth('a', { test: trial.test }).findOutputs('SealedUrl')).toEqual({});
        expect(() => synth('a', { ...trial, test: undefined })).toThrow(/trial/);
        expect(() => synth('a', { ...trial, stage: 'production' })).toThrow(/trial/);
    });

    it('rejects a host name that would not make a safe tag or stack name', () => {
        expect(() => synth('B-1')).toThrow(/host must be/);
    });
});

describe('ClinicsStack test host', () => {
    const template = synth('a', {
        instanceType: 't4g.medium',
        sourceRef: 'a'.repeat(40),
        test: { stopAt: '2026-12-30T18:00:00Z', demoClinics: ['demo-clinic', 'demo-two'] }
    });

    it('creates one server and nothing that would keep billing without it', () => {
        template.resourceCountIs('AWS::EC2::Instance', 1);
        for (const type of ['AWS::EC2::EIP', 'AWS::EC2::Volume', 'AWS::DLM::LifecyclePolicy', 'AWS::EC2::NatGateway',
            'AWS::ElasticLoadBalancingV2::LoadBalancer', 'AWS::S3::Bucket']) {
            template.resourceCountIs(type, 0);
        }
    });

    it('terminates on shutdown, takes its disk with it and never buys CPU credits', () => {
        template.hasResourceProperties('AWS::EC2::Instance', {
            InstanceType: 't4g.medium',
            InstanceInitiatedShutdownBehavior: 'terminate',
            CreditSpecification: { CPUCredits: 'standard' },
            BlockDeviceMappings: [Match.objectLike({ Ebs: Match.objectLike({ VolumeSize: 30, Encrypted: true }) })]
        });
        const [instance] = Object.values(template.findResources('AWS::EC2::Instance')) as any[];
        expect(instance.Properties.BlockDeviceMappings[0].Ebs.DeleteOnTermination).not.toBe(false);
    });

    it('applies each deploy\'s host files to the running server, in place', () => {
        template.hasResourceProperties('AWS::SSM::Association', { Name: 'AWS-RunShellScript' });
        const [association] = Object.values(template.findResources('AWS::SSM::Association')) as any[];
        const commands = JSON.stringify(association.Properties.Parameters.commands);
        expect(commands).toContain(`# deploy ${'a'.repeat(40)}`);
        expect(commands).toContain('cloud-init status --wait');
        expect(commands).toContain('apply.sh');
        expect(commands).not.toContain('--prove');
    });

    it('leaves its server image in the private asset bucket, for the host alone', () => {
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nd-image-')), 'server-image.tar.gz');
        fs.writeFileSync(file, 'image');
        const app = new App();
        const built = synth('a', { sourceRef: 'a'.repeat(40), serverImageArchive: file, test: { stopAt: '2026-12-30T18:00:00Z' } }, app);
        const out = app.synth().directory;
        const [hostEnv] = fs.readdirSync(out).map((entry) => path.join(out, entry, 'host.env')).filter((name) => fs.existsSync(name));
        expect(fs.readFileSync(hostEnv!, 'utf8')).toMatch(/^SERVER_IMAGE_ARCHIVE=s3:\/\/cdk-hnb659fds-assets-111111111111-ap-south-1\/[0-9a-f]{64}\.gz$/m);
        const policies = JSON.stringify(built.findResources('AWS::IAM::Policy'));
        expect(policies).toContain('cdk-hnb659fds-assets-');
        expect(() => synth('a', { serverImageArchive: file })).toThrow(/sourceRef/);
    });

    it('tries the upgrade cases only when asked to', () => {
        const proving = synth('a', { sourceRef: 'a'.repeat(40), test: { stopAt: '2026-12-30T18:00:00Z', proveUpgrades: true } });
        expect(JSON.stringify(proving.findResources('AWS::SSM::Association'))).toContain('apply.sh\\\" --prove');
    });

    it('leaves a host that stays to its operator', () => {
        synth('a').resourceCountIs('AWS::SSM::Association', 0);
    });

    it('rejects a stop time it cannot read', () => {
        expect(() => synth('a', { test: { stopAt: 'soon' } })).toThrow('stopAt');
    });
});

describe('ClinicBackupsStack', () => {
    it('keeps backups when anything is deleted, and does not expire them', () => {
        const app = new App();
        const stack = new ClinicBackupsStack(app, 'B', { env: { account: '111111111111', region: 'ap-south-1' } });
        const template = Template.fromStack(stack);
        template.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
        const [bucket] = Object.values(template.findResources('AWS::S3::Bucket')) as any[];
        expect(bucket.Properties.LifecycleConfiguration.Rules.some((r: any) => r.ExpirationInDays)).toBe(false);
    });
});

describe('DemoEdgeStack', () => {
    const stack = new DemoEdgeStack(new App(), 'Demo', {
        env: { account: '111111111111', region: 'us-east-1' },
        stage: 'sandbox',
        domainName: 'demo.example.in',
        zoneName: 'example.in',
        originDomain: 'demo.clinics-sandbox.example.in',
        originSecretParameter: '/nalamdesk/sandbox/clinics/demo/origin-secret',
        parameterRegion: 'ap-south-1'
    });
    const template = Template.fromStack(stack);

    it('puts the distribution and its web ACL on the Free flat-rate plan', () => {
        template.hasResourceProperties('AWS::PricingPlanManager::Subscription', { PlanFamily: 'CloudFront', PlanTier: 'FREE' });
        const plan = Object.values(template.findResources('AWS::PricingPlanManager::Subscription'))[0] as any;
        expect(plan.Properties.ResourceArns).toHaveLength(2);
        const rules = (Object.values(template.findResources('AWS::WAFv2::WebACL'))[0] as any).Properties.Rules;
        expect(rules.length).toBeLessThanOrEqual(5);
    });

    it('meets the plan: every edge, at most five behaviours, and a web ACL', () => {
        const config = (Object.values(template.findResources('AWS::CloudFront::Distribution'))[0] as any).Properties.DistributionConfig;
        expect(config.PriceClass).toBe('PriceClass_All');
        expect(config.CacheBehaviors.length + 1).toBeLessThanOrEqual(5);
        expect(config.WebACLId).toBeDefined();
        expect(config.Origins[0].DomainName).toBe('demo.clinics-sandbox.example.in');
        expect(config.Origins[0].OriginCustomHeaders[0].HeaderName).toBe('X-Origin-Verify');
        template.resourceCountIs('AWS::CloudFront::Function', 0);
    });
});

describe('DemoEdgeStack with sign-up', () => {
    const template = Template.fromStack(new DemoEdgeStack(new App(), 'Demo', {
        env: { account: '111111111111', region: 'us-east-1' },
        stage: 'sandbox',
        domainName: 'demo.example.in',
        zoneName: 'example.in',
        originDomain: 'demo.clinics-sandbox.example.in',
        originSecretParameter: '/nalamdesk/sandbox/clinics/demo/origin-secret',
        parameterRegion: 'ap-south-1',
        signupDomain: 'signup.clinics-sandbox.example.in'
    }));
    const config = (Object.values(template.findResources('AWS::CloudFront::Distribution'))[0] as any).Properties.DistributionConfig;

    it('adds the second name to the one distribution and its plan', () => {
        template.resourceCountIs('AWS::CloudFront::Distribution', 1);
        template.resourceCountIs('AWS::PricingPlanManager::Subscription', 1);
        expect(config.Aliases).toEqual(['demo.example.in', 'signup.clinics-sandbox.example.in']);
        template.hasResourceProperties('AWS::CertificateManager::Certificate', { SubjectAlternativeNames: ['signup.clinics-sandbox.example.in'] });
        for (const Type of ['A', 'AAAA']) {
            template.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'signup.clinics-sandbox.example.in.', Type });
        }
    });

    it('keeps the web ACL to the rules the Free plan took for the demo', () => {
        const rules = (Object.values(template.findResources('AWS::WAFv2::WebACL'))[0] as any).Properties.Rules;
        expect(rules.map((r: any) => r.Name)).toEqual(['rate-per-address', 'known-bad-addresses']);
        expect(JSON.stringify(rules)).not.toContain('ScopeDownStatement');
    });

    it('runs the function on every behaviour', () => {
        for (const behaviour of [config.DefaultCacheBehavior, ...config.CacheBehaviors]) {
            expect(behaviour.FunctionAssociations).toMatchObject([{ EventType: 'viewer-request' }]);
        }
    });

    it('says which name was asked for and who asked, whatever the visitor sent', () => {
        const handler = new Function(`${siteFunctionCode('signup.clinics-sandbox.example.in')}; return handler;`)();
        const event = (host: string, uri = '/') => ({
            viewer: { ip: '203.0.113.9' },
            request: { uri, headers: { host: { value: host }, 'x-nalamdesk-site': { value: 'signup' }, 'x-nalamdesk-viewer': { value: '10.0.0.1' } } }
        });
        const demo = handler(event('demo.example.in'));
        expect(demo.headers['x-nalamdesk-site'].value).toBe('demo');
        expect(demo.headers['x-nalamdesk-viewer'].value).toBe('203.0.113.9');
        expect(handler(event('Signup.clinics-sandbox.example.in')).headers['x-nalamdesk-site'].value).toBe('signup');
        expect(handler(event('signup.clinics-sandbox.example.in', '/assets/index.js'))).toEqual({ statusCode: 404 });
        expect(handler(event('demo.example.in', '/assets/index.js')).uri).toBe('/assets/index.js');
    });
});
