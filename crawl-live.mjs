#!/usr/bin/env node
/**
 * crawl-live — 울산 ITS 정류장 도착예측 → live.json
 * 소비 주체: unistbusinfo.github.io (30초 폴링)
 *
 * 의도적으로 의존성 없는 단일 Node 스크립트다 (5분 cron 최단 실행).
 * 사용: node crawl-live.mjs <출력경로>   (기본: ./live.json)
 *
 * 동작 규칙:
 * 1. 운행시간 외(첫차 전)에는 크롤을 스킵한다 — exit 0, 파일 미생성 (002 C9)
 * 2. ITS 서버는 DNS 라운드로빈 중 해외(러너)에서 차단되는 IP가 있다 — curl --resolve로
 *    검증된 IP를 고정한다 (IP가 바뀌면 PINNED_IP를 갱신)
 * 3. 재시도 3회, 실패 시 비정상 종료 → 워크플로우가 push를 생략해 직전 스냅샷이 유지된다
 * 4. ITS 수집 실패 시 공공데이터포털 TAGO 버스도착정보 API로 폴백한다 (TAGO_API_KEY 필요,
 *    apis.data.go.kr — 해외 러너 도달 확인됨). TAGO에는 기점대기(bopStat) 정보가 없으므로
 *    폴백 스냅샷의 기점 노선은 클라이언트가 시간표로 폴백한다. 결과에 source: "tago" 표기.
 * 5. 정류장 단위 결함 격리 (005 T1) — 1정류장 실패는 그 슬롯을 공란으로 두고 계속 수집해
 *    partialStops에 기록한다. ITS 경로 전체 실패 시에만 TAGO 폴백하고, TAGO 경로 전체
 *    실패는 커밋을 생략한다 (005 T2 — 빈 스냅샷 커밋 금지). 단, 그것이 외부 API 일시
 *    장애면 exit 2 — 워크플로우가 런 실패(이메일 알림)로 승격하지 않고 다음 dispatch가
 *    재시도한다. exit 코드 규약: 0 성공, 1 설정·검증·버그 오류, 2 외부 소스 일시 장애.
 *
 * 데이터 규칙 출처: unistbusinfo.github.io 리포 specs/changes/001--initial-implementation/data/its-api-notes.md
 * - 도착 예측: routeStationService.getRouteStationList, record.bnodeId = 정류장 서비스 ID
 *   (노드 ID를 넣으면 30초 대기 후 빈 응답 — 절대 노드 ID를 쓰지 않는다)
 * - bopStat=1 && remainStop=1 → 기점 대기, remainTime = "HHMM" 출발 예정
 * - bnodeId=0 → 운행 종료
 */
import { writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";

const ENDPOINT = "https://www.its.ulsan.kr/mpng/getList.json";
const UA = "unistbusinfo-bot/1.0 (+https://unistbusinfo.github.io)";

/** 수집 정류장 — UNIST 6곳 (서비스 ID) */
const STOPS = [40233, 40234, 40232, 40231, 40230, 40229];

/** 게시판 대상 노선 ID (→UNIST 방면 미수집) */
const ROUTE_IDS = new Set([
  "196000421", "196000422",
  "195000178", "195000216", "195000222", "194000107",
  "196000780", // 1413 과기원→꽃바위 (013, 2026-12-31 경로 변경)
]);

/** 운행시간 창 — KST 자정부터의 분 (002 C9).
 * 첫차 05:00 기준 30분 여유(04:30)부터 시작. 마지막 도착은 513 덕하발 22:20 →
 * UNIST 도착 예상 ~23:05 + 여유 → 23:30 이후 스킵. 그 밖 시각(00:00~04:30)도 스킵.
 */
export const WINDOW_START_MIN = 4 * 60 + 30; // 04:30
export const WINDOW_END_MIN = 23 * 60 + 30;  // 23:30

/** KST 자정부터의 분 */
export function kstMinutesOfDay(date = new Date()) {
  return (date.getTime() + 9 * 3600 * 1000) % (24 * 3600 * 1000) / 60000;
}

/** 운행시간 여부 (테스트용 export) */
export function inServiceWindow(minutes) {
  return minutes >= WINDOW_START_MIN && minutes <= WINDOW_END_MIN;
}

// ── TAGO 폴백 (공공데이터포털 국토교통부_(TAGO)_버스도착정보) ──────────────
const TAGO_ENDPOINT =
  "https://apis.data.go.kr/1613000/ArvlInfoInqireService/getSttnAcctoArvlPrearngeInfoList";
const TAGO_CITY_CODE = "26"; // 울산광역시 (구 앱 ULSAN_CITYCODE와 일치 — 260/261은 0건 실측)

/** ITS 정류장 서비스 ID → TAGO nodeId (실측: "USB" + 196000000 + serviceId) */
export function tagoNodeId(serviceId) {
  return `USB${196000000 + Number(serviceId)}`;
}

/** TAGO arrmsg1 문구 → 남은 초. 파싱 불가 문구는 null ("곧 도착" 등은 근사치) */
export function parseArrmsg(text) {
  const t = String(text ?? "").trim();
  if (!t) return null;
  let m = /^(\d+)분(\d+)초$/.exec(t);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = /^(\d+)분$/.exec(t);
  if (m) return Number(m[1]) * 60;
  m = /^(\d+)초$/.exec(t);
  if (m) return Number(m[1]);
  if (t.includes("곧 도착")) return 30;
  if (t.includes("출발대기")) return 30;
  if (t.includes("전 정류지")) return 60;
  return null;
}

/** TAGO 도착 아이템 → live.json 정규화 행 (테스트용 export) */
export function normalizeTagoItem(item) {
  if (!item || typeof item !== "object") return null;
  const pick = (...keys) => {
    for (const k of keys) {
      if (item[k] !== undefined && item[k] !== null && item[k] !== "") return item[k];
    }
    return undefined;
  };
  const rawRouteId = String(pick("routeId", "routeid", "ROUTEID") ?? "");
  // TAGO routeId는 "USB" prefix 형태 (USB196000421) — ITS brtid와 통일
  const routeId = rawRouteId.replace(/^USB/, "");
  const brtNo = String(pick("routeNo", "routeno", "routenm", "ROUTENM") ?? "").replace(/\D.*$/, "").trim() || String(pick("routeNo", "routeno") ?? "").trim();
  if (!routeId || !brtNo) return null;
  if (!ROUTE_IDS.has(routeId)) return null; // 대상 외 노선

  const remainSecRaw = Number(pick("arrtime", "ARRTIME"));
  if (Number.isFinite(remainSecRaw)) {
    return {
      routeId, brtNo,
      state: "approaching",
      operating: true,
      remainSec: Math.max(0, Math.round(remainSecRaw)),
      remainStops: Number.isFinite(Number(pick("arrprevstationcnt"))) ? Math.max(0, Number(pick("arrprevstationcnt"))) : undefined,
    };
  }
  // arrtime 부재 시 문구(arrmsg1/2)로 근사
  const msg = String(pick("arrmsg1", "arrmsg2") ?? "").trim();
  if (!msg || msg.includes("운행종료")) {
    return { routeId, brtNo, state: "end-of-service", operating: false };
  }
  const sec = parseArrmsg(msg);
  if (sec === null) return null;
  const row = { routeId, brtNo, state: "approaching", operating: true, remainSec: Math.max(0, sec) };
  return row;
}

/** TAGO 단일 정류장 도착예측 조회 (curl GET, 재시도 2회) */
async function fetchTagoArrivals(serviceId, shouldStop = () => false) {
  const key = process.env.TAGO_API_KEY ?? "";
  if (!key) throw new Error("TAGO_API_KEY 미설정 — 폴백 불가");
  const url =
    `${TAGO_ENDPOINT}?serviceKey=${encodeURIComponent(key)}` +
    `&cityCode=${TAGO_CITY_CODE}&nodeId=${tagoNodeId(serviceId)}&_type=json&numOfRows=30`;
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (shouldStop()) throw new Error("경로 마감시한 도달 — 재시도 중단 (005 T1)");
    try {
      const stdout = await new Promise((resolve, reject) => {
        // --max-time 15: TAGO 정상 응답은 ~1초 (2026-12-10 실측 0.1s). 30초였을 때는
        // 한 정류장이 30×2+백오프 ≈ 62초를 삼켜 90초 마감에서 나머지 정류장이
        // 미시도로 묶였고, 부분 혼잡에서도 전 실패(T2 런 실패)가 나왔다.
        execFile("curl", ["-sS", url, "--max-time", "15", "-H", `User-Agent: ${UA}`],
          { timeout: 20_000, maxBuffer: 10 * 1024 * 1024 },
          (error, stdout) => (error ? reject(error) : resolve(stdout)));
      });
      if (!stdout.trim()) throw new Error("TAGO 빈 응답");
      const json = JSON.parse(stdout);
      const header = json.response?.header;
      if (!header || header.resultCode !== "00") {
        throw new Error(`TAGO resultCode ${header?.resultCode} (${header?.resultMsg ?? ""})`);
      }
      const items = json.response?.body?.items?.item;
      return Array.isArray(items) ? items : items ? [items] : [];
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error(`TAGO 정류장 ${serviceId} 조회 실패: ${describeExecError(lastError)}`);
}

/** TAGO 아이템 배열 → 정규화 (routeId 필터 + shape) */
function tagoNormalizeStop(items) {
  const normalized = items
    .map(normalizeTagoItem)
    .filter((r) => r !== null);
  return normalized;
}

const PINNED_IP = "210.97.27.9";
const TIMEOUT_MS = 45_000; // ITS 간헐 30초 지연 대응 — 길게 잡는다
const RETRIES = 3;
/** 경로(ITS/TAGO)별 마감시한 — 다음 dispatch(5분, cancel-in-progress) 안에 종료 보장 (005 T1) */
const PATH_DEADLINE_MS = 90_000; // 경로별 마감 — 재시도 중단과 합쳐 경로 최악 ≈ deadline+45초로 런이 5분 dispatch 안에 끝나도록 한다 (005 T1)

/** execFile 에러 → 원인 판별 가능한 문자열 — curl exit code·signal·stderr를 남긴다.
 *  2026-12-10 05:45·07:50·09:00 KST 3연속 실패에서 "Command failed: curl …"만으로는
 *  timeout(28)/DNS(6)/연결거부(7) 구분이 불가했던 사후 대응 (005 후속). */
function describeExecError(error) {
  if (!(error instanceof Error)) return String(error);
  const exit = error.code ?? (error.killed ? `signal ${error.signal}` : "미확인");
  const stderr = typeof error.stderr === "string" ? error.stderr.trim().slice(0, 200) : "";
  return stderr ? `${error.message} — exit=${exit}, stderr: ${stderr}` : `${error.message} — exit=${exit}`;
}

/** curl로 ITS POST — 차단 IP 회피 pinning, 빈 응답 시 DNS 원래 이름으로 재시도.
 *  -sS: 실패 시 curl 오류 메시지를 stderr로 남겨 진단 가능하게 한다 */
function curlPost(body) {
  const run = (extraArgs) =>
    new Promise((resolve, reject) => {
      execFile(
        "curl",
        ["-sS", "-X", "POST", ENDPOINT,
         "-H", `User-Agent: ${UA}`,
         "-H", "Content-Type: text/plain",
         "--max-time", String(TIMEOUT_MS / 1000),
         ...extraArgs,
         "--data-binary", body],
        { timeout: TIMEOUT_MS + 5_000, maxBuffer: 10 * 1024 * 1024 },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
    });
  return run(["--resolve", `www.its.ulsan.kr:443:${PINNED_IP}`]).then(async (stdout) => {
    if (stdout.trim()) return stdout;
    const fallback = await run([]); // 고정 IP 실패 → DNS로 재시도 (IP 변경 대비)
    if (!fallback.trim()) throw new Error("ITS 빈 응답 (연결 실패)");
    return fallback;
  });
}

async function fetchArrivals(serviceId, shouldStop = () => false) {
  const body = JSON.stringify({
    postData: { serviceName: "routeStationService", methodName: "getRouteStationList", paging: false },
    record: { bnodeId: serviceId },
    sorting: [],
  });
  let lastError = null;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    if (shouldStop()) throw new Error("경로 마감시한 도달 — 재시도 중단 (005 T1)");
    try {
      const json = JSON.parse(await curlPost(body));
      if (json.resultCode !== "200") throw new Error(`ITS resultCode ${json.resultCode}`);
      return Array.isArray(json.rows) ? json.rows : [];
    } catch (error) {
      lastError = error;
      if (attempt < RETRIES) await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  throw new Error(`정류장 ${serviceId} 조회 실패: ${describeExecError(lastError)}`);
}

/** ITS 도착 행 → live.json 정규화 행 (테스트에서도 사용) */
export function normalizeRow(row) {
  const routeId = String(row.brtId ?? "");
  const brtNo = String(row.brtname ?? "");
  if (!routeId || !brtNo) return null;

  const bopStat = Number(row.bopStat ?? 0);
  const remainStop = Number(row.remainStop ?? 0);
  const rawRemainTime = row.remainTime;

  if (bopStat === 1 && remainStop === 1) {
    // 기점 대기 — remainTime이 "HHMM" 출발 예정 시각으로 온다
    const hhmm = String(rawRemainTime ?? "").padStart(4, "0");
    if (!/^\d{4}$/.test(hhmm)) return null;
    return {
      routeId, brtNo,
      state: "origin-wait",
      operating: true,
      originDeparture: hhmm,
      positionKo: String(row.stopstname ?? ""),
    };
  }
  if (Number(row.bnodeId) !== 0 && Number.isFinite(Number(rawRemainTime))) {
    // 접근 중 — remainTime = 남은 초
    return {
      routeId, brtNo,
      state: "approaching",
      operating: true,
      remainSec: Math.max(0, Math.round(Number(rawRemainTime))),
      remainStops: Math.max(0, remainStop),
      positionKo: String(row.stopstname ?? ""),
    };
  }
  // 운행 종료 (bnodeId=0)
  return { routeId, brtNo, state: "end-of-service", operating: false };
}

/**
 * 정류장 단위 결함 격리 수집 (005 T1).
 * 1정류장 실패는 해당 슬롯을 공란([])으로 두고 계속 진행한다 — 연쇄 실패가 스냅샷
 * 누락으로 이어지지 않게 한다. deadlineMs를 넘기면 남은 정류장을 시도하지 않고,
 * 미시도 정류장의 슬롯도 공란([])+failedStops로 채운다 — 슬롯 자체가 없으면 호출자의
 * 자가 검증(정류장 누락)이 런을 실패시켜 부분 스냅샷 발행(T1) 경로를 우회하게 된다.
 * 성공 응답에 행이 0개인 것(운행 종료 직전 등)은 실패로 세지 않는다.
 * 호출자는 okStops가 비면 예외를 던져 경로 폴백(ITS→TAGO)·런 실패(TAGO)를 결정한다 (T2).
 */
export async function collectPerStop(stops, fetchOne, { settleMs = 300, deadlineMs = Infinity, now = Date.now } = {}) {
  const arrivals = {};
  const okStops = [];
  const failedStops = [];
  const start = now();
  const shouldStop = () => now() - start >= deadlineMs;
  for (const [index, stop] of stops.entries()) {
    if (shouldStop()) {
      console.error(`마감시한 ${deadlineMs}ms 도달 — 남은 정류장 미시도`);
      // 미시도 정류장도 결함으로 기록 (005 T1 후속) — 공란 슬롯을 채워 부분 스냅샷
      // 발행 경로로 흡수한다. 비워 두면 main 자가 검증이 런을 실패시킨다.
      for (const rest of stops.slice(index)) {
        arrivals[String(rest)] = [];
        failedStops.push(String(rest));
      }
      break;
    }
    try {
      arrivals[String(stop)] = await fetchOne(stop, { shouldStop });
      okStops.push(String(stop));
    } catch (error) {
      console.error(`정류장 ${stop} 수집 실패 — 공란으로 진행: ${error instanceof Error ? error.message : error}`);
      arrivals[String(stop)] = [];
      failedStops.push(String(stop));
    }
    if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
  }
  return { arrivals, okStops, failedStops };
}

/** 스냅샷 조립 — 수집 실패 정류장이 있을 때만 partialStops를 기록한다 (005 T1, 감사용) */
export function buildLiveSnapshot(fetchedAt, source, arrivals, partialStops) {
  const live = { fetchedAt, source, arrivals };
  if (partialStops.length > 0) live.partialStops = partialStops;
  return live;
}

/** 외부 데이터 소스(ITS·TAGO) 일시 장애 — exit 2로 종료된다. 워크플로우가 런 실패로
 *  승격하지 않고 다음 dispatch(5분)가 재시도한다. 설정 오류(API 키 미설정)·자가 검증
 *  실패는 재시도해도 같은 결과이므로 분류하지 않는다 — 런 실패로 알린다. */
export class TransientSourceError extends Error {}

/** ITS 경로 — 6정류장 순회 수집. 부분 실패는 공란 슬롯으로 흡수, 전 정류장 실패만 예외 */
async function collectFromIts() {
  const { arrivals, okStops, failedStops } = await collectPerStop(
    STOPS,
    async (serviceId, ctx) => {
      const rows = await fetchArrivals(serviceId, ctx.shouldStop);
      return rows.map(normalizeRow).filter((r) => r !== null && ROUTE_IDS.has(r.routeId));
    },
    { deadlineMs: PATH_DEADLINE_MS },
  );
  if (okStops.length === 0) throw new TransientSourceError("ITS 전 정류장 수집 실패");
  return { arrivals, failedStops };
}

/** TAGO 경로 — ITS 전체 실패 시 폴백 (bopStat 부재: 기점 노선은 클라이언트가 시간표 폴백).
 *  전 정류장 실패는 예외 → 런 실패, 커밋 생략 (005 T2 — 빈 스냅샷 커밋 금지) */
async function collectFromTago() {
  // 키 미설정은 일시 장애가 아니라 설정 오류 — 재시도해도 5분마다 같은 결과다.
  // TransientSourceError로 분류하지 않아 런 실패(exit 1)로 알린다.
  if (!process.env.TAGO_API_KEY) throw new Error("TAGO_API_KEY 미설정 — 폴백 불가");
  const { arrivals, okStops, failedStops } = await collectPerStop(
    STOPS,
    async (serviceId, ctx) => tagoNormalizeStop(await fetchTagoArrivals(serviceId, ctx.shouldStop)),
    { deadlineMs: PATH_DEADLINE_MS },
  );
  if (okStops.length === 0) {
    throw new TransientSourceError("TAGO 전 정류장 수집 실패 — 빈 스냅샷 커밋 금지 (005 T2)");
  }
  return { arrivals, failedStops };
}

async function main() {
  // 1. 운행시간 외 스킵 (002 C9) — 성공 종료로 간주 (워크플로우가 push를 시도하지 않음)
  const nowMin = kstMinutesOfDay(new Date());
  if (!inServiceWindow(nowMin)) {
    const hh = String(Math.floor(nowMin / 60)).padStart(2, "0");
    const mm = String(Math.floor(nowMin % 60)).padStart(2, "0");
    console.log(`운행시간 외 (${hh}:${mm} KST) — 크롤 스킵 (창: 04:30~23:30 KST)`);
    return;
  }

  const outPath = process.argv[2] ?? "live.json";

  // 1차: ITS (품질 최고 — bopStat·remainSec). 전 정류장 실패 시에만 2차: TAGO 폴백 (규칙 4·5).
  let arrivals;
  let source = "its";
  let partialStops = [];
  try {
    ({ arrivals, failedStops: partialStops } = await collectFromIts());
    console.log(`✓ ITS 수집 성공${partialStops.length ? ` — 부분 (실패 정류장: ${partialStops.join(", ")})` : ""}`);
  } catch (itsError) {
    console.error(`ITS 수집 실패 → TAGO 폴백: ${itsError instanceof Error ? itsError.message : itsError}`);
    ({ arrivals, failedStops: partialStops } = await collectFromTago());
    source = "tago";
  }
  let rowCount = 0;
  for (const arr of Object.values(arrivals)) rowCount += arr.length;

  // fetchedAt: KST ISO 8601 (+09:00) — 클라이언트가 본문 기준으로 신선도를 판정한다
  const fetchedAt = new Date(Date.now() + 9 * 3600 * 1000).toISOString().replace("Z", "+09:00");
  const live = buildLiveSnapshot(fetchedAt, source, arrivals, partialStops);

  // 내보내기 전 자가 검증 — 실패 시 기록하지 않고 비정상 종료 (워크플로우가 push 생략)
  if (!/^\d{4}-\d{2}-\d{2}T/.test(live.fetchedAt)) throw new Error("fetchedAt 형식 오류");
  if (live.partialStops !== undefined) {
    const stops = STOPS.map(String);
    const valid = Array.isArray(live.partialStops) && live.partialStops.every((s) => stops.includes(s));
    if (!valid) throw new Error("partialStops 형식 오류");
  }
  for (const stop of STOPS.map(String)) {
    if (!Array.isArray(arrivals[stop])) throw new Error(`정류장 ${stop} 누락`);
    for (const row of arrivals[stop]) {
      if (!["origin-wait", "approaching", "end-of-service"].includes(row.state)) {
        throw new Error(`알 수 없는 상태: ${JSON.stringify(row)}`);
      }
    }
  }

  await writeFile(outPath, JSON.stringify(live, null, 2) + "\n", "utf8");
  console.log(`✓ live.json 기록: 정류장 ${STOPS.length}개, 유효 행 ${rowCount}건 (${fetchedAt})`);
}

// 직접 실행될 때만 main 구동 (테스트가 import해도 부작용 없음)
const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main().catch((error) => {
    console.error("✗ crawl-live 실패:", error instanceof Error ? error.message : error);
    if (error instanceof Error && error.stack) console.error(error.stack);
    // exit 2 = 외부 소스 일시 장애 — 워크플로우가 런 실패(이메일 알림)로 승격하지 않는다.
    // exit 1 = 설정·검증·버그 오류 — 런 실패 유지.
    process.exit(error instanceof TransientSourceError ? 2 : 1);
  });
}
