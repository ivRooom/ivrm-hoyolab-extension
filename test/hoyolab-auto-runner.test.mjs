import assert from "node:assert/strict";
import test from "node:test";
import { createAutoRunner } from "../src/lib/hoyolab-auto-runner.mjs";

// The runner with faked dependencies: an in-memory store, a URL
// router standing in for the official APIs and hoyo-codes, a fixed
// clock, and a sleep that only records its calls. This exercises
// the full cycles — gating, role discovery, spacing, idempotency,
// family blocking, and the risk-control latch — with no network.

const NOW = new Date("2026-01-15T03:00:00Z"); // 12:00 JST, 11:00 UTC+8

function makeHarness(options = {}) {
  const data = {
    settings: options.settings ?? {
      enabled: true,
      games: {
        genshin: true,
        starrail: true,
        zzz: true,
        petitplanet: true,
        honkai3rd: true,
      },
    },
    records: options.records ?? {},
    state: options.state ?? {},
    log: [],
    route: options.route ?? null,
  };
  const calls = { fetch: [], sleep: [], requests: [] };
  const codesByGame = options.codesByGame ?? { genshin: [], hkrpg: [], nap: [], hyg: [] };
  const rolesByBiz = options.rolesByBiz ?? {
    hk4e_global: [{ game_uid: "800000001", nickname: "旅人" }],
    hkrpg_global: [{ game_uid: "800000002", nickname: "開拓者" }],
    nap_global: [{ game_uid: "130000003", nickname: "プロキシ" }],
    hyg_global: [{ game_uid: "900000004", nickname: "探偵" }],
  };
  const exchangeResults = options.exchangeResults ?? {}; // code -> body or Error
  const signResults = options.signResults ?? {}; // sign url fragment -> body

  async function fetchJson(url, fetchOptions = {}) {
    calls.fetch.push(url);
    calls.requests.push({ url, options: fetchOptions });
    if (url.startsWith("https://hoyo-codes.seria.moe/codes")) {
      const game = new URL(url).searchParams.get("game");
      const codes = codesByGame[game];
      if (codes === null) throw new Error("network down");
      if (codes === undefined) return { status: 500, body: null };
      return {
        status: 200,
        body: {
          codes: codes.map((code, i) => ({
            id: i + 1,
            code,
            status: "OK",
            game,
            rewards: "",
          })),
          game,
        },
      };
    }
    if (url.includes("getAllRegions")) {
      const regions = options.regions ?? [{ name: "Asia", region: "os_asia" }];
      return {
        status: 200,
        body: { retcode: 0, data: { list: regions } },
      };
    }
    if (url.includes("getUserGameRolesByLtoken")) {
      const params = new URL(url).searchParams;
      const biz = params.get("game_biz");
      if (options.rolesByRegion) {
        const byRegion = options.rolesByRegion[biz] ?? {};
        return {
          status: 200,
          body: { retcode: 0, data: { list: byRegion[params.get("region")] ?? [] } },
        };
      }
      return {
        status: 200,
        body: { retcode: 0, data: { list: rolesByBiz[biz] ?? [] } },
      };
    }
    if (
      url.includes("webExchangeCdkeyHyl") ||
      url.includes("webExchangeCdkeyRisk")
    ) {
      // GET exchanges carry the code on the query string; the
      // POST (Risk) form carries it in the JSON body (#49).
      const code =
        new URL(url).searchParams.get("cdkey") ?? fetchOptions.body?.cdkey;
      const result = exchangeResults[code] ?? { retcode: 0, message: "OK", data: {} };
      if (result instanceof Error) throw result;
      // A {status, body} pair stands in for a raw answer (a
      // non-JSON error page, an HTTP error status, ...).
      if (typeof result.status === "number" && "body" in result) {
        return result;
      }
      return { status: 200, body: result };
    }
    if (url.includes("/sign")) {
      for (const [fragment, body] of Object.entries(signResults)) {
        if (url.includes(fragment)) return { status: 200, body };
      }
      return { status: 200, body: { retcode: 0, message: "OK", data: {} } };
    }
    throw new Error(`unexpected URL: ${url}`);
  }

  const runner = createAutoRunner({
    fetchJson,
    sleep: async (ms) => {
      calls.sleep.push(ms);
    },
    now: () => new Date(NOW),
    hasSession: async () => options.hasSession ?? true,
    loadData: async () => data,
    saveData: async (patch) => {
      Object.assign(data, patch);
    },
  });
  return { runner, data, calls };
}

