#!/usr/bin/env bash
# Runs a command as the CDK lookup role (read only), which the deploy role may
# assume: the deploy role itself can read nothing.
#   as-lookup-role.sh aws cloudformation describe-stacks ...
set -euo pipefail
account=$(aws sts get-caller-identity --query Account --output text)
region=${AWS_REGION:-ap-south-1}
read -r key secret token < <(aws sts assume-role \
    --role-arn "arn:aws:iam::$account:role/cdk-hnb659fds-lookup-role-$account-$region" \
    --role-session-name clinics-read --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text)
echo "::add-mask::$account" >&2
echo "::add-mask::$secret" >&2
echo "::add-mask::$token" >&2
AWS_ACCESS_KEY_ID=$key AWS_SECRET_ACCESS_KEY=$secret AWS_SESSION_TOKEN=$token exec "$@"
