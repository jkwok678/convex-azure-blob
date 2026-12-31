import type { FunctionHandle } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { ObjectType } from "convex/values";
import { internal } from "./_generated/api.js";
import {
  internalAction,
  internalMutation,
  mutation,
} from "./_generated/server.js";
import {
  azureRequest,
  deleteWithJob,
  findBlob,
  findPendingDelete,
  findPendingUpload,
  recordBlob,
  retryDelay,
} from "./lib.js";
import type { AzureOutcome } from "./lib.js";
import {
  blobFields,
  completedUploadFields,
  uploadContextValidator,
  uploadLimitFields,
} from "./schema.js";

/**
 * How long a sync may hold an upload before another sync, or the cleanup job,
 * may take it over. Longer than the longest an action can run.
 */
export const SYNC_LEASE_MS = 15 * 60 * 1000;

/**
 * How far Azure's clock may run behind Convex's before the cleanup job
 * mistakes the uploaded blob for one that already existed.
 */
const CLOCK_SKEW_MS = 60 * 1000;

const MAX_CLEANUP_ATTEMPTS = 8;
const INITIAL_RETRY_DELAY_MS = 30 * 1000;
const MAX_RETRY_DELAY_MS = 60 * 60 * 1000;

/**
 * Records an issued upload URL and schedules the cleanup that deletes its blob
 * if the upload is never synced.
 */
export const create = mutation({
  args: {
    container: v.string(),
    key: v.string(),
    token: v.string(),
    owner: v.optional(v.string()),
    ...uploadLimitFields,
    context: v.optional(uploadContextValidator),
    expiresAt: v.number(),
    /** When to delete the blob if it has not been synced by then. */
    cleanupAt: v.number(),
    /**
     * A URL signed for reading and deleting this one blob, valid from before
     * `cleanupAt` until long enough after it for retries. Components cannot
     * read the app's credentials, so the cleanup job is handed this instead.
     */
    cleanupUrl: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, { cleanupAt, cleanupUrl, ...args }) => {
    if (await findBlob(ctx, args.container, args.key)) {
      throw new ConvexError(`Key already in use: ${args.key}`);
    }
    if (await findPendingUpload(ctx, args.container, args.key)) {
      throw new ConvexError(`Key already has a pending upload: ${args.key}`);
    }
    const queued = await findPendingDelete(ctx, args.container, args.key);
    if (queued?.status === "pending") {
      throw new ConvexError(`Key is still being deleted: ${args.key}`);
    }
    const id = await ctx.db.insert("pendingUploads", {
      ...args,
      status: "pending",
    });
    const cleanupJobId = await ctx.scheduler.runAt(
      cleanupAt,
      internal.uploads.cleanup,
      { id, url: cleanupUrl, attempt: 0 },
    );
    await ctx.db.patch("pendingUploads", id, { cleanupJobId });
    return null;
  },
});

/**
 * Starts syncing an upload: checks the token and owner, and marks it as
 * syncing so that a concurrent sync of the same key fails.
 */
export const claim = mutation({
  args: {
    container: v.string(),
    key: v.string(),
    token: v.string(),
    /** The user syncing the upload, if any. */
    owner: v.optional(v.string()),
  },
  returns: v.object({
    id: v.id("pendingUploads"),
    /** Identifies this claim, so a stale sync cannot release a newer one. */
    claimedAt: v.number(),
    owner: v.optional(v.string()),
    ...uploadLimitFields,
    context: v.optional(uploadContextValidator),
  }),
  handler: async (ctx, args) => {
    const pending = await findPendingUpload(ctx, args.container, args.key);
    // The same error for a wrong token, so it cannot be used to probe keys,
    // and once the cleanup has started, since the upload has then expired.
    if (
      !pending ||
      pending.token !== args.token ||
      pending.status === "cleaning"
    ) {
      throw new ConvexError(
        `No pending upload for key "${args.key}": it was already synced, ` +
          "has expired, or the upload token is wrong",
      );
    }
    if (pending.owner !== undefined && pending.owner !== args.owner) {
      throw new ConvexError("This upload belongs to another user");
    }
    const now = Date.now();
    if (
      pending.status === "syncing" &&
      (pending.syncStartedAt ?? 0) + SYNC_LEASE_MS > now
    ) {
      throw new ConvexError(`Upload is already being synced: ${args.key}`);
    }
    await ctx.db.patch("pendingUploads", pending._id, {
      status: "syncing",
      syncStartedAt: now,
    });
    return {
      id: pending._id,
      claimedAt: now,
      owner: pending.owner,
      maxSize: pending.maxSize,
      allowedContentTypes: pending.allowedContentTypes,
      context: pending.context,
    };
  },
});

