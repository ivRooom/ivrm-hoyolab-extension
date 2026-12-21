import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTOMATION_ROUTE_URL,
  buildAutomationRouteState,
  fetchAutomationRoute,
  isServerRoute,
  parseAutomationRouteState,
} from "../src/lib/automation-route.mjs";

// The automation-route helpers (extension #63): the fetch
// classification mirrors the link summary's, and the stored
// state is read defensively — anything off-shape means "no
// state", i.e. the extension follows its own settings.

function fakeFetch(status, body) {
  return async (url, init) => {
    assert.equal(url, AUTOMATION_ROUTE_URL);
    assert.equal(init.headers.Authorization, "Bearer token-1");
    return {
      status,
      json: async () => {
        if (body instanceof Error) throw body;
        return body;
      },
    };
  };
}

test("fetchAutomationRoute returns the route and the switches on ok", async () => {
  const result = await fetchAutomationRoute(
    fakeFetch(200, {
      ok: true,
      route: "server",
      serverCheckinEnabled: true,
      serverCodeExchangeEnabled: false,
      serverGachaImportEnabled: true,
      updatedAt: "2026-12-21T00:00:00.000Z",
    }),
    "token-1"
  );
  assert.deepEqual(result, {
    kind: "ok",
    route: "server",
    serverCheckinEnabled: true,
    serverCodeExchangeEnabled: false,
    serverGachaImportEnabled: true,
    updatedAt: "2026-12-21T00:00:00.000Z",
  });
});

test("fetchAutomationRoute classifies 401 as unauthorized", async () => {
  const result = await fetchAutomationRoute(
    fakeFetch(401, { ok: false, error: "link_token_invalid" }),
    "token-1"
  );
  assert.deepEqual(result, { kind: "unauthorized" });
});

test("fetchAutomationRoute classifies failures without throwing", async () => {
  // Server error.
  assert.deepEqual(
    await fetchAutomationRoute(fakeFetch(503, { ok: false }), "token-1"),
    { kind: "failed" }
  );
  // A route value this build does not understand.
  assert.deepEqual(
    await fetchAutomationRoute(
      fakeFetch(200, { ok: true, route: "carrier-pigeon" }),
      "token-1"
    ),
    { kind: "failed" }
  );
  // A non-JSON body.
  assert.deepEqual(
    await fetchAutomationRoute(fakeFetch(200, new Error("not json")), "token-1"),
    { kind: "failed" }
  );
  // A network failure.
  assert.deepEqual(
    await fetchAutomationRoute(async () => {
      throw new Error("offline");
    }, "token-1"),
    { kind: "failed" }
  );
});

test("the stored state round-trips and reads defensively", () => {
  const state = buildAutomationRouteState(
    { kind: "ok", route: "server" },
    1766361600000
  );
  assert.deepEqual(state, { route: "server", fetchedAt: 1766361600000 });
  assert.deepEqual(parseAutomationRouteState(state), state);
  assert.equal(isServerRoute(state), true);
  assert.equal(
    isServerRoute({ route: "extension", fetchedAt: 1766361600000 }),
    false
  );

  // Only a successful fetch is cached.
  assert.equal(buildAutomationRouteState({ kind: "failed" }, 1), null);
  assert.equal(buildAutomationRouteState({ kind: "ok", route: "x" }, "now"), null);

  // Off-shape stored values are "no state".
  for (const raw of [
    null,
    undefined,
    "server",
    [],
    { route: "carrier-pigeon", fetchedAt: 1 },
    { route: "server" },
    { route: "server", fetchedAt: 0 },
    { fetchedAt: 1 },
  ]) {
    assert.equal(parseAutomationRouteState(raw), null);
    assert.equal(isServerRoute(raw), false);
  }
});