const exchangeCalls = (calls) =>
  calls.fetch.filter((url) => url.includes("webExchangeCdkeyHyl"));
const exchangeRiskCalls = (calls) =>
  calls.fetch.filter((url) => url.includes("webExchangeCdkeyRisk"));
const signCalls = (calls) => calls.fetch.filter((url) => url.includes("/sign"));

// ---------------------------------------------------------- gating

test("nothing runs while the master switch is off", async () => {
  const { runner, calls } = makeHarness({
    settings: {
      enabled: false,
      games: {
        genshin: true,
        starrail: true,
        zzz: true,
        petitplanet: true,
        honkai3rd: true,
      },
    },
    codesByGame: { genshin: ["CODE1"], hkrpg: [], nap: [], hyg: [] },
  });
  const checkin = await runner.runCheckinCycle();
  const codes = await runner.runCodeCycle();
  assert.equal(checkin.ran, false);
  assert.equal(checkin.stopReason, "disabled");
  assert.equal(codes.ran, false);
  assert.equal(codes.stopReason, "disabled");
  assert.equal(calls.fetch.length, 0);
});

test("nothing runs while the portal holds the automation route (#63)", async () => {
  const { runner, calls, data } = makeHarness({
    route: { route: "server", fetchedAt: NOW.getTime() },
    codesByGame: { genshin: ["CODE1"], hkrpg: [], nap: [], hyg: [] },
  });
  const checkin = await runner.runCheckinCycle();
  const codes = await runner.runCodeCycle();
  assert.equal(checkin.ran, false);
  assert.equal(checkin.stopReason, "server_route");
  assert.equal(codes.ran, false);
  assert.equal(codes.stopReason, "server_route");
  assert.equal(calls.fetch.length, 0);
  // The member's own switches are never rewritten by the
  // stand-down: they apply again unchanged when the route
  // switches back.
  assert.equal(data.settings.enabled, true);
});

test("a manual run does not override the server route (#63)", async () => {
  const { runner, calls } = makeHarness({
    route: { route: "server", fetchedAt: NOW.getTime() },
  });
  const checkin = await runner.runCheckinCycle({ force: true });
  const codes = await runner.runCodeCycle({ force: true });
  assert.equal(checkin.stopReason, "server_route");
  assert.equal(codes.stopReason, "server_route");
  assert.equal(calls.fetch.length, 0);
});

test("the extension route and a missing route state run as before (#63)", async () => {
  for (const route of [{ route: "extension", fetchedAt: NOW.getTime() }, null]) {
    const { runner } = makeHarness({ route });
    const checkin = await runner.runCheckinCycle();
    assert.equal(checkin.ran, true);
  }
});

test("the split switches gate the two cycles independently (#52)", async () => {
  const games = {
    genshin: true,
    starrail: true,
    zzz: true,
    petitplanet: true,
    honkai3rd: true,
  };
  const codesByGame = { genshin: ["CODE1"], hkrpg: [], nap: [], hyg: [] };

  // Check-in on, code redemption off (the fresh-install defaults):
  // the code cycle stops at the gate without any fetch, while the
  // check-in cycle runs.
  const checkinOnly = makeHarness({
    settings: { enabled: true, codesEnabled: false, games },
    codesByGame,
  });
  const codes = await checkinOnly.runner.runCodeCycle();
  assert.equal(codes.ran, false);
  assert.equal(codes.stopReason, "disabled");
  assert.equal(checkinOnly.calls.fetch.length, 0);
  const checkin = await checkinOnly.runner.runCheckinCycle();
  assert.equal(checkin.ran, true);

  // The mirror image: check-in off, code redemption on.
  const codesOnly = makeHarness({
    settings: { enabled: false, codesEnabled: true, games },
    codesByGame,
  });
  const checkin2 = await codesOnly.runner.runCheckinCycle();
  assert.equal(checkin2.ran, false);
  assert.equal(checkin2.stopReason, "disabled");
  const codes2 = await codesOnly.runner.runCodeCycle();
  assert.equal(codes2.ran, true);
});

