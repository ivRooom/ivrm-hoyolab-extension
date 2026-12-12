import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTO_GAMES,
  AUTO_GAME_IDS,
  appendAutoLog,
  applyRedeemResult,
  classifyExchangeResponse,
  classifySignResponse,
  codeEnabledGameIds,
  countSuccessfulRedeems,
  defaultAutoSettings,
  describeAutoOutcomeHint,
  describeFailureDetail,
  enabledGameIds,
  exchangeMethodFor,
  familyKeyFor,
  hoyolabDateKey,
  isCheckinDue,
  isRedeemableRecord,
  isUsableCachedRole,
  minRedeemLevelFor,
  nextCheckinAlarmTime,
  normalizeAutoSettings,
  parseHoyoCodesResponse,
  planRedeemAttempts,
  selectRedeemRole,
  supportsCodeRedemption,
} from "../src/lib/hoyolab-auto.mjs";

// The pure automation logic: hoyo-codes parsing, response
// classification, idempotency and family rules, and the check-in
// schedule. No network, no chrome.* APIs.

// ---------------------------------------------------------- codes

test("hoyo-codes answers parse into clean code entries", () => {
  const parsed = parseHoyoCodesResponse({
    codes: [
      { id: 1, code: "genshingift", status: "OK", game: "genshin", rewards: "" },
      { id: 2, code: "ABC123", status: "OK", game: "genshin", rewards: "プリモジェム×60" },
      { id: 3, code: "ABC123", status: "OK", game: "genshin", rewards: "" },
      { id: 4, code: "DEAD", status: "NOT_OK", game: "genshin", rewards: "" },
      { id: 5, code: "  ", status: "OK", game: "genshin", rewards: "" },
      { id: 6, status: "OK", game: "genshin", rewards: "" },
    ],
    game: "genshin",
  });
  assert.deepEqual(parsed, [
    { code: "GENSHINGIFT", rewards: "" },
    { code: "ABC123", rewards: "プリモジェム×60" },
  ]);
});

test("a payload without a codes array is a failed fetch", () => {
  assert.equal(parseHoyoCodesResponse(null), null);
  assert.equal(parseHoyoCodesResponse({}), null);
  assert.equal(parseHoyoCodesResponse({ codes: "nope" }), null);
  assert.deepEqual(parseHoyoCodesResponse({ codes: [] }), []);
});

// ---------------------------------------------------------- family

test("family keys follow the hoyo-codes ZZZ rule", () => {
  assert.equal(familyKeyFor("zzz", "ZZZ25ABCDE"), "ZZZ25");
  assert.equal(familyKeyFor("zzz", "ZZZ24XYZ"), "ZZZ24");
  assert.equal(familyKeyFor("zzz", "ZZZAB12345"), null);
  assert.equal(familyKeyFor("zzz", "ZENLESSGIFT"), null);
  assert.equal(familyKeyFor("zzz", "ZZZ2"), null);
  assert.equal(familyKeyFor("genshin", "ZZZ25ABCDE"), null);
  assert.equal(familyKeyFor("starrail", "ZZZ25ABCDE"), null);
});

// ---------------------------------------------------------- records

test("terminal outcomes are never attempted again", () => {
  for (const outcome of [
    "success",
    "already_used",
    "used_by_others",
    "expired",
    "invalid",
    "usage_limit",
    "family_blocked",
  ]) {
    assert.equal(isRedeemableRecord({ outcome, attempts: 1 }), false, outcome);
  }
  assert.equal(isRedeemableRecord(undefined), true);
  assert.equal(isRedeemableRecord({ outcome: "failed", attempts: 1 }), true);
  assert.equal(isRedeemableRecord({ outcome: "failed", attempts: 2 }), false);
});

test("level_insufficient is retried up to three attempts (#37)", () => {
  // Records written by older builds carry attempts: 1 and become
  // redeemable again through the classification alone.
  assert.equal(
    isRedeemableRecord({ outcome: "level_insufficient", attempts: 1 }),
    true
  );
  assert.equal(
    isRedeemableRecord({ outcome: "level_insufficient", attempts: 2 }),
    true
  );
  assert.equal(
    isRedeemableRecord({ outcome: "level_insufficient", attempts: 3 }),
    false
  );
});

// ---------------------------------------------------------- roles

