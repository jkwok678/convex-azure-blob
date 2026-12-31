# Convex Azure Blob

[![npm version](https://img.shields.io/npm/v/convex-azure-blob)](https://www.npmjs.com/package/convex-azure-blob)
[![Convex Component](https://www.convex.dev/components/badge/convex-azure-blob)](https://www.convex.dev/components/convex-azure-blob)

<!-- START: Include on https://convex.dev/components -->

Store and serve files with
[Azure Blob Storage](https://azure.microsoft.com/products/storage/blobs) from
your [Convex](https://convex.dev) app.

- Upload from the browser straight to Azure through short-lived signed URLs, so
  files never pass through your backend.
- Serve files with signed, read-only URLs generated inside your queries.
- Keep blob metadata (size, content type, ETag) in Convex, where it is reactive
  and queryable.
- Store files from actions, and delete them.
- Sign in with an account key or with Microsoft Entra ID.
- No Azure SDK: it runs in the default Convex runtime.

```tsx
// React
const uploadFile = useUploadFile(api.files);
const key = await uploadFile(file);
```

```ts
// Convex
const url = await azureBlob.getUrl(ctx, key);
```

Found a bug? Feature request?
[File it here](https://github.com/jkwok678/convex-azure-blob/issues).

## Prerequisites

### Azure storage account

1. Create a
   [storage account](https://learn.microsoft.com/azure/storage/common/storage-account-create)
   and a container in it. Leave the container's public access level as
   **Private**: this component signs its URLs unless you opt in to
   [public ones](#public-containers-and-cdns).
2. Choose how the component signs in, and set it up:
   - **Account key**: the simplest. Copy one of the storage account's
     [access keys](https://learn.microsoft.com/azure/storage/common/storage-account-keys-manage).
   - **Microsoft Entra ID**: limits access to one container, and works when
     account keys are disabled. See
     [Signing in with Entra ID](#signing-in-with-entra-id).
3. Add a CORS rule for the Blob service so browsers can upload. In the Azure
   portal this is under **Settings → Resource sharing (CORS) → Blob service**:

   | Field           | Value                                        |
   | --------------- | -------------------------------------------- |
   | Allowed origins | Your app's origin, e.g. `https://my-app.com` |
   | Allowed methods | `PUT`                                        |
   | Allowed headers | `x-ms-blob-type,content-type`                |
   | Exposed headers | (empty)                                      |
   | Max age         | `3600`                                       |

   Or with the Azure CLI:

   ```sh
   az storage cors add --services b --methods PUT \
     --origins https://my-app.com \
     --allowed-headers "x-ms-blob-type,content-type" \
     --max-age 3600 --account-name <account>
   ```

   Add one origin per environment (for example `http://localhost:5173` for local
   development).

> **The account key grants full access to the storage account.** Use a storage
> account dedicated to this app, and keep the key only in Convex environment
> variables.

### Convex environment variables

```sh
npx convex env set AZURE_STORAGE_ACCOUNT <account name>
npx convex env set AZURE_STORAGE_ACCOUNT_KEY <account key>
npx convex env set AZURE_STORAGE_CONTAINER <container name>
```

With Entra ID, set its own [variables](#signing-in-with-entra-id) instead of
`AZURE_STORAGE_ACCOUNT_KEY`.

## Installation

```sh
npm install convex-azure-blob
```

Create a `convex.config.ts` file in your app's `convex/` folder and install the
component by calling `use`:

```ts
// convex/convex.config.ts
import { defineApp } from "convex/server";
import azureBlob from "convex-azure-blob/convex.config.js";

const app = defineApp();
app.use(azureBlob);

export default app;
```

## Uploading files from the browser

Create the client and export the functions the upload hook needs. The component
cannot see who your users are, so every check is required; throw to deny a
request.

```ts
// convex/files.ts
import { AzureBlob, completedUploadValidator } from "convex-azure-blob";
import type { OnUploadComplete } from "convex-azure-blob";
import { components, internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import { internalMutation } from "./_generated/server";

export const azureBlob = new AzureBlob(components.azureBlob);

// TypeScript needs this annotation, because `internal` includes this file.
const onComplete: OnUploadComplete = internal.files.saveFile;

export const { generateUploadUrl, syncMetadata, getMetadata, deleteObject } =
  azureBlob.clientApi<DataModel>({
    // Optional limits, enforced on what Azure actually stored.
    maxSize: 5 * 1024 * 1024,
    allowedContentTypes: ["image/*", "application/pdf"],
    checkUpload: async (ctx, hints) => {
      if (!(await ctx.auth.getUserIdentity())) throw new Error("Unauthorized");
    },
    checkRead: async (ctx, key) => {
      // Throw unless this user may read `key`.
    },
    checkDelete: async (ctx, key) => {
      // Runs in the delete mutation. Throw unless this user may delete `key`.
    },
    onComplete,
  });

// Runs once per upload, after the limits are checked.
export const saveFile = internalMutation({
  args: completedUploadValidator.fields,
  handler: async (ctx, { blob, owner }) => {
    await ctx.db.insert("files", { key: blob.key, owner });
  },
});
```

Then upload from React:

```tsx
import { useUploadFile } from "convex-azure-blob/react";
import { api } from "../convex/_generated/api";

function Uploader() {
  const uploadFile = useUploadFile(api.files);
  return (
    <input
      type="file"
      onChange={async (event) => {
        const key = await uploadFile(event.target.files![0]);
      }}
    />
  );
}
```

`useUploadFile` sends the file's size, type and name to `generateUploadUrl`,
`PUT`s the file to the signed URL it gets back, then calls `syncMetadata`, which
records the blob's metadata and runs your `onComplete`.

To show progress or let the user cancel, pass options:

```tsx
const controller = new AbortController();
const key = await uploadFile(file, {
  onProgress: ({ loaded, total, progress }) => setProgress(progress), // 0 to 1
  signal: controller.signal, // controller.abort() rejects with an AbortError
});
```

`onProgress` switches the upload from `fetch` to `XMLHttpRequest`, which is the
only browser API that reports upload progress. Outside React, `uploadFile` from
`convex-azure-blob/react` takes the same options.

### How an upload is protected

- **Bound to its user.** `generateUploadUrl` returns an `uploadToken` along with
  the URL, and records the signed-in user (their `tokenIdentifier`). Only a
  `syncMetadata` call with that token, from that user, can finish the upload.
- **Synced once.** A sync claims the upload atomically, so concurrent or
  repeated syncs fail and `onComplete` takes effect exactly once per upload.
- **Retryable.** If `onComplete` throws, the sync is undone and can be retried.
- **Cleaned up.** If an upload is never synced, its blob is deleted from Azure
  five minutes after the upload URL expires (`uploadCleanupDelay`). A blob that
  already existed under the same key is never touched.

### Linking uploads to your data

`onComplete` is an internal mutation that receives the `blob`, the `owner` the
upload was issued to, and its `context`. It runs in the same transaction that
completes the upload, so your rows and the component always agree: a blob you
have linked is never cleaned up. The component calls it, so `ctx.auth` has no
user there; use `owner` instead.

For work a mutation cannot do, such as sending the file to another service, pass
`onUpload: async (ctx, blob, upload) => { ... }`. It runs in the sync action,
before `onComplete`, and throwing from it refuses the upload. If the action dies
partway, a retry runs `onUpload` again, or the unsynced blob is cleaned up, so
do not link blobs to your data there.

### Validating uploads

`maxSize` and `allowedContentTypes` are checked twice: against the browser's
description of the file before the URL is issued, so honest clients fail fast,
and against the size and type Azure stored before `onComplete` runs. A blob that
breaks them is deleted and the sync fails. Content types match ignoring case and
parameters, and `image/*` matches any image type. Bear in mind the content type
is whatever the uploader sent.

`checkUpload` receives the same hints (`size`, `contentType`, `fileName`), which
are unverified but let you refuse early.

### Choosing keys, limits and context per upload

`checkUpload` can return settings for the upload: its key, tighter limits, and
`context` that is handed back to `onComplete`.

```ts
checkUpload: async (ctx, hints) => {
  const user = await requireUser(ctx);
  return {
    key: `avatars/${user._id}/${crypto.randomUUID()}`,
    maxSize: 1024 * 1024,
    allowedContentTypes: ["image/*"],
    context: { userId: user._id },
  };
},
```

```ts
export const saveFile = internalMutation({
  args: completedUploadValidator.fields,
  handler: async (ctx, { blob, context }) => {
    await ctx.db.patch("users", context!.userId, { avatarKey: blob.key });
  },
});
```

Keys default to a random UUID. An upload URL can create its blob but not
overwrite it, and a key with a blob or a pending upload cannot be issued again
until its blob is deleted.

### Writing your own upload functions

`clientApi` is built from public methods you can call yourself:

```ts
import {
  completedUploadValidator,
  uploadHintsValidator,
} from "convex-azure-blob";

// convex/avatars.ts
export const generateAvatarUploadUrl = mutation({
  args: uploadHintsValidator.fields,
  handler: async (ctx, hints) => {
    const userId = await getUserId(ctx);
    return await azureBlob.generateUploadUrl(ctx, {
      // Unique per upload: a key that already has a blob is refused.
      key: `avatars/${userId}/${crypto.randomUUID()}`,
      maxSize: 1024 * 1024,
      owner: userId,
    });
  },
});

export const syncAvatar = action({
  args: { key: v.string(), uploadToken: v.string() },
  handler: async (ctx, args) => {
    await azureBlob.syncUpload(ctx, args, {
      owner: await getUserId(ctx),
      onComplete: internal.avatars.setAvatar,
    });
  },
});

// Points the user at the new avatar and deletes the one it replaces.
export const setAvatar = internalMutation({
  args: completedUploadValidator.fields,
  handler: async (ctx, { blob, owner }) => {
    const user = await ctx.db.get("users", owner as Id<"users">);
    if (!user) throw new Error("User not found");
    await ctx.db.patch("users", user._id, { avatarKey: blob.key });
    if (user.avatarKey) await azureBlob.deleteObject(ctx, user.avatarKey);
  },
});
```

Pass them to `useUploadFile` under the names it expects:

```tsx
const uploadAvatar = useUploadFile({
  generateUploadUrl: api.avatars.generateAvatarUploadUrl,
  syncMetadata: api.avatars.syncAvatar,
});
```

Any mutation that takes the hints and returns `{ url, key, uploadToken }`, and
any action that takes `{ key, uploadToken }`, will do.

## Serving files

`getUrl` signs a read-only URL locally, with no network request, so you can call
it in a query:

```ts
export const listFiles = query({
  args: {},
  handler: async (ctx) => {
    const files = await ctx.db.query("files").take(50);
    return await Promise.all(
      files.map(async (file) => ({
        ...file,
        url: await azureBlob.getUrl(ctx, file.key),
      })),
    );
  },
});
```

URLs last one hour by default; pass `{ expiresIn: seconds }` to change that.

The expiry is rounded up to a multiple of `expiresIn`, so the same URL is
returned until the window rolls over. That keeps URLs stable when a query
re-runs, which lets browsers cache the file. It also means a URL is valid for
between one and two times `expiresIn`, and that a page left open for longer
holds an expired URL until its query next re-runs.

A read URL can also tell Azure which headers to send with the file:

```ts
// Download as "Q3 report.pdf" instead of opening in the browser.
await azureBlob.getUrl(ctx, key, { downloadFilename: "Q3 report.pdf" });

// Or set the headers yourself.
await azureBlob.getUrl(ctx, key, {
  contentDisposition: "inline",
  contentType: "text/plain; charset=utf-8",
  cacheControl: "private, max-age=3600",
});
```

These are signed into the URL, so they cannot be changed by whoever holds it.
`downloadFilename` handles quotes and non-ASCII names for you.

### Public containers and CDNs

If the container allows anonymous reads, or sits behind a CDN that does, set
`publicBaseUrl` to the container's public URL and `getUrl` returns unsigned URLs
that never expire:

```ts
const azureBlob = new AzureBlob(components.azureBlob, {
  publicBaseUrl: "https://cdn.example.com/images", // AZURE_STORAGE_PUBLIC_BASE_URL
});
await azureBlob.getUrl(ctx, "a/b.png"); // https://cdn.example.com/images/a/b.png
```

The other `getUrl` options need a signature, so they throw when `publicBaseUrl`
is set. For a private container behind a custom domain, set `endpoint` instead:
URLs are still signed but point at your domain.

## Storing files from an action

```ts
export const saveReport = action({
  args: {},
  handler: async (ctx) => {
    const response = await fetch("https://example.com/report.pdf");
    const key = await azureBlob.store(ctx, await response.blob());
    // Or choose the key and type:
    // await azureBlob.store(ctx, data, { key: "reports/1.pdf", type: "application/pdf" });
  },
});
```

`store` holds the whole file in memory, so it is limited by Convex's
[action memory limit](https://docs.convex.dev/production/state/limits). Unlike
an upload URL, it overwrites an existing blob with the same key.

## Deleting files

```ts
await azureBlob.deleteObject(ctx, key);
```

This deletes the blob from Azure and its metadata from Convex, and succeeds if
the blob is already gone. It works from mutations and actions:

- **In a mutation**, the metadata is removed in the mutation's transaction and
  the delete from Azure is queued to run once it commits. If the mutation
  throws, nothing is deleted. Failed attempts are retried with exponential
  backoff, and a blob written to the key in the meantime is kept (the delete is
  conditional on the ETag that was synced). This is usually what you want:

  ```ts
  export const deleteFile = mutation({
    args: { key: v.string() },
    handler: async (ctx, args) => {
      const file = await getOwnedFile(ctx, args.key);
      await azureBlob.deleteObject(ctx, args.key);
      await ctx.db.delete("files", file._id); // in the same transaction
    },
  });
  ```

- **In an action**, the blob is deleted from Azure before the call returns, and
  the call throws (keeping the metadata) if Azure refuses.

A key cannot be given a new upload URL until its queued delete has finished.
Deletes that fail for good (after about 45 minutes of retries, or if Azure
refuses the request) are kept for inspection:

```ts
const { page } = await azureBlob.listFailedDeletes(ctx, paginationOpts);
// [{ key, attempts, lastError }]
```

Calling `deleteObject` again for a key retries it.

## Metadata

```ts
const blob = await azureBlob.getMetadata(ctx, key);
// { key, container, size, contentType, etag, lastModified } | null

const { page, isDone, continueCursor } = await azureBlob.listMetadata(
  ctx,
  paginationOpts,
  { prefix: "avatars/" }, // optional
);
```

Metadata lives in a Convex table, so these are ordinary reactive reads that
never call Azure. `listMetadata` returns blobs in key order, optionally only
those whose key starts with `prefix`.

Metadata is recorded when an upload syncs. Blobs written to the container by
other tools are not tracked until you call `azureBlob.syncMetadata(ctx, key)`
for them from an action. That trusts its caller, so never expose it with a
client-supplied key; finish browser uploads with `syncUpload` instead.

## Signing in with Entra ID

Instead of the account key, the component can sign in as a Microsoft Entra ID
app registration that only has access to one container.

1. Create an app registration with a client secret, and the **Storage Blob
   Delegator** role on the storage account, which lets it request signing keys:

   ```sh
   ACCOUNT_ID=$(az storage account show --name <account> --query id --output tsv)
   az ad sp create-for-rbac --name my-app-convex \
     --role "Storage Blob Delegator" --scopes "$ACCOUNT_ID"
   ```

   This prints the `appId`, `password` and `tenant` used below. The secret
   expires after a year unless you pass `--years`.

2. Give it the **Storage Blob Data Contributor** role on the container. Roles
   can take up to 10 minutes to apply.

   ```sh
   az role assignment create --assignee <appId> \
     --role "Storage Blob Data Contributor" \
     --scope "$ACCOUNT_ID/blobServices/default/containers/<container>"
   ```

3. Set the environment variables, and remove the account key if it was set,
   since it takes precedence:

   ```sh
   npx convex env set AZURE_TENANT_ID <tenant>
   npx convex env set AZURE_CLIENT_ID <appId>
   npx convex env set AZURE_CLIENT_SECRET <password>
   npx convex env remove AZURE_STORAGE_ACCOUNT_KEY
   ```

4. Refresh the signing key daily:

   ```ts
   // convex/files.ts
   export const refreshAzureCredentials = internalAction({
     args: {},
     handler: async (ctx) => {
       await azureBlob.refreshCredentials(ctx);
     },
   });
   ```

   ```ts
   // convex/crons.ts
   import { cronJobs } from "convex/server";
   import { internal } from "./_generated/api";

   const crons = cronJobs();
   crons.interval(
     "refresh Azure credentials",
     { hours: 24 },
     internal.files.refreshAzureCredentials,
   );
   export default crons;
   ```

   The interval also runs as soon as it is first deployed. If the environment
   variables were not set by then, run it once yourself:
   `npx convex run files:refreshAzureCredentials`.

Azure issues signing keys that last up to 7 days. Queries and mutations cannot
request one, so `refreshCredentials` caches it in the component for them.
Actions also get a key themselves if it is missing or expired. This has a few
consequences:

- **URLs cannot outlive the key.** Keep `getUrl`'s `expiresIn` to 2 days or
  less. A URL can last twice its `expiresIn`, so this still works after two
  missed refreshes. `getUrl` throws if the URL would last too long.
- **Each refresh changes your read URLs.** Queries that call `getUrl` re-run,
  and browsers download cached files again. Once a day is enough.
- **The cached key is a secret.** It is stored in the component's
  `delegationKeys` table, so anyone who can view your deployment's data can sign
  URLs with it until it expires. It grants no more than the app registration's
  own roles.
- **Watch the cron for failures**, such as an expired client secret. The last
  key keeps working for up to 7 days.

To revoke every signing key at once, run
`az storage account revoke-delegation-keys --name <account> --resource-group <group>`
and then `refreshCredentials`. URLs signed before that, including those for
queued deletes and cleanups, stop working.

Convex runs outside Azure, so managed identities are not available to it.

## Configuration

```ts
const azureBlob = new AzureBlob(components.azureBlob, {
  // Each defaults to the environment variable shown.
  accountName: "...", // AZURE_STORAGE_ACCOUNT
  accountKey: "...", // AZURE_STORAGE_ACCOUNT_KEY
  containerName: "...", // AZURE_STORAGE_CONTAINER
  endpoint: "...", // AZURE_STORAGE_ENDPOINT
  // Instead of accountKey, see "Signing in with Entra ID":
  tenantId: "...", // AZURE_TENANT_ID
  clientId: "...", // AZURE_CLIENT_ID
  clientSecret: "...", // AZURE_CLIENT_SECRET
  authorityHost: "...", // AZURE_AUTHORITY_HOST
  uploadUrlExpiresIn: 15 * 60, // seconds
  uploadCleanupDelay: 5 * 60, // seconds after an unsynced upload URL expires
  readUrlExpiresIn: 60 * 60, // seconds
  publicBaseUrl: "...", // AZURE_STORAGE_PUBLIC_BASE_URL, see "Public containers"
});
```

To use more than one container, create one `AzureBlob` per container.

`endpoint` defaults to `https://<account>.blob.core.windows.net`, and
`authorityHost` to `https://login.microsoftonline.com`. Set them for sovereign
clouds. Set `endpoint` for the [Azurite](https://github.com/Azure/Azurite)
emulator:

```sh
npx convex env set AZURE_STORAGE_ENDPOINT http://127.0.0.1:10000/devstoreaccount1
```

## Limitations

- **Single-request uploads.** Files are uploaded in one `PUT`, with no retry or
  resume. This suits files up to a few hundred megabytes.
- **Syncs need an action**, because they call Azure.

<!-- END: Include on https://convex.dev/components -->

## Upgrading

0.3.0 has no breaking changes. If you link uploads to your own tables in
`onUpload`, move that to `onComplete`; see the
[changelog](./CHANGELOG.md#upgrading-from-02).

### From 0.1

0.2.0 changes the signatures of `getUrl`, `generateUploadUrl`, `syncMetadata`
and the `clientApi()` callbacks, and `deleteObject` in `clientApi()` is now a
mutation. See [Migrating from 0.1](./CHANGELOG.md#migrating-from-01) in the
changelog for the steps.

## Development

```sh
pnpm install
pnpm run dev
```

`pnpm run dev` starts a file watcher that rebuilds the component, along with the
[example app](./example)'s backend, which installs and uses the component. Run
`pnpm run dev:frontend` to open the example in a Vite app. The example needs the
environment variables above; see [example/README.md](./example/README.md) to run
it against Azurite.

```sh
pnpm test                  # unit tests
pnpm run test:integration  # tests against a local Azurite emulator
```

## Releasing

Pushing a version tag stages the release on npm through GitHub Actions, and a
maintainer approves it on npmjs.com with 2FA before it goes live. See
[PUBLISHING.md](./PUBLISHING.md).
