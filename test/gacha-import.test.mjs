import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  GACHA_IMPORT_GAMES,
  GACHA_IMPORT_GAME_IDS,
  GACHA_IMPORT_MESSAGE_TYPE,
  buildGenAuthKeyBody,
  buildPortalGachaUrl,
  describeGachaImportResult,
  isGachaImportGameId,
  parseGachaImportMessage,
  parseGenAuthKeyResponse,
  selectGachaImportRole,
} from "../src/lib/gacha-import.mjs";

// The pure handover logic for the one-click gacha import (#57):
// which games take part, how the issuance request and answer are
// shaped, and where the key may travel (the portal tab's fragment
// only — never storage, never a request to the portal server).

test("only genshin and zzz take part; star rail stays on the paste flow", () => {
  assert.deepEqual(GACHA_IMPORT_GAME_IDS, ["genshin", "zzz"]);
  assert.equal(isGachaImportGameId("genshin"), true);
  assert.equal(isGachaImportGameId("zzz"), true);
  assert.equal(isGachaImportGameId("starrail"), false);
  assert.equal(isGachaImportGameId("honkai3rd"), false);
  assert.equal(isGachaImportGameId(""), false);
  assert.equal(isGachaImportGameId(null), false);
});

test("the game table carries the account biz and the portal paths", () => {
  assert.equal(GACHA_IMPORT_GAMES.genshin.gameBiz, "hk4e_global");
  assert.equal(GACHA_IMPORT_GAMES.genshin.portalPath, "/games/genshin");
  assert.equal(GACHA_IMPORT_GAMES.zzz.gameBiz, "nap_global");
  assert.equal(GACHA_IMPORT_GAMES.zzz.portalPath, "/games/zzz");
});

test("the popup message is shape-checked", () => {
  assert.deepEqual(
    parseGachaImportMessage({
      type: GACHA_IMPORT_MESSAGE_TYPE,
      gameId: "genshin",
    }),
    { gameId: "genshin" }
  );
  assert.equal(
    parseGachaImportMessage({
      type: GACHA_IMPORT_MESSAGE_TYPE,
      gameId: "starrail",
    }),
    null
  );
  assert.equal(parseGachaImportMessage({ type: "auto:runNow" }), null);
  assert.equal(parseGachaImportMessage(null), null);
});

test("the issuance body follows the reference client's form", () => {
  const body = buildGenAuthKeyBody(GACHA_IMPORT_GAMES.genshin, {
    uid: "800123456",
    region: "os_asia",
  });
  assert.deepEqual(body, {
    game_biz: "hk4e_global",
    game_uid: 800123456,
    region: "os_asia",
    auth_appid: "webview_gacha",
  });
});

test("the issuance answer classifies ok / expired / no role / failed", () => {
  assert.deepEqual(
    parseGenAuthKeyResponse(200, {
      retcode: 0,
      data: { authkey: "key-1" },
    }),
    { kind: "ok", authkey: "key-1" }
  );
  assert.deepEqual(parseGenAuthKeyResponse(200, { retcode: -100 }), {
    kind: "credential_expired",
  });
  assert.deepEqual(parseGenAuthKeyResponse(200, { retcode: 1016 }), {
    kind: "no_role",
  });
  assert.deepEqual(parseGenAuthKeyResponse(200, { retcode: -1 }), {
    kind: "failed",
    retcode: -1,
  });
  // A success retcode without a key is a failure, never an ok.
  assert.deepEqual(parseGenAuthKeyResponse(200, { retcode: 0, data: {} }), {
    kind: "failed",
    retcode: 0,
  });
  assert.deepEqual(parseGenAuthKeyResponse(500, null), {
    kind: "failed",
    retcode: null,
  });
});

test("role selection takes the most developed character, no level gate", () => {
  const low = { uid: "1", region: "os_asia", level: 12 };
  const high = { uid: "2", region: "os_usa", level: 57 };
  assert.equal(selectGachaImportRole([low, high]), high);
  assert.equal(selectGachaImportRole([low]), low);
  // A level-1 character is still selectable: history import has no
  // minimum level (code redemption's gate does not apply here).
  const rookie = { uid: "3", region: "os_asia", level: 1 };
  assert.equal(selectGachaImportRole([rookie]), rookie);
  assert.equal(selectGachaImportRole([]), null);
  assert.equal(selectGachaImportRole([{ region: "os_asia" }]), null);
});

test("the portal URL carries the key in the fragment only", () => {
  const url = buildPortalGachaUrl("genshin", "ab+c/d==");
  assert.equal(
    url,
    "https://member.ivrm.jp/games/genshin#gacha_authkey=ab%2Bc%2Fd%3D%3D"
  );
  // The key must not appear in the part that reaches the server.
  assert.equal(url.split("#")[0].includes("ab"), false);
  assert.equal(buildPortalGachaUrl("starrail", "key"), null);
  assert.equal(buildPortalGachaUrl("genshin", ""), null);
  assert.equal(buildPortalGachaUrl("genshin", null), null);
});

test("the popup wording covers every worker answer", () => {
  assert.equal(describeGachaImportResult({ ok: true }).kind, "ok");
  for (const reason of [
    "no_session",
    "credential_expired",
    "no_role",
    "unsupported",
    "failed",
  ]) {
    const view = describeGachaImportResult({ ok: false, reason });
    assert.equal(view.kind, "ng", reason);
    assert.ok(view.text.length > 0, reason);
  }
  // An expired login tells the member to log in again.
  assert.match(
    describeGachaImportResult({ ok: false, reason: "credential_expired" })
      .text,
    /ログインし直して/
  );
  assert.match(
    describeGachaImportResult({ ok: false, reason: "no_session" }).text,
    /ログインし直して/
  );
});

test("the key is never written to extension storage", async () => {
  const background = await readFile(
    new URL("../src/background.js", import.meta.url),
    "utf8"
  );
  const handlerStart = background.indexOf("handleGachaImport");
  const handler = background.slice(handlerStart);
  assert.ok(handlerStart > 0);
  assert.equal(handler.includes("chrome.storage"), false);
  assert.equal(handler.includes("appendAutoLog"), false);
});