test("role selection picks the highest level at or above 10 (#37)", () => {
  const low = { uid: "600000001", region: "os_usa", nickname: "sub", level: 3 };
  const main = { uid: "800000001", region: "os_asia", nickname: "main", level: 56 };
  const mid = { uid: "700000001", region: "os_euro", nickname: "mid", level: 20 };
  assert.equal(selectRedeemRole([low, main, mid]), main);
  assert.equal(selectRedeemRole([mid, main, low]), main);
  // Ties keep the API's order.
  const other56 = { uid: "800000009", region: "os_asia", nickname: "", level: 56 };
  assert.equal(selectRedeemRole([main, other56]), main);
});

test("role selection never uses a known low-level role (#37)", () => {
  assert.equal(
    selectRedeemRole([
      { uid: "600000001", region: "os_usa", nickname: "", level: 3 },
      { uid: "600000002", region: "os_euro", nickname: "", level: 9 },
    ]),
    null
  );
  assert.equal(selectRedeemRole([]), null);
  // A role with no reported level is only a last resort.
  const unknown = { uid: "800000001", region: "os_asia", nickname: "" };
  const low = { uid: "600000001", region: "os_usa", nickname: "", level: 3 };
  assert.equal(selectRedeemRole([low, unknown]), unknown);
  const main = { uid: "800000002", region: "os_asia", nickname: "", level: 56 };
  assert.equal(selectRedeemRole([unknown, main]), main);
});

test("cached roles need a known level at or above 10 (#37)", () => {
  assert.equal(
    isUsableCachedRole({ uid: "800000001", region: "os_asia", level: 56 }),
    true
  );
  // Caches written before levels were recorded are stale.
  assert.equal(isUsableCachedRole({ uid: "800000001", region: "os_asia" }), false);
  assert.equal(
    isUsableCachedRole({ uid: "800000001", region: "os_asia", level: 3 }),
    false
  );
  assert.equal(isUsableCachedRole(null), false);
  assert.equal(isUsableCachedRole({ region: "os_asia", level: 56 }), false);
});

test("the level gate is per-game and Petit Planet has none (#47)", () => {
  assert.equal(minRedeemLevelFor(AUTO_GAMES.genshin), 10);
  assert.equal(minRedeemLevelFor(AUTO_GAMES.starrail), 10);
  assert.equal(minRedeemLevelFor(AUTO_GAMES.zzz), 10);
  assert.equal(minRedeemLevelFor(AUTO_GAMES.petitplanet), 0);
  // Entries without the field (and unknown games) keep the default.
  assert.equal(minRedeemLevelFor(AUTO_GAMES.honkai3rd), 10);
  assert.equal(minRedeemLevelFor(undefined), 10);
});

test("a level 1 Petit Planet role is a valid destination (#47)", () => {
  const gate = minRedeemLevelFor(AUTO_GAMES.petitplanet);
  const role = { uid: "900000004", region: "os_asia", nickname: "", level: 1 };
  assert.equal(selectRedeemRole([role], gate), role);
  // The highest level still wins among the eligible roles.
  const higher = { uid: "900000005", region: "os_asia", nickname: "", level: 4 };
  assert.equal(selectRedeemRole([role, higher], gate), higher);
});

test("Genshin still excludes level 9 and accepts level 10 (#47)", () => {
  const gate = minRedeemLevelFor(AUTO_GAMES.genshin);
  const nine = { uid: "600000001", region: "os_usa", nickname: "", level: 9 };
  const ten = { uid: "800000001", region: "os_asia", nickname: "", level: 10 };
  assert.equal(selectRedeemRole([nine], gate), null);
  assert.equal(selectRedeemRole([nine, ten], gate), ten);
});

test("cached roles follow the same per-game gate (#47)", () => {
  const gate = minRedeemLevelFor(AUTO_GAMES.petitplanet);
  assert.equal(
    isUsableCachedRole({ uid: "900000004", region: "os_asia", level: 1 }, gate),
    true
  );
  // With no gate, even a cache without a recorded level is usable.
  assert.equal(isUsableCachedRole({ uid: "900000004", region: "os_asia" }, gate), true);
  assert.equal(
    isUsableCachedRole(
      { uid: "800000001", region: "os_asia", level: 1 },
      minRedeemLevelFor(AUTO_GAMES.genshin)
    ),
    false
  );
});

