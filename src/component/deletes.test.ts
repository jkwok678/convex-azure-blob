import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api.js";
import { initConvexTest } from "./setup.test.js";

const fetchMock = vi.fn(
  async (_url: string, _init?: RequestInit) =>
    new Response(null, { status: 202 }),
);
const target = { container: "c1", key: "k" };
const url = "https://acct.blob.core.windows.net/c1/k?sp=d&sig=x";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(null, { status: 202 }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const queued = (t: ReturnType<typeof initConvexTest>) =>
  t.run((ctx) => ctx.db.query("pendingDeletes").collect());

describe("deletes", () => {
  test("enqueue removes the metadata and deletes with If-Match", async () => {
    const t = initConvexTest();
    await t.mutation(api.blobs.upsert, {
      ...target,
      size: 1,
      etag: '"0x1"',
      lastModified: 0,
    });
    await t.mutation(api.deletes.enqueue, { ...target, url });
    expect(await t.query(api.blobs.get, target)).toBeNull();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledWith(url, {
      method: "DELETE",
      headers: { "If-Match": '"0x1"' },
    });
    expect(await queued(t)).toEqual([]);
  });

  test("a repeated delete keeps the ETag of the first", async () => {
    const t = initConvexTest();
    await t.mutation(api.blobs.upsert, {
      ...target,
      size: 1,
      etag: '"0x1"',
      lastModified: 0,
    });
    await t.mutation(api.deletes.enqueue, { ...target, url });
    await t.mutation(api.deletes.enqueue, { ...target, url });
    expect(await queued(t)).toMatchObject([{ etag: '"0x1"' }]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.headers).toEqual({
      "If-Match": '"0x1"',
    });
  });

  test("gives up after repeated transient failures", async () => {
    const t = initConvexTest();
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockImplementation(
      async () => new Response(null, { status: 503 }),
    );
    await t.mutation(api.deletes.enqueue, { ...target, url });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(await queued(t)).toMatchObject([
      { status: "failed", attempts: 10, lastError: "503" },
    ]);
  });

  test("retries network errors", async () => {
    const t = initConvexTest();
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await t.mutation(api.deletes.enqueue, { ...target, url });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await queued(t)).toEqual([]);
  });

  test("a new delete of the same key replaces a failed one", async () => {
    const t = initConvexTest();
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await t.mutation(api.deletes.enqueue, { ...target, url });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await queued(t)).toMatchObject([{ status: "failed" }]);
    await t.mutation(api.deletes.enqueue, { ...target, url });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await queued(t)).toEqual([]);
  });
});
