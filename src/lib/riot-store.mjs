// Pure helpers for the VALORANT store link (development build,
// ivrm-web #2466 / S10-0 spike). Kept free of chrome.* APIs and of
// the sealing library so they can be unit-tested with plain
// node --test.
//
// The flow: the popup reads the Riot auth cookies of the browser
// profile the member is already signed in with, serializes them,
// seals them with the developer's public key (libsodium sealed
// box, see popup.js), and shows the ciphertext for the member to
// paste into the chat. The plaintext cookie string exists only in
// memory between the read and the seal — it is never shown, never
// stored, and never sent anywhere by the extension.

// The origin whose cookies carry the Riot session. chrome.cookies
// is queried with this URL so only cookies that would be sent to
// the auth host are picked up.
export const RIOT_AUTH_COOKIE_URL = "https://auth.riotgames.com";

// The cookie the storefront reauth cannot do without. Without it
// the member is not signed in to Riot in this browser profile.
export const RIOT_REQUIRED_COOKIE_NAME = "ssid";

// Prefix of the sealed payload, so the receiving side (and the
// member pasting it) can tell the blob apart from other text. The
// version digit leaves room for a future format change.
export const RIOT_SEAL_PAYLOAD_PREFIX = "IVRM-RIOT-SEAL-1:";

// Serializes a chrome.cookies.getAll result into the Cookie header
// value the spike expects ("name=value; name=value; ..."). Every
// non-empty cookie rides along — the reauth flow may need
// companions of ssid that are not known in advance. When a name
// appears more than once (host-only and parent-domain entries),
// the host-only entry for auth.riotgames.com wins, then the first
// non-empty value. Returns null when ssid is missing or empty:
// there is no usable Riot session in this profile.
export function buildRiotCookieString(cookies) {
  const selected = new Map();
  for (const cookie of cookies) {
    if (!cookie || typeof cookie.name !== "string" || cookie.name === "") {
      continue;
    }
    if (typeof cookie.value !== "string" || cookie.value === "") continue;
    const existing = selected.get(cookie.name);
    if (!existing) {
      selected.set(cookie.name, cookie);
      continue;
    }
    const existingHostOnly = existing.domain === "auth.riotgames.com";
    const candidateHostOnly = cookie.domain === "auth.riotgames.com";
    if (!existingHostOnly && candidateHostOnly) {
      selected.set(cookie.name, cookie);
    }
  }
  if (!selected.has(RIOT_REQUIRED_COOKIE_NAME)) return null;
  return [...selected.values()]
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
}

// Wraps a base64url (no padding) sealed-box ciphertext into the
// payload the member pastes into the chat.
export function formatRiotSealPayload(base64urlCiphertext) {
  return `${RIOT_SEAL_PAYLOAD_PREFIX}${base64urlCiphertext}`;
}

// The message the popup shows for each outcome of the seal action.
// Kept here so the wording is testable; the messages never echo
// cookie values or the key.
export function describeRiotSealOutcome(outcome) {
  switch (outcome) {
    case "sealed-copied":
      return {
        ok: true,
        message:
          "暗号化してクリップボードにコピーしました。チャットに貼り付けてください。平文の Cookie は表示も送信もしていません。",
      };
    case "sealed-manual":
      return {
        ok: true,
        message:
          "暗号化しました。クリップボードへのコピーに失敗したので、下の欄の文字列を全てコピーしてチャットに貼り付けてください。",
      };
    case "no-session":
      return {
        ok: false,
        message:
          "Riot のログイン（ssid）が検出できません。ブラウザで Riot にログインしてから、もう一度押してください。",
      };
    case "not-configured":
      return {
        ok: false,
        message:
          "この機能は開発用ビルドでのみ利用できます（暗号化用の公開鍵が設定されていません）。",
      };
    default:
      return {
        ok: false,
        message:
          "暗号化できませんでした。しばらくしてからもう一度お試しください。",
      };
  }
}