test("planning skips recorded codes and blocks consumed families", () => {
  const records = {
    zzz: {
      OLDCODE1: { outcome: "success", at: 1, attempts: 1 },
      ZZZ25TAKEN: { outcome: "success", at: 1, attempts: 1 },
      FAILEDONCE: { outcome: "failed", at: 1, attempts: 1 },
      FAILEDTWICE: { outcome: "failed", at: 1, attempts: 2 },
    },
  };
  const codes = [
    { code: "OLDCODE1", rewards: "" },
    { code: "ZZZ25OTHER", rewards: "" },
    { code: "FAILEDONCE", rewards: "" },
    { code: "FAILEDTWICE", rewards: "" },
    { code: "BRANDNEW", rewards: "" },
  ];
  const plan = planRedeemAttempts("zzz", codes, records);
  assert.deepEqual(
    plan.toAttempt.map((entry) => entry.code),
    ["FAILEDONCE", "BRANDNEW"]
  );
  assert.deepEqual(
    plan.familyBlocked.map((entry) => entry.code),
    ["ZZZ25OTHER"]
  );
});

test("a claim marks family siblings as blocked, failures do not", () => {
  const known = ["ZZZ25AAAA", "ZZZ25BBBB", "ZZZ26CCCC", "OTHER"];
  let records = applyRedeemResult({}, "zzz", "ZZZ25AAAA", "success", 100, known);
  assert.equal(records.zzz.ZZZ25AAAA.outcome, "success");
  assert.equal(records.zzz.ZZZ25BBBB.outcome, "family_blocked");
  assert.equal(records.zzz.ZZZ26CCCC, undefined);
  assert.equal(records.zzz.OTHER, undefined);

  records = applyRedeemResult({}, "zzz", "ZZZ25AAAA", "failed", 100, known);
  assert.equal(records.zzz.ZZZ25BBBB, undefined);
  assert.equal(records.zzz.ZZZ25AAAA.attempts, 1);

  records = applyRedeemResult(records, "zzz", "ZZZ25AAAA", "failed", 200, known);
  assert.equal(records.zzz.ZZZ25AAAA.attempts, 2);
});

test("an unanswered failure is recorded without spending an attempt (#49)", () => {
  let records = applyRedeemResult(
    {},
    "petitplanet",
    "CODE1",
    "failed",
    100,
    [],
    { countAttempt: false }
  );
  assert.equal(records.petitplanet.CODE1.outcome, "failed");
  assert.equal(records.petitplanet.CODE1.attempts, 0);
  // The record stays redeemable: the budget was never touched.
  assert.equal(isRedeemableRecord(records.petitplanet.CODE1), true);

  // Repeated transport failures still spend nothing.
  records = applyRedeemResult(
    records,
    "petitplanet",
    "CODE1",
    "failed",
    200,
    [],
    { countAttempt: false }
  );
  assert.equal(records.petitplanet.CODE1.attempts, 0);
  assert.equal(isRedeemableRecord(records.petitplanet.CODE1), true);

  // An answered failure after that spends from the budget as usual.
  records = applyRedeemResult(records, "petitplanet", "CODE1", "failed", 300);
  assert.equal(records.petitplanet.CODE1.attempts, 1);
});

test("already_used also consumes the family slot", () => {
  const records = applyRedeemResult(
    {},
    "zzz",
    "ZZZ25AAAA",
    "already_used",
    100,
    ["ZZZ25AAAA", "ZZZ25BBBB"]
  );
  assert.equal(records.zzz.ZZZ25BBBB.outcome, "family_blocked");
});

test("successful redeems are counted in total and per JST month", () => {
  const jan15 = new Date("2026-01-15T03:00:00Z").getTime(); // 12:00 JST
  const dec31 = new Date("2025-12-31T03:00:00Z").getTime(); // 12:00 JST
  const records = {
    genshin: {
      A: { outcome: "success", at: jan15, attempts: 1 },
      B: { outcome: "success", at: dec31, attempts: 1 },
      C: { outcome: "expired", at: jan15, attempts: 1 },
    },
    zzz: { D: { outcome: "success", at: jan15, attempts: 1 } },
  };
  assert.equal(countSuccessfulRedeems(records), 3);
  assert.equal(countSuccessfulRedeems(records, "2026-01"), 2);
  assert.equal(countSuccessfulRedeems(records, "2025-12"), 1);
});

// ---------------------------------------------------------- classify

