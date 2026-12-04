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
