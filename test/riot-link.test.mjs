import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  RIOT_LINK_BRIDGE_EVENT_TYPE,
  RIOT_LINK_MESSAGE_TYPE,
  RIOT_LINK_PAGE_URL,
  RIOT_LINK_RECORD_KEY,
  RIOT_PAIRING_EXCHANGE_URL,
  buildRiotLinkLogEntry,
  buildRiotLinkRecord,
  createRiotLinkHandler,
  describeRiotExchangeResult,
  extractRiotId,
  isRiotLinkPageUrl,
  parseRiotLinkBridgeDetail,
  parseRiotLinkRecord,
  parseRiotLinkTokenMessage,
} from "../src/lib/riot-link.mjs";

// VALORANT store auto-link (ivrm-web #2841 / S10-8). The bridge
// contract is shared with the portal (ivrm-web's
// member-valorant-store-link-model), so the detail/message
// validation, the page-URL gate, the exchange result wording and
// the handler's fail-closed order (token shape → Riot session →
// exchange) are all pinned here with fakes, like the HoYoLAB
// auto-link suite.

const TOKEN = "cGF5bG9hZA.c2lnbmF0dXJl";
const EXPIRES_AT = "2026-12-15T00:10:00.000Z";

test("bridge detail: only the exact contract shape passes", () => {
  assert.deepEqual(
    parseRiotLinkBridgeDetail({
      version: 1,
      pairingToken: TOKEN,
      expiresAt: EXPIRES_AT,
    }),
    { pairingToken: TOKEN, expiresAt: EXPIRES_AT }
  );
  assert.deepEqual(
    parseRiotLinkBridgeDetail({
      version: 1,
      pairingToken: TOKEN,
      expiresAt: null,
    }),
    { pairingToken: TOKEN, expiresAt: null }
  );
  assert.equal(
    parseRiotLinkBridgeDetail({
      version: 2,
      pairingToken: TOKEN,
      expiresAt: EXPIRES_AT,
    }),
    null
  );
  assert.equal(
    parseRiotLinkBridgeDetail({
      version: 1,
      pairingToken: "no-dot",
      expiresAt: EXPIRES_AT,
    }),
    null
  );
  assert.equal(
    parseRiotLinkBridgeDetail({
      version: 1,
      pairingToken: TOKEN,
      expiresAt: 42,
    }),
    null
  );
  assert.equal(parseRiotLinkBridgeDetail(null), null);
  assert.equal(parseRiotLinkBridgeDetail("token"), null);
});

test("token message: only the riot-link type with a shaped token passes", () => {
  assert.deepEqual(
    parseRiotLinkTokenMessage({
      type: RIOT_LINK_MESSAGE_TYPE,
      pairingToken: TOKEN,
      expiresAt: EXPIRES_AT,
    }),
    { pairingToken: TOKEN }
  );
  assert.equal(
    parseRiotLinkTokenMessage({
      type: "autoLink:pairingToken",
      pairingToken: TOKEN,
    }),
    null
  );
  assert.equal(
    parseRiotLinkTokenMessage({
      type: RIOT_LINK_MESSAGE_TYPE,
      pairingToken: "broken",
    }),
    null
  );
  assert.equal(parseRiotLinkTokenMessage(null), null);
});

test("page url: only the portal VALORANT page passes", () => {
  assert.equal(isRiotLinkPageUrl(RIOT_LINK_PAGE_URL), true);
  assert.equal(
    isRiotLinkPageUrl("https://member.ivrm.jp/games/valorant?x=1"),
    true
  );
  assert.equal(
    isRiotLinkPageUrl("https://member.ivrm.jp/profile/hoyolab-link"),
    false
  );
  assert.equal(
    isRiotLinkPageUrl("https://member.ivrm.jp.evil.example/games/valorant"),
    false
  );
  assert.equal(isRiotLinkPageUrl(undefined), false);
  assert.equal(isRiotLinkPageUrl(42), false);
});

