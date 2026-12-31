import { describe, expect, test } from "vitest";
import { api } from "./_generated/api.js";
import { initConvexTest } from "./setup.test.js";

const key = (day: number, value = "a2V5") => ({
  signedObjectId: "oid",
  signedTenantId: "tid",
  signedStart: "2026-11-01T00:00:00Z",
  signedExpiry: `2026-11-0${day}T00:00:00Z`,
  signedService: "b",
  signedVersion: "2022-11-02",
  value,
});

describe("delegationKeys", () => {
  test("keeps one key per identity", async () => {
    const t = initConvexTest();
    expect(
      await t.query(api.delegationKeys.load, { identity: "a" }),
    ).toBeNull();
    await t.mutation(api.delegationKeys.save, { identity: "a", key: key(2) });
    await t.mutation(api.delegationKeys.save, { identity: "b", key: key(3) });
    await t.mutation(api.delegationKeys.save, { identity: "a", key: key(4) });
    expect(await t.query(api.delegationKeys.load, { identity: "a" })).toEqual(
      key(4),
    );
    expect(await t.query(api.delegationKeys.load, { identity: "b" })).toEqual(
      key(3),
    );
    const rows = await t.run((ctx) => ctx.db.query("delegationKeys").collect());
    expect(rows).toHaveLength(2);
  });

  // The key before it may have been revoked, whatever its expiry says.
  test("always replaces the key, even with one that expires sooner", async () => {
    const t = initConvexTest();
    await t.mutation(api.delegationKeys.save, { identity: "a", key: key(5) });
    await t.mutation(api.delegationKeys.save, { identity: "a", key: key(4) });
    expect(await t.query(api.delegationKeys.load, { identity: "a" })).toEqual(
      key(4),
    );
  });
});
