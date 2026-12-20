# IAM Module - Lambda Execution Role and Policies

# Lambda Execution Role
resource "aws_iam_role" "lambda_execution" {
  name = "${var.name_prefix}-lambda-execution-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "lambda.amazonaws.com"
        }
      }
    ]
  })

  tags = var.tags
}

# CloudWatch Logs Policy
resource "aws_iam_role_policy" "lambda_cloudwatch" {
  name = "${var.name_prefix}-lambda-cloudwatch-policy"
  role = aws_iam_role.lambda_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "logs:CreateLogGroup",
          "logs:CreateLogStream",
          "logs:PutLogEvents"
        ]
        Resource = "arn:aws:logs:*:*:log-group:/aws/lambda/${var.name_prefix}-*"
      }
    ]
  })
}

# VPC Access Policy (for Lambda to access RDS in VPC)
resource "aws_iam_role_policy" "lambda_vpc_access" {
  name = "${var.name_prefix}-lambda-vpc-policy"
  role = aws_iam_role.lambda_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "ec2:CreateNetworkInterface",
          "ec2:DescribeNetworkInterfaces",
          "ec2:DeleteNetworkInterface",
          "ec2:AssignPrivateIpAddresses",
          "ec2:UnassignPrivateIpAddresses"
        ]
        Resource = "*"
      }
    ]
  })
}

# Secrets Manager Access (for database credentials)
resource "aws_iam_role_policy" "lambda_secrets_manager" {
  name = "${var.name_prefix}-lambda-secrets-policy"
  role = aws_iam_role.lambda_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "secretsmanager:GetSecretValue",
          "secretsmanager:DescribeSecret"
        ]
        Resource = "arn:aws:secretsmanager:*:*:secret:${var.name_prefix}/*"
      }
    ]
  })
}

# S3 Access (for CSV exports)
resource "aws_iam_role_policy" "lambda_s3_access" {
  name = "${var.name_prefix}-lambda-s3-policy"
  role = aws_iam_role.lambda_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "s3:PutObject",
          "s3:GetObject",
          "s3:DeleteObject",
          "s3:ListBucket"
        ]
        Resource = [
          "arn:aws:s3:::${var.name_prefix}-exports/*",
          "arn:aws:s3:::${var.name_prefix}-exports"
        ]
      }
    ]
  })
}

# SES Access (for sending magic link emails)
resource "aws_iam_role_policy" "lambda_ses_access" {
  name = "${var.name_prefix}-lambda-ses-policy"
  role = aws_iam_role.lambda_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "ses:SendEmail",
          "ses:SendRawEmail"
        ]
        Resource = "*"
      }
    ]
  })
}

# X-Ray Tracing (optional but recommended)
resource "aws_iam_role_policy" "lambda_xray" {
  name = "${var.name_prefix}-lambda-xray-policy"
  role = aws_iam_role.lambda_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "xray:PutTraceSegments",
          "xray:PutTelemetryRecords"
        ]
        Resource = "*"
      }
    ]
  })
}

# Daily health report reads its own API access log and Lambda log with Logs Insights.
resource "aws_iam_role_policy" "lambda_report_logs" {
  name = "${var.name_prefix}-lambda-report-logs-policy"
  role = aws_iam_role.lambda_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = ["logs:StartQuery", "logs:StopQuery"]
        Resource = [
          "arn:aws:logs:*:*:log-group:/aws/apigateway/${var.name_prefix}-api-access:*",
          "arn:aws:logs:*:*:log-group:/aws/lambda/${var.name_prefix}-api:*"
        ]
      },
      {
        # GetQueryResults has no resource-level permissions.
        Effect   = "Allow"
        Action   = ["logs:GetQueryResults"]
        Resource = "*"
      }
    ]
  })
}
