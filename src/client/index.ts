import {
  actionGeneric,
  createFunctionHandle,
  mutationGeneric,
  queryGeneric,
} from "convex/server";
import type {
  FunctionReference,
  GenericActionCtx,
  GenericDataModel,
  GenericMutationCtx,
  GenericQueryCtx,
  PaginationOptions,
  PaginationResult,
} from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Infer } from "convex/values";
import type { ComponentApi } from "../component/_generated/component.js";
import {
  blobFields,
  completedUploadFields,
  uploadContextValidator,
} from "../component/schema.js";
import { blobPath, generateBlobSasUrl, serviceUrl } from "../shared/sas.js";
import type {
  BlobSasPermission,
  SasResponseHeaders,
  UserDelegationKey,
} from "../shared/sas.js";
import { resolveConfig } from "./config.js";
import type { Config, ConnectionOptions, EntraConfig } from "./config.js";
import { newKeyExpiry, requestDelegationKey } from "./entra.js";
import { assertValidLimits, limitViolation } from "./limits.js";
import type { UploadLimits } from "./limits.js";

export type { ComponentApi, UploadLimits };

const blobMetadataValidator = v.object(blobFields);

/** What the component knows about one blob. */
export type BlobMetadata = Infer<typeof blobMetadataValidator>;

export type AzureBlobOptions = ConnectionOptions & {
  /** How long upload URLs stay valid, in seconds. Defaults to 15 minutes. */
  uploadUrlExpiresIn?: number;
  /**
   * How long after an upload URL expires to delete its blob if the upload was
   * never synced, in seconds. Defaults to 5 minutes. The grace period lets a
   * sync that started just before expiry finish.
   */
  uploadCleanupDelay?: number;
  /** How long read URLs stay valid, in seconds. Defaults to 1 hour. */
  readUrlExpiresIn?: number;
  /**
   * The public URL of the container, for containers that allow anonymous
   * reads or sit behind a CDN, e.g. `https://cdn.example.com/images`. When
   * set, `getUrl` returns `<publicBaseUrl>/<key>` without signing it.
   * Defaults to `AZURE_STORAGE_PUBLIC_BASE_URL`.
   */
  publicBaseUrl?: string;
};

/** Options for `getUrl`. */
export type GetUrlOptions = {
  /**
   * How long the URL stays valid, in seconds. Defaults to the client's
   * `readUrlExpiresIn`, or 1 hour.
   */
  expiresIn?: number;
  /**
   * Makes the browser download the file under this name instead of showing
   * it. Sets `Content-Disposition: attachment` with a filename that is safe
   * for any characters. Cannot be combined with `contentDisposition`.
   */
  downloadFilename?: string;
} & Pick<
  SasResponseHeaders,
  "cacheControl" | "contentDisposition" | "contentType"
>;

/** Options for `generateUploadUrl`. */
export type UploadUrlOptions = UploadLimits & {
  /** The blob name. Defaults to a random UUID. */
  key?: string;
  /**
   * How long the URL stays valid, in seconds. Defaults to the client's
   * `uploadUrlExpiresIn`, or 15 minutes.
   */
  expiresIn?: number;
  /** Data to keep with the upload and pass back to `onUpload`. */
  context?: UploadContext;
  /**
   * The user the upload is for, such as their `tokenIdentifier`. If set, only
   * a sync with the same `owner` succeeds. `clientApi` sets this for you.
   */
  owner?: string;
};

/** Data an app attaches to an upload, returned to it when the upload syncs. */
export type UploadContext = Infer<typeof uploadContextValidator>;

/** What `generateUploadUrl` returns, for the browser to upload with. */
export type UploadUrl = {
  /** Where to `PUT` the file, with the header `x-ms-blob-type: BlockBlob`. */
  url: string;
  /** The key the blob will have. */
  key: string;
  /** A secret that proves to `syncUpload` that the caller was issued the URL. */
  uploadToken: string;
};

/**
 * What the browser says about a file before uploading it. Unverified: use it
 * to reject bad uploads early, not to trust them. Azure's own size and type
 * are checked against the limits when the upload syncs.
 */
