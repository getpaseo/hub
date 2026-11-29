import { expect, type Page } from "@playwright/test";
import { test } from "./app.js";
import type { PaseoHub } from "./helpers/hub.js";
import { projectApp } from "./helpers/projects/index.js";

const owner = {
  name: "Stale Owner",
  email: "stale-owner@example.com",
  password: "stale-owner-password",
};

/** A server function id the running build does not have, as a tab from an earlier deploy sends. */
const REMOVED_FUNCTION = "removed-in-the-new-deploy";
const SERVER_FUNCTIONS = "**/_serverFn/**";

test("a tab left open across a deploy offers a reload instead of breaking", async ({
  hub,
  page,
}) => {
  await openOrganizationHome(hub, page);
  await expect(reloadBanner(page)).toBeHidden();

  await simulateDeployUnderOpenTab(page);
  const reply = await openDaemonsExpectingReply(page, REMOVED_FUNCTION);

  expect(reply.status()).toBe(409);
  expect(reply.headers()["x-hub-stale-deploy"]).toBe("1");
  expect(reply.headers()["cache-control"]).toBe("no-store");
  await expect(reloadBanner(page)).toBeVisible();
  await expect(reloadBanner(page)).toContainText("Reload this page to keep working");

  await test.step("the server logs a warning, not a server function error", async () => {
    const logs = () => hub.primaryApplication().logs();
    await expect.poll(logs).toContain("open tab called a server function from an earlier deploy");
    expect(logs()).not.toContain("Server function info not found");
  });

  await test.step("Reload loads the new build and the page works again", async () => {
    await markThisPageLoad(page);
    await page.unroute(SERVER_FUNCTIONS);
    await reloadBanner(page).getByRole("button", { name: "Reload", exact: true }).click();

    await expect.poll(() => thisPageLoadWasReplaced(page)).toBe(true);
    await expect(reloadBanner(page)).toBeHidden();
    await projectApp(page).navigation.openOrganizationSection("Daemons");
    await expect(page.getByRole("heading", { name: "Daemons", level: 1 })).toBeVisible();
    await expect(reloadBanner(page)).toBeHidden();
  });
});

test("ordinary server function failures do not offer a reload", async ({ hub, page }) => {
  await openOrganizationHome(hub, page);

  await test.step("a refusal from the running build passes through unchanged", async () => {
    const read = page.waitForResponse(
      (reply) => isServerFunction(reply.url()) && reply.request().method() === "GET",
    );
    await projectApp(page).navigation.openOrganizationSection("Daemons");
    const realFunction = new URL((await read).url()).pathname;

    const refusal = await callWithTheWrongMethod(page, realFunction);

    expect(refusal.status).toBe(405);
    expect(refusal.staleDeploy).toBeNull();
  });

  await test.step("an application failure shows its own error, not the reload banner", async () => {
    await page.route(SERVER_FUNCTIONS, (route) =>
      route.fulfill({ status: 409, contentType: "text/plain", body: "Conflict" }),
    );
    await projectApp(page).navigation.openOrganizationSection("Activity");

    await expect(page.getByRole("alert").filter({ hasText: "Activity unavailable" })).toBeVisible();
    await expect(reloadBanner(page)).toBeHidden();
  });
});

async function openOrganizationHome(hub: PaseoHub, page: Page) {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await expect(page.getByRole("heading", { name: "Home", exact: true })).toBeVisible();
}

/** The open tab keeps its old code while the server now runs a build without its functions. */
async function simulateDeployUnderOpenTab(page: Page) {
  await page.route(SERVER_FUNCTIONS, (route) => {
    const url = new URL(route.request().url());
    url.pathname = `/_serverFn/${REMOVED_FUNCTION}`;
    return route.continue({ url: url.toString() });
  });
}

async function openDaemonsExpectingReply(page: Page, functionId: string) {
  const reply = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith(`/_serverFn/${functionId}`),
  );
  await page
    .getByRole("navigation", { name: "Organization", exact: true })
    .getByRole("link", { name: "Daemons" })
    .click();
  return reply;
}

/** Sent from the page itself, so it passes the same-origin check every real call passes. */
function callWithTheWrongMethod(page: Page, path: string) {
  return page.evaluate(async (target) => {
    const reply = await fetch(target, { method: "DELETE", headers: { "x-tsr-serverFn": "true" } });
    return { status: reply.status, staleDeploy: reply.headers.get("x-hub-stale-deploy") };
  }, path);
}

function isServerFunction(url: string) {
  return new URL(url).pathname.startsWith("/_serverFn/");
}

function reloadBanner(page: Page) {
  // The screen that made the call may also show the stale answer in its own failure alert.
  return page.getByRole("status").filter({ hasText: "Hub was updated" });
}

async function markThisPageLoad(page: Page) {
  await page.evaluate(() => Reflect.set(window, "pageLoadBeforeReload", true));
}

function thisPageLoadWasReplaced(page: Page) {
  return page.evaluate(() => Reflect.get(window, "pageLoadBeforeReload") === undefined);
}