/**
 * Finishes a sync started by `claim` in one transaction: records the blob's
 * metadata, forgets the pending upload and runs the app's `onComplete`. Either
 * all of it commits or none does, so the app can never have linked a blob that
 * the cleanup job still means to delete.
 */
export const complete = mutation({
  args: {
    id: v.id("pendingUploads"),
    /** From `claim`. */
    claimedAt: v.number(),
    blob: v.object(blobFields),
    /** A handle to the app's mutation, which takes `completedUploadFields`. */
    onComplete: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, { id, claimedAt, blob, onComplete }) => {
    const pending = await ctx.db.get("pendingUploads", id);
    // Unlike `release`, this must not pass quietly: the caller would believe
    // that `onComplete` ran.
    if (pending?.status !== "syncing" || pending.syncStartedAt !== claimedAt) {
      throw new ConvexError(
        `Upload was deleted or taken over while syncing: ${blob.key}`,
      );
    }
    await recordBlob(ctx, blob);
    await deleteWithJob(
      ctx,
      "pendingUploads",
      pending._id,
      pending.cleanupJobId,
    );
    await ctx.runMutation(
      onComplete as FunctionHandle<
        "mutation",
        ObjectType<typeof completedUploadFields>
      >,
      { blob, owner: pending.owner, context: pending.context },
    );
    return null;
  },
});

/**
 * Ends a sync started by `claim`. On success the pending upload is forgotten.
 * On failure it goes back to pending so the sync can be retried before the
 * cleanup job deletes the blob, and any metadata the sync recorded is removed.
 */
export const release = mutation({
  args: {
    id: v.id("pendingUploads"),
    /** From `claim`. */
    claimedAt: v.number(),
    succeeded: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const pending = await ctx.db.get("pendingUploads", args.id);
    // Gone if `onUpload` deleted the blob itself, which settles the upload.
    // Otherwise it must still be this claim: if the lease ran out, another
    // sync or the cleanup owns it now.
    if (
      pending?.status !== "syncing" ||
      pending.syncStartedAt !== args.claimedAt
    ) {
      return null;
    }
    if (args.succeeded) {
      await deleteWithJob(
        ctx,
        "pendingUploads",
        pending._id,
        pending.cleanupJobId,
      );
      return null;
    }
    const blob = await findBlob(ctx, pending.container, pending.key);
    if (blob) await ctx.db.delete("blobs", blob._id);
    await ctx.db.patch("pendingUploads", pending._id, {
      status: "pending",
      syncStartedAt: undefined,
    });
    return null;
  },
});

/**
 * Takes an upload over for cleanup, unless a sync holds it. In the same
 * transaction as `claim` would be, so a sync can never start once the
 * cleanup has, and the cleanup never deletes a blob a sync is recording.
 */
export const startCleanup = internalMutation({
  args: { id: v.id("pendingUploads") },
  returns: v.union(
    v.object({ kind: v.literal("done") }),
    v.object({ kind: v.literal("wait"), until: v.number() }),
    v.object({
      kind: v.literal("clean"),
      key: v.string(),
      issuedAt: v.number(),
    }),
  ),
  handler: async (ctx, args) => {
    const pending = await ctx.db.get("pendingUploads", args.id);
    if (!pending) return { kind: "done" as const };
    const leaseEnds = (pending.syncStartedAt ?? 0) + SYNC_LEASE_MS;
    if (pending.status === "syncing" && leaseEnds > Date.now()) {
      return { kind: "wait" as const, until: leaseEnds };
    }
    if (pending.status !== "cleaning") {
      await ctx.db.patch("pendingUploads", pending._id, { status: "cleaning" });
    }
    return {
      kind: "clean" as const,
      key: pending.key,
      issuedAt: pending._creationTime,
    };
  },
});

/**
 * Deletes a blob that was uploaded but never synced, once its upload URL has
 * expired. Retries with backoff if Azure is unavailable.
 */
