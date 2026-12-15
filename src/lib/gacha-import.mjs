// One-click gacha (wish / warp / signal) history import (#57).
//
// The flow: the popup asks the background worker to issue a fresh
// authkey from the browser's live HoYoLAB session
// (genAuthKeyByCookieToken, the same endpoint genshin.py uses),
// then opens the portal's gacha panel with the key in the URL
// fragment (#gacha_authkey=..., portal #2300 / #2842). The portal
// prefills its import form from the fragment and clears it at once;
// the member presses the import button there, and the portal's
// existing pipeline stores the pulls. The key is never written to
// chrome.storage, never logged, and never sent anywhere except the
// HoYoLAB issuance call itself and the fragment of the tab the
// member watches open.
//
// Star Rail is deliberately absent: keys issued from a cookie are
// rejected by its history API with retcode -100 (measured
// 2026-12-15, portal #2843), so it keeps the portal's paste flow
// until that is understood. ZZZ is included — issuance succeeds —
// with its zero-pull measurement tracked in portal #2844.

import { AUTO_GAMES, selectRedeemRole } from "./hoyolab-auto.mjs";

export const GACHA_IMPORT_MESSAGE_TYPE = "gacha:import";

export const GEN_AUTHKEY_URL =
  "https://api-account-os.hoyoverse.com/binding/api/genAuthKeyByCookieToken";

export const PORTAL_BASE_URL = "https://member.ivrm.jp";

export const GACHA_IMPORT_GAME_IDS = ["genshin", "zzz"];

const PORTAL_GACHA_PATHS = {
  genshin: "/games/genshin",
  zzz: "/games/zzz",
};

export const GACHA_IMPORT_GAMES = Object.fromEntries(
  GACHA_IMPORT_GAME_IDS.map((id) => [
    id,
    {
      id,
      label: AUTO_GAMES[id].label,
      gameBiz: AUTO_GAMES[id].gameBiz,
      portalPath: PORTAL_GACHA_PATHS[id],
    },
  ])
);

export function isGachaImportGameId(value) {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(GACHA_IMPORT_GAMES, value)
  );
}

// The popup's message, shape-checked again in the worker (the
// auto-link message does the same).
export function parseGachaImportMessage(message) {
  if (!message || message.type !== GACHA_IMPORT_MESSAGE_TYPE) return null;
  if (!isGachaImportGameId(message.gameId)) return null;
  return { gameId: message.gameId };
}

// The issuance body (genshin.py's genAuthKeyByCookieToken form):
// the role's uid goes as a number, the way the reference sends it.
export function buildGenAuthKeyBody(game, role) {
  return {
    game_biz: game.gameBiz,
    game_uid: /^\d+$/.test(role.uid) ? Number(role.uid) : role.uid,
    region: role.region,
    auth_appid: "webview_gacha",
  };
}

// Classifies the issuance answer. -100 is the account API's generic
// auth rejection — for this endpoint it means the cookie_token the
// browser attached is no longer accepted (the token is short-lived
// and cannot be refreshed without a fresh login). 1016 means the
// account has no role in the region the body named.
export function parseGenAuthKeyResponse(status, body) {
  const retcode =
    body && typeof body.retcode === "number" ? body.retcode : null;
  if (status === 200 && retcode === 0) {
    const authkey = body?.data?.authkey;
    if (typeof authkey === "string" && authkey.length > 0) {
      return { kind: "ok", authkey };
    }
    return { kind: "failed", retcode };
  }
  if (retcode === -100) return { kind: "credential_expired" };
  if (retcode === 1016) return { kind: "no_role" };
  return { kind: "failed", retcode };
}

// History import has no level requirement (unlike code redemption),
// so the member's most-developed character is the natural target:
// exactly selectRedeemRole with the gate disabled (0), which also
// keeps its unknown-level fallback (first such candidate).
export function selectGachaImportRole(candidates) {
  return selectRedeemRole(candidates, 0);
}

// The handover URL. The key rides in the fragment, which the portal
// page reads once and immediately removes from the address bar; it
// is never part of a request to the portal server.
export function buildPortalGachaUrl(gameId, authkey) {
  if (!isGachaImportGameId(gameId)) return null;
  if (typeof authkey !== "string" || authkey.length === 0) return null;
  return `${PORTAL_BASE_URL}${GACHA_IMPORT_GAMES[gameId].portalPath}#gacha_authkey=${encodeURIComponent(authkey)}`;
}

// What the popup says for each worker answer. The worker reports
// { ok: true } or { ok: false, reason } with reason one of
// unsupported / no_session / credential_expired / no_role / failed.
export function describeGachaImportResult(result) {
  if (result?.ok) {
    return {
      text: "ポータルの祈願履歴ページを開きました。内容を確認して「取り込む」を押してください。",
      kind: "ok",
    };
  }
  switch (result?.reason) {
    case "no_session":
      return {
        text: "HoYoLABのログイン情報（cookie_token）が見つかりません。HoYoLABにログインし直してから、もう一度押してください。",
        kind: "ng",
      };
    case "credential_expired":
      return {
        text: "HoYoLABのログインが切れています。HoYoLABにログインし直してから、もう一度押してください。",
        kind: "ng",
      };
    case "no_role":
      return {
        text: "このゲームのキャラクターが見つかりませんでした。HoYoLABで対象のゲームを確認してください。",
        kind: "ng",
      };
    case "unsupported":
      return {
        text: "このゲームは自動取り込みに対応していません。ポータルの貼り付け方式を使ってください。",
        kind: "ng",
      };
    default:
      return {
        text: "取り込みの開始に失敗しました。しばらくしてからもう一度押してください。",
        kind: "ng",
      };
  }
}
