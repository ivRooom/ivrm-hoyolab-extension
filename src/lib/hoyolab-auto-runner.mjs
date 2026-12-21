// Orchestration for the automation features (extension #1).
//
// All side effects go through injected dependencies, so this module
// runs unchanged in the service worker (real fetch + chrome.storage)
// and in node --test (fakes):
//
//   deps.fetchJson(url, options) -> Promise<{status, body}>
//     Must throw on network failure. `body` is the parsed JSON or
//     null when the answer was not JSON.
//   deps.sleep(ms) -> Promise<void>
//   deps.now() -> Date
//   deps.hasSession() -> Promise<boolean>
//     Whether a usable HoYoLAB session exists in this browser
//     profile. Only the presence is checked; no value is read here.
//   deps.loadData() -> Promise<{settings, records, state, log,
//     authState, route}>
//     `route` is the cached automation-route state
//     (lib/automation-route): which side runs the member's
//     automation, as last reported by the portal.
//   deps.saveData(patch) -> Promise<void>
//     Persists any of {records, state, log, authState} that changed.
//
// Safety rules baked in here:
// - Nothing runs while the portal holds the automation route
//   (the member chose server-side execution in the portal;
//   extension #63), while the master switch is off, while a
//   risk control stop is latched (until a manual run clears
//   it), or without a HoYoLAB session.
// - A risk-control answer anywhere stops the whole run at once.
// - Redemption attempts for one game are spaced by REDEEM_GAP_MS.
// - Records are saved after every attempt, so a service-worker
//   shutdown mid-cycle never loses a claimed code (which would
//   otherwise risk a duplicate attempt later).

import {
  ACCOUNT_REGIONS_URL,
  ACCOUNT_ROLES_URL,
  AUTO_GAMES,
  HOYO_CODES_API_URL,
  REDEEM_GAP_MS,
  TERMINAL_REDEEM_OUTCOMES,
  appendAutoLog,
  applyRedeemResult,
  classifyExchangeResponse,
  classifySignResponse,
  codeEnabledGameIds,
  describeFailureDetail,
  enabledGameIds,
  exchangeMethodFor,
  hoyolabDateKey,
  isCheckinDue,
  isFamilyConsumed,
  isUsableCachedRole,
  minRedeemLevelFor,
  normalizeAutoSettings,
  parseHoyoCodesResponse,
  planRedeemAttempts,
  roleLevel,
  selectRedeemRole,
  supportsCodeRedemption,
} from "./hoyolab-auto.mjs";
import {
  applyAuthSignal,
  isAuthOutcome,
  normalizeRetryState,
  shouldAttemptRetry,
} from "./session-resilience.mjs";
import { isServerRoute } from "./automation-route.mjs";

function emptyState() {
  return {
    checkin: {},
    roles: {},
    riskControl: null,
    sessionMissing: false,
    checkinRetry: { day: null, attempts: 0 },
    lastCheckinRunAt: null,
    lastCodeRunAt: null,
  };
}

