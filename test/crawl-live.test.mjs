import test from "node:test";
import assert from "node:assert/strict";
import { normalizeRow, inServiceWindow, WINDOW_START_MIN, WINDOW_END_MIN, kstMinutesOfDay } from "../crawl-live.mjs";

test("기점 대기 (bopStat=1, remainStop=1) → origin-wait + HHMM", () => {
  const row = normalizeRow({
    brtId: "195000178", brtname: "713",
    bopStat: 1, remainStop: 1, remainTime: 740, bnodeId: 40233,
    stopstname: "울산과학기술원(기점)",
  });
  assert.deepEqual(row, {
    routeId: "195000178", brtNo: "713",
    state: "origin-wait", operating: true,
    originDeparture: "0740", positionKo: "울산과학기술원(기점)",
  });
});

test("접근 중 → approaching + 남은 초", () => {
  const row = normalizeRow({
    brtId: "196000422", brtname: "513",
    bopStat: 0, remainStop: 12, remainTime: 720, bnodeId: 196040234,
    stopstname: "구영리",
  });
  assert.equal(row.state, "approaching");
  assert.equal(row.remainSec, 720);
  assert.equal(row.remainStops, 12);
  assert.equal(row.operating, true);
});

test("bnodeId=0 → 운행 종료", () => {
  const row = normalizeRow({
    brtId: "194000107", brtname: "1115",
    bopStat: 0, remainStop: 0, remainTime: 0, bnodeId: 0,
    stopstname: "울산과학기술원(기점)",
  });
  assert.deepEqual(row, {
    routeId: "194000107", brtNo: "1115",
    state: "end-of-service", operating: false,
  });
});

test("routeId·brtNo가 없으면 null", () => {
  assert.equal(normalizeRow({}), null);
});

test("운행시간 창 — 첫차 전·막차 도착 후는 스킵 대상", () => {
  assert.equal(inServiceWindow(4 * 60 + 30), true);   // 04:30 경계 포함
  assert.equal(inServiceWindow(4 * 60 + 29), false);  // 04:29 스킵
  assert.equal(inServiceWindow(12 * 60), true);       // 12:00
  assert.equal(inServiceWindow(23 * 60 + 30), true);  // 23:30 경계 포함
  assert.equal(inServiceWindow(23 * 60 + 31), false); // 23:31 스킵
  assert.equal(inServiceWindow(1 * 60), false);       // 01:00 스킵
  assert.equal(WINDOW_START_MIN, 270);
  assert.equal(WINDOW_END_MIN, 1410);
});

test("kstMinutesOfDay — KST 투영", () => {
  // 2026-12-04 15:30 UTC = 2026-12-05 00:30 KST
  assert.equal(Math.round(kstMinutesOfDay(new Date("2026-12-04T15:30:00Z"))), 30);
});

test("parseArrmsg — TAGO 문구 파싱", async () => {
  const { parseArrmsg } = await import("../crawl-live.mjs");
  assert.equal(parseArrmsg("12분1초"), 721);
  assert.equal(parseArrmsg("12분"), 720);
  assert.equal(parseArrmsg("45초"), 45);
  assert.equal(parseArrmsg("곧 도착"), 30);
  assert.equal(parseArrmsg("출발대기"), 30);
  assert.equal(parseArrmsg("전 정류지 출발"), 60);
  assert.equal(parseArrmsg("운행종료"), null);
  assert.equal(parseArrmsg(""), null);
});

test("normalizeTagoItem — TAGO 아이템 정규화", async () => {
  const { normalizeTagoItem } = await import("../crawl-live.mjs");
  const row = normalizeTagoItem({
    routeId: 196000422, routeno: "513", arrmsg1: "전 정류지 출발",
  });
  assert.equal(row.state, "approaching");
  assert.equal(row.remainSec, 60);
  assert.equal(row.operating, true);

  const end = normalizeTagoItem({ routeId: "195000178", routeno: "713", arrmsg1: "운행종료" });
  assert.equal(end.state, "end-of-service");

  // 대상 외 노선 (TAGO routeId가 우리 목록에 없음)
  assert.equal(normalizeTagoItem({ routeId: "999999999", routeno: "999", arrmsg1: "12분" }), null);
});

test("tagoNodeId — USB prefix nodeId", async () => {
  const { tagoNodeId } = await import("../crawl-live.mjs");
  assert.equal(tagoNodeId(40234), "USB196040234");
  assert.equal(tagoNodeId(40233), "USB196040233");
});

test("normalizeTagoItem — arrtime 필드·USB routeId 정규화", async () => {
  const { normalizeTagoItem } = await import("../crawl-live.mjs");
  const row = normalizeTagoItem({
    nodeid: "USB196040234", nodenm: "울산과학기술원",
    routeid: "USB196000421", routeno: 513,
    arrprevstationcnt: 10, arrtime: 835,
  });
  assert.deepEqual(row, {
    routeId: "196000421", brtNo: "513",
    state: "approaching", operating: true,
    remainSec: 835, remainStops: 10,
  });
});

// ── 정류장 단위 결함 격리 (005 T1·T2) ──────────────────────────────────

