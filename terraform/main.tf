# crawler 리포의 GitHub Actions 시크릿 관리 + Cloud Scheduler 잡 codify
#
# - TAGO 버스도착정보 API (공공데이터포털) 서비스키 → 본 리포 TAGO_API_KEY 시크릿
#   (crawl-live.mjs가 ITS 차단 시 이 키로 폴백 수집)
# - Cloud Scheduler 잡 → 5분 주기 repository_dispatch(crawl) 발행
#   (GitHub schedule은 신규 리포 등록 지연·부하 시 드롭 실측 — upptime 글 참조)
#   (2026-12: solti-487108 프로젝트 삭제로 hghwang 프로젝트로 이전. 리포명도
#    unist-bus-513-crawler → unist-bus-crawler로 변경 반영)
#
# 사용법:
#   terraform init && terraform apply
#   (github_token·tago_api_key는 terraform.tfvars에서 주입 — 커밋 금지)

terraform {
  required_version = ">= 1.6"

  required_providers {
    github = {
      source  = "integrations/github"
      version = "~> 6.0"
    }
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

provider "github" {
  owner = "unistbusinfo"
  token = var.github_token
}

provider "google" {
  project = var.gcp_project
  region  = var.gcp_region
}

variable "tago_api_key" {
  description = "공공데이터포털(data.go.kr) 서비스키 — TAGO 버스도착정보 API (도착정보·버스위치 공용 계정 키)"
  type        = string
  sensitive   = true
}

variable "github_token" {
  description = "GitHub 토큰 — org admin + repo admin:write 스코프 (시크릿 쓰기 + Scheduler dispatch 헤더용)"
  type        = string
  sensitive   = true
}

variable "gcp_project" {
  description = "Cloud Scheduler가 속한 GCP 프로젝트"
  type        = string
  default     = "hghwang"
}

variable "gcp_region" {
  description = "Cloud Scheduler 리전 (서울)"
  type        = string
  default     = "asia-northeast3"
}

resource "github_actions_secret" "tago_api_key" {
  repository      = "unist-bus-crawler"
  secret_name     = "TAGO_API_KEY"
  plaintext_value = var.tago_api_key
}

# 5분 주기 repository_dispatch 발행 — GitHub schedule의 지연·드롭 우회용
resource "google_cloud_scheduler_job" "crawl_live_dispatch" {
  name             = "crawl-live-dispatch"
  description      = "unist-bus-crawler 크롤 유발 — 5분 주기 repository_dispatch"
  schedule         = "*/5 * * * *"
  time_zone        = "Asia/Seoul"
  attempt_deadline = "60s"

  retry_config {
    retry_count = 1
  }

  http_target {
    http_method = "POST"
    uri         = "https://api.github.com/repos/unistbusinfo/unist-bus-crawler/dispatches"
    body        = base64encode(jsonencode({ event_type = "crawl" }))

    headers = {
      "Accept"               = "application/vnd.github+json"
      "Authorization"        = "Bearer ${var.github_token}"
      "Content-Type"         = "application/json"
      "X-GitHub-Api-Version" = "2022-11-28"
    }
  }
}