test("a missing session stops the run and is surfaced in state", async () => {
  const { runner, data, calls } = makeHarness({ hasSession: false });
  const summary = await runner.runCheckinCycle();
  assert.equal(summary.stopReason, "not_logged_in");
  assert.equal(data.state.sessionMissing, true);
  assert.equal(calls.fetch.length, 0);
  assert.equal(data.log.at(-1).outcome, "not_logged_in");
});

test("games turned off individually are never contacted", async () => {
  const { runner, calls } = makeHarness({
    settings: {
      enabled: true,
      games: { genshin: true, starrail: false, zzz: false, petitplanet: false },
    },
    codesByGame: { genshin: [], hkrpg: ["HSRCODE"], nap: ["ZZZCODE"], hyg: ["HYGCODE"] },
  });
  await runner.runCodeCycle();
  assert.equal(
    calls.fetch.some((url) => url.includes("game=hkrpg")),
    false
  );
  assert.equal(
    calls.fetch.some((url) => url.includes("game=nap")),
    false
  );
  assert.equal(
    calls.fetch.some((url) => url.includes("game=hyg")),
    false
  );
});

// ---------------------------------------------------------- check-in

test("check-in claims every enabled game once per HoYoLAB day", async () => {
  const { runner, data, calls } = makeHarness();
  const first = await runner.runCheckinCycle();
  assert.equal(first.ran, true);
  assert.equal(signCalls(calls).length, 5);
  assert.equal(data.state.checkin.genshin.day, "2026-01-15");
  assert.equal(data.state.checkin.genshin.outcome, "success");
  assert.equal(data.state.checkin.honkai3rd.outcome, "success");

  const second = await runner.runCheckinCycle();
  assert.equal(signCalls(calls).length, 5); // no new calls
  assert.equal(second.results.genshin, "already_done");
});

test("an already-claimed answer also marks the day as done", async () => {
  const { runner, data } = makeHarness({
    signResults: { "event/sol": { retcode: -5003, message: "already", data: {} } },
  });
  const summary = await runner.runCheckinCycle();
  assert.equal(summary.results.genshin, "already_done");
  assert.equal(data.state.checkin.genshin.day, "2026-01-15");
});

test("the ZZZ, Petit Planet and Honkai Impact 3rd check-ins send their signgame headers", async () => {
  const { runner, calls } = makeHarness();
  await runner.runCheckinCycle();
  const signRequests = calls.requests.filter(({ url }) => url.includes("/sign"));
  assert.equal(signRequests.length, 5);
  const zzz = signRequests.find(({ url }) => url.includes("luna/zzz"));
  assert.deepEqual(zzz.options.headers, { "x-rpc-signgame": "zzz" });
  assert.deepEqual(zzz.options.body, { act_id: "e202406031448091" });
  // Petit Planet signs on the sg-act-public-api host with its own
  // signgame value (#38).
  const petitplanet = signRequests.find(({ url }) => url.includes("luna/hyg"));
  assert.equal(
    petitplanet.url,
    "https://sg-act-public-api.hoyolab.com/event/luna/hyg/os/sign"
  );
  assert.deepEqual(petitplanet.options.headers, { "x-rpc-signgame": "hyg" });
  assert.deepEqual(petitplanet.options.body, { act_id: "e202611201450041" });
  // Honkai Impact 3rd signs on the mani endpoint (#41): the
  // act_id rides the query string (genshin.py's form) as well as
  // the shared JSON body, with the bh3 signgame header.
  const honkai3rd = signRequests.find(({ url }) => url.includes("event/mani"));
  assert.equal(
    honkai3rd.url,
    "https://sg-public-api.hoyolab.com/event/mani/sign?act_id=e202110291205111"
  );
  assert.deepEqual(honkai3rd.options.headers, { "x-rpc-signgame": "bh3" });
  assert.deepEqual(honkai3rd.options.body, { act_id: "e202110291205111" });
  for (const request of signRequests) {
    if (request === zzz || request === petitplanet || request === honkai3rd) {
      continue;
    }
    assert.equal(request.options.headers, undefined);
  }
});

