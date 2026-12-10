# Email alerts for the music fetcher (mvd-6h4). Without them a failing fetcher shows
# only in its logs, and the Terminal sits on the last good files indefinitely.
# CloudWatch alarms notify on a change of state, so each problem mails once when it
# starts and, where there's an OK action, once when it clears: never once a minute.

# The address alerts go to. The repo is public, so it isn't written here: it's an
# SSM String parameter, made by hand once, and referenced by name like the Spotify
# parameters in fetcher.tf:
#
#   aws ssm put-parameter --name /matthewvandoff-com-v3/alerts/email --type String --value <address>
#
# It has to exist before any plan in infra/, not only the first apply: this data
# source reads it on every plan, and a plan fails while it's missing.
#
# Plan output hides it (the data source's value is sensitive), but it lands in
# Terraform state as the subscription's endpoint; the state bucket is private.
data "aws_ssm_parameter" "alerts_email" {
  name = "/matthewvandoff-com-v3/alerts/email"
}

# Not encrypted: CloudWatch can't publish to a topic under the AWS managed aws/sns
# key, and the topic's default policy already lets this account's alarms publish.
resource "aws_sns_topic" "fetcher_alerts" {
  name = "${local.fetcher_name}-alerts"
}

# AWS mails the address a confirmation link when this is created, and nothing is
# delivered until it's clicked. Terraform can't confirm it, and can't delete it while
# it's unconfirmed. A new address in the parameter replaces the subscription, and the
# new one needs confirming too.
resource "aws_sns_topic_subscription" "fetcher_alerts_email" {
  topic_arn = aws_sns_topic.fetcher_alerts.arn
  protocol  = "email"
  endpoint  = data.aws_ssm_parameter.alerts_email.value
}

# Sustained failure. The handler rethrows every failure (app/fetcher/handler.ts), so a
# failed run counts in the function's Errors metric. A recent run comes every minute,
# so errors in 10 of the last 15 minutes is a failure that has lasted, not a passing
# S3 error: it fires about 10 minutes into continuous failure. A 429 is one when its
# Retry-After is long: until that has passed every run fails, without asking Spotify,
# so that this fires.
# While nothing is playing two runs in three skip Spotify and succeed, but not after a
# failed run: then every run asks, so a lasting failure does fail every minute.
#
# Missing data is breaching: the recent run puts a data point (0 when it worked) in
# every minute, so no data at all means the function isn't running, whether the
# schedule stopped, its deliveries are dropped or Lambda drops the events, and that
# shouldn't read as healthy. An odd minute without a run doesn't count: CloudWatch
# looks back past the 15 minutes for real points and fills in missing ones only when
# there are too few, so a stopped fetcher takes a little longer to fire, about 15
# to 25 minutes.
# A failing top run alone, once every 6 hours, never reaches 10: the top-run alarm
# below watches those.
resource "aws_cloudwatch_metric_alarm" "fetcher_errors" {
  alarm_name        = "${local.fetcher_name}-errors"
  alarm_description = "The music fetcher has failed, or not run, in at least 10 of the last 15 minutes. Its logs say why: ${aws_cloudwatch_log_group.fetcher.name}."

  namespace   = "AWS/Lambda"
  metric_name = "Errors"
  dimensions = {
    FunctionName = aws_lambda_function.fetcher.function_name
  }
  statistic = "Sum"
  period    = 60

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 15
  datapoints_to_alarm = 10
  treat_missing_data  = "breaching"

  alarm_actions = [aws_sns_topic.fetcher_alerts.arn]
  ok_actions    = [aws_sns_topic.fetcher_alerts.arn]
}

# Scheduler delivery failures: invocations Scheduler gave up on. The schedules retry
# nothing, so every failed delivery is a drop (InvocationDroppedCount). TargetErrorCount
# isn't watched: AWS says only that it's emitted when the target returns an exception
# after Scheduler calls it, not how it relates to drops. Scheduler's metrics come per
# schedule group, not per schedule, so this watches the whole default group the fetcher's schedules are
# in. They're emitted only when something is dropped, so missing data is healthy.
# The same 10 of 15 minutes as the errors alarm, which fires too when every
# delivery fails; this one says why.
# https://docs.aws.amazon.com/scheduler/latest/UserGuide/monitoring-cloudwatch.html
resource "aws_cloudwatch_metric_alarm" "fetcher_schedules_dropped" {
  alarm_name        = "${local.fetcher_name}-schedules-dropped"
  alarm_description = "EventBridge Scheduler failed to invoke the music fetcher in at least 10 of the last 15 minutes (schedule group ${aws_scheduler_schedule.fetcher["recent"].group_name})."

  namespace   = "AWS/Scheduler"
  metric_name = "InvocationDroppedCount"
  dimensions = {
    ScheduleGroup = aws_scheduler_schedule.fetcher["recent"].group_name
  }
  statistic = "Sum"
  period    = 60

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 15
  datapoints_to_alarm = 10
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.fetcher_alerts.arn]
  ok_actions    = [aws_sns_topic.fetcher_alerts.arn]
}