export const cleanup = internalAction({
  args: { id: v.id("pendingUploads"), url: v.string(), attempt: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const pending = await ctx.runMutation(internal.uploads.startCleanup, {
      id: args.id,
    });
    if (pending.kind === "done") return null;
    if (pending.kind === "wait") {
      // A sync is still running. Check again once it must have finished.
      await ctx.runMutation(internal.uploads.reschedule, {
        ...args,
        runAt: pending.until,
      });
      return null;
    }
    const outcome = await deleteUnsyncedBlob(args.url, pending.issuedAt);
    if (outcome.kind === "retry") {
      if (args.attempt + 1 < MAX_CLEANUP_ATTEMPTS) {
        await ctx.runMutation(internal.uploads.reschedule, {
          ...args,
          attempt: args.attempt + 1,
          runAt:
            Date.now() +
            retryDelay(
              args.attempt,
              INITIAL_RETRY_DELAY_MS,
              MAX_RETRY_DELAY_MS,
            ),
        });
        return null;
      }
      console.warn(
        `Gave up deleting unsynced upload "${pending.key}": ${outcome.reason}`,
      );
    }
    await ctx.runMutation(internal.uploads.sweep, {
      id: args.id,
      deletedEtag: outcome.kind === "deleted" ? outcome.etag : undefined,
    });
    return null;
  },
});

export const reschedule = internalMutation({
  args: {
    id: v.id("pendingUploads"),
    url: v.string(),
    attempt: v.number(),
    runAt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, { runAt, ...args }) => {
    if (!(await ctx.db.get("pendingUploads", args.id))) return null;
    const cleanupJobId = await ctx.scheduler.runAt(
      runAt,
      internal.uploads.cleanup,
      args,
    );
    await ctx.db.patch("pendingUploads", args.id, { cleanupJobId });
    return null;
  },
});

/**
 * Forgets an upload the cleanup job has dealt with. If a sync crashed after
 * recording the blob's metadata, that metadata goes too, but only if it is for
 * the blob that was just deleted.
 */
export const sweep = internalMutation({
  args: { id: v.id("pendingUploads"), deletedEtag: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const pending = await ctx.db.get("pendingUploads", args.id);
    if (!pending) return null;
    await ctx.db.delete("pendingUploads", pending._id);
    const blob = await findBlob(ctx, pending.container, pending.key);
    if (blob && blob.etag === args.deletedEtag) {
      await ctx.db.delete("blobs", blob._id);
    }
    return null;
  },
});

type CleanupOutcome =
  | { kind: "deleted"; etag: string }
  | { kind: "nothing" }
  | { kind: "retry"; reason: string };

/**
 * Deletes the blob at `url` if it was created after the upload was issued.
 * An older blob with the same key was not written by this upload, so it is
 * left alone. `If-Match` makes sure the blob deleted is the one inspected.
 */
async function deleteUnsyncedBlob(
  url: string,
  issuedAt: number,
): Promise<CleanupOutcome> {
  const head = await azureRequest(url, { method: "HEAD" });
  if (head.kind !== "ok") return settled(head);
  const { headers } = head.response;
  const etag = headers.get("etag");
  if (!etag || !createdSince(headers, issuedAt)) return { kind: "nothing" };
  const deleted = await azureRequest(url, {
    method: "DELETE",
    headers: { "If-Match": etag },
  });
  // "gone" includes a 412: the blob changed after it was inspected, so this
  // upload's version no longer exists.
  return deleted.kind === "ok" || deleted.kind === "gone"
    ? { kind: "deleted", etag }
    : settled(deleted);
}

/** Retries what may recover; gives up quietly on what will not. */
function settled(
  outcome: Exclude<AzureOutcome, { kind: "ok" }>,
): CleanupOutcome {
  if (outcome.kind === "retry") return outcome;
  if (outcome.kind === "failed") {
    console.warn(`Cleanup of an unsynced upload failed: ${outcome.reason}`);
  }
  return { kind: "nothing" };
}

/** Whether Azure created the blob no earlier than `issuedAt`. */
function createdSince(headers: Headers, issuedAt: number): boolean {
  const created = Date.parse(
    headers.get("x-ms-creation-time") ?? headers.get("last-modified") ?? "",
  );
  return created >= issuedAt - CLOCK_SKEW_MS;
}