test("a failed check-in logs the response detail", async () => {
  const { runner, data } = makeHarness({
    signResults: {
      "luna/zzz": { retcode: -10035, message: "sign error", data: {} },
    },
  });
  const summary = await runner.runCheckinCycle();
  assert.equal(summary.results.zzz, "failed");
  const entry = data.log.find(
    (logEntry) => logEntry.kind === "checkin" && logEntry.game === "zzz"
  );
  assert.equal(entry.outcome, "failed");
  assert.match(entry.detail, /-10035/);
  assert.equal(entry.detail, "retcode -10035: sign error");
  // Successful games carry no detail.
  const genshin = data.log.find(
    (logEntry) => logEntry.kind === "checkin" && logEntry.game === "genshin"
  );
  assert.equal(genshin.detail, undefined);
});

// ---------------------------------------------------------- codes

test("new codes are redeemed once, spaced by the safety gap", async () => {
  const { runner, data, calls } = makeHarness({
    codesByGame: { genshin: ["CODEAAA", "CODEBBB"], hkrpg: [], nap: [] },
  });
  const summary = await runner.runCodeCycle();
  assert.equal(summary.games.genshin.attempted, 2);
  assert.deepEqual(calls.sleep, [5500]);
  assert.equal(data.records.genshin.CODEAAA.outcome, "success");
  assert.equal(data.records.genshin.CODEBBB.outcome, "success");
  const exchanges = exchangeCalls(calls);
  assert.match(exchanges[0], /game_biz=hk4e_global/);
  assert.match(exchanges[0], /uid=800000001/);
  assert.match(exchanges[0], /region=os_asia/);

  const again = await runner.runCodeCycle();
  assert.equal(again.games.genshin.attempted, 0);
  assert.equal(exchangeCalls(calls).length, 2);
});

test("Petit Planet codes redeem through the hyg Risk endpoint (#38)", async () => {
  const { runner, data, calls } = makeHarness({
    settings: {
      enabled: true,
      games: { genshin: false, starrail: false, zzz: false, petitplanet: true },
    },
    codesByGame: { genshin: [], hkrpg: [], nap: [], hyg: ["PLANETCODE"] },
  });
  const summary = await runner.runCodeCycle();
  assert.equal(summary.games.petitplanet.attempted, 1);
  assert.equal(data.records.petitplanet.PLANETCODE.outcome, "success");
  const exchanges = exchangeRiskCalls(calls);
  assert.equal(exchanges.length, 1);
  // The Risk form posts to the bare endpoint — no query string —
  // with the fields the reference clients send in the JSON body
  // (genshin.py's redeem_code, #49).
  assert.equal(
    exchanges[0],
    "https://hyg-sdk-os.hoyoverse.com/common/apicdkey/api/webExchangeCdkeyRisk"
  );
  const request = calls.requests.find(({ url }) =>
    url.includes("webExchangeCdkeyRisk")
  );
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.body.game_biz, "hyg_global");
  assert.equal(request.options.body.cdkey, "PLANETCODE");
  assert.equal(request.options.body.uid, 900000004);
  assert.equal(request.options.body.region, "os_asia");
  assert.equal(request.options.body.lang, "ja");
  assert.equal(request.options.body.platform, "4");
  assert.equal(
    request.options.body.t,
    Math.floor(NOW.getTime() / 1000)
  );
  assert.match(
    request.options.body.device_uuid,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  );
  assert.equal(exchangeCalls(calls).length, 0);
});

test("Petit Planet codes redeem to a role below level 10 (#47)", async () => {
  const { runner, data, calls } = makeHarness({
    settings: {
      enabled: true,
      games: { genshin: false, starrail: false, zzz: false, petitplanet: true },
    },
    codesByGame: { genshin: [], hkrpg: [], nap: [], hyg: ["PLANETCODE"] },
    rolesByBiz: {
      hyg_global: [{ game_uid: "900000004", nickname: "探偵", level: 1 }],
    },
  });
  const summary = await runner.runCodeCycle();
  assert.equal(summary.games.petitplanet.attempted, 1);
  assert.equal(data.records.petitplanet.PLANETCODE.outcome, "success");
  const exchanges = exchangeRiskCalls(calls);
  assert.equal(exchanges.length, 1);
  const request = calls.requests.find(({ url }) =>
    url.includes("webExchangeCdkeyRisk")
  );
  assert.equal(request.options.body.uid, 900000004);
});