test("exchange retcodes classify per the verified table", () => {
  const ok = (retcode, message = "") => ({ retcode, message, data: {} });
  assert.equal(classifyExchangeResponse(200, ok(0, "OK")), "success");
  assert.equal(classifyExchangeResponse(200, ok(-2001)), "expired");
  assert.equal(classifyExchangeResponse(200, ok(-2003)), "invalid");
  assert.equal(classifyExchangeResponse(200, ok(-2006)), "usage_limit");
  assert.equal(classifyExchangeResponse(200, ok(-2011)), "level_insufficient");
  assert.equal(classifyExchangeResponse(200, ok(-2017)), "already_used");
  assert.equal(classifyExchangeResponse(200, ok(-2018)), "used_by_others");
  assert.equal(classifyExchangeResponse(200, ok(-100)), "not_logged_in");
  assert.equal(classifyExchangeResponse(200, ok(10101)), "rate_limited");
  assert.equal(classifyExchangeResponse(429, null), "rate_limited");
  assert.equal(classifyExchangeResponse(200, ok(-9999)), "failed");
  assert.equal(classifyExchangeResponse(500, null), "failed");
  assert.equal(classifyExchangeResponse(200, null), "failed");
});

test("a verification payload classifies as risk control", () => {
  const body = {
    retcode: -100,
    message: "Account is at risk",
    data: { gt: "abc", challenge: "def" },
  };
  // -100 alone would be "not logged in"; the risk payload wins only
  // when the retcode is not the plain login one. Use a neutral
  // retcode here to isolate the payload signal.
  assert.equal(
    classifyExchangeResponse(200, { ...body, retcode: -3101 }),
    "risk_control"
  );
  assert.equal(
    classifySignResponse(200, {
      retcode: 0,
      message: "OK",
      data: { is_risk: true },
    }),
    "risk_control"
  );
});

test("the Risk endpoint's verification payload classifies as risk control (#49)", () => {
  // The verification demand rides along with retcode 0; without
  // recognizing the payload the answer would read as a success.
  assert.equal(
    classifyExchangeResponse(200, {
      retcode: 0,
      message: "OK",
      data: { gee_test_param: { should_pop_verify: true } },
    }),
    "risk_control"
  );
  // No demand in the payload: the same retcode is a plain success.
  assert.equal(
    classifyExchangeResponse(200, {
      retcode: 0,
      message: "OK",
      data: { gee_test_param: { should_pop_verify: false } },
    }),
    "success"
  );
  assert.equal(
    classifyExchangeResponse(200, { retcode: 0, message: "OK", data: {} }),
    "success"
  );
});

test("sign retcodes classify success, already done, and login loss", () => {
  const ok = (retcode, message = "") => ({ retcode, message, data: {} });
  assert.equal(classifySignResponse(200, ok(0, "OK")), "success");
  assert.equal(classifySignResponse(200, ok(-5003)), "already_done");
  assert.equal(classifySignResponse(200, ok(-100)), "not_logged_in");
  assert.equal(classifySignResponse(200, ok(-1)), "failed");
});

// ---------------------------------------------------------- schedule

test("the HoYoLAB day is the UTC+8 calendar date", () => {
  // 2026-01-01 15:59 UTC = 23:59 UTC+8, still Jan 1 there.
  assert.equal(hoyolabDateKey(new Date("2026-01-01T15:59:00Z")), "2026-01-01");
  // 2026-01-01 16:30 UTC = 2026-01-02 00:30 UTC+8 (01:30 JST).
  assert.equal(hoyolabDateKey(new Date("2026-01-01T16:30:00Z")), "2026-01-02");
});

test("the next check-in alarm is the next 01:05 JST", () => {
  const morning = new Date("2026-01-01T00:00:00Z"); // 09:00 JST
  assert.equal(
    nextCheckinAlarmTime(morning),
    new Date("2026-01-01T16:05:00Z").getTime() // Jan 2, 01:05 JST
  );
  const justAfter = new Date("2026-01-01T16:06:00Z"); // Jan 2, 01:06 JST
  assert.equal(
    nextCheckinAlarmTime(justAfter),
    new Date("2026-01-02T16:05:00Z").getTime() // Jan 3, 01:05 JST
  );
  const exactly = new Date("2026-01-01T16:05:00Z"); // Jan 2, 01:05 JST sharp
  assert.equal(
    nextCheckinAlarmTime(exactly),
    new Date("2026-01-02T16:05:00Z").getTime()
  );
});

