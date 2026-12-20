import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { createMemoryDatabase } from "../db/memory.js";
import { createDatabase } from "../db/pg.js";
import { embeddedDatabaseRuntime } from "../db/runtime/index.js";
import type { Database } from "../db/types.js";
import { enrollDaemon } from "./registration.js";

async function issueToken(database: Database, organizationId: string): Promise<string> {
  const token = `enroll-${randomUUID()}`;
  await database.issueEnrollmentToken({
    id: randomUUID(),
    verifier: createHash("sha256").update(token).digest("base64url"),
    organizationId,
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    consumedAt: null,
  });
  return token;
}

describe("daemon registration", () => {
  it("enrolls when daemonPublicKey is omitted", async () => {
    const database = createMemoryDatabase({ organizationIds: ["org-1"] });
    const token = await issueToken(database, "org-1");
    const daemonId = randomUUID();

    const response = await enrollDaemon(
      new Request("https://hub.example/api/daemons/enroll", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          daemonId,
          idempotencyKey: randomUUID(),
          serverId: randomUUID(),
          credentialVerifier: "verifier-omitted",
          permissions: ["hub.execute"],
        }),
      }),
      database,
    );

    assert.equal(response.status, 200);
    const daemon = await database.findDaemonById(daemonId);
    assert.ok(daemon !== undefined);
    assert.equal(Object.hasOwn(daemon, "daemonPublicKey"), false);
  });

  it("does not persist a supplied daemonPublicKey in memory storage", async () => {
    const database = createMemoryDatabase({ organizationIds: ["org-1"] });
    const token = await issueToken(database, "org-1");
    const daemonId = randomUUID();

    const response = await enrollDaemon(
      new Request("https://hub.example/api/daemons/enroll", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          daemonId,
          idempotencyKey: randomUUID(),
          serverId: randomUUID(),
          daemonPublicKey: "raw-pairing-public-key",
          credentialVerifier: "verifier-supplied",
          permissions: ["hub.execute"],
        }),
      }),
      database,
    );

    assert.equal(response.status, 200);
    const daemon = await database.findDaemonById(daemonId);
    assert.ok(daemon !== undefined);
    assert.equal(Object.hasOwn(daemon, "daemonPublicKey"), false);
  });

  it("enrolls without daemonPublicKey and stores null in SQL storage even when supplied", async () => {
    const root = await mkdtemp(join(tmpdir(), "hub-daemon-registration-"));
    const { runtime, locks } = await embeddedDatabaseRuntime(join(root, "database"));
    await runtime.migrate();
    const database = createDatabase(runtime, locks);

    try {
      await runtime.query(
        `insert into organization (id, name, slug) values ('org-1', 'Org 1', 'org-1')`,
      );
      const omittedToken = await issueToken(database, "org-1");
      const suppliedToken = await issueToken(database, "org-1");
      const omittedDaemonId = randomUUID();
      const suppliedDaemonId = randomUUID();

      const omittedResponse = await enrollDaemon(
        new Request("https://hub.example/api/daemons/enroll", {
          method: "POST",
          headers: {
            authorization: `Bearer ${omittedToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            daemonId: omittedDaemonId,
            idempotencyKey: randomUUID(),
            serverId: randomUUID(),
            credentialVerifier: "verifier-omitted",
            permissions: ["hub.execute"],
          }),
        }),
        database,
      );
      const suppliedResponse = await enrollDaemon(
        new Request("https://hub.example/api/daemons/enroll", {
          method: "POST",
          headers: {
            authorization: `Bearer ${suppliedToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            daemonId: suppliedDaemonId,
            idempotencyKey: randomUUID(),
            serverId: randomUUID(),
            daemonPublicKey: "raw-pairing-public-key",
            credentialVerifier: "verifier-supplied",
            permissions: ["hub.execute"],
          }),
        }),
        database,
      );

      assert.equal(omittedResponse.status, 200);
      assert.equal(suppliedResponse.status, 200);

      const rows = await runtime.query<{ id: string; daemon_public_key: string | null }>(
        `select id::text, daemon_public_key from daemons where id in ($1, $2) order by id`,
        [omittedDaemonId, suppliedDaemonId],
      );
      assert.equal(rows.rows.length, 2);
      assert.ok(rows.rows.every((row) => row.daemon_public_key === null));

      const omittedRecord = await database.findDaemonById(omittedDaemonId);
      const suppliedRecord = await database.findDaemonById(suppliedDaemonId);
      assert.ok(omittedRecord !== undefined && suppliedRecord !== undefined);
      assert.equal(Object.hasOwn(omittedRecord, "daemonPublicKey"), false);
      assert.equal(Object.hasOwn(suppliedRecord, "daemonPublicKey"), false);
    } finally {
      await database.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
