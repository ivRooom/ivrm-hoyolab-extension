import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  RIOT_SEAL_PAYLOAD_PREFIX,
  buildRiotCookieString,
  describeRiotSealOutcome,
  formatRiotSealPayload,
} from "../src/lib/riot-store.mjs";

// The pure parts of the VALORANT store link: which cookies are
// serialized, when the session counts as missing, and the wording
// of the outcomes. The sealing itself is libsodium's sealed box
// and is covered by the round-trip check on the spike side.

const cookie = (name, value, domain = ".riotgames.com") => ({
  name,
  value,
  domain,
});

test("serializes every non-empty cookie in first-seen order", () => {
  const result = buildRiotCookieString([
    cookie("asid", "a-value"),
    cookie("ssid", "s-value"),
    cookie("tdid", "t-value"),
  ]);
  assert.equal(result, "asid=a-value; ssid=s-value; tdid=t-value");
});

test("returns null when ssid is missing", () => {
  assert.equal(buildRiotCookieString([cookie("asid", "a-value")]), null);
  assert.equal(buildRiotCookieString([]), null);
});

test("returns null when ssid is empty", () => {
  assert.equal(
    buildRiotCookieString([cookie("ssid", ""), cookie("asid", "a-value")]),
    null
  );
});

test("skips empty values and malformed entries", () => {
  const result = buildRiotCookieString([
    cookie("ssid", "s-value"),
    cookie("clid", ""),
    { name: "", value: "x" },
    { value: "no-name" },
    null,
  ]);
  assert.equal(result, "ssid=s-value");
});

test("the host-only entry wins over the parent-domain entry", () => {
  const result = buildRiotCookieString([
    cookie("ssid", "parent-value", ".riotgames.com"),
    cookie("ssid", "host-value", "auth.riotgames.com"),
  ]);
  assert.equal(result, "ssid=host-value");
});

test("the first entry wins among entries of the same kind", () => {
  const result = buildRiotCookieString([
    cookie("ssid", "first", "auth.riotgames.com"),
    cookie("ssid", "second", "auth.riotgames.com"),
  ]);
  assert.equal(result, "ssid=first");
});

test("the payload carries the versioned prefix", () => {
  assert.equal(
    formatRiotSealPayload("abc_DEF-123"),
    `${RIOT_SEAL_PAYLOAD_PREFIX}abc_DEF-123`
  );
});

test("manifest CSP lets the vendored libsodium wasm build initialize", async () => {
  // The vendored libsodium.js is the wasm-first build. Under the
  // MV3 default CSP (script-src 'self') WebAssembly compilation is
  // blocked, the build aborts into its asm.js fallback, and that
  // fallback replaces the libsodium module object — deleting the
  // `ready` promise libsodium-wrappers.js reads at load time, so
  // window.sodium never appears and sealing always fails. The
  // extension_pages CSP must therefore allow 'wasm-unsafe-eval'.
  const manifest = JSON.parse(
    await readFile(new URL("../manifest.json", import.meta.url), "utf8")
  );
  const pages = manifest.content_security_policy?.extension_pages;
  assert.equal(typeof pages, "string");
  assert.ok(pages.includes("script-src 'self' 'wasm-unsafe-eval'"));
});

test("popup links to the Riot account page for signing in", async () => {
  // Without a Riot session the seal stops at "no-session", so the
  // section itself must carry the way in. account.riotgames.com is
  // Riot's official account page: signed-out visitors land on the
  // sign-in flow (authentication itself runs on
  // authenticate.riotgames.com). Pin the URL so the link cannot
  // silently drift to a look-alike host.
  const html = await readFile(
    new URL("../src/popup.html", import.meta.url),
    "utf8"
  );
  const buttonAt = html.indexOf('id="riot-seal-button"');
  assert.ok(buttonAt > 0);
  const section = html.slice(
    html.lastIndexOf("<section", buttonAt),
    html.indexOf("</section>", buttonAt)
  );
  assert.ok(section.includes('href="https://account.riotgames.com/"'));
  assert.ok(section.includes('target="_blank"'));
});

test("outcome messages never look like credential material", () => {
  for (const outcome of [
    "sealed-copied",
    "sealed-manual",
    "no-session",
    "not-configured",
    "unexpected",
  ]) {
    const { message } = describeRiotSealOutcome(outcome);
    assert.equal(typeof message, "string");
    assert.ok(message.length > 0);
    assert.ok(!message.includes("ssid="));
  }
  assert.equal(describeRiotSealOutcome("sealed-copied").ok, true);
  assert.equal(describeRiotSealOutcome("no-session").ok, false);
  assert.equal(describeRiotSealOutcome("not-configured").ok, false);
});
