import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defineTestApp } from "convex-test";
import { defineSchema, paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { AzureBlob } from "./index.js";
import type { BlobMetadata, PendingUpload } from "./index.js";
import componentTest from "../test.js";

// The well-known Azurite development account. Not a secret.
const accountName = "devstoreaccount1";
const accountKey =
  "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";
const origin = `https://${accountName}.blob.core.windows.net`;

/** An in-memory stand-in for Azure, keyed by URL path. */
type FakeBlob = { size: number; type: string; etag: string; created: number };
const azure = new Map<string, FakeBlob>();
const requests: { method: string; url: URL }[] = [];
let failNext: number | null = null;
let etagCounter = 0;

async function fakeFetch(input: string | URL | Request, init?: RequestInit) {
  const url = new URL(input instanceof Request ? input.url : input);
  const method = init?.method ?? "GET";
  requests.push({ method, url });
  const permissions = url.searchParams.get("sp") ?? "";
  if (!url.searchParams.get("sig")) return new Response(null, { status: 403 });
  if (failNext !== null) {
    const status = failNext;
    failNext = null;
    return new Response(null, {
      status,
      headers: { "x-ms-error-code": "ServerBusy" },
    });
  }
  const notFound = new Response(null, {
    status: 404,
    headers: { "x-ms-error-code": "BlobNotFound" },
  });
  const existing = azure.get(url.pathname);
  if (method === "PUT") {
    if (existing && !permissions.includes("w")) {
      return new Response(null, { status: 403 });
    }
    const headers = new Headers(init?.headers);
    if (headers.get("x-ms-blob-type") !== "BlockBlob") {
      return new Response(null, { status: 400 });
    }
    const body = await new Response(init?.body).arrayBuffer();
    azure.set(url.pathname, {
      size: body.byteLength,
      type: headers.get("content-type") ?? "",
      etag: `"0x${++etagCounter}"`,
      created: existing?.created ?? Date.now(),
    });
    return new Response(null, { status: 201 });
  }
  if (method === "HEAD") {
    if (!permissions.includes("r")) return new Response(null, { status: 403 });
    if (!existing) return notFound;
    return new Response(null, {
      status: 200,
      headers: {
        "content-length": String(existing.size),
        "content-type": existing.type,
        etag: existing.etag,
        "last-modified": "Thu, 12 Nov 2026 22:57:52 GMT",
        "x-ms-creation-time": new Date(existing.created).toUTCString(),
      },
    });
  }
  if (method === "DELETE") {
    if (!permissions.includes("d")) return new Response(null, { status: 403 });
    if (!existing) return notFound;
    const ifMatch = new Headers(init?.headers).get("if-match");
    if (ifMatch && ifMatch !== existing.etag) {
      return new Response(null, { status: 412 });
    }
    azure.delete(url.pathname);
    return new Response(null, { status: 202 });
  }
  return new Response(null, { status: 405 });
}

/** What the browser does with an upload URL. */
async function browserUpload(url: string, body: string, type: string) {
  const response = await fetch(url, {
    method: "PUT",
    headers: { "x-ms-blob-type": "BlockBlob", "Content-Type": type },
    body,
  });
  expect(response.status).toBe(201);
}

// A small host app for the client, without generated app files.
const app = defineTestApp({
  schema: defineSchema({}),
  components: { azureBlob: componentTest },
});
const azureBlob = new AzureBlob(app.components.azureBlob, {
  accountName,
  accountKey,
  containerName: "c1",
});
// A container that allows anonymous reads, behind a CDN.
const publicBlob = new AzureBlob(app.components.azureBlob, {
  publicBaseUrl: "https://cdn.example.com/images/",
});
const uploads: { blob: BlobMetadata; upload: PendingUpload }[] = [];
let onUpload: (blob: BlobMetadata) => void | Promise<void> = () => {};

async function requireUser(ctx: {
  auth: { getUserIdentity: () => Promise<unknown> };
}) {
  if (!(await ctx.auth.getUserIdentity())) throw new Error("Unauthorized");
}

const { api, createTest } = app.defineModules({
  files: {
    ...azureBlob.clientApi({
      maxSize: 100,
      checkUpload: async (ctx, hints) => {
        await requireUser(ctx);
        if (hints.fileName === "virus.exe") throw new Error("No executables");
        if (hints.fileName === "avatar-undefined.png") {
          return { maxSize: undefined };
        }
        if (hints.fileName?.startsWith("avatar")) {
          return {
            key: `avatars/${hints.fileName}`,
            allowedContentTypes: ["image/*"],
            context: { purpose: "avatar" },
          };
        }
      },
      checkRead: requireUser,
      checkDelete: async (ctx, key) => {
        await requireUser(ctx);
        if (key.startsWith("locked/")) throw new Error("Locked");
      },
      onUpload: async (_ctx, blob, upload) => {
        uploads.push({ blob, upload });
        await onUpload(blob);
      },
    }),
    getUrl: app.query({
      args: {
        key: v.string(),
        expiresIn: v.optional(v.number()),
        downloadFilename: v.optional(v.string()),
        contentDisposition: v.optional(v.string()),
        cacheControl: v.optional(v.string()),
        contentType: v.optional(v.string()),
      },
      returns: v.string(),
      handler: async (ctx, { key, ...options }) => {
        return await azureBlob.getUrl(ctx, key, options);
      },
    }),
    getPublicUrl: app.query({
      args: { key: v.string(), expiresIn: v.optional(v.number()) },
      returns: v.string(),
      handler: async (ctx, { key, ...options }) => {
        return await publicBlob.getUrl(ctx, key, options);
      },
    }),
    list: app.query({
      args: {
        paginationOpts: paginationOptsValidator,
        prefix: v.optional(v.string()),
      },
      handler: async (ctx, args) => {
        return await azureBlob.listMetadata(ctx, args.paginationOpts, {
          prefix: args.prefix,
        });
      },
    }),
    store: app.action({
      args: { text: v.string(), key: v.optional(v.string()) },
      returns: v.string(),
      handler: async (ctx, args) => {
        return await azureBlob.store(ctx, args.text, {
          key: args.key,
          type: "text/plain",
        });
      },
    }),
    storeBlob: app.action({
      args: {},
      returns: v.string(),
      handler: async (ctx) => {
        return await azureBlob.store(
          ctx,
          new Blob(["<p>hi</p>"], { type: "text/html" }),
        );
      },
    }),
    sync: app.action({
      args: { key: v.string() },
      handler: async (ctx, args) => {
        return await azureBlob.syncMetadata(ctx, args.key);
      },
    }),
    deleteNow: app.action({
      args: { key: v.string() },
      handler: async (ctx, args) => {
        await azureBlob.deleteObject(ctx, args.key);
      },
    }),
    deleteThenFail: app.mutation({
      args: { key: v.string() },
      handler: async (ctx, args) => {
        await azureBlob.deleteObject(ctx, args.key);
        throw new Error("Changed my mind");
      },
    }),
    failedDeletes: app.query({
      args: {},
      handler: async (ctx) =>
        await azureBlob.listFailedDeletes(ctx, {
          numItems: 10,
          cursor: null,
        }),
    }),
    generateUploadUrlFor: app.mutation({
      args: { key: v.string() },
      handler: async (ctx, args) => {
        return await azureBlob.generateUploadUrl(ctx, { key: args.key });
      },
    }),
    unconfigured: app.query({
      args: {},
      handler: async (ctx) => {
        return await new AzureBlob(app.components.azureBlob).getUrl(ctx, "x");
      },
    }),
  },
});

beforeEach(() => {
  azure.clear();
  requests.length = 0;
  uploads.length = 0;
  failNext = null;
  etagCounter = 0;
  onUpload = () => {};
  vi.stubGlobal("fetch", fakeFetch);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-12T10:20:30Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const asUser = () => createTest().withIdentity({ subject: "user1" });

type TestUser = ReturnType<typeof asUser>;

/** Gets an upload URL and uploads to it, as `useUploadFile` does. */
async function upload(
  t: TestUser,
  body = "hello",
  type = "text/plain",
  hints: { fileName?: string; size?: number; contentType?: string } = {},
) {
  const issued = await t.mutation(api.files.generateUploadUrl, hints);
  await browserUpload(issued.url, body, type);
  return issued;
}

/** Runs every scheduled job, such as cleanups, as far into the future as needed. */
async function runScheduled(t: TestUser) {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
}

describe("upload flow", () => {
  test("uploads through a signed URL, then syncs metadata", async () => {
    const t = asUser();
    const { url, key, uploadToken } = await t.mutation(
      api.files.generateUploadUrl,
      {},
    );
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    expect(uploadToken).toMatch(/^[\w-]{32}$/);
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(`${origin}/c1/${key}`);
    // Create-only, expiring in 15 minutes.
    expect(parsed.searchParams.get("sp")).toBe("c");
    expect(parsed.searchParams.get("se")).toBe("2026-11-12T10:35:30Z");

    await browserUpload(url, "hello", "text/plain");
    expect(await t.query(api.files.getMetadata, { key })).toBeNull();

    await t.action(api.files.syncMetadata, { key, uploadToken });
    const expected = {
      key,
      container: "c1",
      size: 5,
      contentType: "text/plain",
      etag: '"0x1"',
      lastModified: Date.parse("2026-11-12T22:57:52Z"),
    };
    expect(await t.query(api.files.getMetadata, { key })).toEqual(expected);
    expect(uploads).toEqual([
      { blob: expected, upload: { owner: expect.any(String) } },
    ]);
  });

  test("an upload URL cannot overwrite an existing blob", async () => {
    const { url } = await upload(asUser(), "one");
    const again = await fetch(url, {
      method: "PUT",
      headers: { "x-ms-blob-type": "BlockBlob" },
      body: "two",
    });
    expect(again.status).toBe(403);
  });

  test("an upload syncs once, even when synced concurrently", async () => {
    const t = asUser();
    const { key, uploadToken } = await upload(t);
    const results = await Promise.allSettled([
      t.action(api.files.syncMetadata, { key, uploadToken }),
      t.action(api.files.syncMetadata, { key, uploadToken }),
      t.action(api.files.syncMetadata, { key, uploadToken }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(uploads).toHaveLength(1);
    await expect(
      t.action(api.files.syncMetadata, { key, uploadToken }),
    ).rejects.toThrow(`No pending upload for key "${key}"`);
    expect(uploads).toHaveLength(1);
  });

  test("only the user the URL was issued to can sync it", async () => {
    const base = createTest();
    const { key, uploadToken } = await upload(
      base.withIdentity({ subject: "user1" }),
    );
    await expect(
      base
        .withIdentity({ subject: "user2" })
        .action(api.files.syncMetadata, { key, uploadToken }),
    ).rejects.toThrow("This upload belongs to another user");
    await expect(
      base.action(api.files.syncMetadata, { key, uploadToken }),
    ).rejects.toThrow("This upload belongs to another user");
    expect(uploads).toHaveLength(0);
    // The rightful owner still can.
    await base
      .withIdentity({ subject: "user1" })
      .action(api.files.syncMetadata, { key, uploadToken });
    expect(uploads).toHaveLength(1);
  });

  test("a wrong upload token is refused", async () => {
    const t = asUser();
    const { key } = await upload(t);
    await expect(
      t.action(api.files.syncMetadata, { key, uploadToken: "guess" }),
    ).rejects.toThrow("No pending upload");
    expect(uploads).toHaveLength(0);
  });

  test("a failing onUpload undoes the sync so it can be retried", async () => {
    const t = asUser();
    const { key, uploadToken } = await upload(t);
    onUpload = () => {
      throw new Error("Not today");
    };
    await expect(
      t.action(api.files.syncMetadata, { key, uploadToken }),
    ).rejects.toThrow("Not today");
    expect(await t.query(api.files.getMetadata, { key })).toBeNull();

    onUpload = () => {};
    await t.action(api.files.syncMetadata, { key, uploadToken });
    expect(await t.query(api.files.getMetadata, { key })).not.toBeNull();
  });

  test("syncing before the file is uploaded fails and can be retried", async () => {
    const t = asUser();
    const { url, key, uploadToken } = await t.mutation(
      api.files.generateUploadUrl,
      {},
    );
    await expect(
      t.action(api.files.syncMetadata, { key, uploadToken }),
    ).rejects.toThrow(`Blob not found in Azure: ${key}`);
    await browserUpload(url, "late", "text/plain");
    await t.action(api.files.syncMetadata, { key, uploadToken });
    expect(uploads).toHaveLength(1);
  });

  test("checkUpload can choose the key, tighten limits and add context", async () => {
    const t = asUser();
    const { key, uploadToken } = await upload(t, "png", "image/png", {
      fileName: "avatar.png",
    });
    expect(key).toBe("avatars/avatar.png");
    await t.action(api.files.syncMetadata, { key, uploadToken });
    expect(uploads[0].upload.context).toEqual({ purpose: "avatar" });

    // The same key cannot be issued twice.
    await expect(
      t.mutation(api.files.generateUploadUrl, { fileName: "avatar.png" }),
    ).rejects.toThrow("Key already in use: avatars/avatar.png");
  });
});

describe("upload limits", () => {
  test("refuses before uploading when the browser's hints break them", async () => {
    const t = asUser();
    await expect(
      t.mutation(api.files.generateUploadUrl, { size: 101 }),
    ).rejects.toThrow("File is too large: 101 bytes, the limit is 100");
    await expect(
      t.mutation(api.files.generateUploadUrl, {
        fileName: "avatar.txt",
        contentType: "text/plain",
      }),
    ).rejects.toThrow("File type is not allowed: text/plain");
    await expect(
      t.mutation(api.files.generateUploadUrl, { fileName: "virus.exe" }),
    ).rejects.toThrow("No executables");
    expect(requests).toHaveLength(0);
  });

  test("deletes an upload that breaks them despite its hints", async () => {
    const t = asUser();
    // The browser claimed a small image, then sent something else.
    const big = await upload(t, "x".repeat(101), "text/plain", { size: 1 });
    await expect(
      t.action(api.files.syncMetadata, {
        key: big.key,
        uploadToken: big.uploadToken,
      }),
    ).rejects.toThrow("File is too large: 101 bytes, the limit is 100");

    const wrongType = await upload(t, "text", "Text/Plain; charset=utf-8", {
      fileName: "avatar.png",
      contentType: "image/png",
    });
    await expect(
      t.action(api.files.syncMetadata, {
        key: wrongType.key,
        uploadToken: wrongType.uploadToken,
      }),
    ).rejects.toThrow("File type is not allowed: text/plain");

    expect(azure.size).toBe(0);
    expect(uploads).toHaveLength(0);
    // Rejected uploads are finished with: they cannot be synced again.
    await expect(
      t.action(api.files.syncMetadata, {
        key: big.key,
        uploadToken: big.uploadToken,
      }),
    ).rejects.toThrow("No pending upload");
  });

  test("matches content types by wildcard, ignoring case and parameters", async () => {
    const t = asUser();
    const { key, uploadToken } = await upload(t, "png", "IMAGE/PNG; x=1", {
      fileName: "avatar2.png",
    });
    await t.action(api.files.syncMetadata, { key, uploadToken });
    expect(uploads).toHaveLength(1);
  });

  test("rejects nonsense sizes before checkUpload sees them", async () => {
    const t = asUser();
    for (const size of [-1, 1.5, Number.MAX_VALUE]) {
      await expect(
        t.mutation(api.files.generateUploadUrl, { size }),
      ).rejects.toThrow("Invalid file size");
    }
  });

  test("a limit checkUpload leaves undefined falls back to clientApi's", async () => {
    const t = asUser();
    await expect(
      t.mutation(api.files.generateUploadUrl, {
        fileName: "avatar-undefined.png",
        size: 101,
      }),
    ).rejects.toThrow("File is too large");
  });

  test("validates limits when they are given", async () => {
    expect(() =>
      azureBlob.clientApi({
        allowedContentTypes: ["image"],
        checkUpload: () => {},
        checkRead: () => {},
        checkDelete: () => {},
      }),
    ).toThrow("Invalid content type pattern: image");
  });
});

describe("orphaned uploads", () => {
  test("are deleted once the upload URL has expired", async () => {
    const t = asUser();
    const { key } = await upload(t);
    expect(azure.size).toBe(1);
    await runScheduled(t);
    expect(azure.size).toBe(0);
    const deletes = requests.filter((r) => r.method === "DELETE");
    expect(deletes).toHaveLength(1);
    // Signed for reading and deleting only this blob.
    expect(deletes[0].url.pathname).toBe(`/c1/${key}`);
    expect(deletes[0].url.searchParams.get("sp")).toBe("rd");
  });

  test("hand the cleanup a URL that is not valid while the upload is", async () => {
    const t = asUser();
    await upload(t);
    await runScheduled(t);
    const head = requests.find((r) => r.method === "HEAD")!;
    // The upload URL expires at 10:35:30 and the cleanup is due 5 minutes later.
    expect(head.url.searchParams.get("st")).toBe("2026-11-12T10:39:30Z");
  });

  test("are not deleted once synced", async () => {
    const t = asUser();
    const { key, uploadToken } = await upload(t);
    await t.action(api.files.syncMetadata, { key, uploadToken });
    await runScheduled(t);
    expect(azure.size).toBe(1);
    expect(await t.query(api.files.getMetadata, { key })).not.toBeNull();
  });

  test("whose onUpload failed are deleted along with nothing else", async () => {
    const t = asUser();
    const kept = await t.action(api.files.store, { text: "keep" });
    const { key, uploadToken } = await upload(t);
    onUpload = () => {
      throw new Error("Rejected");
    };
    await expect(
      t.action(api.files.syncMetadata, { key, uploadToken }),
    ).rejects.toThrow("Rejected");
    await runScheduled(t);
    expect([...azure.keys()]).toEqual([`/c1/${kept}`]);
  });

  test("are retried when Azure is unavailable", async () => {
    const t = asUser();
    await upload(t);
    failNext = 503;
    await runScheduled(t);
    expect(azure.size).toBe(0);
    expect(requests.filter((r) => r.method === "HEAD")).toHaveLength(2);
  });

  test("never touch a blob that existed before the URL was issued", async () => {
    const t = asUser();
    // Written by another tool, so the component does not know about it.
    azure.set("/c1/external.txt", {
      size: 1,
      type: "text/plain",
      etag: '"0xold"',
      created: Date.now() - 60 * 60 * 1000,
    });
    const { url } = await t.mutation(api.files.generateUploadUrlFor, {
      key: "external.txt",
    });
    const put = await fetch(url, {
      method: "PUT",
      headers: { "x-ms-blob-type": "BlockBlob" },
      body: "mine",
    });
    expect(put.status).toBe(403);
    await runScheduled(t);
    expect(azure.get("/c1/external.txt")?.etag).toBe('"0xold"');
  });

  test("are settled when server code syncs or deletes the key", async () => {
    const t = asUser();
    const synced = await upload(t);
    await t.action(api.files.sync, { key: synced.key });
    const deleted = await upload(t);
    await t.mutation(api.files.deleteObject, { key: deleted.key });
    await runScheduled(t);
    expect([...azure.keys()]).toEqual([`/c1/${synced.key}`]);
    expect(requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
  });
});

describe("auth checks", () => {
  test("every exposed function runs its check first", async () => {
    const t = createTest();
    await expect(t.mutation(api.files.generateUploadUrl, {})).rejects.toThrow(
      "Unauthorized",
    );
    await expect(t.query(api.files.getMetadata, { key: "k" })).rejects.toThrow(
      "Unauthorized",
    );
    await expect(
      t.mutation(api.files.deleteObject, { key: "k" }),
    ).rejects.toThrow("Unauthorized");
    expect(requests).toHaveLength(0);
  });

  test("checkDelete receives the key and blocks the delete", async () => {
    const t = asUser();
    await t.action(api.files.store, { text: "keep", key: "locked/a.txt" });
    await expect(
      t.mutation(api.files.deleteObject, { key: "locked/a.txt" }),
    ).rejects.toThrow("Locked");
    await runScheduled(t);
    expect(azure.has("/c1/locked/a.txt")).toBe(true);
  });
});

describe("store", () => {
  test("uploads from an action and records metadata", async () => {
    const t = asUser();
    const key = await t.action(api.files.store, { text: "hello world" });
    expect(azure.get(`/c1/${key}`)).toMatchObject({
      size: 11,
      type: "text/plain",
    });
    expect(await t.query(api.files.getMetadata, { key })).toMatchObject({
      key,
      size: 11,
      contentType: "text/plain",
    });
  });

  test("uses a Blob's own type and overwrites an existing key", async () => {
    const t = asUser();
    const key = await t.action(api.files.storeBlob, {});
    expect(azure.get(`/c1/${key}`)?.type).toBe("text/html");

    await t.action(api.files.store, { text: "v1", key: "a/b.txt" });
    await t.action(api.files.store, { text: "version 2", key: "a/b.txt" });
    expect(
      (await t.query(api.files.getMetadata, { key: "a/b.txt" }))?.size,
    ).toBe(9);
  });

  test("surfaces Azure errors without leaking the signed URL", async () => {
    failNext = 503;
    const error = await asUser()
      .action(api.files.store, { text: "x", key: "k" })
      .catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      'failed to store "k": 503 ServerBusy',
    );
    expect((error as Error).message).not.toContain("sig=");
  });
});

describe("deleteObject", () => {
  const deletes = () => requests.filter((r) => r.method === "DELETE");

  test("in a mutation, removes the metadata at once and the blob after", async () => {
    const t = asUser();
    const key = await t.action(api.files.store, { text: "bye" });
    await t.mutation(api.files.deleteObject, { key });
    expect(await t.query(api.files.getMetadata, { key })).toBeNull();
    expect(azure.size).toBe(1);
    await runScheduled(t);
    expect(azure.size).toBe(0);
    // Only deletes the version that was synced.
    expect(deletes()[0].url.searchParams.get("sp")).toBe("d");
  });

  test("in a mutation that fails, deletes nothing", async () => {
    const t = asUser();
    const key = await t.action(api.files.store, { text: "keep" });
    await expect(t.mutation(api.files.deleteThenFail, { key })).rejects.toThrow(
      "Changed my mind",
    );
    await runScheduled(t);
    expect(azure.size).toBe(1);
    expect(await t.query(api.files.getMetadata, { key })).not.toBeNull();
    expect(deletes()).toHaveLength(0);
  });

  test("retries a queued delete when Azure has a transient failure", async () => {
    const t = asUser();
    const key = await t.action(api.files.store, { text: "bye" });
    await t.mutation(api.files.deleteObject, { key });
    failNext = 500;
    await runScheduled(t);
    expect(azure.size).toBe(0);
    expect(deletes()).toHaveLength(2);
    expect(await t.query(api.files.failedDeletes, {})).toMatchObject({
      page: [],
    });
  });

  test("records a delete Azure refuses for good, and retries it on request", async () => {
    const t = asUser();
    const key = await t.action(api.files.store, { text: "bye" });
    await t.mutation(api.files.deleteObject, { key });
    vi.spyOn(console, "error").mockImplementation(() => {});
    failNext = 403;
    await runScheduled(t);
    expect(deletes()).toHaveLength(1);
    expect(await t.query(api.files.failedDeletes, {})).toEqual({
      page: [{ key, attempts: 1, lastError: "403 ServerBusy" }],
      isDone: true,
      continueCursor: key,
    });

    await t.mutation(api.files.deleteObject, { key });
    await runScheduled(t);
    expect(azure.size).toBe(0);
    expect((await t.query(api.files.failedDeletes, {})).page).toEqual([]);
  });

  test("a queued delete keeps a blob written to the key since", async () => {
    const t = asUser();
    const key = await t.action(api.files.store, { text: "old" });
    await t.mutation(api.files.deleteObject, { key });
    // Another tool overwrites the key before the delete runs.
    azure.set(`/c1/${key}`, { ...azure.get(`/c1/${key}`)!, etag: '"0xnew"' });
    await runScheduled(t);
    expect(azure.get(`/c1/${key}`)?.etag).toBe('"0xnew"');
  });

  test("a key cannot get an upload URL while it is being deleted", async () => {
    const t = asUser();
    await t.action(api.files.store, { text: "bye", key: "reused" });
    await t.mutation(api.files.deleteObject, { key: "reused" });
    await expect(
      t.mutation(api.files.generateUploadUrlFor, { key: "reused" }),
    ).rejects.toThrow("Key is still being deleted: reused");
    await runScheduled(t);
    await t.mutation(api.files.generateUploadUrlFor, { key: "reused" });
  });

  test("store supersedes a queued delete of the same key", async () => {
    const t = asUser();
    await t.action(api.files.store, { text: "v1", key: "k" });
    await t.mutation(api.files.deleteObject, { key: "k" });
    await t.action(api.files.store, { text: "v2", key: "k" });
    await runScheduled(t);
    expect(azure.size).toBe(1);
    expect(await t.query(api.files.getMetadata, { key: "k" })).not.toBeNull();
  });

  test("in an action, deletes the blob and its metadata at once", async () => {
    const t = asUser();
    const key = await t.action(api.files.store, { text: "bye" });
    await t.action(api.files.deleteNow, { key });
    expect(azure.size).toBe(0);
    expect(await t.query(api.files.getMetadata, { key })).toBeNull();
  });

  test("succeeds when the blob is already gone", async () => {
    const t = asUser();
    const key = await t.action(api.files.store, { text: "bye" });
    azure.clear();
    await t.action(api.files.deleteNow, { key });
    expect(await t.query(api.files.getMetadata, { key })).toBeNull();
  });

  test("in an action, keeps the metadata if Azure fails", async () => {
    const t = asUser();
    const key = await t.action(api.files.store, { text: "bye" });
    failNext = 500;
    await expect(t.action(api.files.deleteNow, { key })).rejects.toThrow(
      "failed to delete",
    );
    expect(await t.query(api.files.getMetadata, { key })).not.toBeNull();
  });
});

describe("syncMetadata", () => {
  test("removes a stale row when the blob has gone from Azure", async () => {
    const t = asUser();
    const key = await t.action(api.files.store, { text: "x" });
    azure.clear();
    await expect(t.action(api.files.sync, { key })).rejects.toThrow(
      "Blob not found",
    );
    expect(await t.query(api.files.getMetadata, { key })).toBeNull();
  });
});

describe("listMetadata", () => {
  test("paginates the container's blobs", async () => {
    const t = asUser();
    for (const key of ["b", "a", "c"]) {
      await t.action(api.files.store, { text: key, key });
    }
    const result = await t.query(api.files.list, {
      paginationOpts: { numItems: 2, cursor: null },
    });
    expect(result.page.map((blob) => blob.key)).toEqual(["a", "b"]);
    expect(result.isDone).toBe(false);
    const rest = await t.query(api.files.list, {
      paginationOpts: { numItems: 2, cursor: result.continueCursor },
    });
    expect(rest.page.map((blob) => blob.key)).toEqual(["c"]);
    expect(rest.isDone).toBe(true);
  });

  test("filters by key prefix", async () => {
    const t = asUser();
    for (const key of ["avatars/1", "avatars/2", "docs/1"]) {
      await t.action(api.files.store, { text: key, key });
    }
    const result = await t.query(api.files.list, {
      paginationOpts: { numItems: 10, cursor: null },
      prefix: "avatars/",
    });
    expect(result.page.map((blob) => blob.key)).toEqual([
      "avatars/1",
      "avatars/2",
    ]);
    expect(result.isDone).toBe(true);
  });
});

describe("getUrl", () => {
  test("returns a read-only URL", async () => {
    const url = new URL(await asUser().query(api.files.getUrl, { key: "a/b" }));
    expect(url.origin + url.pathname).toBe(`${origin}/c1/a/b`);
    expect(url.searchParams.get("sp")).toBe("r");
  });

  test("is stable within a window and valid for 1x to 2x expiresIn", async () => {
    const t = asUser();
    const args = { key: "k", expiresIn: 600 };
    // 10:20:30 falls in the 10:20-10:30 window, so the URL expires at 10:40.
    const first = await t.query(api.files.getUrl, args);
    expect(new URL(first).searchParams.get("se")).toBe("2026-11-12T10:40:00Z");

    vi.setSystemTime(new Date("2026-11-12T10:29:59Z"));
    expect(await t.query(api.files.getUrl, args)).toBe(first);

    vi.setSystemTime(new Date("2026-11-12T10:30:00Z"));
    const next = await t.query(api.files.getUrl, args);
    expect(new URL(next).searchParams.get("se")).toBe("2026-11-12T10:50:00Z");
  });

  test("defaults to one hour", async () => {
    const url = await asUser().query(api.files.getUrl, { key: "k" });
    expect(new URL(url).searchParams.get("se")).toBe("2026-11-12T12:00:00Z");
  });

  test("signs response header overrides into the URL", async () => {
    const url = new URL(
      await asUser().query(api.files.getUrl, {
        key: "k",
        cacheControl: "public, max-age=31536000, immutable",
        contentType: "text/plain; charset=utf-8",
        contentDisposition: "inline",
      }),
    );
    expect(url.searchParams.get("rscc")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(url.searchParams.get("rsct")).toBe("text/plain; charset=utf-8");
    expect(url.searchParams.get("rscd")).toBe("inline");
    expect(url.searchParams.has("rsce")).toBe(false);
  });

  test("downloadFilename encodes any name safely", async () => {
    const url = new URL(
      await asUser().query(api.files.getUrl, {
        key: "k",
        downloadFilename: 'Résumé "final" (1).pdf',
      }),
    );
    expect(url.searchParams.get("rscd")).toBe(
      'attachment; filename="R_sum_ _final_ (1).pdf"; ' +
        "filename*=UTF-8''R%C3%A9sum%C3%A9%20%22final%22%20%281%29.pdf",
    );
  });

  test("rejects conflicting or unsafe header options", async () => {
    const t = asUser();
    await expect(
      t.query(api.files.getUrl, {
        key: "k",
        downloadFilename: "a.txt",
        contentDisposition: "inline",
      }),
    ).rejects.toThrow("either downloadFilename or contentDisposition");
    await expect(
      t.query(api.files.getUrl, {
        key: "k",
        cacheControl: "no-cache\r\nx-evil: 1",
      }),
    ).rejects.toThrow("cacheControl must not contain line breaks");
  });

  test("returns an unsigned URL when publicBaseUrl is set", async () => {
    const t = asUser();
    expect(await t.query(api.files.getPublicUrl, { key: "a b/c#1.png" })).toBe(
      "https://cdn.example.com/images/a%20b/c%231.png",
    );
    await expect(
      t.query(api.files.getPublicUrl, { key: "k", expiresIn: 60 }),
    ).rejects.toThrow("expiresIn cannot be used with publicBaseUrl");
    await expect(t.query(api.files.getPublicUrl, { key: "" })).rejects.toThrow(
      "key must not be empty",
    );
  });
});

describe("configuration", () => {
  test("reads credentials from environment variables", async () => {
    vi.stubEnv("AZURE_STORAGE_ACCOUNT", "envaccount");
    vi.stubEnv("AZURE_STORAGE_ACCOUNT_KEY", accountKey);
    vi.stubEnv("AZURE_STORAGE_CONTAINER", "envcontainer");
    const url = new URL(await asUser().query(api.files.unconfigured, {}));
    expect(url.origin + url.pathname).toBe(
      "https://envaccount.blob.core.windows.net/envcontainer/x",
    );
  });

  test("honours an endpoint override", async () => {
    vi.stubEnv("AZURE_STORAGE_ACCOUNT", accountName);
    vi.stubEnv("AZURE_STORAGE_ACCOUNT_KEY", accountKey);
    vi.stubEnv("AZURE_STORAGE_CONTAINER", "c1");
    vi.stubEnv("AZURE_STORAGE_ENDPOINT", "http://127.0.0.1:10000/dev");
    const url = new URL(await asUser().query(api.files.unconfigured, {}));
    expect(url.origin + url.pathname).toBe("http://127.0.0.1:10000/dev/c1/x");
    expect(url.searchParams.get("spr")).toBe("https,http");
  });

  test("names the missing environment variables", async () => {
    vi.stubEnv("AZURE_STORAGE_ACCOUNT", "envaccount");
    vi.stubEnv("AZURE_STORAGE_ACCOUNT_KEY", "");
    vi.stubEnv("AZURE_STORAGE_CONTAINER", "");
    await expect(asUser().query(api.files.unconfigured, {})).rejects.toThrow(
      "Set AZURE_STORAGE_ACCOUNT_KEY, AZURE_STORAGE_CONTAINER",
    );
  });
});
