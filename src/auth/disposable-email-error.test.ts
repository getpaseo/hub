import { describe, expect, it } from "vitest";
import { DisposableEmailError, isDisposableEmailError } from "./disposable-email-error.js";

describe("isDisposableEmailError", () => {
  it("recognizes the error by name, so a copy of the class from another bundle still matches", () => {
    const fromAnotherBundle = new Error("Disposable email addresses are not allowed");
    fromAnotherBundle.name = "DisposableEmailError";
    expect(fromAnotherBundle instanceof DisposableEmailError).toBe(false);
    expect(isDisposableEmailError(fromAnotherBundle)).toBe(true);
    expect(isDisposableEmailError(new DisposableEmailError())).toBe(true);
  });

  it("does not match other failures", () => {
    expect(isDisposableEmailError(new Error("registration is not available"))).toBe(false);
    expect(isDisposableEmailError("DisposableEmailError")).toBe(false);
  });
});