export function createAutoRunner(deps) {
  async function load() {
    const data = await deps.loadData();
    return {
      settings: normalizeAutoSettings(data.settings, data.gameSettings),
      records: data.records ?? {},
      state: { ...emptyState(), ...(data.state ?? {}) },
      log: Array.isArray(data.log) ? data.log : [],
      authState: data.authState,
      route: data.route ?? null,
    };
  }

  // Folds an auth signal into the shared login state (#10):
  // "expired" when a call (or the session presence check) says
  // the HoYoLAB login is gone, "ok" when a call demonstrably
  // authenticated. Callers include data.authState in their next
  // saveData patch; background.js renders it as badge /
  // notification and the popup as a banner.
  function authSignal(data, signal) {
    data.authState = applyAuthSignal(
      data.authState,
      "hoyolab",
      signal,
      deps.now().getTime()
    ).state;
  }

  function logEntry(data, entry) {
    data.log = appendAutoLog(data.log, {
      at: deps.now().getTime(),
      ...entry,
    });
  }

  // Shared gate for both cycles. Returns a stop reason or null.
  // The route check comes first (extension #63): while the
  // portal holds the automation route, neither cycle runs —
  // not even a manual one — because the server-side batches
  // are already claiming for this member, and running here
  // too is exactly the double execution the route exists to
  // prevent. The member's own switches are never rewritten;
  // the stand-down lasts only while the portal says so.
  // The "disabled" check is per cycle (#52): the check-in cycle
  // answers to settings.enabled, the code cycle to
  // settings.codesEnabled, so gameIds carries the calling cycle's
  // resolved list.
  async function gate(data, { force, gameIds }) {
    if (isServerRoute(data.route)) return "server_route";
    if (gameIds.length === 0) return "disabled";
    if (data.state.riskControl && !force) return "risk_control";
    if (force && data.state.riskControl) {
      // A manual run is the user's signal that they completed the
      // verification on the official page; unlatch and try again.
      data.state.riskControl = null;
      await deps.saveData({ state: data.state });
    }
    if (!(await deps.hasSession())) {
      authSignal(data, "expired");
      if (!data.state.sessionMissing) {
        data.state.sessionMissing = true;
        logEntry(data, { kind: "auth", outcome: "not_logged_in" });
      }
      await deps.saveData({
        state: data.state,
        log: data.log,
        authState: data.authState,
      });
      return "not_logged_in";
    }
    if (data.state.sessionMissing) {
      data.state.sessionMissing = false;
      authSignal(data, "ok");
      await deps.saveData({ state: data.state, authState: data.authState });
    }
    return null;
  }

  function latchRiskControl(data, gameId) {
    data.state.riskControl = {
      game: gameId,
      at: deps.now().getTime(),
    };
  }

  // --------------------------------------------------------------
  // Daily check-in

  async function runCheckinCycle({ force = false, retry = false } = {}) {
    const data = await load();
    const summary = { ran: false, results: {} };
    const stop = await gate(data, {
      force,
      gameIds: enabledGameIds(data.settings),
    });
    if (stop) {
      summary.stopReason = stop;
      return summary;
    }
    if (retry) {
      // Daytime retry (#10): the latched stops (risk control,
      // missing session) already returned at the gate, so what is
      // left is the daily budget. One attempt is spent only when
      // at least one enabled game is still pending; once every
      // game is done the cycle falls through and no-ops per game.
      const dayKey = hoyolabDateKey(deps.now());
      const pending = enabledGameIds(data.settings).filter((gameId) =>
        isCheckinDue(data.state, gameId, deps.now())
      );
      if (pending.length > 0) {
        data.state.checkinRetry = normalizeRetryState(
          data.state.checkinRetry,
          dayKey
        );
        if (
          !shouldAttemptRetry({
            retry: data.state.checkinRetry,
            dayKey,
            pendingCount: pending.length,
            stopped: null,
          })
        ) {
          summary.stopReason = "retry_limit";
          await deps.saveData({ state: data.state });
          return summary;
        }
        data.state.checkinRetry = {
          day: dayKey,
          attempts: data.state.checkinRetry.attempts + 1,
        };
        await deps.saveData({ state: data.state });
      }
    }
    summary.ran = true;
    data.state.lastCheckinRunAt = deps.now().getTime();
    for (const gameId of enabledGameIds(data.settings)) {
      const game = AUTO_GAMES[gameId];
      if (!force && !isCheckinDue(data.state, gameId, deps.now())) {
        summary.results[gameId] = "already_done";
        continue;
      }
      let outcome;
      let detail = "";
      try {
        const options = { method: "POST", body: { act_id: game.actId } };
        if (game.signHeaders) options.headers = game.signHeaders;
        const { status, body } = await deps.fetchJson(game.signUrl, options);
        outcome = classifySignResponse(status, body);
        if (outcome !== "success" && outcome !== "already_done") {
          detail = describeFailureDetail(body);
        }
      } catch {
        outcome = "failed";
      }
      summary.results[gameId] = outcome;
      const entry = { kind: "checkin", game: gameId, outcome };
      if (detail !== "") entry.detail = detail;
      logEntry(data, entry);
      if (outcome === "success" || outcome === "already_done") {
        authSignal(data, "ok");
        data.state.checkin[gameId] = {
          day: hoyolabDateKey(deps.now()),
          outcome,
          at: deps.now().getTime(),
        };
      }
      await deps.saveData({
        state: data.state,
        log: data.log,
        authState: data.authState,
      });
      if (outcome === "risk_control") {
        latchRiskControl(data, gameId);
        await deps.saveData({ state: data.state });
        summary.stopReason = "risk_control";
        break;
      }
      if (outcome === "not_logged_in") {
        authSignal(data, "expired");
        data.state.sessionMissing = true;
        await deps.saveData({
          state: data.state,
          authState: data.authState,
        });
        summary.stopReason = "not_logged_in";
        break;
      }
    }
    await deps.saveData({
      state: data.state,
      log: data.log,
      authState: data.authState,
    });
    return summary;
  }

  // --------------------------------------------------------------
  // Gift-code redemption

  // Finds the user's game role (uid + region) for one game through
  // the official account API, using the cached role when present.
  // Every region is scanned and every role collected, then the
  // destination is picked by selectRedeemRole (#37): the previous
  // "first role in the first region" rule could send codes to a
  // low-level character on another server, which HoYoLAB rejects
  // with -2011 (level insufficient). The level gate is per game
  // (minRedeemLevelFor): Petit Planet has none, so its roles are
  // never filtered out by level (#47). Returns null when the
  // account has no character the codes can be sent to.
  async function findRole(data, gameId) {
    const game = AUTO_GAMES[gameId];
    const minLevel = minRedeemLevelFor(game);
    const cached = data.state.roles[gameId];
    if (isUsableCachedRole(cached, minLevel)) return cached;
    const regions = await deps.fetchJson(
      `${ACCOUNT_REGIONS_URL}?game_biz=${game.gameBiz}`
    );
    // An auth answer here means the session died server-side even
    // though cookies are present; flag it so the cycle can stop
    // as not_logged_in instead of mistaking it for "no role".
    if (isAuthOutcome(classifySignResponse(regions.status, regions.body))) {
      data.authExpired = true;
      return null;
    }
    const regionList = regions.body?.data?.list;
    if (regions.status !== 200 || !Array.isArray(regionList)) {
      throw new Error("regions lookup failed");
    }
    const candidates = [];
    for (const entry of regionList) {
      if (!entry?.region) continue;
      const roles = await deps.fetchJson(
        `${ACCOUNT_ROLES_URL}?game_biz=${game.gameBiz}&region=${entry.region}`
      );
      if (isAuthOutcome(classifySignResponse(roles.status, roles.body))) {
        data.authExpired = true;
        return null;
      }
      const roleList = roles.body?.data?.list;
      if (!Array.isArray(roleList)) continue;
      for (const role of roleList) {
        if (!role?.game_uid) continue;
        candidates.push({
          uid: String(role.game_uid),
          region: entry.region,
          nickname: typeof role.nickname === "string" ? role.nickname : "",
          level: roleLevel(role),
        });
      }
    }
    const selected = selectRedeemRole(candidates, minLevel);
    if (!selected) return null;
    const found = { ...selected, at: deps.now().getTime() };
    data.state.roles[gameId] = found;
    await deps.saveData({ state: data.state });
    return found;
  }

  // Returns the outcome plus a sanitized failure detail for the
  // run log; the detail is only the retcode and server message
  // (see describeFailureDetail) and is empty on success. It also
  // reports whether the server answered at all: an answer is a
  // JSON body carrying a numeric retcode. Anything else — the
  // fetch threw, or the answer was not JSON (an error page from
  // an endpoint that rejected the request form) — means the
  // exchange was never processed, which the caller uses to keep
  // the attempt off the retry budget (#49).
  async function redeemOne(game, role, code) {
    let url = game.exchangeUrl;
    let options;
    if (exchangeMethodFor(game) === "POST") {
      // The Risk form (genshin.py's redeem_code for Petit
      // Planet): a JSON body with the fields the reference
      // clients send. The uid goes as a number, the way
      // genshin.py sends it; role uids are the binding API's
      // numeric strings. The reference clients also set Origin /
      // Referer headers for the game's site, which fetch forbids
      // a browser context from setting; the session cookies ride
      // along as usual.
      options = {
        method: "POST",
        body: {
          uid: /^\d+$/.test(role.uid) ? Number(role.uid) : role.uid,
          region: role.region,
          lang: "ja",
          cdkey: code,
          game_biz: game.gameBiz,
          platform: "4",
          device_uuid: crypto.randomUUID(),
          t: Math.floor(deps.now().getTime() / 1000),
        },
      };
    } else {
      const params = new URLSearchParams({
        game_biz: game.gameBiz,
        region: role.region,
        cdkey: code,
        lang: "ja",
        sLangKey: "ja-jp",
        uid: role.uid,
      });
      url = `${game.exchangeUrl}?${params.toString()}`;
    }
    try {
      const { status, body } = await deps.fetchJson(url, options);
      const outcome = classifyExchangeResponse(status, body);
      const answered =
        body !== null &&
        typeof body === "object" &&
        typeof body.retcode === "number";
      let detail = "";
      if (outcome !== "success") {
        detail = describeFailureDetail(body);
        if (detail === "" && body === null) {
          // Not JSON at all: keep the HTTP status so a later
          // failure can be told apart — a 404 / 405 here is the
          // signature of a rejected request form (#49).
          detail = `HTTP ${status}`;
        }
      }
      return { outcome, detail, answered };
    } catch {
      return { outcome: "failed", detail: "", answered: false };
    }
  }

  async function runCodeCycle({ force = false } = {}) {
    const data = await load();
    const summary = { ran: false, games: {} };
    const stop = await gate(data, {
      force,
      gameIds: codeEnabledGameIds(data.settings),
    });
    if (stop) {
      summary.stopReason = stop;
      return summary;
    }
    summary.ran = true;
    data.state.lastCodeRunAt = deps.now().getTime();
    await deps.saveData({ state: data.state });

    for (const gameId of codeEnabledGameIds(data.settings)) {
      const game = AUTO_GAMES[gameId];
      // Check-in-only games (Honkai Impact 3rd, #41) have no web
      // redemption to run, so they simply do not appear in this
      // cycle — no code fetch, no role lookup, no summary entry.
      if (!supportsCodeRedemption(game)) continue;
      const gameSummary = { attempted: 0, outcomes: {} };
      summary.games[gameId] = gameSummary;

      let codes;
      try {
        const { status, body } = await deps.fetchJson(
          `${HOYO_CODES_API_URL}?game=${game.codesGame}`
        );
        codes = status === 200 ? parseHoyoCodesResponse(body) : null;
      } catch {
        codes = null;
      }
      if (codes === null) {
        // A failed code fetch skips this game for this cycle only;
        // nothing is recorded, so the next cycle starts clean.
        logEntry(data, { kind: "redeem", game: gameId, outcome: "fetch_failed" });
        await deps.saveData({ log: data.log });
        gameSummary.fetchFailed = true;
        continue;
      }

      const plan = planRedeemAttempts(gameId, codes, data.records);
      const knownCodes = codes.map((entry) => entry.code);
      for (const entry of plan.familyBlocked) {
        data.records = applyRedeemResult(
          data.records,
          gameId,
          entry.code,
          "family_blocked",
          deps.now().getTime(),
          knownCodes
        );
        logEntry(data, {
          kind: "redeem",
          game: gameId,
          code: entry.code,
          outcome: "family_blocked",
        });
      }
      if (plan.familyBlocked.length > 0) {
        await deps.saveData({ records: data.records, log: data.log });
      }
      if (plan.toAttempt.length === 0) continue;

      let role;
      try {
        role = await findRole(data, gameId);
      } catch {
        role = null;
        gameSummary.roleLookupFailed = true;
      }
      if (data.authExpired) {
        authSignal(data, "expired");
        data.state.sessionMissing = true;
        logEntry(data, {
          kind: "auth",
          game: gameId,
          outcome: "not_logged_in",
        });
        await deps.saveData({
          state: data.state,
          log: data.log,
          authState: data.authState,
        });
        summary.stopReason = "not_logged_in";
        return summary;
      }
      if (!role) {
        logEntry(data, { kind: "redeem", game: gameId, outcome: "no_role" });
        await deps.saveData({ log: data.log });
        gameSummary.noRole = true;
        continue;
      }

      let firstAttempt = true;
      for (const entry of plan.toAttempt) {
        // A sibling claimed earlier in this same cycle closes the
        // family; do not spend an attempt on the rest.
        if (isFamilyConsumed(data.records, gameId, entry.code)) {
          data.records = applyRedeemResult(
            data.records,
            gameId,
            entry.code,
            "family_blocked",
            deps.now().getTime(),
            knownCodes
          );
          logEntry(data, {
            kind: "redeem",
            game: gameId,
            code: entry.code,
            outcome: "family_blocked",
          });
          await deps.saveData({ records: data.records, log: data.log });
          continue;
        }
        if (!firstAttempt) await deps.sleep(REDEEM_GAP_MS);
        firstAttempt = false;
        const { outcome, detail, answered } = await redeemOne(
          game,
          role,
          entry.code
        );
        gameSummary.attempted += 1;
        gameSummary.outcomes[entry.code] = outcome;
        if (outcome === "risk_control") {
          latchRiskControl(data, gameId);
          const stopEntry = {
            kind: "redeem",
            game: gameId,
            code: entry.code,
            outcome,
          };
          if (detail !== "") stopEntry.detail = detail;
          logEntry(data, stopEntry);
          await deps.saveData({ state: data.state, log: data.log });
          summary.stopReason = "risk_control";
          return summary;
        }
        if (outcome === "not_logged_in") {
          authSignal(data, "expired");
          data.state.sessionMissing = true;
          const stopEntry = {
            kind: "redeem",
            game: gameId,
            code: entry.code,
            outcome,
          };
          if (detail !== "") stopEntry.detail = detail;
          logEntry(data, stopEntry);
          await deps.saveData({
            state: data.state,
            log: data.log,
            authState: data.authState,
          });
          summary.stopReason = "not_logged_in";
          return summary;
        }
        // rate_limited is recorded as a plain failure: the code is
        // retried on the next cycle, and the rest of this game is
        // postponed rather than hammering a busy API.
        const recorded = outcome === "rate_limited" ? "failed" : outcome;
        // An unanswered attempt (a transport failure, #49) is
        // still recorded — the run stays visible and the code is
        // planned again next cycle — but it does not spend from
        // the retry budget. Only a "failed" can be unanswered;
        // every answered outcome counts exactly as before.
        const countAttempt = recorded !== "failed" || answered;
        // A business answer (claimed, already used, expired, ...)
        // proves the session authenticated: clear any expiry.
        // level_insufficient is such an answer too, even though it
        // is no longer a terminal outcome (#37).
        if (
          TERMINAL_REDEEM_OUTCOMES.has(recorded) ||
          recorded === "success" ||
          recorded === "level_insufficient"
        ) {
          authSignal(data, "ok");
        }
        data.records = applyRedeemResult(
          data.records,
          gameId,
          entry.code,
          recorded,
          deps.now().getTime(),
          knownCodes,
          { countAttempt }
        );
        const attemptEntry = {
          kind: "redeem",
          game: gameId,
          code: entry.code,
          outcome,
        };
        if (detail !== "") attemptEntry.detail = detail;
        logEntry(data, attemptEntry);
        await deps.saveData({
          records: data.records,
          log: data.log,
          authState: data.authState,
        });
        if (outcome === "rate_limited") break;
      }
    }
    return summary;
  }

  return { runCheckinCycle, runCodeCycle };
}

