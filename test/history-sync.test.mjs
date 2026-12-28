import assert from "node:assert/strict";
import test from "node:test";

import {
  HISTORY_SYNC_URL,
  HISTORY_URL,
  applyHistoryAck,
  fetchHistory,
  logEntryToReceipt,
  mergeHistoryLog,
  mergeRedeemRecords,
  pendingHistoryReceipts,
  postHistorySync,
  receiptIdentity,
  recordsToWire,
  restoreHistory,
  syncHistory,
} from "../src/lib/history-sync.mjs";

function makeFetch(script) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    const step = script.shift();
    if (step === "throw" || !step) throw new Error("network failure");
    return { status: step.status, json: async () => step.body };
  };
  return { fetchFn, calls };
}

const at = 1700000000000;
const iso = new Date(at).toISOString();
const receipt = {
  kind: "redeem",
  gameId: "genshin",
  code: "CODE",
  outcome: "success",
  detail: null,
  occurredAt: iso,
};

test("recordsToWire converts, sorts and defaults attempts", () => {
  assert.deepEqual(recordsToWire({
    zzz: { Z: { outcome: "failed", at, attempts: 3.9 } },
    genshin: { B: { outcome: "success", at }, A: { outcome: "invalid" } },
  }), [
    { gameId: "genshin", code: "A", outcome: "invalid", attempts: 0, attemptedAt: null },
    { gameId: "genshin", code: "B", outcome: "success", attempts: 0, attemptedAt: iso },
    { gameId: "zzz", code: "Z", outcome: "failed", attempts: 3, attemptedAt: iso },
  ]);
});

test("recordsToWire filters invalid entries without losing valid entries", () => {
  assert.deepEqual(recordsToWire({
    "bad game": { CODE: { outcome: "success" } },
    genshin: {
      GOOD: { outcome: "success", attempts: 200000 },
      "BAD CODE": { outcome: "success" },
      OTHER: { outcome: "unknown" },
    },
  }), [{
    gameId: "genshin", code: "GOOD", outcome: "success",
    attempts: 100000, attemptedAt: null,
  }]);
});

test("logEntryToReceipt validates and sanitizes entries", () => {
  assert.deepEqual(logEntryToReceipt({
    at, kind: "checkin", game: "starrail", outcome: "already_done", detail: "done",
  }), {
    kind: "checkin", gameId: "starrail", code: null,
    outcome: "already_done", detail: "done", occurredAt: iso,
  });
  assert.deepEqual(logEntryToReceipt({
    at, kind: "redeem", game: "genshin", code: "CODE",
    outcome: "success", detail: `a\u0000${"x".repeat(205)}`,
  }), { ...receipt, detail: `a${"x".repeat(199)}` });
  assert.equal(logEntryToReceipt({ at, kind: "auth", outcome: "success" }), null);
  assert.equal(logEntryToReceipt({ at, kind: "redeem", outcome: "unknown" }), null);
  assert.equal(logEntryToReceipt({
    at, kind: "redeem", outcome: "success", code: "bad code",
  }), null);
});

test("pendingHistoryReceipts excludes acknowledged and auth entries", () => {
  const log = [
    { at, kind: "redeem", game: "genshin", code: "CODE", outcome: "success" },
    { at: at + 1, kind: "auth", outcome: "success" },
    { at: at + 2, kind: "checkin", outcome: "success" },
  ];
  const pending = pendingHistoryReceipts(log, { receipts: [receiptIdentity(receipt)] });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].kind, "checkin");
});

test("applyHistoryAck unions sent identities and prunes old ones", () => {
  const second = { ...receipt, code: "TWO", occurredAt: new Date(at + 1).toISOString() };
  const log = [
    { at, kind: "redeem", game: "genshin", code: "CODE", outcome: "success" },
    { at: at + 1, kind: "redeem", game: "genshin", code: "TWO", outcome: "success" },
  ];
  assert.deepEqual(applyHistoryAck(
    { receipts: ["obsolete", receiptIdentity(receipt), receiptIdentity(receipt)] },
    [second], log,
  ), { receipts: [receiptIdentity(receipt), receiptIdentity(second)] });
});

test("mergeRedeemRecords preserves terminal outcomes and merges maxima", () => {
  const merged = mergeRedeemRecords({
    genshin: {
      A: { outcome: "success", at, attempts: 1 },
      B: { outcome: "failed", at: at + 100, attempts: 8 },
      C: { outcome: "failed", at, attempts: 2 },
      LOCAL: { outcome: "legacy", at, attempts: 1 },
    },
  }, [
    { gameId: "genshin", code: "A", outcome: "failed", attemptedAt: new Date(at + 100).toISOString(), attempts: 4 },
    { gameId: "genshin", code: "B", outcome: "success", attemptedAt: iso, attempts: 2 },
    { gameId: "genshin", code: "C", outcome: "level_insufficient", attemptedAt: new Date(at + 1).toISOString(), attempts: 3 },
  ]);
  assert.deepEqual(merged.genshin.A, { outcome: "success", at: at + 100, attempts: 4 });
  assert.deepEqual(merged.genshin.B, { outcome: "success", at: at + 100, attempts: 8 });
  assert.deepEqual(merged.genshin.C, { outcome: "level_insufficient", at: at + 1, attempts: 3 });
  assert.equal(merged.genshin.LOCAL.outcome, "legacy");
});

