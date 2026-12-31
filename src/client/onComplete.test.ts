import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defineTestApp } from "convex-test";
import {
  defineSchema,
  defineTable,
  makeFunctionReference,
} from "convex/server";
import type { GenericActionCtx, GenericDataModel } from "convex/server";
import { v } from "convex/values";
import { AzureBlob, completedUploadValidator } from "./index.js";
import type { OnUploadComplete } from "./index.js";
import { SYNC_LEASE_MS } from "../component/uploads.js";
import componentTest from "../test.js";

/** An in-memory stand-in for Azure: ETags by URL path. */
const azure = new Map<string, { etag: string; created: number }>();
let etagCounter = 0;

async function fakeFetch(input: string, init?: RequestInit) {
  const { pathname } = new URL(input);
  if (init?.method === "PUT") {
    const etag = `"0x${++etagCounter}"`;
    azure.set(pathname, { etag, created: Date.now() });
    return new Response(null, { status: 201 });
  }
  const blob = azure.get(pathname);
  if (!blob) return new Response(null, { status: 404 });
  if (init?.method === "DELETE") {
    azure.delete(pathname);
    return new Response(null, { status: 202 });
  }
  return new Response(null, {
    headers: {
      "content-length": "5",
      "content-type": "text/plain",
      etag: blob.etag,
      "x-ms-creation-time": new Date(blob.created).toUTCString(),
    },
  });
}

/**
 * Where the action dies: at its nth mutation, either before the mutation runs
 * or after it commits. Nothing the action does after that has any effect.
 */
type Crash = { at: number; committed: boolean };
let crash: Crash | null = null;
let mutationsRun = 0;
let failOnComplete = false;
let events: string[] = [];

type RunMutation = GenericActionCtx<GenericDataModel>["runMutation"];

/** Makes `ctx` die as `crash` says. */
function mortal<Ctx extends { runMutation: RunMutation }>(ctx: Ctx): Ctx {
  let dead = false;
  const runMutation: RunMutation = async (mutation, ...args) => {
    if (dead) throw new Error("Crashed");
    const dying = ++mutationsRun === crash?.at;
    if (dying) dead = true;
    if (dying && !crash?.committed) throw new Error("Crashed");
    const result = await ctx.runMutation(mutation, ...args);
    if (dying) throw new Error("Crashed");
    return result;
  };
  return { ...ctx, runMutation };
}

const app = defineTestApp({
  schema: defineSchema({
    files: defineTable(completedUploadValidator.fields),
  }),
  components: { azureBlob: componentTest },
});
const azureBlob = new AzureBlob(app.components.azureBlob, {
  accountName: "devstoreaccount1",
  // The well-known Azurite development key. Not a secret.
  accountKey:
    "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==",
  containerName: "c1",
});

const allow = async () => {};
const syncArgs = { key: v.string(), uploadToken: v.string() };
// By name, since `internal` only exists once the modules below are defined.
const onComplete = makeFunctionReference<"mutation">(
  "files:saveFile",
) as unknown as OnUploadComplete;

const { api, createTest } = app.defineModules({
  files: {
    ...azureBlob.clientApi({
      checkUpload: async () => ({ context: { album: "a1" } }),
      checkRead: allow,
      checkDelete: allow,
      onComplete,
    }),
    saveFile: app.internalMutation({
      args: completedUploadValidator.fields,
      returns: v.null(),
      handler: async (ctx, args) => {
        events.push("onComplete");
        await ctx.db.insert("files", args);
        if (failOnComplete) throw new Error("Not today");
        return null;
      },
    }),
    /** Links the new blob and deletes the ones it replaces. */
    replaceFile: app.internalMutation({
      args: completedUploadValidator.fields,
      returns: v.null(),
      handler: async (ctx, args) => {
        for (const old of await ctx.db.query("files").collect()) {
          await ctx.db.delete("files", old._id);
          await azureBlob.deleteObject(ctx, old.blob.key);
        }
        await ctx.db.insert("files", args);
        return null;
      },
    }),
    syncReplacing: app.action({
      args: syncArgs,
      handler: async (ctx, args) => {
        await azureBlob.syncUpload(ctx, args, {
          owner: (await ctx.auth.getUserIdentity())?.tokenIdentifier,
          onComplete: makeFunctionReference<"mutation">(
            "files:replaceFile",
          ) as unknown as OnUploadComplete,
        });
      },
    }),
    /** A sync whose action can die, as `crash` says. */
    mortalSync: app.action({
      args: syncArgs,
      handler: async (ctx, args) => {
        await azureBlob.syncUpload(mortal(ctx), args, {
          owner: (await ctx.auth.getUserIdentity())?.tokenIdentifier,
          onComplete,
        });
      },
    }),
    syncWithBoth: app.action({
      args: { ...syncArgs, deleteInOnUpload: v.optional(v.boolean()) },
      handler: async (ctx, { deleteInOnUpload, ...args }) => {
        await azureBlob.syncUpload(ctx, args, {
          owner: (await ctx.auth.getUserIdentity())?.tokenIdentifier,
          onUpload: async (blob) => {
            events.push("onUpload");
            expect(await azureBlob.getMetadata(ctx, blob.key)).toEqual(blob);
            if (deleteInOnUpload) await azureBlob.deleteObject(ctx, blob.key);
          },
          onComplete,
        });
      },
    }),
    list: app.query({
      args: {},
      handler: async (ctx) => await ctx.db.query("files").collect(),
    }),
  },
});