test("collectPerStop — 1정류장 실패는 공란 슬롯으로 흡수한다 (005 T1)", async () => {
  const { collectPerStop } = await import("../crawl-live.mjs");
  const fetchOne = async (stop) => {
    if (stop === 40230) throw new Error("TAGO resultCode 30");
    return [{ routeId: "195000178", state: "end-of-service" }];
  };
  const { arrivals, okStops, failedStops } = await collectPerStop([40233, 40230, 40234], fetchOne, { settleMs: 0 });
  assert.deepEqual(arrivals["40233"], [{ routeId: "195000178", state: "end-of-service" }]);
  assert.deepEqual(arrivals["40230"], []);
  assert.deepEqual(arrivals["40234"], [{ routeId: "195000178", state: "end-of-service" }]);
  assert.deepEqual(okStops, ["40233", "40234"]);
  assert.deepEqual(failedStops, ["40230"]);
});

test("collectPerStop — 전 정류장 실패면 okStops가 비어 호출자가 경로 실패를 판단한다 (005 T2)", async () => {
  const { collectPerStop } = await import("../crawl-live.mjs");
  const fetchOne = async () => {
    throw new Error("연결 실패");
  };
  const { okStops, failedStops } = await collectPerStop([40233, 40234], fetchOne, { settleMs: 0 });
  assert.deepEqual(okStops, []);
  assert.deepEqual(failedStops, ["40233", "40234"]);
});

test("collectPerStop — deadline 도달 시 남은 정류장은 미시도·공란 슬롯으로 기록한다", async () => {
  const { collectPerStop } = await import("../crawl-live.mjs");
  let t = 0;
  const now = () => t; // 가짜 시계 — 결정론적 마감 판정
  const fetchOne = async () => {
    t += 60;
    return [];
  };
  const { arrivals, okStops, failedStops } = await collectPerStop([1, 2, 3, 4], fetchOne, { settleMs: 0, deadlineMs: 100, now });
  // stop1(0→60) · stop2(60→120) 시도, stop3 직전 120≥100 → 중단.
  // 미시도 stop3·4는 공란 슬롯으로 채워진다 — 슬롯 누락이 자가 검증(정류장 누락)
  // 런 실패로 이어지지 않게 (005 T1 후속 — 2026-12-04 03:05·03:50Z 실측 크래시)
  assert.deepEqual(okStops, ["1", "2"]);
  assert.deepEqual(failedStops, ["3", "4"]);
  assert.deepEqual(arrivals["3"], []);
  assert.deepEqual(arrivals["4"], []);
});

test("collectPerStop — 응답 성공에 행이 0개여도 실패로 세지 않는다", async () => {
  const { collectPerStop } = await import("../crawl-live.mjs");
  const { okStops, failedStops } = await collectPerStop([40233], async () => [], { settleMs: 0 });
  assert.deepEqual(okStops, ["40233"]);
  assert.deepEqual(failedStops, []);
});

test("buildLiveSnapshot — 실패 정류장이 있을 때만 partialStops를 기록한다 (005 T1)", async () => {
  const { buildLiveSnapshot } = await import("../crawl-live.mjs");
  const clean = buildLiveSnapshot("2026-12-04T11:50:00+09:00", "its", { "40233": [] }, []);
  assert.deepEqual(Object.keys(clean), ["fetchedAt", "source", "arrivals"]);

  const partial = buildLiveSnapshot("2026-12-04T11:50:00+09:00", "tago", { "40230": [] }, ["40230"]);
  assert.deepEqual(partial.partialStops, ["40230"]);
});

test("collectPerStop — fetchOne에 shouldStop 컨텍스트를 전달해 재시도 중단에 쓴다 (005 T1)", async () => {
  const { collectPerStop } = await import("../crawl-live.mjs");
  let seen = null;
  await collectPerStop([40233], async (stop, ctx) => {
    seen = ctx;
    return [];
  }, { settleMs: 0, deadlineMs: 5000 });
  assert.equal(typeof seen.shouldStop, "function");
  assert.equal(seen.shouldStop(), false); // 마감 전
});

// ── 일시 장애 분류 — 외부 API 실패는 런 실패(이메일)로 승격하지 않는다 ────
// exit 규약: 0 성공, 1 설정·검증·버그 오류, 2 TransientSourceError (워크플로우가
// warning으로 흡수하고 다음 dispatch가 재시도한다)

test("TransientSourceError — Error 하위 클래스로 export된다", async () => {
  const { TransientSourceError } = await import("../crawl-live.mjs");
  const error = new TransientSourceError("TAGO 전 정류장 수집 실패");
  assert.ok(error instanceof Error);
  assert.ok(error instanceof TransientSourceError);
  assert.equal(error.message, "TAGO 전 정류장 수집 실패");
});

test("일반 오류는 TransientSourceError로 분류되지 않는다 — 설정·검증 오류는 런 실패 유지", async () => {
  const { TransientSourceError } = await import("../crawl-live.mjs");
  const configError = new Error("TAGO_API_KEY 미설정 — 폴백 불가");
  assert.ok(!(configError instanceof TransientSourceError));
});
