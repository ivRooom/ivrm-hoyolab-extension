// Auto-link for the VALORANT store link (ivrm-web #2841 /
// S10-8; the portal side is ivrm-web's valorant-store pairing).
//
// The store link started as a paste-in form: the member copied
// the Riot cookie string into the portal by hand. Auto-link
// removes the handling: the portal's VALORANT page mints a
// short-lived pairing token after the member's consent click and
// hands it to this extension inside the browser; the extension
// reads the Riot auth cookies at that moment and posts them with
// the token to the pairing exchange, which performs exactly the
// registration the paste-in form performs.
//
// Bridge contract (fixed by the portal side —
// apps/member/lib/member-valorant-store-link-model.mjs in
// ivrm-web):
//   - The page dispatches a window CustomEvent named
//     RIOT_LINK_BRIDGE_EVENT_TYPE, only after the consent click
//     and a successful mint.
//   - detail is { version: 1, pairingToken, expiresAt }.
//     expiresAt is an ISO string or null.
//   - The token travels in the event detail; the page also shows
//     it as a code for the popup's manual entry (the fallback
//     transport), exactly like the HoYoLAB pairing code.
//   - The token is a 600-second signed bearer, purpose-separated
//     from the HoYoLAB pairing token; neither can be replayed at
//     the other's exchange.
//
// The content script (src/riot-link-content.js) runs only on the
// VALORANT page, validates the detail with the same rules as
// parseRiotLinkBridgeDetail below, and forwards the token to the
// background with chrome.runtime.sendMessage. The background then
// runs the exchange in createRiotLinkHandler: it reads the Riot
// cookies at that moment (lib/riot-store.mjs) and posts them with
// the token. The plaintext cookie string exists only in memory
// between the read and the POST — it is never shown, never
// stored, and never logged, exactly like the development seal
// flow.
//
// Pure module: chrome.* and fetch are injected, so node --test
// drives everything with fakes, like the other lib modules.

import { isPairingTokenShape } from "./hoyolab-cookie.mjs";

export const RIOT_LINK_PAGE_URL = "https://member.ivrm.jp/games/valorant";

export const RIOT_PAIRING_EXCHANGE_URL =
  "https://api.ivrm.jp/valorant-store-pairing/exchange";

export const RIOT_LINK_BRIDGE_EVENT_TYPE =
  "ivrm-valorant-store-pairing-token";
export const RIOT_LINK_BRIDGE_VERSION = 1;
export const RIOT_LINK_MESSAGE_TYPE = "riotLink:pairingToken";

// Storage key for the link record ({ linkedAt, riotId }). Unlike
// the HoYoLAB link there is no read-only link token for the store
// link — the portal reads the state under the member session —
// so the record only remembers when the link last succeeded and
// which Riot ID it bound, for the popup's state line.
export const RIOT_LINK_RECORD_KEY = "riotLinkRecord";

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNullableString(value) {
  return value === null || typeof value === "string";
}

// Receiver-side validation of the bridge detail — the same rules
// the portal's parseMemberValorantStoreLinkBridgeDetail applies.
// Unknown versions are dropped (a future contract change raises
// the version and is agreed explicitly). Returns the clean
// { pairingToken, expiresAt } or null.
export function parseRiotLinkBridgeDetail(value) {
  if (!isRecord(value)) return null;
  if (value.version !== RIOT_LINK_BRIDGE_VERSION) return null;
  if (
    typeof value.pairingToken !== "string" ||
    !isPairingTokenShape(value.pairingToken) ||
    !isNullableString(value.expiresAt)
  ) {
    return null;
  }
  return { pairingToken: value.pairingToken, expiresAt: value.expiresAt };
}

// Validation of the content script's message to the background.
// The token is re-checked here (the background trusts no sender),
// and only the token crosses — expiresAt was for the page's own
// bookkeeping.
export function parseRiotLinkTokenMessage(message) {
  if (!isRecord(message)) return null;
  if (message.type !== RIOT_LINK_MESSAGE_TYPE) return null;
  if (
    typeof message.pairingToken !== "string" ||
    !isPairingTokenShape(message.pairingToken)
  ) {
    return null;
  }
  return { pairingToken: message.pairingToken };
}

// The background accepts the hand-off only from a tab showing
// the VALORANT page. The content script is registered for
// exactly that URL, and this check keeps the guarantee even if a
// message is imitated from elsewhere.
export function isRiotLinkPageUrl(url) {
  return typeof url === "string" && url.startsWith(RIOT_LINK_PAGE_URL);
}

// The exchange success body carries the linked Riot ID so the
// popup can say WHICH account was linked. Absence is not an
// error (an older API simply omits it) and yields null.
export function extractRiotId(status, body) {
  if (status !== 200 || body?.registered !== true) return null;
  const name = body.riotIdName;
  const tag = body.riotIdTag;
  if (typeof name !== "string" || name.trim() === "") return null;
  if (typeof tag !== "string" || tag.trim() === "") return null;
  return `${name}#${tag}`;
}