export const uploadHintsValidator = v.object({
  size: v.optional(v.number()),
  contentType: v.optional(v.string()),
  fileName: v.optional(v.string()),
});
export type UploadHints = Infer<typeof uploadHintsValidator>;

/** The upload a synced blob came from, as passed to `onUpload`. */
export type PendingUpload = {
  /** The user the upload was issued to, if any. */
  owner?: string;
  /** The `context` passed when the upload URL was generated. */
  context?: UploadContext;
};

/**
 * The arguments of an `onComplete` mutation. Use its fields as the mutation's
 * `args`:
 *
 * ```ts
 * export const saveFile = internalMutation({
 *   args: completedUploadValidator.fields,
 *   handler: async (ctx, { blob, owner, context }) => { ... },
 * });
 * ```
 */
export const completedUploadValidator = v.object(completedUploadFields);
export type CompletedUpload = Infer<typeof completedUploadValidator>;

/**
 * A reference to an internal mutation to run when an upload completes, e.g.
 * `internal.files.saveFile`. Internal, because a public one could be called by
 * anyone with a made-up upload.
 */
export type OnUploadComplete = FunctionReference<
  "mutation",
  "internal",
  CompletedUpload,
  unknown
>;

/** A queued delete that gave up, as listed by `listFailedDeletes`. */
export type FailedDelete = {
  key: string;
  /** How many times the delete was tried. */
  attempts: number;
  /** Why the last attempt failed, e.g. `403 AuthorizationFailure`. */
  lastError?: string;
};

/** Options for `listMetadata`. */
export type ListMetadataOptions = {
  /** Only list blobs whose key starts with this, e.g. `avatars/`. */
  prefix?: string;
};

const DEFAULT_UPLOAD_URL_EXPIRES_IN = 15 * 60;
const DEFAULT_UPLOAD_CLEANUP_DELAY = 5 * 60;
/**
 * How long the URL handed to the cleanup job stays valid after the cleanup
 * is due, in seconds, to leave room for retries.
 */
const CLEANUP_URL_GRACE = 24 * 60 * 60;
/** How far Azure's clock may run behind Convex's, in milliseconds. */
const CLOCK_SKEW_ALLOWANCE = 60 * 1000;
/** How long a queued delete can keep retrying, in seconds. */
const DELETE_URL_EXPIRES_IN = 24 * 60 * 60;
const DEFAULT_READ_URL_EXPIRES_IN = 60 * 60;
/** Lifetime of the URLs this library signs for its own requests, in seconds. */
const INTERNAL_URL_EXPIRES_IN = 5 * 60;

export class AzureBlob {
  /**
   * The delegation key each function call is using, read or requested, so that
   * signing many URLs at once does either only once.
   */
  private keysInUse = new WeakMap<object, Promise<UserDelegationKey | null>>();

  constructor(
    public component: ComponentApi,
    public options: AzureBlobOptions = {},
  ) {}

  /**
   * Resolved lazily so that a missing environment variable fails the call
   * that needs it, not module load (which would break `convex dev`).
   */
  private config(): Config {
    return resolveConfig(this.options);
  }

  /** The container this client reads from and writes to. */
  get containerName(): string {
    return this.config().containerName;
  }

  /**
   * Gets a new Entra ID signing key and caches it in the component. Must be
   * called from an action. Does nothing when using an account key.
   *
   * Queries and mutations sign with the cached key, because they cannot
   * request one, so run this before their first use and daily after that:
   *
   * ```ts
   * // convex/files.ts
   * export const refreshAzureCredentials = internalAction({
   *   args: {},
   *   handler: async (ctx) => await azureBlob.refreshCredentials(ctx),
   * });
   *
   * // convex/crons.ts. An interval also runs as soon as it is deployed.
   * crons.interval(
   *   "refresh Azure credentials",
   *   { hours: 24 },
   *   internal.files.refreshAzureCredentials,
   * );
   * ```
   *
   * Keys last 7 days, so a daily refresh leaves room for some to fail. Actions
   * also refresh the key when they find it missing or expired.
   */
  async refreshCredentials(ctx: RunActionCtx): Promise<void> {
    const config = this.config();
    if (config.entra) await this.refreshKey(ctx, config);
  }

