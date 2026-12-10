import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { joinBasePath, normalizeBasePath, splitRequestPath } from "./base-path.js";

describe("base path", () => {
  it("defaults to the root when unset or blank", () => {
    assert.equal(normalizeBasePath(undefined), "/");
    assert.equal(normalizeBasePath(""), "/");
    assert.equal(normalizeBasePath("   "), "/");
  });

  it("normalizes leading and trailing slashes", () => {
    assert.equal(normalizeBasePath("paseo"), "/paseo");
    assert.equal(normalizeBasePath("/paseo/"), "/paseo");
    assert.equal(normalizeBasePath("//paseo//"), "/paseo");
    assert.equal(normalizeBasePath("/"), "/");
  });

  it("prepends the base path to root-absolute paths", () => {
    assert.equal(joinBasePath("/paseo", "/cli-login"), "/paseo/cli-login");
    assert.equal(joinBasePath("/paseo", "/"), "/paseo");
    assert.equal(joinBasePath("/", "/cli-login"), "/cli-login");
    assert.equal(joinBasePath("/", "/"), "/");
  });
  it("splits request paths with the base prefix removed", () => {
    const previous = process.env["PASEO_HUB_BASE_PATH"];
    try {
      delete process.env["PASEO_HUB_BASE_PATH"];
      assert.deepEqual(splitRequestPath("/webhooks/wh_abc"), ["", "webhooks", "wh_abc"]);
      process.env["PASEO_HUB_BASE_PATH"] = "/paseo";
      assert.deepEqual(splitRequestPath("/paseo/webhooks/wh_abc"), ["", "webhooks", "wh_abc"]);
      assert.deepEqual(splitRequestPath("/webhooks/wh_abc"), ["", "webhooks", "wh_abc"]);
      assert.deepEqual(splitRequestPath("/paseo/api/daemons/d1"), ["", "api", "daemons", "d1"]);
    } finally {
      if (previous === undefined) delete process.env["PASEO_HUB_BASE_PATH"];
      else process.env["PASEO_HUB_BASE_PATH"] = previous;
    }
  });
});