test("riot id: present only on a successful exchange", () => {
  assert.equal(
    extractRiotId(200, {
      registered: true,
      riotIdName: "Fixture",
      riotIdTag: "JP1",
    }),
    "Fixture#JP1"
  );
  assert.equal(extractRiotId(200, { registered: true }), null);
  assert.equal(
    extractRiotId(200, { registered: true, riotIdName: " ", riotIdTag: "JP1" }),
    null
  );
  assert.equal(
    extractRiotId(401, {
      registered: true,
      riotIdName: "Fixture",
      riotIdTag: "JP1",
    }),
    null
  );
  assert.equal(extractRiotId(200, null), null);
});

test("describe: each exchange outcome maps to its own message", () => {
  assert.equal(describeRiotExchangeResult(200, { registered: true }).ok, true);
  assert.equal(describeRiotExchangeResult(200, { registered: false }).ok, false);
  assert.match(describeRiotExchangeResult(401, {}).message, /期限切れ/);
  assert.match(describeRiotExchangeResult(409, {}).message, /別のメンバー/);
  assert.match(
    describeRiotExchangeResult(422, { error: "riot_auth_expired" }).message,
    /ログインが切れています/
  );
  assert.match(
    describeRiotExchangeResult(422, { error: "invalid_input" }).message,
    /揃っていません/
  );
  assert.match(describeRiotExchangeResult(404, {}).message, /メンバー情報/);
  assert.match(describeRiotExchangeResult(503, {}).message, /利用できません/);
  assert.equal(describeRiotExchangeResult(500, {}).ok, false);
});

function makeHandler({
  cookie = "ccid=jp; clid=a; asid=b; csid=c; ssid=d",
  exchange,
} = {}) {
  const calls = [];
  const handler = createRiotLinkHandler({
    fetchJson: async (url, options) => {
      calls.push({ url, options });
      if (exchange) return exchange(url, options);
      return {
        status: 200,
        body: {
          registered: true,
          riotIdName: "Fixture",
          riotIdTag: "JP1",
        },
      };
    },
    getCookieString: async () => cookie,
    now: () => 1_767_000_000_000,
  });
  return { handler, calls };
}

test("handler: success exchanges the token and returns the link record", async () => {
  const { handler, calls } = makeHandler();
  const result = await handler(TOKEN);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, RIOT_PAIRING_EXCHANGE_URL);
  assert.equal(
    calls[0].url,
    "https://api.ivrm.jp/valorant-store-pairing/exchange"
  );
  assert.deepEqual(calls[0].options, {
    method: "POST",
    body: {
      pairingToken: TOKEN,
      cookie: "ccid=jp; clid=a; asid=b; csid=c; ssid=d",
    },
  });
  assert.deepEqual(result, {
    ok: true,
    message: "連携しました。ポータルでストアが表示されます。",
    riotId: "Fixture#JP1",
    linkedAt: 1_767_000_000_000,
  });
});

test("handler: no Riot session fails before any request", async () => {
  const { handler, calls } = makeHandler({ cookie: null });
  const result = await handler(TOKEN);
  assert.equal(calls.length, 0);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no_session");
});

test("handler: a malformed token fails before any request", async () => {
  const { handler, calls } = makeHandler();
  const result = await handler("not-a-token");
  assert.equal(calls.length, 0);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "invalid_token");
});

test("handler: exchange failures carry the mapped message", async () => {
  const { handler } = makeHandler({
    exchange: async () => ({ status: 422, body: { error: "riot_auth_expired" } }),
  });
  const result = await handler(TOKEN);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "exchange_failed");
  assert.equal(result.status, 422);
  assert.match(result.message, /ログインが切れています/);
});

test("handler: a network error is classified, not thrown", async () => {
  const { handler } = makeHandler({
    exchange: async () => {
      throw new Error("offline");
    },
  });
  const result = await handler(TOKEN);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "network");
});

test("link record: built only from a success and round-trips", () => {
  assert.equal(RIOT_LINK_RECORD_KEY, "riotLinkRecord");
  const record = buildRiotLinkRecord({
    ok: true,
    linkedAt: 1_767_000_000_000,
    riotId: "Fixture#JP1",
  });
  assert.deepEqual(record, {
    linkedAt: 1_767_000_000_000,
    riotId: "Fixture#JP1",
  });
  assert.deepEqual(parseRiotLinkRecord(record), record);
  assert.equal(buildRiotLinkRecord({ ok: false }), null);
  assert.equal(buildRiotLinkRecord({ ok: true, linkedAt: 0 }), null);
  assert.equal(parseRiotLinkRecord(null), null);
  assert.equal(parseRiotLinkRecord({ linkedAt: "now" }), null);
  assert.equal(
    parseRiotLinkRecord({ linkedAt: 1, riotId: 42 }),
    null
  );
});

