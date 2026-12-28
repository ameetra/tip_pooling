#!/bin/bash
set -e

cd "$(dirname "$0")/.."

source ../deploy.local.env  # AWS names live in a gitignored file; copy deploy.env.example to deploy.local.env
FUNCTION_NAME="${LAMBDA_FUNCTION:?}"
PROFILE="${AWS_PROFILE_NAME:?}"
BUCKET="${DEPLOY_BUCKET:?}"
S3_KEY="lambda-deploys/lambda-package.zip"
HANDLER="${1:-lambda-entry.handler}"

# Build
bash scripts/build-lambda.sh

# Update Lambda handler
echo "Setting Lambda handler to: $HANDLER"
aws lambda update-function-configuration \
  --function-name "$FUNCTION_NAME" \
  --handler "$HANDLER" \
  --profile "$PROFILE" \
  --output text --query "FunctionName" 2>&1

aws lambda wait function-updated \
  --function-name "$FUNCTION_NAME" \
  --profile "$PROFILE" 2>&1

# Deploy code via S3: a direct --zip-file upload of a package this size stalls or drops the connection
echo "Uploading package to S3..."
aws s3 cp lambda-package.zip "s3://$BUCKET/$S3_KEY" --no-progress --profile "$PROFILE"

echo "Deploying to Lambda: $FUNCTION_NAME..."
LIVE_SHA=$(aws lambda update-function-code \
  --function-name "$FUNCTION_NAME" \
  --s3-bucket "$BUCKET" --s3-key "$S3_KEY" \
  --profile "$PROFILE" \
  --output text --query "CodeSha256")
BUILT_SHA=$(openssl dgst -sha256 -binary lambda-package.zip | base64)
[ "$LIVE_SHA" = "$BUILT_SHA" ] || { echo "Deployed code does not match the build"; exit 1; }

echo "Waiting for deployment..."
aws lambda wait function-updated \
  --function-name "$FUNCTION_NAME" \
  --profile "$PROFILE" 2>&1

echo "=== Lambda deployed with handler: $HANDLER ==="