test("the code cycle skips the check-in-only Honkai Impact 3rd entirely (#41)", async () => {
  const { runner, data, calls } = makeHarness({
    settings: {
      enabled: true,
      games: {
        genshin: false,
        starrail: false,
        zzz: false,
        petitplanet: false,
        honkai3rd: true,
      },
    },
  });
  const summary = await runner.runCodeCycle();
  assert.equal(summary.ran, true);
  // No code feed, no role lookup, no exchange: HI3 has no web
  // redemption, so the cycle never contacts anything for it and
  // it gets no summary entry.
  assert.equal(calls.fetch.length, 0);
  assert.equal(summary.games.honkai3rd, undefined);
  assert.deepEqual(data.records, {});
});

test("a ZZZ family is closed by the first claim in the same cycle", async () => {
  const { runner, data, calls } = makeHarness({
    codesByGame: { genshin: [], hkrpg: [], nap: ["ZZZ25AAAA", "ZZZ25BBBB", "ZZZ26CCCC"] },
  });
  const summary = await runner.runCodeCycle();
  assert.equal(summary.games.zzz.attempted, 2);
  assert.equal(data.records.zzz.ZZZ25AAAA.outcome, "success");
  assert.equal(data.records.zzz.ZZZ25BBBB.outcome, "family_blocked");
  assert.equal(data.records.zzz.ZZZ26CCCC.outcome, "success");
  assert.equal(
    exchangeCalls(calls).some((url) => url.includes("ZZZ25BBBB")),
    false
  );
});

test("an unknown failure is retried once on the next cycle, then left", async () => {
  const results = { FLAKY: { retcode: -9999, message: "?", data: {} } };
  const { runner, data } = makeHarness({
    codesByGame: { genshin: ["FLAKY"], hkrpg: [], nap: [] },
    exchangeResults: results,
  });
  await runner.runCodeCycle();
  assert.equal(data.records.genshin.FLAKY.outcome, "failed");
  assert.equal(data.records.genshin.FLAKY.attempts, 1);

  await runner.runCodeCycle();
  assert.equal(data.records.genshin.FLAKY.attempts, 2);

  const third = await runner.runCodeCycle();
  assert.equal(third.games.genshin.attempted, 0);
});

test("a transport failure spends no redemption attempt (#49)", async () => {
  const { runner, data } = makeHarness({
    settings: {
      enabled: true,
      games: { genshin: false, starrail: false, zzz: false, petitplanet: true },
    },
    codesByGame: { genshin: [], hkrpg: [], nap: [], hyg: ["PLANETCODE"] },
    exchangeResults: { PLANETCODE: new Error("network down") },
  });
  await runner.runCodeCycle();
  assert.equal(data.records.petitplanet.PLANETCODE.outcome, "failed");
  assert.equal(data.records.petitplanet.PLANETCODE.attempts, 0);

  // The budget is untouched, so the code is planned again on
  // every following cycle instead of being stranded.
  const second = await runner.runCodeCycle();
  assert.equal(second.games.petitplanet.attempted, 1);
  const third = await runner.runCodeCycle();
  assert.equal(third.games.petitplanet.attempted, 1);
  assert.equal(data.records.petitplanet.PLANETCODE.attempts, 0);
});

test("a non-JSON exchange answer logs its HTTP status and spends no attempt (#49)", async () => {
  const { runner, data } = makeHarness({
    settings: {
      enabled: true,
      games: { genshin: false, starrail: false, zzz: false, petitplanet: true },
    },
    codesByGame: { genshin: [], hkrpg: [], nap: [], hyg: ["PLANETCODE"] },
    exchangeResults: { PLANETCODE: { status: 405, body: null } },
  });
  const summary = await runner.runCodeCycle();
  assert.equal(summary.games.petitplanet.outcomes.PLANETCODE, "failed");
  assert.equal(data.records.petitplanet.PLANETCODE.attempts, 0);
  const entry = data.log.find(
    (logEntry) => logEntry.kind === "redeem" && logEntry.code === "PLANETCODE"
  );
  assert.equal(entry.detail, "HTTP 405");
});

