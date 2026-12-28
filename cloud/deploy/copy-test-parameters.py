#!/usr/bin/env python3
"""Copy the test stage's hand-made parameters from the old AWS account to the new one.

One-off, for the move of test to its own account. Run it yourself, with admin
profiles for both accounts:

    python3 cloud/deploy/copy-test-parameters.py <old-profile> <new-profile>

Values are never printed. Each one passes through a private temporary file that
is removed straight away. A parameter that already exists in the new account is
left as it is. Web ACL ARNs belong to one account, so they are not copied.
"""
import json
import subprocess
import sys
import tempfile

OLD_ACCOUNT = '612850243659'
NEW_ACCOUNT = '474012083608'
REGION = 'ap-south-1'
ROOT = '/nalamdesk/sandbox'
NAMES = [f'{ROOT}/relay/{n}' for n in ('abdm-client-id', 'abdm-client-secret', 'pairing-pepper')]
NAMES.append(f'{ROOT}/booking/phone-pepper')
# By name: the billing stack makes billing/url itself and would fail if it existed.
NAMES += [f'{ROOT}/billing/razorpay-{n}' for n in ('key-id', 'key-secret', 'webhook-secret')]
# Everything here is made by the host, none of it by a stack.
PATHS = [f'{ROOT}/clinics']


def aws(profile, *args):
    done = subprocess.run(['aws', '--profile', profile, '--region', REGION, '--output', 'json', *args],
                          capture_output=True, text=True)
    if done.returncode:
        # The CLI's error names the parameter and the reason, never the value.
        raise RuntimeError(done.stderr.strip())
    return json.loads(done.stdout) if done.stdout.strip() else {}


def read(profile):
    found = {}
    for start in range(0, len(NAMES), 10):
        for p in aws(profile, 'ssm', 'get-parameters', '--names', *NAMES[start:start + 10],
                     '--with-decryption')['Parameters']:
            found[p['Name']] = p
    for path in PATHS:
        for p in aws(profile, 'ssm', 'get-parameters-by-path', '--path', path, '--recursive',
                     '--with-decryption')['Parameters']:
            found[p['Name']] = p
    return found


def write(profile, p):
    # A file only this user can read, so the value is never on a command line.
    with tempfile.NamedTemporaryFile('w', suffix='.json') as f:
        json.dump({'Name': p['Name'], 'Type': p['Type'], 'Value': p['Value'],
                   'Tier': 'Intelligent-Tiering'}, f)
        f.flush()
        aws(profile, 'ssm', 'put-parameter', '--cli-input-json', f'file://{f.name}')


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    old, new = sys.argv[1], sys.argv[2]
    for profile, account in ((old, OLD_ACCOUNT), (new, NEW_ACCOUNT)):
        actual = aws(profile, 'sts', 'get-caller-identity')['Account']
        if actual != account:
            sys.exit(f'Profile {profile} is account {actual}, not {account}. Nothing was copied.')

    source, target = read(old), read(new)
    for name in NAMES:
        if name not in source:
            print(f'not in the old account: {name}')
    for name, p in sorted(source.items()):
        if name not in target:
            write(new, p)
            print(f'copied: {name}')

    target = read(new)
    different = [n for n, p in source.items() if target.get(n, {}).get('Value') != p['Value']]
    for name in sorted(different):
        print(f'DIFFERS in the new account: {name}')
    print(f'{len(source) - len(different)} of {len(source)} match.')
    sys.exit(1 if different else 0)


if __name__ == '__main__':
    main()