  private refreshKey(
    ctx: RunActionCtx,
    config: EntraConfig,
  ): Promise<UserDelegationKey> {
    const request = async () => {
      const key = await requestDelegationKey(config.entra, serviceUrl(config));
      await ctx.runMutation(this.component.delegationKeys.save, {
        identity: keyIdentity(config),
        key,
      });
      return key;
    };
    return this.useKey(ctx, request());
  }

  /** Shares a key with the rest of the function call, unless it fails. */
  private useKey<Key extends UserDelegationKey | null>(
    ctx: object,
    key: Promise<Key>,
  ): Promise<Key> {
    this.keysInUse.set(ctx, key);
    key.catch(() => this.keysInUse.delete(ctx));
    return key;
  }

  /** Returns a delegation key that lasts until `expiresOn`, or throws. */
  private async delegationKey(
    ctx: RunQueryCtx,
    config: EntraConfig,
    expiresOn: number,
  ): Promise<UserDelegationKey> {
    const inUse =
      this.keysInUse.get(ctx) ??
      this.useKey(
        ctx,
        ctx.runQuery(this.component.delegationKeys.load, {
          identity: keyIdentity(config),
        }),
      );
    const cached = await inUse;
    if (cached && expiresOn <= Date.parse(cached.signedExpiry)) return cached;
    // A new key would not last long enough either, so do not ask for one.
    if (expiresOn > Date.parse(newKeyExpiry(Date.now()))) {
      throw new Error(
        "Entra ID signing keys last just under 7 days, but this needs one " +
          `until ${new Date(expiresOn).toISOString()}. Use a shorter expiresIn`,
      );
    }
    if (isActionCtx(ctx)) {
      // If another call in this action got there first, use its key.
      return this.keysInUse.get(ctx) === inUse
        ? await this.refreshKey(ctx, config)
        : await this.delegationKey(ctx, config, expiresOn);
    }
    throw new Error(
      (cached
        ? `The Entra ID signing key expires at ${cached.signedExpiry}, but ` +
          `this needs one until ${new Date(expiresOn).toISOString()}. `
        : "There is no Entra ID signing key yet. ") +
        "Queries and mutations cannot request one: call " +
        "`refreshCredentials(ctx)` in an action, from a daily cron",
    );
  }

  private async signedUrl(
    ctx: RunQueryCtx,
    key: string,
    permissions: BlobSasPermission | "rd",
    expiresOn: number,
    extra?: SasResponseHeaders & { startsOn?: number },
  ): Promise<string> {
    const config = this.config();
    const { accountName, containerName, endpoint } = config;
    const credential = config.entra
      ? { userDelegationKey: await this.delegationKey(ctx, config, expiresOn) }
      : { accountKey: config.accountKey };
    return await generateBlobSasUrl({
      accountName,
      containerName,
      endpoint,
      ...credential,
      ...extra,
      blobName: key,
      permissions,
      expiresOn,
    });
  }

