# Changelog

## 0.3.0

This release adds Microsoft Entra ID as an alternative to the account key, and a
way to link uploads to your data that survives crashes. It has no breaking
changes.

### Added

- **Microsoft Entra ID.** Pass `tenantId`, `clientId` and `clientSecret` (or set
  `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET`) instead of an
  account key, and call `refreshCredentials(ctx)` from a daily cron. If the
  environment has both, the account key is used. `authorityHost`
  (`AZURE_AUTHORITY_HOST`) covers sovereign clouds. See
  [Signing in with Entra ID](./README.md#signing-in-with-entra-id).
- **`onComplete`** for `clientApi` and `syncUpload`: an internal mutation that
  runs in the transaction that completes an upload. `completedUploadValidator`
  gives its `args`, and `OnUploadComplete` types the reference to it.

### Fixed

- An action that died between `onUpload` and the end of the sync left the upload
  pending, so a retry ran `onUpload` again, or the cleanup deleted a blob the
  app had already linked. `onUpload` cannot rule this out, so its documentation
  no longer promises it runs exactly once. Use `onComplete` to link blobs.
- The README's avatar example failed on a user's second upload.

### Upgrading from 0.2

Nothing has to change. If `onUpload` writes to your tables, move that write to
`onComplete`:

```ts
// Before
onUpload: async (ctx, blob, { owner }) => {
  await ctx.runMutation(internal.files.saveFile, { key: blob.key, owner });
},

// After: the annotation avoids a circular type.
const onComplete: OnUploadComplete = internal.files.saveFile;

export const saveFile = internalMutation({
  args: completedUploadValidator.fields,
  handler: async (ctx, { blob, owner }) => {
    await ctx.db.insert("files", { key: blob.key, owner });
  },
});
```

`ctx.auth` has no user in `onComplete`, so use `owner`.

## 0.2.0

This release settles the API ahead of Entra ID support, makes uploads
tamper-proof and self-cleaning, and lets deletes run inside mutations. It has
breaking changes: see **Migrating from 0.1** below.

### Breaking changes

- `getUrl(key, options?)` is now `getUrl(ctx, key, options?)`. The context is
  unused today and is there so Entra ID signing can land without another break.
- `generateUploadUrl(key?)` is now `generateUploadUrl(ctx, options?)`, must run
  in a mutation or action, and returns `{ url, key, uploadToken }`. Options are
  `{ key, expiresIn, maxSize, allowedContentTypes, context, owner }`.
- `clientApi().generateUploadUrl` takes the browser's hints
  `{ size?, contentType?, fileName? }` and returns `uploadToken` too.
- `clientApi().syncMetadata` takes `{ key, uploadToken }`. It succeeds only for
  the user the URL was issued to, and only once.
- `clientApi()`'s `checkUpload` receives `(ctx, hints)` with a mutation context,
  and no longer runs on sync. It may return
  `{ key, maxSize, allowedContentTypes, context, expiresIn }`.
- `clientApi()`'s `onUpload` receives `(ctx, blob, { owner, context })`.
- `clientApi().deleteObject` is a mutation, and `checkDelete` receives the
  mutation context. `checkRead` receives the full query context, so both can use
  `ctx.db` directly.
- `useUploadFile` / `uploadFile` expect the new `generateUploadUrl` and
  `syncMetadata` signatures above.

### Added

- **Pending uploads.** Each upload URL is recorded until its upload syncs. Syncs
  claim the upload atomically, so `onUpload` runs exactly once even when synced
  concurrently, and another user cannot claim someone else's key.
- **Upload limits.** `maxSize` and `allowedContentTypes` (with `image/*`
  wildcards), checked against the browser's hints before a URL is issued and
  against what Azure stored before `onUpload` runs. Breaking uploads are
  deleted.
- **Orphan cleanup.** Uploads never synced are deleted from Azure
  `uploadCleanupDelay` (default 5 minutes) after their URL expires.
- **Deletes from mutations.** `deleteObject(ctx, key)` in a mutation removes the
  metadata transactionally and queues the Azure delete, retried with backoff and
  guarded by `If-Match`. `listFailedDeletes` shows deletes that gave up. In
  actions it still deletes synchronously.
- `syncUpload(ctx, { key, uploadToken }, { owner, onUpload })` and
  `uploadHintsValidator` for writing your own upload functions.
- `getUrl` options `downloadFilename`, `contentDisposition`, `cacheControl` and
  `contentType`, signed into the URL.
- `publicBaseUrl` (or `AZURE_STORAGE_PUBLIC_BASE_URL`) for public or CDN-backed
  containers: `getUrl` returns unsigned URLs.
- `listMetadata(ctx, paginationOpts, { prefix })`.
- `uploadFile` / `useUploadFile` options `onProgress` and `signal`.

### Migrating from 0.1

1. Pass `ctx` to `getUrl`: `azureBlob.getUrl(ctx, key)`.
2. If you call `generateUploadUrl` yourself, pass `ctx` and an options object,
   accept the hints as arguments (`args: uploadHintsValidator.fields`) so
   `useUploadFile` can call it, and finish the upload with `syncUpload` and the
   returned `uploadToken`. Calling `syncMetadata(ctx, key)` instead still works,
   but skips the token, owner and limit checks.
3. In `clientApi`, move size and type checks from `onUpload` to `maxSize` and
   `allowedContentTypes`, and drop the `deleteObject` + `throw` pattern: a blob
   that breaks the limits is deleted for you.
4. If `checkUpload` relied on running during sync, move that check to
   `onUpload`.
5. Checks that called `ctx.runQuery` for your own tables can read `ctx.db`
   instead, since `checkRead` and `checkDelete` now get query and mutation
   contexts.
6. Call `clientApi().deleteObject` with `useMutation` instead of `useAction`.
   Consider turning your own delete actions into mutations that delete your rows
   and call `azureBlob.deleteObject` in one transaction.
7. Update the React package with the library, since `useUploadFile` now sends
   hints and the upload token.

## 0.1.1

- Initial release.
- Browser uploads straight to Azure Blob Storage through short-lived,
  create-only signed URLs, with a `useUploadFile` React hook.
- Signed read-only URLs that can be generated inside queries.
- Blob metadata synced into a Convex table, with `getMetadata` and
  `listMetadata`.
- `store` and `deleteObject` for use in actions.
- `clientApi()` to expose upload, metadata and delete functions behind your own
  auth checks.
