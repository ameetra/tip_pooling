# --- Daily health report ---
# 7 AM US Central every day; EventBridge Scheduler (not an event rule) because rules can't follow a time zone.
resource "aws_iam_role" "report_scheduler" {
  name = "${var.name_prefix}-report-scheduler"
  tags = var.tags
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "scheduler.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "report_scheduler_invoke" {
  name = "${var.name_prefix}-report-scheduler-invoke"
  role = aws_iam_role.report_scheduler.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.api.arn }]
  })
}

resource "aws_scheduler_schedule" "daily_report" {
  name                         = "${var.name_prefix}-daily-report"
  schedule_expression          = "cron(0 7 * * ? *)"
  schedule_expression_timezone = "America/Chicago"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.api.arn
    role_arn = aws_iam_role.report_scheduler.arn
    input    = jsonencode({ dailyReport = true })
  }
}