# The fetcher's two warnings and its failed top runs (handler.ts), counted from its
# logs. log_format is "Text" (fetcher.tf), so each line is a timestamp, request ID and
# level before the JSON: the patterns are quoted phrases, matched anywhere in the line,
# not JSON patterns. Filter patterns are case-sensitive.
# https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/FilterAndPatternSyntax.html
#
# Each filter emits 0 for every line it doesn't match (default_value, "the value to
# emit when a filter pattern does not match a log event"), and a recent run logs every
# minute, so each alarm's newest window always holds real data points. With data only
# on matches, CloudWatch would evaluate on the most recent real points farther back,
# whatever treat_missing_data says, and could go back into alarm on old lines after
# the problem had cleared. The zeros don't change a Sum. treat_missing_data now
# matters only when the fetcher logs nothing at all, which the errors alarm reports.
# https://docs.aws.amazon.com/AmazonCloudWatchLogs/latest/APIReference/API_MetricTransformation.html
# https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/alarms-and-missing-data.html
locals {
  fetcher_metrics_namespace = "matthewvandoff-com-v3/fetcher"
}

# Logged by every recent run in the last 3 weeks before the 6-month Spotify sign-in
# expires, and after. One line in the last hour is enough to stay in alarm, so it
# mails once when the warnings start, and once more, OK, within an hour of
# pnpm spotify:login stopping them.
resource "aws_cloudwatch_log_metric_filter" "fetcher_sign_in_expiring" {
  name           = "${local.fetcher_name}-sign-in-expiring"
  log_group_name = aws_cloudwatch_log_group.fetcher.name
  pattern        = "\"sign-in expiring\""

  metric_transformation {
    name      = "SignInExpiring"
    namespace = local.fetcher_metrics_namespace
    value     = "1"
    # A 0 for every other line: see the comment above the locals.
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "fetcher_sign_in_expiring" {
  alarm_name        = "${local.fetcher_name}-sign-in-expiring"
  alarm_description = "The fetcher's Spotify sign-in expires within 3 weeks, or has expired. Run pnpm spotify:login in app/."

  namespace   = local.fetcher_metrics_namespace
  metric_name = aws_cloudwatch_log_metric_filter.fetcher_sign_in_expiring.metric_transformation[0].name
  statistic   = "Sum"
  period      = 300

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 12
  datapoints_to_alarm = 1
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.fetcher_alerts.arn]
  ok_actions    = [aws_sns_topic.fetcher_alerts.arn]
}

# Logged once per Lambda instance, and again only when the reason changes, when
# signed-in-at in SSM is missing, malformed or unreadable: the expiry warning above
# is off until it's fixed. New instances replace old ones, usually within hours, and
# log it again, so one line in the last 24 hours keeps the alarm in alarm: one mail,
# while it lasts. No OK action: a quiet day doesn't mean it's fixed, only that no
# instance started. A read that failed once, such as SSM throttling, logs it too.
resource "aws_cloudwatch_log_metric_filter" "fetcher_sign_in_date_unknown" {
  name           = "${local.fetcher_name}-sign-in-date-unknown"
  log_group_name = aws_cloudwatch_log_group.fetcher.name
  pattern        = "\"sign-in date unknown\""

  metric_transformation {
    name      = "SignInDateUnknown"
    namespace = local.fetcher_metrics_namespace
    value     = "1"
    # A 0 for every other line: see the comment above the locals.
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "fetcher_sign_in_date_unknown" {
  alarm_name        = "${local.fetcher_name}-sign-in-date-unknown"
  alarm_description = "The fetcher can't read its Spotify sign-in date from SSM (${local.signed_in_at_param}), so it won't warn before the sign-in expires. The log line gives the reason; pnpm spotify:login in app/ writes the date."

  namespace   = local.fetcher_metrics_namespace
  metric_name = aws_cloudwatch_log_metric_filter.fetcher_sign_in_date_unknown.metric_transformation[0].name
  statistic   = "Sum"
  period      = 3600

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 24
  datapoints_to_alarm = 1
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.fetcher_alerts.arn]
}

# A failing top run. The 12 top lists are written only by the top run, every 6 hours,
# so its failures alone leave them stale, and they're too few for the errors alarm.
# A failed top run logs {"event":"top run failed",...} (handler.ts); recent runs log
# "run failed", which this phrase doesn't match.
#
# Two failures in the last 13 hours. The window always holds the last two or three
# top runs, so it fires on the second failure in a row (or on two of three), never on
# one alone, and while the runs keep failing it always holds two: one mail. Once they
# work again it clears, with an OK mail, when the window holds fewer than two: 13
# hours after the next-to-last failure, about 7 after the last. It doesn't come back
# on its own: the recent runs' zeros keep the window on real data.
#
# Not 2 of 2 six-hour periods: an alarm's window slides minute by minute rather than
# following the clock, so just before each run the newer period would hold no
# failure, and a failing run would flap the alarm to OK and back.
# https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/alarm-evaluation.html
resource "aws_cloudwatch_log_metric_filter" "fetcher_top_run_failed" {
  name           = "${local.fetcher_name}-top-run-failed"
  log_group_name = aws_cloudwatch_log_group.fetcher.name
  pattern        = "\"top run failed\""

  metric_transformation {
    name      = "TopRunFailed"
    namespace = local.fetcher_metrics_namespace
    value     = "1"
    # A 0 for every other line: see the comment above the locals.
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "fetcher_top_run_failed" {
  alarm_name        = "${local.fetcher_name}-top-run-failed"
  alarm_description = "The music fetcher's top run, every 6 hours, has failed twice in the last 13 hours, so the Terminal's top lists are going stale. Its logs say why: ${aws_cloudwatch_log_group.fetcher.name}."

  namespace   = local.fetcher_metrics_namespace
  metric_name = aws_cloudwatch_log_metric_filter.fetcher_top_run_failed.metric_transformation[0].name
  statistic   = "Sum"
  period      = 46800

  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 2
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.fetcher_alerts.arn]
  ok_actions    = [aws_sns_topic.fetcher_alerts.arn]
}
