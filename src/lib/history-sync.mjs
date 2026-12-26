// History backup to the portal (ivrm-web #2636, extension #46).
//
// autoRedeemRecords is the idempotency source for redemption and
// autoLog is the local run log. This module backs them up to the
// portal and restores them after a reinstall and re-pairing.
// Only codes, outcomes and timestamps are sent; no credential
// material is ever sent in the payload. The "auth" log kind is
// extension-local diagnostics and is not backed up.
//
// Contract: POST /member/hoyolab/history-sync sends records and
// receipts; GET /member/hoyolab/history restores them. Both use
// the pairing token as a Bearer authorization token.
//
// Records are sent in full on each sync: the set is small.
// Receipts are sent once, tracked by identity in the ack. The ack
// is pruned to identities in the current log, so it cannot grow
// past the ring. A successful POST returns the server's full
// merged record set, which is adopted locally.
//
// Record merge is a union by game and code. Terminal outcomes
// cannot be downgraded by non-terminal outcomes; within the same
// class the newer attempt wins. Attempts and timestamps take the
// maximum.
//
// Fetch is injected. Every network failure is fail-soft, and
// without a token sync and restore are no-ops. Neither operation
// executes automation.

import {
  AUTO_LOG_LIMIT,
  TERMINAL_REDEEM_OUTCOMES,
} from "./hoyolab-auto.mjs";

export const HISTORY_SYNC_URL =
  "https://api.ivrm.jp/member/hoyolab/history-sync";
export const HISTORY_URL =
  "https://api.ivrm.jp/member/hoyolab/history";

// The same storage key the link-status feature saves the pairing
// token under; duplicated here as a literal, as in auth-report.
export const LINK_TOKEN_STORAGE_KEY = "portalLinkToken";
export const HISTORY_SYNC_ACK_KEY = "historySyncAck";

// These vocabularies mirror the portal contract.
export const REDEEM_OUTCOMES = [
  "success", "already_used", "used_by_others", "expired", "invalid",
  "usage_limit", "family_blocked", "failed", "level_insufficient",
];
export const RECEIPT_OUTCOMES = [
  "success", "already_done", "already_used", "used_by_others",
  "expired", "invalid", "usage_limit", "level_insufficient",
  "family_blocked", "failed", "not_logged_in", "risk_control",
  "rate_limited", "no_role", "fetch_failed", "skipped",
];

const GAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/g;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validGame(value) {
  return typeof value === "string" && GAME_PATTERN.test(value);
}

function validCode(value) {
  return typeof value === "string" && value.length >= 1 &&
    value.length <= 64 && !/[\s\u0000-\u001f\u007f-\u009f]/.test(value);
}

function isoFromMilliseconds(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  try {
    return new Date(value).toISOString();
  } catch {
    return null;
  }
}

function normalizeAttempts(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(100000, Math.max(0, Math.floor(value)))
    : 0;
}

