import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildRiotCookieString } from "../src/lib/riot-store.mjs";

// The pure parts of the VALORANT store link: which cookies are
// serialized and when the session counts as missing. (The
// sealed-cookie export that shared this file was removed with
// the popup's developer section in #64.)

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
