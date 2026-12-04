# crawler 리포의 GitHub Actions 시크릿 관리
#
# TAGO 버스도착정보 API (공공데이터포털) 서비스키를 본 리포의 TAGO_API_KEY
# 시크릿으로 등록한다. crawl-live.mjs가 ITS 차단 시 이 키로 폴백 수집한다.
#
# 사용법:
#   export GITHUB_TOKEN=ghp_xxx   # org admin 권한 토큰 (또는 tfvars의 github_token)
#   terraform init && terraform apply

terraform {
  required_version = ">= 1.6"

  required_providers {
    github = {
      source  = "integrations/github"
      version = "~> 6.0"
    }
  }
}

provider "github" {
  owner = "unistbusinfo"
  token = var.github_token
}

variable "tago_api_key" {
  description = "공공데이터포털(data.go.kr) 서비스키 — TAGO 버스도착정보 API (도착정보·버스위치 공용 계정 키)"
  type        = string
  sensitive   = true
}

variable "github_token" {
  description = "GitHub 토큰 — org admin + repo admin:write 스코프 (시크릿 쓰기용)"
  type        = string
  sensitive   = true
}

resource "github_actions_secret" "tago_api_key" {
  repository      = "unist-bus-513-crawler"
  secret_name     = "TAGO_API_KEY"
  plaintext_value = var.tago_api_key
}