test("mergeHistoryLog deduplicates, sorts and retains the newest 100", () => {
  const local = Array.from({ length: 100 }, (_, i) => ({
    at: at + i, kind: "checkin", game: "genshin", outcome: "success",
  })).reverse();
  const duplicate = {
    kind: "checkin", gameId: "genshin", code: null, outcome: "success",
    detail: null, occurredAt: iso,
  };
  const newest = { ...duplicate, occurredAt: new Date(at + 100).toISOString() };
  const merged = mergeHistoryLog(local, [duplicate, newest]);
  assert.equal(merged.length, 100);
  assert.equal(merged[0].at, at + 1);
  assert.equal(merged[99].at, at + 100);
});

test("postHistorySync sends the contract and classifies responses", async () => {
  const payload = { records: [], receipts: [receipt] };
  const fake = makeFetch([
    { status: 200, body: { ok: true, records: [], receiptsAccepted: 1 } },
    { status: 401 }, { status: 500 }, "throw",
    { status: 200, body: { ok: false, records: [] } },
  ]);
  assert.deepEqual(await postHistorySync(fake.fetchFn, "token", payload), {
    kind: "ok", records: [], receiptsAccepted: 1,
  });
  assert.equal(fake.calls[0].url, HISTORY_SYNC_URL);
  assert.deepEqual(fake.calls[0].init, {
    method: "POST",
    headers: { Authorization: "Bearer token", "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.deepEqual(JSON.parse(fake.calls[0].init.body), payload);
  assert.deepEqual(await postHistorySync(fake.fetchFn, "token", payload), { kind: "unauthorized" });
  assert.deepEqual(await postHistorySync(fake.fetchFn, "token", payload), { kind: "failed" });
  assert.deepEqual(await postHistorySync(fake.fetchFn, "token", payload), { kind: "failed" });
  assert.deepEqual(await postHistorySync(fake.fetchFn, "token", payload), { kind: "failed" });
});

test("fetchHistory sends authorization and classifies responses", async () => {
  const fake = makeFetch([
    { status: 200, body: { ok: true, records: [], receipts: [receipt] } },
    { status: 401 },
  ]);
  assert.deepEqual(await fetchHistory(fake.fetchFn, "token"), {
    kind: "ok", records: [], receipts: [receipt],
  });
  assert.deepEqual(fake.calls[0], {
    url: HISTORY_URL, init: { headers: { Authorization: "Bearer token" } },
  });
  assert.deepEqual(await fetchHistory(fake.fetchFn, "token"), { kind: "unauthorized" });
});

test("syncHistory advances ack, merges records and retries failures", async () => {
  const records = {};
  const log = [{ at, kind: "redeem", game: "genshin", code: "CODE", outcome: "success" }];
  const remote = [{ gameId: "zzz", code: "REMOTE", outcome: "success", attempts: 1, attemptedAt: iso }];
  const fake = makeFetch([
    { status: 200, body: { ok: true, records: remote, receiptsAccepted: 1 } },
    { status: 200, body: { ok: true, records: remote, receiptsAccepted: 0 } },
    { status: 500 },
  ]);
  const noToken = await syncHistory({ fetchFn: fake.fetchFn, token: "", records, log, ack: {} });
  assert.equal(noToken.records, records);
  assert.equal(noToken.attempted, false);
  assert.equal(fake.calls.length, 0);
  const first = await syncHistory({ fetchFn: fake.fetchFn, token: "token", records, log, ack: {} });
  assert.equal(first.delivered, true);
  assert.deepEqual(first.ack.receipts, [receiptIdentity(receipt)]);
  assert.equal(first.records.zzz.REMOTE.outcome, "success");
  const second = await syncHistory({
    fetchFn: fake.fetchFn, token: "token", records: first.records, log, ack: first.ack,
  });
  assert.equal(second.delivered, true);
  assert.deepEqual(JSON.parse(fake.calls[1].init.body).receipts, []);
  const failed = await syncHistory({
    fetchFn: fake.fetchFn, token: "token", records, log, ack: first.ack,
  });
  assert.equal(failed.records, records);
  assert.deepEqual(failed.ack, first.ack);
  assert.equal(failed.delivered, false);
});

test("restoreHistory merges records and receipts and does nothing without a token", async () => {
  const remote = [{ gameId: "genshin", code: "CODE", outcome: "success", attempts: 2, attemptedAt: iso }];
  const fake = makeFetch([{ status: 200, body: { ok: true, records: remote, receipts: [receipt] } }]);
  const records = {};
  const log = [];
  const noToken = await restoreHistory({ fetchFn: fake.fetchFn, token: null, records, log });
  assert.equal(noToken.records, records);
  assert.equal(noToken.log, log);
  assert.equal(noToken.restored, false);
  assert.equal(fake.calls.length, 0);
  const restored = await restoreHistory({ fetchFn: fake.fetchFn, token: "token", records, log });
  assert.equal(restored.restored, true);
  assert.deepEqual(restored.records.genshin.CODE, { outcome: "success", at, attempts: 2 });
  assert.deepEqual(restored.log, [{
    at, kind: "redeem", outcome: "success", game: "genshin", code: "CODE",
  }]);
});