test("log entry: success and failure in the popup log's shape", () => {
  assert.deepEqual(buildRiotLinkLogEntry({ ok: true }, 123), {
    at: 123,
    kind: "system",
    outcome: "success",
    detail: "VALORANT ストア連携（自動）でポータルと連携しました",
  });
  assert.deepEqual(buildRiotLinkLogEntry({ ok: false }, 456), {
    at: 456,
    kind: "system",
    outcome: "failed",
    detail: "VALORANT ストア連携（自動）に失敗しました",
  });
});

// One-button popup layout (ivrm-web #2931 / S10-16): the VALORANT
// section shows only the state line and the button that opens the
// portal; the pairing-code entry is not part of the standard flow
// and lives in the developer section's fold, with its popup-side
// exchange wiring intact.
test("popup: the VALORANT section is one button, code entry sits in the developer fold", async () => {
  const html = await readFile(
    new URL("../src/popup.html", import.meta.url),
    "utf8"
  );
  const mainLabel = html.indexOf(">VALORANT ストア連携</div>");
  const devLabel = html.indexOf(">VALORANT ストア連携（開発用）</div>");
  assert.ok(mainLabel >= 0);
  assert.ok(devLabel > mainLabel);

  // The standard section has the portal button and the state
  // line, and no code entry.
  const mainSection = html.slice(mainLabel, devLabel);
  assert.ok(mainSection.includes('id="riot-link-open"'));
  assert.ok(mainSection.includes("ポータルで連携する"));
  assert.ok(mainSection.includes('id="riot-link-state"'));
  assert.ok(!mainSection.includes("riot-pairing-token"));
  assert.ok(!mainSection.includes("riot-code-toggle"));

  // The code entry fold exists once, after the developer label.
  const codeToggle = html.indexOf('id="riot-code-toggle"');
  assert.ok(codeToggle > devLabel);
  assert.ok(html.includes("ペアリングコードで連携（開発者向け）"));
  const codeBox = html.slice(codeToggle);
  assert.ok(codeBox.includes('id="riot-pairing-token"'));
  assert.ok(codeBox.includes('id="riot-link-button"'));

  // The popup script still wires the moved fold and its exchange.
  const popup = await readFile(
    new URL("../src/popup.js", import.meta.url),
    "utf8"
  );
  assert.ok(popup.includes('getElementById("riot-code-toggle")'));
  assert.ok(popup.includes('getElementById("riot-pairing-token")'));
  assert.ok(popup.includes('getElementById("riot-link-button")'));
  assert.ok(popup.includes('getElementById("riot-link-open")'));
});

// The content script cannot import this module, so its inline
// validation is pinned to the same contract by source: same event
// name, same message type, same version, same token pattern, and
// the manifest registers it for the VALORANT page only.
test("content script and manifest stay pinned to the bridge contract", async () => {
  const script = await readFile(
    new URL("../src/riot-link-content.js", import.meta.url),
    "utf8"
  );
  assert.ok(script.includes(`"${RIOT_LINK_BRIDGE_EVENT_TYPE}"`));
  assert.ok(script.includes(`"${RIOT_LINK_MESSAGE_TYPE}"`));
  assert.ok(script.includes("version !== BRIDGE_VERSION"));
  assert.ok(script.includes("/^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$/"));

  const manifest = JSON.parse(
    await readFile(new URL("../manifest.json", import.meta.url), "utf8")
  );
  const entry = manifest.content_scripts.find((candidate) =>
    candidate.js.includes("src/riot-link-content.js")
  );
  assert.deepEqual(entry, {
    js: ["src/riot-link-content.js"],
    matches: ["https://member.ivrm.jp/games/valorant*"],
    run_at: "document_idle",
  });
});