function parseTimestamp(value) {
  if (typeof value !== "string") return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function setRecord(target, gameId, code, value) {
  if (!Object.hasOwn(target, gameId)) {
    Object.defineProperty(target, gameId, {
      value: {}, enumerable: true, configurable: true, writable: true,
    });
  }
  Object.defineProperty(target[gameId], code, {
    value, enumerable: true, configurable: true, writable: true,
  });
}

export function normalizeHistoryAck(raw) {
  if (!isObject(raw) || !Array.isArray(raw.receipts) ||
      !raw.receipts.every((value) => typeof value === "string")) {
    return { receipts: [] };
  }
  return { receipts: [...new Set(raw.receipts)] };
}

export function receiptIdentity(receipt) {
  return `${receipt.kind}|${receipt.gameId ?? ""}|${receipt.code ?? ""}|${receipt.occurredAt}`;
}

export function logEntryToReceipt(entry) {
  if (!isObject(entry) ||
      (entry.kind !== "checkin" && entry.kind !== "redeem") ||
      !RECEIPT_OUTCOMES.includes(entry.outcome)) {
    return null;
  }
  const occurredAt = isoFromMilliseconds(entry.at);
  if (!occurredAt) return null;
  if (entry.code != null && !validCode(entry.code)) return null;
  const detail = typeof entry.detail === "string"
    ? entry.detail.replace(CONTROL_PATTERN, "").slice(0, 200) || null
    : null;
  return {
    kind: entry.kind,
    gameId: validGame(entry.game) ? entry.game : null,
    code: entry.code ?? null,
    outcome: entry.outcome,
    detail,
    occurredAt,
  };
}

export function pendingHistoryReceipts(rawLog, rawAck) {
  const acknowledged = new Set(normalizeHistoryAck(rawAck).receipts);
  const pending = [];
  if (!Array.isArray(rawLog)) return pending;
  for (const entry of rawLog) {
    const receipt = logEntryToReceipt(entry);
    if (receipt && !acknowledged.has(receiptIdentity(receipt))) {
      pending.push(receipt);
    }
  }
  return pending;
}

export function recordsToWire(rawRecords) {
  const records = [];
  if (!isObject(rawRecords)) return records;
  for (const [gameId, games] of Object.entries(rawRecords)) {
    if (!validGame(gameId) || !isObject(games)) continue;
    for (const [code, entry] of Object.entries(games)) {
      if (!validCode(code) || !isObject(entry) ||
          !REDEEM_OUTCOMES.includes(entry.outcome)) continue;
      records.push({
        gameId,
        code,
        outcome: entry.outcome,
        attempts: normalizeAttempts(entry.attempts),
        attemptedAt: isoFromMilliseconds(entry.at),
      });
    }
  }
  records.sort((a, b) =>
    a.gameId < b.gameId ? -1 : a.gameId > b.gameId ? 1 :
      a.code < b.code ? -1 : a.code > b.code ? 1 : 0);
  return records.slice(0, 2000);
}

export function buildHistorySyncPayload(rawRecords, rawLog, rawAck) {
  return {
    records: recordsToWire(rawRecords),
    receipts: pendingHistoryReceipts(rawLog, rawAck).slice(0, 1000),
  };
}

export function applyHistoryAck(rawAck, sentReceipts, rawLog) {
  const current = new Set();
  if (Array.isArray(rawLog)) {
    for (const entry of rawLog) {
      const receipt = logEntryToReceipt(entry);
      if (receipt) current.add(receiptIdentity(receipt));
    }
  }
  const identities = normalizeHistoryAck(rawAck).receipts;
  if (Array.isArray(sentReceipts)) {
    for (const receipt of sentReceipts) {
      if (isObject(receipt)) identities.push(receiptIdentity(receipt));
    }
  }
  return { receipts: [...new Set(identities)].filter((id) => current.has(id)) };
}

export function recordsFromWire(wireRecords) {
  const records = {};
  if (!Array.isArray(wireRecords)) return records;
  for (const entry of wireRecords) {
    if (!isObject(entry) || !validGame(entry.gameId) ||
        !validCode(entry.code) || !REDEEM_OUTCOMES.includes(entry.outcome)) {
      continue;
    }
    setRecord(records, entry.gameId, entry.code, {
      outcome: entry.outcome,
      at: parseTimestamp(entry.attemptedAt),
      attempts: normalizeAttempts(entry.attempts),
    });
  }
  return records;
}

export function mergeRedeemRecords(rawLocal, wireRecords) {
  const merged = {};
  if (isObject(rawLocal)) {
    for (const [gameId, games] of Object.entries(rawLocal)) {
      if (!isObject(games)) continue;
      for (const [code, entry] of Object.entries(games)) {
        if (!isObject(entry) || typeof entry.outcome !== "string") continue;
        setRecord(merged, gameId, code, {
          outcome: entry.outcome,
          at: typeof entry.at === "number" && Number.isFinite(entry.at) &&
            entry.at >= 0 ? entry.at : 0,
          attempts: typeof entry.attempts === "number" &&
            Number.isFinite(entry.attempts) && entry.attempts >= 0
            ? entry.attempts : 0,
        });
      }
    }
  }
  const remote = recordsFromWire(wireRecords);
  for (const [gameId, games] of Object.entries(remote)) {
    for (const [code, incoming] of Object.entries(games)) {
      const local = Object.hasOwn(merged, gameId) &&
        Object.hasOwn(merged[gameId], code) ? merged[gameId][code] : null;
      if (!local) {
        setRecord(merged, gameId, code, incoming);
        continue;
      }
      const localTerminal = TERMINAL_REDEEM_OUTCOMES.has(local.outcome);
      const remoteTerminal = TERMINAL_REDEEM_OUTCOMES.has(incoming.outcome);
      const outcome = localTerminal !== remoteTerminal
        ? (remoteTerminal ? incoming.outcome : local.outcome)
        : (incoming.at > local.at ? incoming.outcome : local.outcome);
      setRecord(merged, gameId, code, {
        outcome,
        at: Math.max(local.at, incoming.at),
        attempts: Math.max(local.attempts, incoming.attempts),
      });
    }
  }
  return merged;
}

function wireReceiptToLog(receipt) {
  if (!isObject(receipt) ||
      (receipt.kind !== "checkin" && receipt.kind !== "redeem") ||
      !RECEIPT_OUTCOMES.includes(receipt.outcome) ||
      (receipt.gameId != null && !validGame(receipt.gameId)) ||
      (receipt.code != null && !validCode(receipt.code)) ||
      (receipt.detail != null && (typeof receipt.detail !== "string" ||
        receipt.detail.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(receipt.detail))) ||
      typeof receipt.occurredAt !== "string") return null;
  const at = Date.parse(receipt.occurredAt);
  if (!Number.isFinite(at)) return null;
  const entry = { at, kind: receipt.kind, outcome: receipt.outcome };
  if (receipt.gameId != null) entry.game = receipt.gameId;
  if (receipt.code != null) entry.code = receipt.code;
  if (receipt.detail != null) entry.detail = receipt.detail;
  return entry;
}

function logIdentity(entry) {
  if (!isObject(entry) || typeof entry.at !== "number" ||
      !Number.isFinite(entry.at)) return null;
  try {
    return receiptIdentity({
      kind: entry.kind,
      gameId: entry.game,
      code: entry.code,
      occurredAt: new Date(entry.at).toISOString(),
    });
  } catch {
    return null;
  }
}

export function mergeHistoryLog(rawLog, wireReceipts) {
  const merged = [];
  const seen = new Set();
  const add = (entry) => {
    const identity = logIdentity(entry);
    if (identity !== null && seen.has(identity)) return;
    if (identity !== null) seen.add(identity);
    merged.push(entry);
  };
  if (Array.isArray(rawLog)) {
    for (const entry of rawLog) add(entry);
  }
  if (Array.isArray(wireReceipts)) {
    for (const receipt of wireReceipts) {
      const entry = wireReceiptToLog(receipt);
      if (entry) add(entry);
    }
  }
  merged.sort((a, b) => {
    const aTime = isObject(a) && typeof a.at === "number" && Number.isFinite(a.at)
      ? a.at : 0;
    const bTime = isObject(b) && typeof b.at === "number" && Number.isFinite(b.at)
      ? b.at : 0;
    return aTime - bTime;
  });
  return merged.slice(-AUTO_LOG_LIMIT);
}

export async function postHistorySync(fetchFn, token, payload) {
  try {
    const response = await fetchFn(HISTORY_SYNC_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (response.status === 401) return { kind: "unauthorized" };
    if (response.status < 200 || response.status >= 300) return { kind: "failed" };
    const body = await response.json();
    if (!body || body.ok !== true || !Array.isArray(body.records)) {
      return { kind: "failed" };
    }
    return {
      kind: "ok",
      records: body.records,
      receiptsAccepted: typeof body.receiptsAccepted === "number" &&
        Number.isFinite(body.receiptsAccepted) ? body.receiptsAccepted : 0,
    };
  } catch {
    return { kind: "failed" };
  }
}

export async function fetchHistory(fetchFn, token) {
  try {
    const response = await fetchFn(HISTORY_URL, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.status === 401) return { kind: "unauthorized" };
    if (response.status !== 200) return { kind: "failed" };
    const body = await response.json();
    if (!body || body.ok !== true || !Array.isArray(body.records) ||
        !Array.isArray(body.receipts)) return { kind: "failed" };
    return { kind: "ok", records: body.records, receipts: body.receipts };
  } catch {
    return { kind: "failed" };
  }
}

export async function syncHistory({ fetchFn, token, records, log, ack }) {
  const normalizedAck = normalizeHistoryAck(ack);
  if (typeof token !== "string" || token.length === 0) {
    return { ack: normalizedAck, records, attempted: false, delivered: false };
  }
  try {
    const payload = buildHistorySyncPayload(records, log, normalizedAck);
    const result = await postHistorySync(fetchFn, token, payload);
    if (result.kind !== "ok") {
      return { ack: normalizedAck, records, attempted: true, delivered: false };
    }
    return {
      ack: applyHistoryAck(normalizedAck, payload.receipts, log),
      records: mergeRedeemRecords(records, result.records),
      attempted: true,
      delivered: true,
    };
  } catch {
    return { ack: normalizedAck, records, attempted: true, delivered: false };
  }
}

export async function restoreHistory({ fetchFn, token, records, log }) {
  if (typeof token !== "string" || token.length === 0) {
    return { records, log, restored: false };
  }
  try {
    const result = await fetchHistory(fetchFn, token);
    if (result.kind !== "ok") return { records, log, restored: false };
    return {
      records: mergeRedeemRecords(records, result.records),
      log: mergeHistoryLog(log, result.receipts),
      restored: true,
    };
  } catch {
    return { records, log, restored: false };
  }
}