test("a Petit Planet verification demand latches as risk control (#49)", async () => {
  const { runner, data } = makeHarness({
    settings: {
      enabled: true,
      games: { genshin: false, starrail: false, zzz: false, petitplanet: true },
    },
    codesByGame: { genshin: [], hkrpg: [], nap: [], hyg: ["PLANETCODE"] },
    exchangeResults: {
      PLANETCODE: {
        retcode: 0,
        message: "OK",
        data: { gee_test_param: { should_pop_verify: true } },
      },
    },
  });
  const summary = await runner.runCodeCycle();
  assert.equal(summary.stopReason, "risk_control");
  assert.equal(data.state.riskControl.game, "petitplanet");
  // Not a success: the code is not recorded as redeemed.
  assert.equal(data.records.petitplanet?.PLANETCODE, undefined);
});

test("a failed redemption logs the detail, outcomes stay plain strings", async () => {
  const { runner, data } = makeHarness({
    codesByGame: { genshin: ["FLAKY"], hkrpg: [], nap: [] },
    exchangeResults: { FLAKY: { retcode: -9999, message: "mystery", data: {} } },
  });
  const summary = await runner.runCodeCycle();
  assert.equal(summary.games.genshin.outcomes.FLAKY, "failed");
  const entry = data.log.find(
    (logEntry) => logEntry.kind === "redeem" && logEntry.code === "FLAKY"
  );
  assert.equal(entry.detail, "retcode -9999: mystery");
});

test("a failed code fetch skips the game without recording anything", async () => {
  const { runner, data } = makeHarness({
    codesByGame: { genshin: null, hkrpg: [], nap: [] },
  });
  const summary = await runner.runCodeCycle();
  assert.equal(summary.games.genshin.fetchFailed, true);
  assert.equal(data.records.genshin, undefined);
  assert.equal(data.log.at(-1).outcome, "fetch_failed");
});

test("a game without a character is skipped with a log entry", async () => {
  const { runner, data, calls } = makeHarness({
    codesByGame: { genshin: ["CODEAAA"], hkrpg: [], nap: [] },
    rolesByBiz: { hk4e_global: [] },
  });
  const summary = await runner.runCodeCycle();
  assert.equal(summary.games.genshin.noRole, true);
  assert.equal(exchangeCalls(calls).length, 0);
  assert.equal(
    data.log.some((entry) => entry.outcome === "no_role"),
    true
  );
});

test("terminal answers are recorded and never retried", async () => {
  const { runner, data } = makeHarness({
    codesByGame: { genshin: ["OLDCODE", "GONECODE"], hkrpg: [], nap: [] },
    exchangeResults: {
      OLDCODE: { retcode: -2017, message: "already", data: {} },
      GONECODE: { retcode: -2001, message: "expired", data: {} },
    },
  });
  await runner.runCodeCycle();
  assert.equal(data.records.genshin.OLDCODE.outcome, "already_used");
  assert.equal(data.records.genshin.GONECODE.outcome, "expired");
  const again = await runner.runCodeCycle();
  assert.equal(again.games.genshin.attempted, 0);
});

test("the destination is the highest-level role across regions (#37)", async () => {
  const { runner, data, calls } = makeHarness({
    settings: { enabled: true, games: { genshin: true, starrail: false, zzz: false } },
    codesByGame: { genshin: ["CODEAAA"], hkrpg: [], nap: [] },
    regions: [
      { name: "America", region: "os_usa" },
      { name: "Asia", region: "os_asia" },
    ],
    rolesByRegion: {
      hk4e_global: {
        os_usa: [{ game_uid: "600000001", nickname: "sub", level: 3 }],
        os_asia: [{ game_uid: "800000001", nickname: "main", level: 56 }],
      },
    },
  });
  const summary = await runner.runCodeCycle();
  assert.equal(summary.games.genshin.attempted, 1);
  const exchanges = exchangeCalls(calls);
  assert.equal(exchanges.length, 1);
  assert.match(exchanges[0], /uid=800000001/);
  assert.match(exchanges[0], /region=os_asia/);
  assert.equal(data.state.roles.genshin.level, 56);
});

