/**
 * Runs the client with Entra ID against an Azurite emulator that issues and
 * checks real user delegation keys. Only Entra ID's token endpoint is fake; see
 * `test/azurite.setup.js`. Run with `pnpm run test:integration`.
 */
import { describe, expect, inject, test } from "vitest";
import { defineTestApp } from "convex-test";
import { defineSchema } from "convex/server";
import { v } from "convex/values";
import { AzureBlob } from "./index.js";
import componentTest from "../test.js";

declare module "vitest" {
  export interface ProvidedContext {
    azuriteEntra: {
      accountName: string;
      containerName: string;
      endpoint: string;
      authorityHost: string;
      tenantId: string;
      clientId: string;
      clientSecret: string;
    };
  }
}

const azurite = inject("azuriteEntra");

const app = defineTestApp({
  schema: defineSchema({}),
  components: { azureBlob: componentTest },
});
const azureBlob = new AzureBlob(app.components.azureBlob, azurite);
const wrongSecret = new AzureBlob(app.components.azureBlob, {
  ...azurite,
  clientSecret: "wrong",
});

const { api, createTest } = app.defineModules({
  files: {
    refresh: app.action({
      args: {},
      handler: async (ctx) => await azureBlob.refreshCredentials(ctx),
    }),
    refreshWithWrongSecret: app.action({
      args: {},
      handler: async (ctx) => await wrongSecret.refreshCredentials(ctx),
    }),
    generateUploadUrl: app.mutation({
      args: {},
      handler: async (ctx) => await azureBlob.generateUploadUrl(ctx),
    }),
    syncUpload: app.action({
      args: { key: v.string(), uploadToken: v.string() },
      handler: async (ctx, args) => await azureBlob.syncUpload(ctx, args),
    }),
    getUrl: app.query({
      args: { key: v.string() },
      handler: async (ctx, { key }) =>
        await azureBlob.getUrl(ctx, key, { downloadFilename: "é.txt" }),
    }),
    store: app.action({
      args: { text: v.string() },
      handler: async (ctx, { text }) => await azureBlob.store(ctx, text),
    }),
    deleteNow: app.action({
      args: { key: v.string() },
      handler: async (ctx, { key }) => await azureBlob.deleteObject(ctx, key),
    }),
  },
});

describe("Entra ID against Azurite", () => {
  test("browser upload, sync, read and delete", async () => {
    const t = createTest();
    await t.action(api.files.refresh, {});
    const { url, key, uploadToken } = await t.mutation(
      api.files.generateUploadUrl,
      {},
    );
    const put = () =>
      fetch(url, {
        method: "PUT",
        headers: {
          "x-ms-blob-type": "BlockBlob",
          "Content-Type": "text/plain",
        },
        body: "hello entra",
      });
    expect((await put()).status).toBe(201);
    expect((await put()).status).not.toBe(201);

    expect(
      await t.action(api.files.syncUpload, { key, uploadToken }),
    ).toMatchObject({ key, size: 11, contentType: "text/plain" });

    const readUrl = await t.query(api.files.getUrl, { key });
    expect(new URL(readUrl).searchParams.get("sktid")).toBe(azurite.tenantId);
    const read = await fetch(readUrl);
    expect(read.status).toBe(200);
    expect(read.headers.get("content-disposition")).toContain("%C3%A9.txt");
    expect(await read.text()).toBe("hello entra");

    await t.action(api.files.deleteNow, { key });
    expect((await fetch(readUrl)).status).toBe(404);
  });

  test("an action gets a key itself, which queries can then use", async () => {
    const t = createTest();
    const key = await t.action(api.files.store, { text: "stored" });
    const read = await fetch(await t.query(api.files.getUrl, { key }));
    expect(await read.text()).toBe("stored");
  });

  test("rejects a URL whose signed key fields were changed", async () => {
    const t = createTest();
    const key = await t.action(api.files.store, { text: "stored" });
    const url = new URL(await t.query(api.files.getUrl, { key }));
    url.searchParams.set("skoid", "44444444-4444-4444-4444-444444444444");
    expect((await fetch(url)).status).toBe(403);
  });

  test("a wrong client secret is reported", async () => {
    await expect(
      createTest().action(api.files.refreshWithWrongSecret, {}),
    ).rejects.toThrow("sign-in failed: 401 invalid_client AADSTS7000215");
  });
});
