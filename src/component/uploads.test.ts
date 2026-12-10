import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api.js";
import { initConvexTest } from "./setup.test.js";
import { SYNC_LEASE_MS } from "./uploads.js";

const NOW = Date.parse("2026-11-12T10:00:00Z");
const pending = {
  container: "c1",
  key: "k",
  token: "secret",
  owner: "user1",
  expiresAt: NOW + 60_000,
  cleanupAt: NOW + 120_000,
  cleanupUrl: "https://acct.blob.core.windows.net/c1/k?sp=rd&sig=x",
};
const blob = {
  container: "c1",
  key: "k",
  size: 1,
  etag: '"0x1"',
  lastModified: NOW,
};
const claimArgs = {
  container: "c1",
  key: "k",
  token: "secret",
  owner: "user1",
};

const fetchMock = vi.fn(
  async (_url: string, _init?: RequestInit) =>
    new Response(null, { status: 404 }),
);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(null, { status: 404 }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pendingRows = (t: ReturnType<typeof initConvexTest>) =>
  t.run((ctx) => ctx.db.query("pendingUploads").collect());

describe("uploads", () => {
  test("create refuses keys that are synced or already pending", async () => {
    const t = initConvexTest();
    await t.mutation(api.uploads.create, pending);
    await expect(t.mutation(api.uploads.create, pending)).rejects.toThrow(
      "Key already has a pending upload: k",
    );
    await t.mutation(api.blobs.upsert, { ...blob, key: "synced" });
    await expect(
      t.mutation(api.uploads.create, { ...pending, key: "synced" }),
    ).rejects.toThrow("Key already in use: synced");
  });

  test("claim checks the token and owner", async () => {
    const t = initConvexTest();
    await t.mutation(api.uploads.create, pending);
    await expect(
      t.mutation(api.uploads.claim, { ...claimArgs, token: "wrong" }),
    ).rejects.toThrow('No pending upload for key "k"');
    await expect(
      t.mutation(api.uploads.claim, { ...claimArgs, owner: "user2" }),
    ).rejects.toThrow("belongs to another user");
    await expect(
      t.mutation(api.uploads.claim, { ...claimArgs, owner: undefined }),
    ).rejects.toThrow("belongs to another user");
    const claimed = await t.mutation(api.uploads.claim, claimArgs);
    expect(claimed).toMatchObject({ owner: "user1" });
  });

  test("a sync holds the upload until its lease runs out", async () => {
    const t = initConvexTest();
    await t.mutation(api.uploads.create, pending);
    await t.mutation(api.uploads.claim, claimArgs);
    await expect(t.mutation(api.uploads.claim, claimArgs)).rejects.toThrow(
      "Upload is already being synced: k",
    );
    // A sync that crashed is taken over once its lease has expired.
    vi.setSystemTime(NOW + SYNC_LEASE_MS + 1);
    await t.mutation(api.uploads.claim, claimArgs);
  });

  test("a sync whose lease ran out cannot release the claim that replaced it", async () => {
    const t = initConvexTest();
    await t.mutation(api.uploads.create, pending);
    const stale = await t.mutation(api.uploads.claim, claimArgs);
    vi.setSystemTime(NOW + SYNC_LEASE_MS + 1);
    const current = await t.mutation(api.uploads.claim, claimArgs);
    await t.mutation(api.blobs.upsert, blob);
    await t.mutation(api.uploads.release, {
      id: stale.id,
      claimedAt: stale.claimedAt,
      succeeded: false,
    });
    expect(await t.query(api.blobs.get, { container: "c1", key: "k" })).toEqual(
      blob,
    );
    expect(await pendingRows(t)).toMatchObject([
      { status: "syncing", syncStartedAt: current.claimedAt },
    ]);
  });

  test("a sync cannot start once the cleanup has", async () => {
    const t = initConvexTest();
    await t.mutation(api.uploads.create, pending);
    // Azure is slow to answer the cleanup's HEAD; a sync arrives meanwhile.
    let claimDuringCleanup: Promise<unknown> | undefined;
    fetchMock.mockImplementation(async () => {
      claimDuringCleanup ??= t
        .mutation(api.uploads.claim, claimArgs)
        .catch((error: Error) => error.message);
      return new Response(null, { status: 404 });
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await claimDuringCleanup).toMatch('No pending upload for key "k"');
    expect(await pendingRows(t)).toEqual([]);
  });

  test("a failed sync goes back to pending and drops its metadata", async () => {
    const t = initConvexTest();
    await t.mutation(api.uploads.create, pending);
    const { id, claimedAt } = await t.mutation(api.uploads.claim, claimArgs);
    await t.mutation(api.blobs.upsert, blob);
    await t.mutation(api.uploads.release, { id, claimedAt, succeeded: false });
    expect(
      await t.query(api.blobs.get, { container: "c1", key: "k" }),
    ).toBeNull();
    expect(await pendingRows(t)).toMatchObject([{ status: "pending" }]);
    await t.mutation(api.uploads.claim, claimArgs);
  });

  test("a successful sync forgets the upload and cancels its cleanup", async () => {
    const t = initConvexTest();
    await t.mutation(api.uploads.create, pending);
    const { id, claimedAt } = await t.mutation(api.uploads.claim, claimArgs);
    await t.mutation(api.blobs.upsert, blob);
    await t.mutation(api.uploads.release, { id, claimedAt, succeeded: true });
    expect(await pendingRows(t)).toEqual([]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await t.query(api.blobs.get, { container: "c1", key: "k" })).toEqual(
      blob,
    );
  });

  test("cleanup waits for a running sync, then removes what it left", async () => {
    const t = initConvexTest();
    await t.mutation(api.uploads.create, pending);
    // A sync starts just before cleanup is due, records metadata, and dies.
    vi.setSystemTime(pending.cleanupAt - 1000);
    await t.mutation(api.uploads.claim, claimArgs);
    await t.mutation(api.blobs.upsert, blob);
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === "HEAD"
        ? new Response(null, {
            status: 200,
            headers: {
              etag: blob.etag,
              "x-ms-creation-time": new Date(NOW).toUTCString(),
            },
          })
        : new Response(null, { status: 202 }),
    );

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    // Nothing was fetched until the lease ran out.
    expect(Date.now()).toBeGreaterThanOrEqual(
      pending.cleanupAt - 1000 + SYNC_LEASE_MS,
    );
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual([
      "HEAD",
      "DELETE",
    ]);
    expect(fetchMock.mock.calls[1][1]?.headers).toEqual({
      "If-Match": '"0x1"',
    });
    expect(await pendingRows(t)).toEqual([]);
    expect(
      await t.query(api.blobs.get, { container: "c1", key: "k" }),
    ).toBeNull();
  });

  test("cleanup gives up after repeated failures", async () => {
    const t = initConvexTest();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await t.mutation(api.uploads.create, pending);
    fetchMock.mockImplementation(
      async () => new Response(null, { status: 500 }),
    );
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(await pendingRows(t)).toEqual([]);
  });
});
