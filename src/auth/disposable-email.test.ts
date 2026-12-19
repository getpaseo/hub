import { describe, expect, it } from "vitest";
import { isDisposableEmail } from "./disposable-email.js";

describe("isDisposableEmail", () => {
  it.each(["euploading.com", "mailinator.com", "fldubai.com"])("blocks %s", (domain) => {
    expect(isDisposableEmail(`foo@${domain}`)).toBe(true);
  });

  it("reads the domain the way a mail server does", () => {
    expect(isDisposableEmail("  Foo@MAILINATOR.COM  ")).toBe(true);
    expect(isDisposableEmail("foo@mailinator.com.")).toBe(true);
    expect(isDisposableEmail("foo@inbox.mailinator.com")).toBe(true);
  });

  it.each([
    "proton.me",
    "protonmail.com",
    "tuta.com",
    "fastmail.com",
    "icloud.com",
    "duck.com",
    "simplelogin.co",
    "addy.io",
    "gmail.com",
    "example.com",
    "example.test",
  ])("allows %s", (domain) => {
    expect(isDisposableEmail(`foo@${domain}`)).toBe(false);
  });

  it("does not block a parent of a blocked domain, or a lookalike", () => {
    expect(isDisposableEmail("foo@com")).toBe(false);
    expect(isDisposableEmail("foo@mailinatorx.com")).toBe(false);
    expect(isDisposableEmail("foo@mailinator.com.example.org")).toBe(false);
  });

  it("does not guess at input that is not an email address", () => {
    expect(isDisposableEmail("mailinator.com")).toBe(false);
    expect(isDisposableEmail("")).toBe(false);
  });
});