// Maps an exchange response to the message the popup shows. The
// API's error bodies never contain credential material, and this
// mapping never echoes the token or the cookie either.
export function describeRiotExchangeResult(status, body) {
  if (status === 200 && body?.registered === true) {
    return {
      ok: true,
      message: "連携しました。ポータルでストアが表示されます。",
    };
  }
  if (status === 401) {
    return {
      ok: false,
      message:
        "ペアリングコードが無効か、期限切れです。ポータルで新しいコードを発行してください。",
    };
  }
  if (status === 409) {
    return {
      ok: false,
      message:
        "この Riot アカウントは、別のメンバーのポータルアカウントに連携されています。",
    };
  }
  if (status === 422 && body?.error === "riot_auth_expired") {
    return {
      ok: false,
      message:
        "Riot のログインが切れています。Riot にログインし直してからお試しください。",
    };
  }
  if (status === 422) {
    return {
      ok: false,
      message:
        "Riot のログイン情報が揃っていません。Riot にログインしてからお試しください。",
    };
  }
  if (status === 404) {
    return {
      ok: false,
      message:
        "メンバー情報が見つかりませんでした。ポータルにログインできているか確認してください。",
    };
  }
  if (status === 503) {
    return {
      ok: false,
      message:
        "ストア連携は現在利用できません。しばらくしてからお試しください。",
    };
  }
  return {
    ok: false,
    message: "連携できませんでした。しばらくしてからもう一度お試しください。",
  };
}

// Creates the background's token handler. Deps:
//   fetchJson(url, { method, body }) -> { status, body }
//     (the background's adapter; it JSON-encodes the body)
//   getCookieString() -> the Riot cookie string, or null when no
//     usable Riot session exists in this browser profile
//   now() -> ms timestamp for the link record
// The handler resolves to a result object; persisting the link
// record and the log entry is the caller's job, using the fields
// returned here.
export function createRiotLinkHandler(deps) {
  return async function handlePairingToken(pairingToken) {
    if (
      typeof pairingToken !== "string" ||
      !isPairingTokenShape(pairingToken)
    ) {
      return {
        ok: false,
        reason: "invalid_token",
        message:
          "ペアリングコードの形が違います。ポータルの VALORANT ページからやり直してください。",
      };
    }
    let cookie;
    try {
      cookie = await deps.getCookieString();
    } catch {
      cookie = null;
    }
    if (!cookie) {
      return {
        ok: false,
        reason: "no_session",
        message:
          "Riot のログイン（ssid）が検出できません。Riot にログインしてからお試しください。",
      };
    }
    let status;
    let body;
    try {
      ({ status, body } = await deps.fetchJson(RIOT_PAIRING_EXCHANGE_URL, {
        method: "POST",
        body: { pairingToken, cookie },
      }));
    } catch {
      return {
        ok: false,
        reason: "network",
        message:
          "通信できませんでした。ネットワークを確認してもう一度お試しください。",
      };
    }
    const described = describeRiotExchangeResult(status, body);
    if (!described.ok) {
      return {
        ok: false,
        reason: "exchange_failed",
        status,
        message: described.message,
      };
    }
    return {
      ok: true,
      message: described.message,
      riotId: extractRiotId(status, body),
      linkedAt: deps.now(),
    };
  };
}

// The stored link record for a handler result, or null when the
// attempt did not link (nothing new to remember).
export function buildRiotLinkRecord(result) {
  if (!result?.ok) return null;
  if (typeof result.linkedAt !== "number" || !(result.linkedAt > 0)) {
    return null;
  }
  return {
    linkedAt: result.linkedAt,
    riotId: typeof result.riotId === "string" ? result.riotId : null,
  };
}

// Validates a stored link record read back from storage.
export function parseRiotLinkRecord(value) {
  if (!isRecord(value)) return null;
  if (typeof value.linkedAt !== "number" || !(value.linkedAt > 0)) {
    return null;
  }
  if (!isNullableString(value.riotId)) return null;
  return { linkedAt: value.linkedAt, riotId: value.riotId };
}

// The execution-log entry for one auto-link attempt, in the shape
// the popup's log renderer already understands (kind "system",
// outcome success/failed). The token and the cookie never appear
// in it.
export function buildRiotLinkLogEntry(result, at) {
  return {
    at,
    kind: "system",
    outcome: result?.ok ? "success" : "failed",
    detail: result?.ok
      ? "VALORANT ストア連携（自動）でポータルと連携しました"
      : "VALORANT ストア連携（自動）に失敗しました",
  };
}
