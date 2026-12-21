// Pure helpers for the VALORANT store link. Kept free of
// chrome.* APIs so they can be unit-tested with plain
// node --test.
//
// The flow: the background reads the Riot auth cookies of the
// browser profile the member is already signed in with,
// serializes them here, and sends the string to the portal API
// over HTTPS for the pairing-token exchange the portal page
// handed over. The plaintext cookie string is never shown,
// never stored, and never logged.
//
// (The sealed-cookie export that used to live here for the
// S10-0 spike, ivrm-web #2466, was removed with the popup's
// developer section in #64 — the one-button link flow made it
// unnecessary.)

// The origin whose cookies carry the Riot session. chrome.cookies
// is queried with this URL so only cookies that would be sent to
// the auth host are picked up.
export const RIOT_AUTH_COOKIE_URL = "https://auth.riotgames.com";

// The cookie the storefront reauth cannot do without. Without it
// the member is not signed in to Riot in this browser profile.
export const RIOT_REQUIRED_COOKIE_NAME = "ssid";

// Serializes a chrome.cookies.getAll result into the Cookie header
// value the exchange expects ("name=value; name=value; ..."). Every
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
