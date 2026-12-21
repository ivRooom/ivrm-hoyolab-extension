// Pure helpers for the HoYoLAB automation route — which
// side runs the member's automation, the portal's
// server-side batches or this extension (ivrm-web #3214 /
// #3216, extension #63). Kept free of chrome.* APIs so
// they can be unit-tested with plain node --test.
//
// The portal is the single source of truth for the
// choice. The extension reads it with the same read-only
// link token the summary uses (ivrm-web #1675), from the
// companion endpoint:
//
//   GET https://api.ivrm.jp/member/hoyolab/automation-route
//
// and caches the last successful answer in
// chrome.storage.local. While the cached route is
// "server", the HoYoLAB cycles stand down (the runner's
// gate answers "server_route") and the popup explains
// why and disables its master switches — WITHOUT touching
// the member's own stored switches, so switching back in
// the portal resumes the extension exactly as configured.
// A 401 means the token was revoked (re-linking or
// credential deletion): the cached route is dropped and
// the extension falls back to its own settings, exactly
// like the summary cache. A failed fetch keeps the
// previous cache — a transient network error must not
// flap the member between the two sides.

export const AUTOMATION_ROUTE_URL =
  "https://api.ivrm.jp/member/hoyolab/automation-route";
export const AUTOMATION_ROUTE_STORAGE_KEY = "automationRoute";

// The portal settings page where the member picks the
// side; the popup links here from the route notice.
export const PORTAL_SETTINGS_URL = "https://member.ivrm.jp/settings";

// One fetch against the route endpoint, classified like
// the summary fetch: ok (with the route and the member's
// server-side switches), unauthorized (the token was
// revoked — re-pairing fixes it), or failed (network,
// server, or a body shape this build does not
// understand).
export async function fetchAutomationRoute(fetchFn, token) {
  let response;
  try {
    response = await fetchFn(AUTOMATION_ROUTE_URL, {
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    return { kind: "failed" };
  }
  if (response.status === 401) return { kind: "unauthorized" };
  if (response.status !== 200) return { kind: "failed" };
  let body = null;
  try {
    body = await response.json();
  } catch {
    return { kind: "failed" };
  }
  if (
    !body ||
    body.ok !== true ||
    (body.route !== "server" && body.route !== "extension")
  ) {
    return { kind: "failed" };
  }
  return {
    kind: "ok",
    route: body.route,
    serverCheckinEnabled: body.serverCheckinEnabled === true,
    serverCodeExchangeEnabled: body.serverCodeExchangeEnabled === true,
    serverGachaImportEnabled: body.serverGachaImportEnabled === true,
    updatedAt: typeof body.updatedAt === "string" ? body.updatedAt : null,
  };
}

// The stored shape: only a successful fetch is cached,
// with the fetch time, so the popup can reason about
// freshness later. Anything else is "no cache".
export function buildAutomationRouteState(result, at) {
  if (!result || result.kind !== "ok" || typeof at !== "number") {
    return null;
  }
  return { route: result.route, fetchedAt: at };
}

// Defensive read of the stored state: anything off-shape
// (older builds, hand-edited storage) is treated as "no
// state", which means the extension follows its own
// settings.
export function parseAutomationRouteState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.route !== "server" && raw.route !== "extension") return null;
  if (typeof raw.fetchedAt !== "number" || !(raw.fetchedAt > 0)) return null;
  return { route: raw.route, fetchedAt: raw.fetchedAt };
}

// The one question the runner and the popup ask: is the
// portal currently the side that runs the automation?
export function isServerRoute(state) {
  return parseAutomationRouteState(state)?.route === "server";
}