  /**
   * Generates a short-lived URL the browser can `PUT` a file to, with the
   * header `x-ms-blob-type: BlockBlob`, and records it as a pending upload.
   *
   * The URL can create the blob but not overwrite it, so each URL is good for
   * one upload. Finish the upload with `syncUpload`, passing the returned
   * `uploadToken`. If that never happens, the blob is deleted a while after
   * the URL expires.
   *
   * An upload URL cannot stop the browser sending a larger file or another
   * type, so `maxSize` and `allowedContentTypes` are enforced when the upload
   * syncs: a blob that breaks them is deleted and the sync fails.
   *
   * Throws if the key already has a blob, a pending upload, or a delete in
   * progress.
   */
  async generateUploadUrl(
    ctx: RunMutationCtx,
    options: UploadUrlOptions = {},
  ): Promise<UploadUrl> {
    assertValidLimits(options);
    const key = options.key ?? crypto.randomUUID();
    const expiresIn =
      options.expiresIn ??
      this.options.uploadUrlExpiresIn ??
      DEFAULT_UPLOAD_URL_EXPIRES_IN;
    if (!(expiresIn > 0)) throw new Error("expiresIn must be positive");
    const cleanupDelay =
      this.options.uploadCleanupDelay ?? DEFAULT_UPLOAD_CLEANUP_DELAY;
    if (!(cleanupDelay >= 0)) {
      throw new Error("uploadCleanupDelay must not be negative");
    }
    const expiresAt = Date.now() + expiresIn * 1000;
    const cleanupAt = expiresAt + cleanupDelay * 1000;
    const url = await this.signedUrl(ctx, key, "c", expiresAt);
    // Handed to the cleanup job, so it is only valid from just before the
    // cleanup is due, never while the upload URL is.
    const cleanupUrl = await this.signedUrl(
      ctx,
      key,
      "rd",
      cleanupAt + CLEANUP_URL_GRACE * 1000,
      { startsOn: Math.max(expiresAt, cleanupAt - CLOCK_SKEW_ALLOWANCE) },
    );
    const uploadToken = randomToken();
    await ctx.runMutation(this.component.uploads.create, {
      container: this.containerName,
      key,
      token: uploadToken,
      owner: options.owner,
      maxSize: options.maxSize,
      allowedContentTypes: options.allowedContentTypes,
      context: options.context,
      expiresAt,
      cleanupAt,
      cleanupUrl,
    });
    return { url, key, uploadToken };
  }

  /**
   * Generates a read-only URL for a blob. Signed locally, so it is safe to
   * call in a query. With Entra ID, `refreshCredentials` must have run first,
   * and `expiresIn` should be at most 2 days, since the URL cannot outlive the
   * signing key.
   *
   * The expiry is rounded up to a multiple of `expiresIn`, so repeated calls
   * return the same URL until the window rolls over. That keeps URLs stable
   * across query re-runs so browsers can cache the file. A URL is therefore
   * valid for between `expiresIn` and twice `expiresIn`.
   *
   * With `publicBaseUrl` set, returns an unsigned URL that never expires, and
   * the other options are rejected because only a signed URL can carry them.
   *
   * @param ctx Any Convex function context, used to read the cached Entra ID
   * signing key.
   */
  async getUrl(
    ctx: RunQueryCtx,
    key: string,
    options: GetUrlOptions = {},
  ): Promise<string> {
    if (!key) throw new Error("key must not be empty");
    const publicBaseUrl =
      this.options.publicBaseUrl ?? process.env.AZURE_STORAGE_PUBLIC_BASE_URL;
    if (publicBaseUrl) return publicUrl(publicBaseUrl, key, options);
    const {
      downloadFilename,
      expiresIn: expiresInOption,
      ...headers
    } = options;
    if (downloadFilename !== undefined) {
      if (headers.contentDisposition !== undefined) {
        throw new Error(
          "Pass either downloadFilename or contentDisposition, not both",
        );
      }
      headers.contentDisposition = attachmentDisposition(downloadFilename);
    }
    const expiresIn =
      expiresInOption ??
      this.options.readUrlExpiresIn ??
      DEFAULT_READ_URL_EXPIRES_IN;
    if (!(expiresIn > 0)) throw new Error("expiresIn must be positive");
    const windowMs = expiresIn * 1000;
    const expiresOn = (Math.floor(Date.now() / windowMs) + 2) * windowMs;
    return await this.signedUrl(ctx, key, "r", expiresOn, headers);
  }