test("check-in is due only when today's HoYoLAB day is unclaimed", () => {
  const now = new Date("2026-01-15T03:00:00Z");
  assert.equal(isCheckinDue({}, "genshin", now), true);
  assert.equal(
    isCheckinDue(
      { checkin: { genshin: { day: "2026-01-15", outcome: "success" } } },
      "genshin",
      now
    ),
    false
  );
  assert.equal(
    isCheckinDue(
      { checkin: { genshin: { day: "2026-01-14", outcome: "success" } } },
      "genshin",
      now
    ),
    true
  );
});

// ---------------------------------------------------------- settings & log

test("settings normalize to the split defaults", () => {
  assert.deepEqual(normalizeAutoSettings(undefined), defaultAutoSettings());
  assert.deepEqual(normalizeAutoSettings("junk"), defaultAutoSettings());
  assert.deepEqual(
    normalizeAutoSettings({ enabled: true, games: { zzz: false } }),
    {
      enabled: true,
      // Legacy save without codesEnabled: the single switch drove
      // both cycles, so it carries over as the fallback.
      codesEnabled: true,
      games: {
        genshin: true,
        starrail: true,
        zzz: false,
        petitplanet: true,
        honkai3rd: true,
      },
    }
  );
  assert.deepEqual(
    enabledGameIds({
      enabled: true,
      games: {
        genshin: true,
        starrail: false,
        zzz: true,
        petitplanet: true,
        honkai3rd: true,
      },
    }),
    ["genshin", "zzz", "petitplanet", "honkai3rd"]
  );
});

test("check-in defaults on and code redemption defaults off (#52)", () => {
  // Nothing saved (fresh install / reinstall): check-in runs,
  // code redemption does not.
  const fresh = normalizeAutoSettings(undefined);
  assert.equal(fresh.enabled, true);
  assert.equal(fresh.codesEnabled, false);
  assert.deepEqual(enabledGameIds(fresh), [...AUTO_GAME_IDS]);
  assert.deepEqual(codeEnabledGameIds(fresh), []);

  // An explicit OFF saved before the split stays off for both
  // cycles — the new default never overrides a saved value.
  const savedOff = normalizeAutoSettings({ enabled: false });
  assert.equal(savedOff.enabled, false);
  assert.equal(savedOff.codesEnabled, false);
  assert.deepEqual(enabledGameIds(savedOff), []);
  assert.deepEqual(codeEnabledGameIds(savedOff), []);

  // A legacy ON save keeps both cycles on via the fallback.
  const savedOn = normalizeAutoSettings({ enabled: true });
  assert.equal(savedOn.enabled, true);
  assert.equal(savedOn.codesEnabled, true);
  assert.deepEqual(codeEnabledGameIds(savedOn), [...AUTO_GAME_IDS]);

  // Once split values are saved, each switch stands on its own.
  const codesOnly = normalizeAutoSettings({
    enabled: false,
    codesEnabled: true,
  });
  assert.deepEqual(enabledGameIds(codesOnly), []);
  assert.deepEqual(codeEnabledGameIds(codesOnly), [...AUTO_GAME_IDS]);
  const checkinOnly = normalizeAutoSettings({
    enabled: true,
    codesEnabled: false,
  });
  assert.deepEqual(enabledGameIds(checkinOnly), [...AUTO_GAME_IDS]);
  assert.deepEqual(codeEnabledGameIds(checkinOnly), []);
});

test("the Petit Planet table entry carries the verified values (#38)", () => {
  assert.deepEqual(AUTO_GAMES.petitplanet, {
    id: "petitplanet",
    label: "プチプラネット",
    codesGame: "hyg",
    gameBiz: "hyg_global",
    exchangeUrl:
      "https://hyg-sdk-os.hoyoverse.com/common/apicdkey/api/webExchangeCdkeyRisk",
    // The Risk endpoint is posted to, not queried (#49).
    exchangeMethod: "POST",
    signUrl: "https://sg-act-public-api.hoyolab.com/event/luna/hyg/os/sign",
    actId: "e202611201450041",
    // No level gate for code redemption (#47).
    minRedeemLevel: 0,
    signHeaders: { "x-rpc-signgame": "hyg" },
  });
});

