# The music fetcher (ADRs 0002 and 0003, mvd-u5q.6, mvd-spotify-fetcher): one Lambda, two
# schedules. It reads Spotify, keeps its own play log in a private bucket, and writes
# music/*.json into the site bucket. Build it before planning:
#
#   (cd app && pnpm fetcher:build)
#
# The function keeps its last.fm-era name: renaming it would replace the function,
# role, log group and schedules for no gain.

# pnpm spotify:login (app/scripts/spotify-login.ts) writes the four parameters.
# They're referenced by name rather than managed here, so no secret lands in
# Terraform state. signed-in-at is when the sign-in happened: the refresh token
# dies 6 months after it, and the fetcher warns in the last 3 weeks before, which
# alarms.tf emails.
locals {
  fetcher_name        = "matthewvandoff-com-v3-lastfm-fetcher"
  client_id_param     = "/matthewvandoff-com-v3/spotify/client-id"
  client_secret_param = "/matthewvandoff-com-v3/spotify/client-secret"
  refresh_token_param = "/matthewvandoff-com-v3/spotify/refresh-token"
  signed_in_at_param  = "/matthewvandoff-com-v3/spotify/signed-in-at"
  spotify_param_arn   = "arn:aws:ssm:us-east-1:${data.aws_caller_identity.current.account_id}:parameter"
}

# The play log, plays/YYYY-MM.jsonl, one object per month. Not in the site bucket:
# CloudFront serves every key there, and the deploy's sync --delete removes keys it
# doesn't know. Versioned so a bad write can be undone. Every new play rewrites its
# month, so old versions go after 30 days, but each month keeps its last 10 whatever
# their age. It also holds fetcher/wait.json, until when to leave Spotify alone after
# a 429, outside plays/ so it can't be taken for a month.
resource "aws_s3_bucket" "plays" {
  bucket = "matthewvandoff-com-v3-plays"
}

resource "aws_s3_bucket_public_access_block" "plays" {
  bucket = aws_s3_bucket.plays.id

  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "plays" {
  bucket = aws_s3_bucket.plays.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "plays" {
  bucket = aws_s3_bucket.plays.id

  rule {
    id     = "expire-old-versions"
    status = "Enabled"

    filter {}

    noncurrent_version_expiration {
      noncurrent_days           = 30
      newer_noncurrent_versions = 10
    }
  }

  depends_on = [aws_s3_bucket_versioning.plays]
}

data "aws_caller_identity" "current" {}

data "archive_file" "fetcher" {
  type        = "zip"
  source_file = "${path.module}/../app/dist-fetcher/index.mjs"
  output_path = "${path.module}/.terraform/fetcher.zip"
}

resource "aws_cloudwatch_log_group" "fetcher" {
  name              = "/aws/lambda/${local.fetcher_name}"
  retention_in_days = 14
}

data "aws_iam_policy_document" "fetcher_trust" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "fetcher" {
  name               = local.fetcher_name
  assume_role_policy = data.aws_iam_policy_document.fetcher_trust.json
}

# The SecureStrings use the AWS managed aws/ssm key, which needs no kms grant here.
data "aws_iam_policy_document" "fetcher" {
  statement {
    actions = ["ssm:GetParameter"]
    resources = [
      for name in [local.client_id_param, local.client_secret_param, local.refresh_token_param, local.signed_in_at_param] :
      "${local.spotify_param_arn}${name}"
    ]
  }

  # Spotify may rotate the refresh token on a refresh; the fetcher writes the new one back,
  # only while the parameter still holds the token it traded in.
  statement {
    actions   = ["ssm:PutParameter"]
    resources = ["${local.spotify_param_arn}${local.refresh_token_param}"]
  }

  # ListBucket turns a missing file into NoSuchKey rather than AccessDenied. It can't
  # be narrowed to music/ with s3:prefix: a GetObject carries no prefix to match.
  statement {
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.site.arn]
  }

  statement {
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.site.arn}/music/*"]
  }

  # The play log: both runs list the months; the recent run also reads and rewrites them.
  statement {
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.plays.arn]
  }

  statement {
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.plays.arn}/plays/*"]
  }

  # The wait after a 429: every recent run reads it, and one that gets a 429 writes it.
  # ListBucket above makes it NoSuchKey, no wait, until the first one.
  statement {
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.plays.arn}/fetcher/wait.json"]
  }

  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.fetcher.arn}:*"]
  }
}

resource "aws_iam_role_policy" "fetcher" {
  name   = "fetcher"
  role   = aws_iam_role.fetcher.id
  policy = data.aws_iam_policy_document.fetcher.json
}

resource "aws_lambda_function" "fetcher" {
  function_name    = local.fetcher_name
  role             = aws_iam_role.fetcher.arn
  runtime          = "nodejs24.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  filename         = data.archive_file.fetcher.output_path
  source_code_hash = data.archive_file.fetcher.output_base64sha256
  memory_size      = 256
  # A recent run reads the sign-in date from SSM (3s timeout a request) and one or two
  # S3 objects, and may stop there (handler.ts). One that asks Spotify reads the
  # credentials too after a cold start or a new sign-in, refreshes the token when it's
  # about to expire and makes two Spotify calls, each with an 8s timeout, then reads and
  # writes a few S3 objects, listing the log when this month holds too few plays for
  # recent.json. A top run lists the log and reads every month of it from S3.
  timeout = 60

  environment {
    variables = {
      BUCKET              = aws_s3_bucket.site.bucket
      LOG_BUCKET          = aws_s3_bucket.plays.bucket
      CLIENT_ID_PARAM     = local.client_id_param
      CLIENT_SECRET_PARAM = local.client_secret_param
      REFRESH_TOKEN_PARAM = local.refresh_token_param
      SIGNED_IN_AT_PARAM  = local.signed_in_at_param
    }
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.fetcher.name
  }

  depends_on = [aws_iam_role_policy.fetcher]
}

data "aws_iam_policy_document" "scheduler_trust" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

resource "aws_iam_role" "fetcher_scheduler" {
  name               = "${local.fetcher_name}-scheduler"
  assume_role_policy = data.aws_iam_policy_document.scheduler_trust.json
}

data "aws_iam_policy_document" "fetcher_scheduler" {
  statement {
    actions   = ["lambda:InvokeFunction"]
    resources = [aws_lambda_function.fetcher.arn]
  }
}

resource "aws_iam_role_policy" "fetcher_scheduler" {
  name   = "invoke-fetcher"
  role   = aws_iam_role.fetcher_scheduler.id
  policy = data.aws_iam_policy_document.fetcher_scheduler.json
}

# Each run is self-contained and the next one is never far off, so no retries:
# not from Scheduler, and not Lambda's own async retries either.
resource "aws_lambda_function_event_invoke_config" "fetcher" {
  function_name                = aws_lambda_function.fetcher.function_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 60
}

resource "aws_scheduler_schedule" "fetcher" {
  for_each = {
    recent = "rate(1 minute)"
    top    = "rate(6 hours)"
  }

  name                = "${local.fetcher_name}-${each.key}"
  schedule_expression = each.value

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.fetcher.arn
    role_arn = aws_iam_role.fetcher_scheduler.arn
    input    = jsonencode({ mode = each.key })

    retry_policy {
      maximum_retry_attempts = 0
    }
  }
}