  /**
   * Finishes an upload made with a URL from `generateUploadUrl`: reads the
   * blob's properties from Azure, checks them against the upload's limits,
   * records them, and runs `onUpload` then `onComplete`. Must be called from an
   * action.
   *
   * Each upload syncs once. The sync fails if `uploadToken` is wrong, if
   * `owner` differs from the one the URL was issued to, or if another sync of
   * the same upload is running. If the blob breaks the limits it is deleted.
   * If `onUpload` or `onComplete` throws, the sync is undone and can be
   * retried until the cleanup deletes the blob.
   *
   * Link the blob to your own tables in `onComplete`, not `onUpload`. It
   * commits together with the end of the sync, whereas an action that dies
   * just after `onUpload` leaves the upload unsynced: a retry runs `onUpload`
   * again, and without one the cleanup deletes the blob.
   */
  async syncUpload(
    ctx: RunActionCtx,
    args: { key: string; uploadToken: string },
    options: {
      owner?: string;
      onUpload?: (
        blob: BlobMetadata,
        upload: PendingUpload,
      ) => void | Promise<void>;
      onComplete?: OnUploadComplete;
    } = {},
  ): Promise<BlobMetadata> {
    const { key } = args;
    const { onUpload, onComplete } = options;
    const { id, claimedAt, owner, context, ...limits } = await ctx.runMutation(
      this.component.uploads.claim,
      {
        container: this.containerName,
        key,
        token: args.uploadToken,
        owner: options.owner,
      },
    );
    const release = (succeeded: boolean) =>
      ctx.runMutation(this.component.uploads.release, {
        id,
        claimedAt,
        succeeded,
      });
    try {
      const blob = await this.readProperties(ctx, key);
      if (!blob) throw new ConvexError(`Blob not found in Azure: ${key}`);
      const violation = limitViolation(blob, limits, {
        requireContentType: true,
      });
      if (violation) {
        try {
          await this.deleteFromAzure(ctx, key, blob.etag);
          await ctx.runMutation(this.component.blobs.remove, {
            container: blob.container,
            key,
            settle: true,
          });
        } catch {
          // The upload stays pending, so the cleanup job deletes it later.
        }
        throw new ConvexError(violation);
      }
      // `complete` records the metadata itself, so this is only for `onUpload`
      // to read, or for `release` to keep.
      if (onUpload || !onComplete) {
        await ctx.runMutation(this.component.blobs.upsert, blob);
      }
      await onUpload?.(blob, { owner, context });
      if (onComplete) {
        await ctx.runMutation(this.component.uploads.complete, {
          id,
          claimedAt,
          blob,
          onComplete: await createFunctionHandle(onComplete),
        });
      } else {
        await release(true);
      }
      return blob;
    } catch (error) {
      await release(false);
      throw error;
    }
  }

  /**
   * Reads a blob's properties from Azure and records them in the component.
   * Must be called from an action. Throws if the blob does not exist.
   *
   * This trusts the caller: it is for blobs written by `store` or by other
   * tools. It also settles any pending upload for the key, so the cleanup
   * will not delete it. To finish a browser upload, use `syncUpload`.
   */
  async syncMetadata(ctx: RunActionCtx, key: string): Promise<BlobMetadata> {
    const blob = await this.readProperties(ctx, key);
    if (!blob) {
      await ctx.runMutation(this.component.blobs.remove, {
        container: this.containerName,
        key,
      });
      throw new Error(`Blob not found in Azure: ${key}`);
    }
    await ctx.runMutation(this.component.blobs.upsert, {
      ...blob,
      settle: true,
    });
    return blob;
  }

  /** Reads a blob's properties from Azure, or null if it does not exist. */
  private async readProperties(
    ctx: RunActionCtx,
    key: string,
  ): Promise<BlobMetadata | null> {
    const url = await this.signedUrl(ctx, key, "r", internalExpiry());
    const response = await fetch(url, { method: "HEAD" });
    if (response.status === 404) return null;
    if (!response.ok) throw azureError("read properties of", key, response);
    const lastModified = Date.parse(
      response.headers.get("last-modified") ?? "",
    );
    const contentType = response.headers.get("content-type");
    return {
      key,
      container: this.containerName,
      size: Number(response.headers.get("content-length") ?? 0),
      etag: response.headers.get("etag") ?? "",
      lastModified: Number.isNaN(lastModified) ? Date.now() : lastModified,
      ...(contentType ? { contentType } : {}),
    };
  }

  /** Returns a blob's synced metadata, or null if it has not been synced. */
  async getMetadata(
    ctx: RunQueryCtx,
    key: string,
  ): Promise<BlobMetadata | null> {
    return await ctx.runQuery(this.component.blobs.get, {
      container: this.containerName,
      key,
    });
  }

