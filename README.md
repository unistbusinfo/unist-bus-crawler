# unist-bus-crawler

UNIST 버스 라이브 도착예측 크롤러 — [유니스트 버스 정보](https://unistbusinfo.github.io)의
라이브 데이터를 공급한다.

- 울산 ITS 웹 API(`routeStationService.getRouteStationList`, 키 불필요)를 **5분 주기**로
  호출해 UNIST 정류장 6곳의 도착예측을 수집한다 (513 양방면 + 기점 노선 713·743·753·1115).
  ITS 접속 차단 시 공공데이터포털 TAGO API로 폴백한다.
- 결과를 main 브랜치 `live/latest.json`에 커밋한다 — 커밋은 감사 로그로 누적되며,
  crawler 리포 GitHub Pages(`.../live/latest.json`)로 서빙된다.
- 소비 주체: `unistbusinfo.github.io` 클라이언트가
  `unistbusinfo.github.io/unist-bus-crawler/live/latest.json`을 30초 폴링.

## 동작 규칙

| 규칙 | 내용 |
|---|---|
| 운행시간 외 스킵 | KST 04:30~23:30 (첫차 05:00 기준 ±여유) 밖에는 크롤하지 않고 즉시 종료 — cron은 계속 돌지만 호출·커밋 없음 |
| IP pinning | ITS DNS가 두 IP를 돌려주나 하나(`210.97.27.59`)는 해외 러너에서 TCP 차단 — curl `--resolve`로 검증된 IP(`210.97.27.9`) 고정, 실패 시 DNS 재시도 |
| 재시도 | 호출당 3회, 실패 시 비정상 종료 → push 생략 → 직전 스냅샷 유지 |
| 스키마 자가검증 | 기록 전 state·fetchedAt 검증, 실패 시 미기록 |

ITS API 함정 상세는
[unistbusinfo.github.io 리포의 ITS API 검증 노트](https://github.com/unistbusinfo/unistbusinfo.github.io/blob/main/specs/changes/001--initial-implementation/data/its-api-notes.md) 참조.

## 개발

```bash
node --test "test/*.test.mjs"            # 유닛 테스트 (Node 내장 러너, 의존성 없음)
node crawl-live.mjs /tmp/live.json   # 수동 실행 (운행시간이 아니면 스킵됨)
```

## 라이선스

[MIT](LICENSE)
