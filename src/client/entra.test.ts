import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defineTestApp } from "convex-test";
import { defineSchema } from "convex/server";
import { v } from "convex/values";
import { AzureBlob } from "./index.js";
import type { AzureBlobOptions } from "./index.js";
import componentTest from "../test.js";

const NOW = Date.parse("2026-11-12T10:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const SECRET = "app~secret&with=odd chars";
// Any base64 value will do, since the fake Azure does not check signatures.
const KEY_VALUE = btoa("delegation key");

type Call = { method: string; url: URL; headers: Headers; body: string };
let calls: Call[] = [];
let blobs = new Map<string, string>();
let respondToSignIn: () => Response;
let respondToKeyRequest: (start: string, expiry: string) => Response;

const keyResponse = (start: string, expiry: string) =>
  new Response(
    '\uFEFF<?xml version="1.0" encoding="utf-8"?><UserDelegationKey>' +
      "<SignedOid>oid-1</SignedOid><SignedTid>tid-1</SignedTid>" +
      `<SignedStart>${start}</SignedStart><SignedExpiry>${expiry}</SignedExpiry>` +
      "<SignedService>b</SignedService><SignedVersion>2022-11-02</SignedVersion>" +
      `<Value>${KEY_VALUE}</Value></UserDelegationKey>`,
  );

/** Stands in for Entra ID, the key request, and blobs. */
async function fakeFetch(input: string, init: RequestInit = {}) {
  const url = new URL(input);
  const { method = "GET" } = init;
  const headers = new Headers(init.headers);
  const body = await new Response(init.body).text();
  calls.push({ method, url, headers, body });
  if (url.pathname.endsWith("/oauth2/v2.0/token")) return respondToSignIn();
  if (url.searchParams.get("comp") === "userdelegationkey") {
    const [, start, expiry] =
      /<Start>(.+)<\/Start><Expiry>(.+)<\/Expiry>/.exec(body) ?? [];
    return respondToKeyRequest(start, expiry);
  }
  if (!url.searchParams.has("skoid"))
    return new Response(null, { status: 403 });
  if (method === "PUT") {
    blobs.set(url.pathname, body);
    return new Response(null, { status: 201 });
  }
  const blob = blobs.get(url.pathname);
  if (blob === undefined) return new Response(null, { status: 404 });
  if (method === "DELETE") blobs.delete(url.pathname);
  return new Response(null, {
    headers: {
      "content-length": String(blob.length),
      "content-type": "text/plain",
      etag: '"0x1"',
      "x-ms-creation-time": new Date().toUTCString(),
    },
  });
}

const app = defineTestApp({
  schema: defineSchema({}),
  components: { azureBlob: componentTest },
});
const entraOptions = {
  accountName: "acct",
  containerName: "c1",
  tenantId: "tenant-1",
  clientId: "client-1",
  clientSecret: SECRET,
};
// Set by tests that need other options.
let options: AzureBlobOptions = entraOptions;
const azureBlob = () => new AzureBlob(app.components.azureBlob, options);
const expiresIn = v.optional(v.number());

const { api, createTest } = app.defineModules({
  files: {
    refresh: app.action({
      args: {},
      handler: async (ctx) => await azureBlob().refreshCredentials(ctx),
    }),
    getUrl: app.query({
      args: { expiresIn },
      handler: async (ctx, args) => await azureBlob().getUrl(ctx, "a", args),
    }),
    getUrls: app.query({
      args: { count: v.number() },
      handler: async (ctx, { count }) => {
        const client = azureBlob();
        let reads = 0;
        const runQuery: typeof ctx.runQuery = async (query, ...args) => {
          reads++;
          return await ctx.runQuery(query, ...args);
        };
        const counting = { ...ctx, runQuery };
        await Promise.all(
          Array.from({ length: count }, (_, i) =>
            client.getUrl(counting, `file-${i}`),
          ),
        );
        return reads;
      },
    }),
    getUrlsInAction: app.action({
      args: {},
      handler: async (ctx) => {
        const client = azureBlob();
        const sign = () =>
          Promise.all(["a", "b", "c"].map((key) => client.getUrl(ctx, key)));
        const first = await Promise.allSettled([sign()]);
        return first[0].status === "fulfilled" ? "signed" : await sign();
      },
    }),
    getUrlInAction: app.action({
      args: { expiresIn },
      handler: async (ctx, args) => await azureBlob().getUrl(ctx, "a", args),
    }),
    generateUploadUrl: app.mutation({
      args: { expiresIn },
      handler: async (ctx, args) =>
        await azureBlob().generateUploadUrl(ctx, args),
    }),
    syncUpload: app.action({
      args: { key: v.string(), uploadToken: v.string() },
      handler: async (ctx, args) => {
        await azureBlob().syncUpload(ctx, args);
      },
    }),
    store: app.action({
      args: { text: v.string() },
      handler: async (ctx, args) => await azureBlob().store(ctx, args.text),
    }),
    deleteObject: app.mutation({
      args: { key: v.string() },
      handler: async (ctx, { key }) => await azureBlob().deleteObject(ctx, key),
    }),
  },
});

beforeEach(() => {
  calls = [];
  blobs = new Map();
  options = entraOptions;
  respondToSignIn = () =>
    Response.json({ token_type: "Bearer", access_token: "token-1" });
  respondToKeyRequest = keyResponse;
  vi.stubGlobal("fetch", fakeFetch);
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const keyRequests = () =>
  calls.filter(({ url }) => url.search.includes("userdelegationkey"));

describe("refreshCredentials", () => {
  test("signs in and requests a key for just under 7 days", async () => {
    await createTest().action(api.files.refresh, {});
    const [signIn, request] = calls;
    expect(calls).toHaveLength(2);

    expect(signIn.method).toBe("POST");
    expect(signIn.url.toString()).toBe(
      "https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token",
    );
    expect(Object.fromEntries(new URLSearchParams(signIn.body))).toEqual({
      grant_type: "client_credentials",
      client_id: "client-1",
      client_secret: SECRET,
      scope: "https://storage.azure.com/.default",
    });

    expect(request.method).toBe("POST");
    expect(request.url.toString()).toBe(
      "https://acct.blob.core.windows.net/?restype=service&comp=userdelegationkey",
    );
    expect(request.headers.get("authorization")).toBe("Bearer token-1");
    expect(request.headers.get("x-ms-version")).toBe("2022-11-02");
    expect(request.headers.get("x-ms-date")).toBe(
      "Thu, 12 Nov 2026 10:00:00 GMT",
    );
    expect(request.body).toContain(
      "<Start>2026-11-12T09:45:00Z</Start><Expiry>2026-11-19T09:45:00Z</Expiry>",
    );
  });

  test("replaces the cached key, and old URLs keep their own", async () => {
    const t = createTest();
    await t.action(api.files.refresh, {});
    const before = new URL(await t.query(api.files.getUrl, {}));
    vi.setSystemTime(NOW + DAY);
    await t.action(api.files.refresh, {});
    const after = new URL(await t.query(api.files.getUrl, {}));
    expect(before.searchParams.get("ske")).toBe("2026-11-19T09:45:00Z");
    expect(after.searchParams.get("ske")).toBe("2026-11-20T09:45:00Z");
  });

  test("uses the authority host and endpoint of a sovereign cloud", async () => {
    options = {
      ...entraOptions,
      authorityHost: "https://login.microsoftonline.us/",
      endpoint: "https://acct.blob.core.usgovcloudapi.net/",
    };
    await createTest().action(api.files.refresh, {});
    expect(calls.map(({ url }) => url.origin + url.pathname)).toEqual([
      "https://login.microsoftonline.us/tenant-1/oauth2/v2.0/token",
      "https://acct.blob.core.usgovcloudapi.net/",
    ]);
  });

  test("does nothing with an account key", async () => {
    options = { accountName: "acct", containerName: "c1", accountKey: "a2V5" };
    await createTest().action(api.files.refresh, {});
    expect(calls).toEqual([]);
  });

  test("explains a failed sign-in without leaking the secret", async () => {
    respondToSignIn = () =>
      Response.json(
        {
          error: "invalid_client",
          error_description: `Invalid secret ${SECRET} for tenant-1`,
          error_codes: [7000215],
        },
        { status: 401 },
      );
    const error: Error = await createTest()
      .action(api.files.refresh, {})
      .catch((e) => e);
    expect(error.message).toContain(
      "Microsoft Entra ID sign-in failed: 401 invalid_client AADSTS7000215",
    );
    expect(error.message).not.toContain(SECRET);
  });

  test("handles a sign-in error that is not JSON", async () => {
    respondToSignIn = () => new Response("<html>", { status: 503 });
    await expect(createTest().action(api.files.refresh, {})).rejects.toThrow(
      "Microsoft Entra ID sign-in failed: 503",
    );
  });

  test("names the missing role when Azure refuses to issue a key", async () => {
    respondToKeyRequest = () =>
      new Response(null, {
        status: 403,
        headers: { "x-ms-error-code": "AuthorizationPermissionMismatch" },
      });
    await expect(createTest().action(api.files.refresh, {})).rejects.toThrow(
      /403 AuthorizationPermissionMismatch.*Storage Blob Delegator/,
    );
  });

  test("rejects a response without a key", async () => {
    respondToKeyRequest = () => new Response("<UserDelegationKey/>");
    await expect(createTest().action(api.files.refresh, {})).rejects.toThrow(
      "has no SignedOid",
    );
  });
});

describe("signing with a cached key", () => {
  test("queries and mutations explain that there is no key yet", async () => {
    const t = createTest();
    const message =
      "There is no Entra ID signing key yet. Queries and mutations cannot " +
      "request one: call `refreshCredentials(ctx)` in an action";
    await expect(t.query(api.files.getUrl, {})).rejects.toThrow(message);
    await expect(t.mutation(api.files.generateUploadUrl, {})).rejects.toThrow(
      message,
    );
    expect(calls).toEqual([]);
  });

  test("uploads, syncs, reads and deletes", async () => {
    const t = createTest();
    await t.action(api.files.refresh, {});
    const { url, key, uploadToken } = await t.mutation(
      api.files.generateUploadUrl,
      {},
    );
    await fetch(url, { method: "PUT", body: "hello" });
    await t.action(api.files.syncUpload, { key, uploadToken });
    expect(blobs.has(`/c1/${key}`)).toBe(true);

    await t.mutation(api.files.deleteObject, { key });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(blobs.size).toBe(0);
    expect(keyRequests()).toHaveLength(1);
  });

  test("cleans up an upload that was never synced", async () => {
    const t = createTest();
    await t.action(api.files.refresh, {});
    const { url } = await t.mutation(api.files.generateUploadUrl, {});
    await fetch(url, { method: "PUT", body: "hello" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(blobs.size).toBe(0);
  });

  test("a query reads the key once however many URLs it signs", async () => {
    const t = createTest();
    await t.action(api.files.refresh, {});
    expect(await t.query(api.files.getUrls, { count: 20 })).toBe(1);
  });

  test("actions request a key when it is missing or expired", async () => {
    const t = createTest();
    await t.action(api.files.store, { text: "one" });
    expect(keyRequests()).toHaveLength(1);
    // Cached for everyone else.
    await t.query(api.files.getUrl, {});
    await t.action(api.files.store, { text: "two" });
    expect(keyRequests()).toHaveLength(1);

    vi.setSystemTime(NOW + 8 * DAY);
    await expect(t.query(api.files.getUrl, {})).rejects.toThrow(
      "The Entra ID signing key expires at 2026-11-19T09:45:00Z, but this " +
        "needs one until",
    );
    await t.action(api.files.store, { text: "three" });
    expect(keyRequests()).toHaveLength(2);
    await t.query(api.files.getUrl, {});
  });

  test("the key lasts through six days of failed refreshes", async () => {
    const t = createTest();
    await t.action(api.files.refresh, {});
    vi.setSystemTime(NOW + 5.9 * DAY);
    await t.query(api.files.getUrl, {});
    // Needs a key for the cleanup, a day after the upload URL expires.
    await t.mutation(api.files.generateUploadUrl, {});
  });

  test("two-day read URLs survive two missed refreshes", async () => {
    const t = createTest();
    // Just after a multiple of two days, when the rounded expiry is furthest.
    const start = Math.ceil(NOW / (2 * DAY)) * 2 * DAY;
    vi.setSystemTime(start - 2.9 * DAY);
    await t.action(api.files.refresh, {});
    vi.setSystemTime(start);
    await t.query(api.files.getUrl, { expiresIn: (2 * DAY) / 1000 });
  });

  test("an action signing many URLs at once requests one key", async () => {
    await createTest().action(api.files.getUrlsInAction, {});
    expect(keyRequests()).toHaveLength(1);
  });

  test("an action can try again after a failed key request", async () => {
    respondToKeyRequest = (start, expiry) => {
      respondToKeyRequest = keyResponse;
      return new Response(`${start}${expiry}`, { status: 503 });
    };
    expect(
      await createTest().action(api.files.getUrlsInAction, {}),
    ).toHaveLength(3);
    expect(keyRequests()).toHaveLength(2);
  });

  // A new key lasts 15 minutes less than Azure's limit of 7 days.
  test.each([
    { name: "8 days", now: NOW, expiresIn: (8 * DAY) / 1000 },
    {
      name: "a moment longer than a new key",
      // `getUrl` rounds the expiry up to a multiple of `expiresIn`, so start
      // just after one to be left with almost twice that.
      now: Math.ceil(NOW / (3.495 * DAY)) * 3.495 * DAY,
      expiresIn: (3.495 * DAY) / 1000,
    },
  ])("refuses URLs that last $name", async ({ now, expiresIn }) => {
    vi.setSystemTime(now);
    const t = createTest();
    await t.action(api.files.refresh, {});
    const tooLong = { expiresIn };
    const message = "Entra ID signing keys last just under 7 days";
    await expect(t.query(api.files.getUrl, tooLong)).rejects.toThrow(message);
    await expect(t.action(api.files.getUrlInAction, tooLong)).rejects.toThrow(
      message,
    );
    expect(keyRequests()).toHaveLength(1);
  });

  test("keys are not shared between app registrations", async () => {
    const t = createTest();
    await t.action(api.files.refresh, {});
    options = { ...entraOptions, clientId: "client-2" };
    await expect(t.query(api.files.getUrl, {})).rejects.toThrow(
      "There is no Entra ID signing key yet",
    );
  });
});

describe("choosing between Entra ID and the account key", () => {
  const signedWith = async () => {
    const t = createTest();
    await t.action(api.files.refresh, {});
    const url = new URL(await t.query(api.files.getUrl, {}));
    return url.searchParams.has("skoid") ? "entra" : "accountKey";
  };
  const stubEntraEnv = () => {
    vi.stubEnv("AZURE_TENANT_ID", "tenant-env");
    vi.stubEnv("AZURE_CLIENT_ID", "client-env");
    vi.stubEnv("AZURE_CLIENT_SECRET", "secret-env");
  };
  const location = { accountName: "acct", containerName: "c1" };

  test("reads Entra ID settings from the environment", async () => {
    options = location;
    stubEntraEnv();
    vi.stubEnv("AZURE_AUTHORITY_HOST", "https://login.example.com");
    expect(await signedWith()).toBe("entra");
    expect(calls[0].url.toString()).toBe(
      "https://login.example.com/tenant-env/oauth2/v2.0/token",
    );
  });

  test("an account key in the environment wins over Entra ID there", async () => {
    options = location;
    stubEntraEnv();
    vi.stubEnv("AZURE_STORAGE_ACCOUNT_KEY", "a2V5");
    expect(await signedWith()).toBe("accountKey");
  });

  test("options win over the environment", async () => {
    vi.stubEnv("AZURE_STORAGE_ACCOUNT_KEY", "a2V5");
    expect(await signedWith()).toBe("entra");
    options = { ...location, accountKey: "a2V5" };
    stubEntraEnv();
    expect(await signedWith()).toBe("accountKey");
  });

  test("refuses both in options", async () => {
    options = { ...entraOptions, accountKey: "a2V5" };
    await expect(signedWith()).rejects.toThrow("not both");
  });

  test("names what is missing", async () => {
    options = { ...location, clientId: "client-1" };
    await expect(signedWith()).rejects.toThrow(
      "Set AZURE_TENANT_ID, AZURE_CLIENT_SECRET with",
    );
  });
});