  /**
   * Lists the synced blobs in the container, ordered by key, optionally only
   * those whose key starts with `prefix`.
   */
  async listMetadata(
    ctx: RunQueryCtx,
    paginationOpts: PaginationOptions,
    options?: ListMetadataOptions,
  ): Promise<PaginationResult<BlobMetadata>> {
    return await ctx.runQuery(this.component.blobs.list, {
      container: this.containerName,
      paginationOpts,
      ...(options?.prefix ? { prefix: options.prefix } : {}),
    });
  }

  /**
   * Uploads data to Azure from an action and records its metadata. Overwrites
   * any existing blob with the same key. The whole payload is held in memory.
   *
   * @returns The blob's key.
   */
  async store(
    ctx: RunActionCtx,
    data: Blob | ArrayBuffer | Uint8Array<ArrayBuffer> | string,
    options?: { key?: string; type?: string },
  ): Promise<string> {
    const key = options?.key ?? crypto.randomUUID();
    const type =
      options?.type ||
      (data instanceof Blob && data.type) ||
      "application/octet-stream";
    const url = await this.signedUrl(ctx, key, "w", internalExpiry());
    const response = await fetch(url, {
      method: "PUT",
      headers: { "x-ms-blob-type": "BlockBlob", "Content-Type": type },
      body: data,
    });
    if (!response.ok) throw azureError("store", key, response);
    await this.syncMetadata(ctx, key);
    return key;
  }

  /**
   * Deletes a blob and its metadata. Succeeds if the blob is already gone.
   *
   * - **In a mutation**, the metadata is removed in the mutation's
   *   transaction and the delete from Azure is queued to run once it commits,
   *   retrying with backoff if Azure is unavailable. If the mutation fails,
   *   nothing is deleted. A blob written to the key in the meantime is kept.
   * - **In an action**, the blob is deleted from Azure first, and the call
   *   throws (keeping the metadata) if Azure refuses.
   *
   * Deletes that fail for good are listed by `listFailedDeletes`; calling
   * `deleteObject` again retries one.
   */
  async deleteObject(ctx: RunMutationCtx, key: string): Promise<void> {
    const container = this.containerName;
    if (!isActionCtx(ctx)) {
      const url = await this.signedUrl(
        ctx,
        key,
        "d",
        Date.now() + DELETE_URL_EXPIRES_IN * 1000,
      );
      await ctx.runMutation(this.component.deletes.enqueue, {
        container,
        key,
        url,
      });
      return;
    }
    await this.deleteFromAzure(ctx, key);
    await ctx.runMutation(this.component.blobs.remove, {
      container,
      key,
      settle: true,
    });
  }

  /**
   * Lists queued deletes that failed for good, because retries ran out or
   * Azure refused the request, ordered by key.
   */
  async listFailedDeletes(
    ctx: RunQueryCtx,
    paginationOpts: PaginationOptions,
  ): Promise<PaginationResult<FailedDelete>> {
    return await ctx.runQuery(this.component.deletes.listFailed, {
      container: this.containerName,
      paginationOpts,
    });
  }

  /**
   * Deletes a blob from Azure, succeeding if it is already gone. With an
   * `etag`, only deletes that version of the blob.
   */
  private async deleteFromAzure(
    ctx: RunActionCtx,
    key: string,
    etag?: string,
  ): Promise<void> {
    const url = await this.signedUrl(ctx, key, "d", internalExpiry());
    const response = await fetch(url, {
      method: "DELETE",
      ...(etag ? { headers: { "If-Match": etag } } : {}),
    });
    // 412: the blob has changed since `etag`, so that version is gone.
    if (!response.ok && response.status !== 404 && response.status !== 412) {
      throw azureError("delete", key, response);
    }
  }