beforeEach(() => {
  azure.clear();
  etagCounter = 0;
  crash = null;
  mutationsRun = 0;
  failOnComplete = false;
  events = [];
  vi.stubGlobal("fetch", fakeFetch);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-12T10:20:30Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const asUser = () => createTest().withIdentity({ tokenIdentifier: "user1" });
type TestUser = ReturnType<typeof asUser>;

async function upload(t: TestUser) {
  const { url, key, uploadToken } = await t.mutation(
    api.files.generateUploadUrl,
    {},
  );
  await fetch(url, { method: "PUT", body: "hello" });
  return { key, uploadToken };
}

const runCleanups = (t: TestUser) =>
  t.finishAllScheduledFunctions(vi.runAllTimers);

/** Checks the app, the component and Azure agree on whether the blob exists. */
async function expectConsistent(t: TestUser, key: string, exists: boolean) {
  expect(await t.query(api.files.list, {})).toHaveLength(exists ? 1 : 0);
  expect((await t.query(api.files.getMetadata, { key })) !== null).toBe(exists);
  expect(azure.has(`/c1/${key}`)).toBe(exists);
}

describe("onComplete", () => {
  test("receives the blob, owner and context", async () => {
    const t = asUser();
    const args = await upload(t);
    await t.action(api.files.syncMetadata, args);
    expect(await t.query(api.files.list, {})).toMatchObject([
      {
        blob: { key: args.key, container: "c1", size: 5 },
        owner: "user1",
        context: { album: "a1" },
      },
    ]);
    await runCleanups(t);
    await expectConsistent(t, args.key, true);
  });

  test("runs once, even when synced concurrently", async () => {
    const t = asUser();
    const args = await upload(t);
    const results = await Promise.allSettled([
      t.action(api.files.syncMetadata, args),
      t.action(api.files.syncMetadata, args),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await expectConsistent(t, args.key, true);
  });

  test("undoes the sync if it throws, so it can be retried", async () => {
    const t = asUser();
    const args = await upload(t);
    failOnComplete = true;
    await expect(t.action(api.files.syncMetadata, args)).rejects.toThrow(
      "Not today",
    );
    expect(await t.query(api.files.list, {})).toEqual([]);
    expect(await t.query(api.files.getMetadata, { key: args.key })).toBeNull();

    failOnComplete = false;
    await t.action(api.files.syncMetadata, args);
    await expectConsistent(t, args.key, true);
  });

  test("can delete the blob that the new one replaces", async () => {
    const t = asUser();
    const first = await upload(t);
    await t.action(api.files.syncReplacing, first);
    const second = await upload(t);
    await t.action(api.files.syncReplacing, second);
    await runCleanups(t);
    expect([...azure.keys()]).toEqual([`/c1/${second.key}`]);
    await expectConsistent(t, second.key, true);
  });

  test("runs after onUpload, which can read the metadata", async () => {
    const t = asUser();
    await t.action(api.files.syncWithBoth, await upload(t));
    expect(events).toEqual(["onUpload", "onComplete"]);
  });

  test("does not run if the blob was deleted while syncing", async () => {
    const t = asUser();
    const args = await upload(t);
    await expect(
      t.action(api.files.syncWithBoth, { ...args, deleteInOnUpload: true }),
    ).rejects.toThrow("Upload was deleted or taken over while syncing");
    expect(events).toEqual(["onUpload"]);
    await expectConsistent(t, args.key, false);
  });

  // A sync makes two mutations: claim and complete.
  const crashes = [1, 2].flatMap((at) =>
    [false, true].map((committed) => ({ at, committed })),
  );

  test("a sync makes the mutations the crash tests cover", async () => {
    const t = asUser();
    await t.action(api.files.mortalSync, await upload(t));
    expect(mutationsRun).toBe(2);
  });

  describe.each(crashes)(
    "when the action dies at mutation $at (committed: $committed)",
    (where) => {
      const completed = where.at === 2 && where.committed;

      test("cleanup never deletes a blob the app has linked", async () => {
        const t = asUser();
        const args = await upload(t);
        crash = where;
        await expect(t.action(api.files.mortalSync, args)).rejects.toThrow(
          "Crashed",
        );
        await runCleanups(t);
        await expectConsistent(t, args.key, completed);
      });

      test("a retry never links the blob twice", async () => {
        const t = asUser();
        const args = await upload(t);
        crash = where;
        await expect(t.action(api.files.mortalSync, args)).rejects.toThrow(
          "Crashed",
        );
        crash = null;
        vi.setSystemTime(Date.now() + SYNC_LEASE_MS + 1);
        const retry = t.action(api.files.mortalSync, args);
        if (completed) await expect(retry).rejects.toThrow("No pending upload");
        else await retry;
        await runCleanups(t);
        await expectConsistent(t, args.key, true);
      });
    },
  );
});
