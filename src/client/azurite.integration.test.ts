/**
 * Runs the client against a real Azurite emulator, to check that Azure
 * accepts what we sign. Run with `pnpm run test:integration`.
 */
import { describe, expect, inject, test } from "vitest";
import { defineTestApp } from "convex-test";
import { defineSchema } from "convex/server";
import { v } from "convex/values";
import { AzureBlob } from "./index.js";
import componentTest from "../test.js";
import { generateBlobSasUrl } from "../shared/sas.js";
import type { UserDelegationKey } from "../shared/sas.js";

declare module "vitest" {
  export interface ProvidedContext {
    azurite: {
      accountName: string;
      accountKey: string;
      containerName: string;
      endpoint: string;
    };
  }
}

const azurite = inject("azurite");

const app = defineTestApp({
  schema: defineSchema({}),
  components: { azureBlob: componentTest },
});
const azureBlob = new AzureBlob(app.components.azureBlob, azurite);
// Upload URLs that expire after a second and are cleaned up straight away.
const shortLived = new AzureBlob(app.components.azureBlob, {
  ...azurite,
  uploadUrlExpiresIn: 1,
  uploadCleanupDelay: 0,
});
const allow = async () => {};
const { api, createTest } = app.defineModules({
  files: {
    ...azureBlob.clientApi({
      maxSize: 1024,
      checkUpload: allow,
      checkRead: allow,
      checkDelete: allow,
    }),
    generateUploadUrlFor: app.mutation({
      args: { key: v.string() },
      handler: async (ctx, args) => {
        return await azureBlob.generateUploadUrl(ctx, { key: args.key });
      },
    }),
    syncUpload: app.action({
      args: { key: v.string(), uploadToken: v.string() },
      handler: async (ctx, args) => {
        await azureBlob.syncUpload(ctx, args);
      },
    }),
    deleteNow: app.action({
      args: { key: v.string() },
      handler: async (ctx, args) => {
        await azureBlob.deleteObject(ctx, args.key);
      },
    }),
    generateShortLivedUploadUrl: app.mutation({
      args: {},
      handler: async (ctx) => await shortLived.generateUploadUrl(ctx),
    }),
    getUrl: app.query({
      args: {
        key: v.string(),
        downloadFilename: v.optional(v.string()),
        cacheControl: v.optional(v.string()),
        contentType: v.optional(v.string()),
      },
      returns: v.string(),
      handler: async (ctx, { key, ...options }) =>
        await azureBlob.getUrl(ctx, key, options),
    }),
    list: app.query({
      args: { prefix: v.string(), cursor: v.union(v.string(), v.null()) },
      handler: async (ctx, { prefix, cursor }) =>
        await azureBlob.listMetadata(ctx, { numItems: 2, cursor }, { prefix }),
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
  },
});

function put(url: string, body: string, type = "text/plain") {
  return fetch(url, {
    method: "PUT",
    headers: { "x-ms-blob-type": "BlockBlob", "Content-Type": type },
    body,
  });
}

/** Polls `url` while scheduled functions run, until it returns `status`. */
async function waitForStatus(
  t: ReturnType<typeof createTest>,
  url: string,
  status: number,
): Promise<number> {
  const deadline = Date.now() + 10_000;
  let last = 0;
  while (last !== status && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await t.finishInProgressScheduledFunctions();
    const response = await fetch(url);
    last = response.status;
    await response.arrayBuffer();
  }
  return last;
}

describe("against Azurite", () => {
  test("browser upload, sync, read and delete", async () => {
    const t = createTest();
    const { url, key, uploadToken } = await t.mutation(
      api.files.generateUploadUrl,
      {},
    );
    expect((await put(url, "hello azure", "image/png")).status).toBe(201);

    await t.action(api.files.syncMetadata, { key, uploadToken });
    const metadata = await t.query(api.files.getMetadata, { key });
    expect(metadata).toMatchObject({
      key,
      container: azurite.containerName,
      size: 11,
      contentType: "image/png",
    });
    expect(metadata?.etag).toMatch(/^".+"$/);
    expect(Math.abs(metadata!.lastModified - Date.now())).toBeLessThan(60_000);

    const readUrl = await t.query(api.files.getUrl, { key });
    const read = await fetch(readUrl);
    expect(read.status).toBe(200);
    expect(read.headers.get("content-type")).toBe("image/png");
    expect(await read.text()).toBe("hello azure");

    await t.action(api.files.deleteNow, { key });
    expect((await fetch(readUrl)).status).toBe(404);
    expect(await t.query(api.files.getMetadata, { key })).toBeNull();
    // Deleting again is not an error.
    await t.action(api.files.deleteNow, { key });
  });

  test("an upload URL creates a blob but cannot overwrite or read it", async () => {
    const { url } = await createTest().mutation(
      api.files.generateUploadUrl,
      {},
    );
    expect((await put(url, "first")).status).toBe(201);
    const overwrite = await put(url, "second");
    expect(overwrite.status).toBe(403);
    await overwrite.text();
    const read = await fetch(url);
    expect(read.status).toBe(403);
    await read.text();
  });

  test("a read URL cannot write or delete", async () => {
    const t = createTest();
    const key = await t.action(api.files.store, { text: "read only" });
    const readUrl = await t.query(api.files.getUrl, { key });
    const write = await put(readUrl, "changed");
    expect(write.status).toBe(403);
    await write.text();
    const del = await fetch(readUrl, { method: "DELETE" });
    expect(del.status).toBe(403);
    await del.text();
    expect(await (await fetch(readUrl)).text()).toBe("read only");
  });

  test("store overwrites an existing key", async () => {
    const t = createTest();
    const key = `overwrite-${crypto.randomUUID()}.txt`;
    await t.action(api.files.store, { text: "v1", key });
    await t.action(api.files.store, { text: "version 2", key });
    expect((await t.query(api.files.getMetadata, { key }))?.size).toBe(9);
    const readUrl = await t.query(api.files.getUrl, { key });
    expect(await (await fetch(readUrl)).text()).toBe("version 2");
  });

  test("keys with slashes, spaces and non-ASCII characters round-trip", async () => {
    const t = createTest();
    const key = `users/${crypto.randomUUID()}/été photo #1 +(a&b)?.txt`;
    const { url, uploadToken } = await t.mutation(
      api.files.generateUploadUrlFor,
      { key },
    );
    expect((await put(url, "tricky")).status).toBe(201);
    await t.action(api.files.syncUpload, { key, uploadToken });
    expect((await t.query(api.files.getMetadata, { key }))?.size).toBe(6);
    const readUrl = await t.query(api.files.getUrl, { key });
    expect(await (await fetch(readUrl)).text()).toBe("tricky");
    await t.action(api.files.deleteNow, { key });
    expect((await fetch(readUrl)).status).toBe(404);
  });

  test("syncing a key that was never uploaded fails", async () => {
    const t = createTest();
    const { key, uploadToken } = await t.mutation(
      api.files.generateUploadUrl,
      {},
    );
    await expect(
      t.action(api.files.syncMetadata, { key, uploadToken }),
    ).rejects.toThrow("Blob not found in Azure");
  });

  test("concurrent syncs of one upload succeed once", async () => {
    const t = createTest();
    const { url, key, uploadToken } = await t.mutation(
      api.files.generateUploadUrl,
      {},
    );
    expect((await put(url, "once")).status).toBe(201);
    const results = await Promise.allSettled(
      [1, 2, 3].map(() =>
        t.action(api.files.syncMetadata, { key, uploadToken }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  test("another user cannot sync someone else's upload", async () => {
    const t = createTest();
    const { url, key, uploadToken } = await t
      .withIdentity({ subject: "alice" })
      .mutation(api.files.generateUploadUrl, {});
    expect((await put(url, "alice's")).status).toBe(201);
    await expect(
      t
        .withIdentity({ subject: "mallory" })
        .action(api.files.syncMetadata, { key, uploadToken }),
    ).rejects.toThrow("This upload belongs to another user");
    expect(await t.query(api.files.getMetadata, { key })).toBeNull();
  });

  test("an upload over maxSize is deleted from Azure when synced", async () => {
    const t = createTest();
    // The browser claims a small file, then sends a large one.
    const { url, key, uploadToken } = await t.mutation(
      api.files.generateUploadUrl,
      { size: 10 },
    );
    expect((await put(url, "x".repeat(2000))).status).toBe(201);
    await expect(
      t.action(api.files.syncMetadata, { key, uploadToken }),
    ).rejects.toThrow("File is too large: 2000 bytes, the limit is 1024");
    const readUrl = await t.query(api.files.getUrl, { key });
    const read = await fetch(readUrl);
    expect(read.status).toBe(404);
    await read.text();
  });

  test("a delete from a mutation removes the blob once it commits", async () => {
    const t = createTest();
    const key = await t.action(api.files.store, { text: "queued" });
    const readUrl = await t.query(api.files.getUrl, { key });
    await t.mutation(api.files.deleteObject, { key });
    expect(await t.query(api.files.getMetadata, { key })).toBeNull();
    expect(await waitForStatus(t, readUrl, 404)).toBe(404);
  });

  test("an upload that is never synced is deleted after its URL expires", async () => {
    const t = createTest();
    const { url, key } = await t.mutation(
      api.files.generateShortLivedUploadUrl,
      {},
    );
    expect((await put(url, "orphan")).status).toBe(201);
    const readUrl = await t.query(api.files.getUrl, { key });
    expect((await fetch(readUrl)).status).toBe(200);

    // The cleanup is scheduled for when the URL expires, a second from now.
    expect(await waitForStatus(t, readUrl, 404)).toBe(404);
  });

  test("Azure honours the response headers signed into a read URL", async () => {
    const t = createTest();
    const key = await t.action(api.files.store, { text: "report" });
    const url = await t.query(api.files.getUrl, {
      key,
      downloadFilename: "Q3 résumé.txt",
      cacheControl: "private, max-age=60",
      contentType: "text/csv",
    });
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe(
      `attachment; filename="Q3 r_sum_.txt"; filename*=UTF-8''Q3%20r%C3%A9sum%C3%A9.txt`,
    );
    expect(response.headers.get("cache-control")).toBe("private, max-age=60");
    expect(response.headers.get("content-type")).toBe("text/csv");
    expect(await response.text()).toBe("report");
  });

  test("lists metadata by prefix, page by page", async () => {
    const t = createTest();
    const prefix = `prefix-${crypto.randomUUID()}/`;
    for (const name of ["a", "b", "c"]) {
      await t.action(api.files.store, { text: name, key: prefix + name });
    }
    await t.action(api.files.store, {
      text: "x",
      key: `${prefix.slice(0, -1)}x`,
    });
    const first = await t.query(api.files.list, { prefix, cursor: null });
    expect(first.page.map((b) => b.key)).toEqual([prefix + "a", prefix + "b"]);
    const rest = await t.query(api.files.list, {
      prefix,
      cursor: first.continueCursor,
    });
    expect(rest.page.map((b) => b.key)).toEqual([prefix + "c"]);
    expect(rest.isDone).toBe(true);
  });

  test("expired and tampered URLs are rejected", async () => {
    const t = createTest();
    const key = await t.action(api.files.store, { text: "secret" });

    const expired = await fetch(
      await generateBlobSasUrl({
        ...azurite,
        blobName: key,
        permissions: "r",
        expiresOn: Date.now() - 60_000,
      }),
    );
    expect(expired.status).toBe(403);
    await expired.text();

    // A URL signed for one blob must not open another.
    const other = await t.action(api.files.store, { text: "other" });
    const tampered = (await t.query(api.files.getUrl, { key: other })).replace(
      other,
      key,
    );
    const response = await fetch(tampered);
    expect(response.status).toBe(403);
    await response.text();
  });
});

/**
 * A user delegation key as Azurite would issue it. Azurite derives the key's
 * value from its other fields and a fixed seed (`getUserDelegationKeyValue` in
 * its source), so this needs no Entra ID sign-in.
 */
async function azuriteDelegationKey(
  start: number,
  expiry: number,
): Promise<UserDelegationKey> {
  const isoTime = (time: number) =>
    new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z");
  const key = {
    signedObjectId: "11111111-1111-1111-1111-111111111111",
    signedTenantId: "22222222-2222-2222-2222-222222222222",
    signedStart: isoTime(start),
    signedExpiry: isoTime(expiry),
    signedService: "b",
    signedVersion: "2022-11-02",
  };
  const encoder = new TextEncoder();
  const seed = await crypto.subtle.importKey(
    "raw",
    encoder.encode("azurite-user-delegation-signing-seed-v1"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const value = await crypto.subtle.sign(
    "HMAC",
    seed,
    encoder.encode(Object.values(key).join("\n")),
  );
  return {
    ...key,
    value: btoa(String.fromCharCode(...new Uint8Array(value))),
  };
}

describe("user delegation SAS against Azurite", () => {
  const HOUR = 60 * 60 * 1000;
  const { accountName, containerName, endpoint } = azurite;

  async function sign(permissions: string, blobName: string) {
    const now = Date.now();
    return await generateBlobSasUrl({
      accountName,
      containerName,
      endpoint,
      blobName,
      permissions,
      expiresOn: now + HOUR,
      userDelegationKey: await azuriteDelegationKey(now - HOUR, now + 2 * HOUR),
      ...(permissions === "r" ? { cacheControl: "no-cache" } : {}),
    });
  }

  test("creates, reads and deletes a blob, within its permissions", async () => {
    const key = `delegated/a b+ü/${crypto.randomUUID()}`;
    const createUrl = await sign("c", key);
    expect((await put(createUrl, "hello")).status).toBe(201);
    expect((await put(createUrl, "again")).status).not.toBe(201);

    const readUrl = await sign("r", key);
    const read = await fetch(readUrl);
    expect(read.status).toBe(200);
    expect(read.headers.get("cache-control")).toBe("no-cache");
    expect(await read.text()).toBe("hello");
    expect((await fetch(readUrl, { method: "DELETE" })).status).toBe(403);

    const deleteUrl = await sign("d", key);
    expect((await fetch(deleteUrl, { method: "DELETE" })).status).toBe(202);
    expect((await fetch(readUrl)).status).toBe(404);
  });

  test("rejects a URL whose signed key fields were changed", async () => {
    const url = new URL(await sign("c", `delegated/${crypto.randomUUID()}`));
    url.searchParams.set("skoid", "33333333-3333-3333-3333-333333333333");
    expect((await put(url.toString(), "hello")).status).toBe(403);
  });
});