  /**
   * Generates the functions the browser calls, for re-export from your app:
   *
   * ```ts
   * export const { generateUploadUrl, syncMetadata, getMetadata, deleteObject } =
   *   azureBlob.clientApi<DataModel>({
   *     maxSize: 5 * 1024 * 1024,
   *     allowedContentTypes: ["image/*"],
   *     checkUpload: async (ctx, hints) => { ... },
   *     checkRead: async (ctx, key) => { ... },
   *     checkDelete: async (ctx, key) => { ... },
   *     onComplete: internal.files.saveFile,
   *   });
   * ```
   *
   * The component cannot see who the user is, so every check is required.
   * Each should throw to deny the request; anything it returns is ignored.
   * Uploads are bound to the user who generated the URL (by
   * `tokenIdentifier`), so only they can sync it.
   */
  clientApi<DataModel extends GenericDataModel = GenericDataModel>(
    opts: ClientApiOptions<DataModel>,
  ) {
    const { maxSize, allowedContentTypes } = opts;
    assertValidLimits({ maxSize, allowedContentTypes });
    return {
      generateUploadUrl: mutationGeneric({
        args: uploadHintsValidator.fields,
        returns: v.object({
          url: v.string(),
          key: v.string(),
          uploadToken: v.string(),
        }),
        handler: async (ctx: GenericMutationCtx<DataModel>, hints) => {
          // Hints are untrusted, but checkUpload may do arithmetic on them.
          if (
            hints.size !== undefined &&
            !(Number.isSafeInteger(hints.size) && hints.size >= 0)
          ) {
            throw new ConvexError("Invalid file size");
          }
          const fromCheck = (await opts.checkUpload(ctx, hints)) ?? {};
          // An explicitly undefined limit falls back, rather than lifting it.
          const options = {
            ...fromCheck,
            maxSize: fromCheck.maxSize ?? maxSize,
            allowedContentTypes:
              fromCheck.allowedContentTypes ?? allowedContentTypes,
          };
          // Fail before any bytes are sent if the browser's own description
          // of the file already breaks the limits.
          const violation = limitViolation(hints, options);
          if (violation) throw new ConvexError(violation);
          const identity = await ctx.auth.getUserIdentity();
          return await this.generateUploadUrl(ctx, {
            ...options,
            owner: identity?.tokenIdentifier,
          });
        },
      }),
      syncMetadata: actionGeneric({
        args: { key: v.string(), uploadToken: v.string() },
        returns: v.null(),
        handler: async (ctx: GenericActionCtx<DataModel>, args) => {
          const identity = await ctx.auth.getUserIdentity();
          const { onUpload, onComplete } = opts;
          await this.syncUpload(ctx, args, {
            owner: identity?.tokenIdentifier,
            onUpload:
              onUpload && ((blob, upload) => onUpload(ctx, blob, upload)),
            onComplete,
          });
          return null;
        },
      }),
      getMetadata: queryGeneric({
        args: { key: v.string() },
        returns: v.union(blobMetadataValidator, v.null()),
        handler: async (ctx: GenericQueryCtx<DataModel>, args) => {
          await opts.checkRead(ctx, args.key);
          return await this.getMetadata(ctx, args.key);
        },
      }),
      deleteObject: mutationGeneric({
        args: { key: v.string() },
        returns: v.null(),
        handler: async (ctx: GenericMutationCtx<DataModel>, args) => {
          await opts.checkDelete(ctx, args.key);
          await this.deleteObject(ctx, args.key);
          return null;
        },
      }),
    };
  }
}

/** Actions can fetch, which queries and mutations cannot. */
function isActionCtx(ctx: RunQueryCtx): ctx is RunActionCtx {
  return "runAction" in ctx;
}

/** What a cached delegation key is for: one app signing in to one account. */
function keyIdentity(config: EntraConfig): string {
  const { tenantId, clientId } = config.entra;
  return [serviceUrl(config), tenantId, clientId].join(" ");
}

function internalExpiry(): number {
  return Date.now() + INTERNAL_URL_EXPIRES_IN * 1000;
}