test("no exchange is sent when every role is below level 10 (#37)", async () => {
  const { runner, calls } = makeHarness({
    settings: { enabled: true, games: { genshin: true, starrail: false, zzz: false } },
    codesByGame: { genshin: ["CODEAAA"], hkrpg: [], nap: [] },
    regions: [{ name: "America", region: "os_usa" }],
    rolesByRegion: {
      hk4e_global: {
        os_usa: [{ game_uid: "600000001", nickname: "sub", level: 3 }],
      },
    },
  });
  const summary = await runner.runCodeCycle();
  assert.equal(summary.games.genshin.noRole, true);
  assert.equal(exchangeCalls(calls).length, 0);
});

test("a level_insufficient record from an older build is retried (#37)", async () => {
  const { runner, data } = makeHarness({
    settings: { enabled: true, games: { genshin: true, starrail: false, zzz: false } },
    codesByGame: { genshin: ["RETRYME"], hkrpg: [], nap: [] },
    records: {
      genshin: {
        RETRYME: { outcome: "level_insufficient", at: 1, attempts: 1 },
      },
    },
    rolesByBiz: {
      hk4e_global: [{ game_uid: "800000001", nickname: "main", level: 56 }],
    },
  });
  const summary = await runner.runCodeCycle();
  assert.equal(summary.games.genshin.attempted, 1);
  assert.equal(data.records.genshin.RETRYME.outcome, "success");
});

test("level_insufficient retries stop at the attempt limit (#37)", async () => {
  const { runner, data } = makeHarness({
    settings: { enabled: true, games: { genshin: true, starrail: false, zzz: false } },
    codesByGame: { genshin: ["LOWCODE"], hkrpg: [], nap: [] },
    exchangeResults: {
      LOWCODE: { retcode: -2011, message: "level", data: {} },
    },
    rolesByBiz: {
      hk4e_global: [{ game_uid: "800000001", nickname: "main", level: 56 }],
    },
  });
  await runner.runCodeCycle();
  assert.equal(data.records.genshin.LOWCODE.attempts, 1);
  await runner.runCodeCycle();
  assert.equal(data.records.genshin.LOWCODE.attempts, 2);
  await runner.runCodeCycle();
  assert.equal(data.records.genshin.LOWCODE.attempts, 3);
  const fourth = await runner.runCodeCycle();
  assert.equal(fourth.games.genshin.attempted, 0);
});

test("a stale cached role without a level is looked up again (#37)", async () => {
  const { runner, data, calls } = makeHarness({
    settings: { enabled: true, games: { genshin: true, starrail: false, zzz: false } },
    codesByGame: { genshin: ["CODEAAA"], hkrpg: [], nap: [] },
    state: {
      roles: {
        genshin: { uid: "600000001", region: "os_usa", nickname: "sub", at: 1 },
      },
    },
    rolesByBiz: {
      hk4e_global: [{ game_uid: "800000001", nickname: "main", level: 56 }],
    },
  });
  await runner.runCodeCycle();
  const exchanges = exchangeCalls(calls);
  assert.equal(exchanges.length, 1);
  assert.match(exchanges[0], /uid=800000001/);
  assert.equal(data.state.roles.genshin.uid, "800000001");
});

// ---------------------------------------------------------- risk control

test("a risk-control answer latches the stop until a manual run", async () => {
  const results = {
    FIRSTCODE: {
      retcode: -3101,
      message: "risk",
      data: { gt: "x", challenge: "y" },
    },
  };
  const { runner, data, calls } = makeHarness({
    codesByGame: { genshin: ["FIRSTCODE"], hkrpg: ["HSRCODE"], nap: [] },
    exchangeResults: results,
  });
  const summary = await runner.runCodeCycle();
  assert.equal(summary.stopReason, "risk_control");
  assert.equal(data.state.riskControl.game, "genshin");
  // The starrail code was never attempted after the stop.
  assert.equal(
    exchangeCalls(calls).some((url) => url.includes("HSRCODE")),
    false
  );

  const blocked = await runner.runCodeCycle();
  assert.equal(blocked.stopReason, "risk_control");
  assert.equal(blocked.ran, false);

  // The user verifies manually, then presses "run now": the latch
  // clears and the same code goes through.
  results.FIRSTCODE = { retcode: 0, message: "OK", data: {} };
  const forced = await runner.runCodeCycle({ force: true });
  assert.equal(forced.ran, true);
  assert.equal(data.state.riskControl, null);
  assert.equal(data.records.genshin.FIRSTCODE.outcome, "success");
});
