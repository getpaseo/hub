import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { joinBasePath, normalizeBasePath } from "./base-path.js";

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
});