/** An unsigned URL under `publicBaseUrl`, which cannot carry any options. */
function publicUrl(
  publicBaseUrl: string,
  key: string,
  options: GetUrlOptions,
): string {
  const ignored = Object.keys(options).filter(
    (name) => options[name as keyof GetUrlOptions] !== undefined,
  );
  if (ignored.length > 0) {
    throw new Error(
      `${ignored.join(", ")} cannot be used with publicBaseUrl, ` +
        "because public URLs are not signed",
    );
  }
  return `${publicBaseUrl.replace(/\/+$/, "")}/${blobPath(key)}`;
}

/**
 * A `Content-Disposition` that downloads the file under `filename`: a plain
 * ASCII fallback for old clients, plus the exact name encoded per RFC 5987.
 */
function attachmentDisposition(filename: string): string {
  if (!filename) throw new Error("downloadFilename must not be empty");
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/** A random, URL-safe secret. */
function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

/** Builds an error that never includes the signed URL. */
function azureError(verb: string, key: string, response: Response): Error {
  const code = response.headers.get("x-ms-error-code");
  return new Error(
    `Azure Blob Storage failed to ${verb} "${key}": ${response.status}` +
      (code ? ` ${code}` : ""),
  );
}

/**
 * What `checkUpload` may return to shape the upload: its key, limits that
 * override the ones passed to `clientApi`, and context for `onUpload`.
 */
export type UploadSettings = Omit<UploadUrlOptions, "owner">;

/** The auth checks and callbacks passed to `clientApi()`. */
export type ClientApiOptions<
  DataModel extends GenericDataModel = GenericDataModel,
> = UploadLimits & {
  /**
   * Runs before an upload URL is issued. `hints` is what the browser says
   * about the file; it is unverified, but lets you refuse early.
   *
   * Return settings to choose the key (e.g. `avatars/${userId}/...`), tighten
   * the limits, or attach `context` for `onUpload`. Return nothing to use a
   * random key and the limits passed to `clientApi`.
   */
  checkUpload: (
    ctx: GenericMutationCtx<DataModel>,
    hints: UploadHints,
  ) => void | UploadSettings | Promise<void | UploadSettings>;
  /** Runs before a blob's metadata is returned. */
  checkRead: (ctx: GenericQueryCtx<DataModel>, key: string) => unknown;
  /**
   * Runs before a blob is deleted, in the same mutation as the delete, so
   * you can also update your own tables atomically.
   */
  checkDelete: (ctx: GenericMutationCtx<DataModel>, key: string) => unknown;
  /**
   * Runs in an action before the upload completes, for work a mutation cannot
   * do, such as calling another service about the blob. `upload` holds the
   * user the upload was issued to and its `context`.
   *
   * By now the blob is known to meet `maxSize` and `allowedContentTypes`. If
   * this throws, the sync is undone and can be retried; a blob that is never
   * synced is deleted after its upload URL expires.
   *
   * Never runs twice at once, but can run again if the action dies before the
   * sync ends. Use `onComplete` to link the blob to your own tables.
   */
  onUpload?: (
    ctx: GenericActionCtx<DataModel>,
    blob: BlobMetadata,
    upload: PendingUpload,
  ) => void | Promise<void>;
  /**
   * An internal mutation that links the blob to your own tables. It runs in
   * the transaction that completes the upload, so it takes effect exactly once
   * per upload, and a blob it has linked is never cleaned up. If it throws,
   * the sync is undone and can be retried.
   *
   * It takes `completedUploadValidator.fields`. It is called by the component,
   * where `ctx.auth` has no user, so use the `owner` it is passed.
   */
  onComplete?: OnUploadComplete;
};

// Convenient types for `ctx` args, that only include the bare minimum.

/**
 * The context passed to checks: the part of `ctx` that queries, mutations and
 * actions all share.
 */
export type CheckCtx<DataModel extends GenericDataModel = GenericDataModel> =
  Pick<GenericActionCtx<DataModel>, "auth" | "runQuery">;

type RunQueryCtx = Pick<GenericActionCtx<GenericDataModel>, "runQuery">;
type RunMutationCtx = Pick<
  GenericActionCtx<GenericDataModel>,
  "runQuery" | "runMutation"
>;
type RunActionCtx = Pick<
  GenericActionCtx<GenericDataModel>,
  "runQuery" | "runMutation" | "runAction"
>;
