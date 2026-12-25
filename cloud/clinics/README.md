# Hosted clinics

A small arm64 EC2 server in ap-south-1 that runs one `nalamdesk-server`
container per clinic behind Caddy, and the operator CLI that adds clinics and
issues join codes through Session Manager.

- `infra/`: the CDK stacks (`NalamdeskClinics-<stage>` and, for backups, `NalamdeskClinicBackups-<stage>`).
- `test-run.json`: the short-lived test host the `Deploy test clinic host` workflow creates.
- `host/`: what runs on the server: `install.sh`, `nalamdesk-host`, the sign-up page (`signup/`) and the systemd units.
- `scripts/`: `npm run clinic -- <command>`.
- `scale-test/`: many busy clinics at once on the test host, with made-up records, run by hand with the
  `Test host with many clinics` workflow.

Design, deploy and day-to-day commands:
[docs/architecture/clinic-hosting.md](../../docs/architecture/clinic-hosting.md).

```
npm ci
npm run typecheck && npm test
npx cdk deploy --all -c zoneName=<zone>
```