test("only the Risk endpoint's game exchanges by POST (#49)", () => {
  assert.equal(exchangeMethodFor(AUTO_GAMES.petitplanet), "POST");
  assert.equal(exchangeMethodFor(AUTO_GAMES.genshin), "GET");
  assert.equal(exchangeMethodFor(AUTO_GAMES.starrail), "GET");
  assert.equal(exchangeMethodFor(AUTO_GAMES.zzz), "GET");
  assert.equal(exchangeMethodFor(AUTO_GAMES.honkai3rd), "GET");
  assert.equal(exchangeMethodFor(undefined), "GET");
  assert.equal(exchangeMethodFor({ exchangeMethod: "post" }), "GET");
});

test("the Honkai Impact 3rd entry is check-in-only on the mani endpoint (#41)", () => {
  assert.deepEqual(AUTO_GAME_IDS, [
    "genshin",
    "starrail",
    "zzz",
    "petitplanet",
    "honkai3rd",
  ]);
  // No codesGame / exchangeUrl: HI3 codes redeem in-game only,
  // so there is nothing for the code cycle to call.
  assert.deepEqual(AUTO_GAMES.honkai3rd, {
    id: "honkai3rd",
    label: "崩壊3rd",
    gameBiz: "bh3_os",
    signUrl:
      "https://sg-public-api.hoyolab.com/event/mani/sign?act_id=e202110291205111",
    actId: "e202110291205111",
    signHeaders: { "x-rpc-signgame": "bh3" },
  });
  assert.equal(supportsCodeRedemption(AUTO_GAMES.honkai3rd), false);
  assert.equal(supportsCodeRedemption(AUTO_GAMES.genshin), true);
  assert.equal(supportsCodeRedemption(AUTO_GAMES.petitplanet), true);
  assert.equal(supportsCodeRedemption(undefined), false);
  assert.equal(supportsCodeRedemption({ codesGame: "x" }), false);
});

test("the run log is capped at the newest entries", () => {
  let log = [];
  for (let i = 0; i < 120; i += 1) {
    log = appendAutoLog(log, { at: i, kind: "redeem", outcome: "success" });
  }
  assert.equal(log.length, 100);
  assert.equal(log[0].at, 20);
  assert.equal(log.at(-1).at, 119);
});

// ---------------------------------------------------------- diagnostics & hints

test("failure details carry only the retcode and the message", () => {
  assert.equal(
    describeFailureDetail({ retcode: -10035, message: "sign error", data: {} }),
    "retcode -10035: sign error"
  );
  assert.equal(describeFailureDetail({ retcode: -1 }), "retcode -1");
  assert.equal(describeFailureDetail({ message: "boom" }), "boom");
  assert.equal(describeFailureDetail({ retcode: 0, message: "OK" }), "retcode 0: OK");
});

test("failure details are empty without a retcode or a message", () => {
  assert.equal(describeFailureDetail(null), "");
  assert.equal(describeFailureDetail(undefined), "");
  assert.equal(describeFailureDetail("nope"), "");
  assert.equal(describeFailureDetail({}), "");
  assert.equal(describeFailureDetail({ data: { gt: "x" } }), "");
  assert.equal(describeFailureDetail({ retcode: "0", message: 42 }), "");
});

test("failure details truncate and sanitize the message", () => {
  const long = "x".repeat(100);
  assert.equal(
    describeFailureDetail({ retcode: -1, message: long }),
    `retcode -1: ${"x".repeat(60)}`
  );
  assert.equal(
    describeFailureDetail({ message: "a\nb\tc\u0007d" }),
    "abcd"
  );
  assert.equal(describeFailureDetail({ message: "  padded  " }), "padded");
});

test("outcome hints exist for the outcomes a beginner hits", () => {
  for (const outcome of [
    "failed",
    "not_logged_in",
    "risk_control",
    "rate_limited",
    "no_role",
    "fetch_failed",
  ]) {
    assert.notEqual(describeAutoOutcomeHint(outcome), "", outcome);
  }
  assert.equal(
    describeAutoOutcomeHint("not_logged_in"),
    "HoYoLAB にログインしてから開き直してください"
  );
  assert.equal(describeAutoOutcomeHint("success"), "");
  assert.equal(describeAutoOutcomeHint("already_done"), "");
  assert.equal(describeAutoOutcomeHint("something_unknown"), "");
});
