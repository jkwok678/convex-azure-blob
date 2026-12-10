import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api.js";
import {
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "./_generated/server.js";
import {
  azureRequest,
  findBlob,
  findPendingDelete,
  retryDelay,
  settleKey,
} from "./lib.js";

const MAX_ATTEMPTS = 10;
const INITIAL_RETRY_DELAY_MS = 5 * 1000;
const MAX_RETRY_DELAY_MS = 30 * 60 * 1000;

/**
 * Removes a blob's metadata and queues the delete from Azure, in the calling
 * mutation's transaction. The delete runs straight after the mutation commits
 * and is retried with backoff if Azure is unavailable.
 */
export const enqueue = mutation({
  args: {
    container: v.string(),
    key: v.string(),
    /**
     * A URL signed for deleting this one blob, valid long enough for every
     * retry. Components cannot read the app's credentials.
     */
    url: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, { url, ...args }) => {
    const blob = await findBlob(ctx, args.container, args.key);
    if (blob) await ctx.db.delete("blobs", blob._id);
    // A repeated or retried delete no longer has the metadata, so keep the
    // ETag the earlier delete recorded, or it would lose its If-Match.
    const earlier = await findPendingDelete(ctx, args.container, args.key);
    // The delete supersedes a pending upload and any earlier delete.
    await settleKey(ctx, args.container, args.key);
    const id = await ctx.db.insert("pendingDeletes", {
      ...args,
      etag: blob?.etag ?? earlier?.etag,
      status: "pending",
      attempts: 0,
    });
    const jobId = await ctx.scheduler.runAfter(0, internal.deletes.run, {
      id,
      url,
    });
    await ctx.db.patch("pendingDeletes", id, { jobId });
    return null;
  },
});

export const getQueued = internalQuery({
  args: { id: v.id("pendingDeletes") },
  returns: v.union(v.null(), v.object({ etag: v.optional(v.string()) })),
  handler: async (ctx, args) => {
    const queued = await ctx.db.get("pendingDeletes", args.id);
    return queued?.status === "pending" ? { etag: queued.etag } : null;
  },
});

/** Makes one attempt at a queued delete. */
export const run = internalAction({
  args: { id: v.id("pendingDeletes"), url: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const queued = await ctx.runQuery(internal.deletes.getQueued, {
      id: args.id,
    });
    if (!queued) return null;
    const outcome = await azureRequest(args.url, {
      method: "DELETE",
      ...(queued.etag ? { headers: { "If-Match": queued.etag } } : {}),
    });
    // "gone" includes a 412: the key holds a newer blob, which must stay.
    if (outcome.kind === "ok" || outcome.kind === "gone") {
      await ctx.runMutation(internal.deletes.finish, { id: args.id });
    } else {
      await ctx.runMutation(internal.deletes.recordFailure, {
        ...args,
        error: outcome.reason,
        retryable: outcome.kind === "retry",
      });
    }
    return null;
  },
});

export const finish = internalMutation({
  args: { id: v.id("pendingDeletes") },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (await ctx.db.get("pendingDeletes", args.id)) {
      await ctx.db.delete("pendingDeletes", args.id);
    }
    return null;
  },
});

/**
 * Schedules a retry after a failed attempt, or marks the delete as failed
 * once retrying cannot help.
 */
export const recordFailure = internalMutation({
  args: {
    id: v.id("pendingDeletes"),
    url: v.string(),
    error: v.string(),
    retryable: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const queued = await ctx.db.get("pendingDeletes", args.id);
    if (!queued) return null;
    const attempts = queued.attempts + 1;
    if (!args.retryable || attempts >= MAX_ATTEMPTS) {
      console.error(
        `Gave up deleting "${queued.key}" from Azure after ${attempts} ` +
          `attempt(s): ${args.error}`,
      );
      await ctx.db.patch("pendingDeletes", args.id, {
        status: "failed",
        attempts,
        lastError: args.error,
        jobId: undefined,
      });
      return null;
    }
    const jobId = await ctx.scheduler.runAfter(
      retryDelay(queued.attempts, INITIAL_RETRY_DELAY_MS, MAX_RETRY_DELAY_MS),
      internal.deletes.run,
      { id: args.id, url: args.url },
    );
    await ctx.db.patch("pendingDeletes", args.id, {
      attempts,
      lastError: args.error,
      jobId,
    });
    return null;
  },
});

const failedDeleteValidator = v.object({
  key: v.string(),
  attempts: v.number(),
  lastError: v.optional(v.string()),
});

/** Lists deletes that failed for good, so they can be inspected or retried. */
export const listFailed = query({
  args: { container: v.string(), paginationOpts: paginationOptsValidator },
  returns: v.object({
    page: v.array(failedDeleteValidator),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    const { numItems, cursor } = args.paginationOpts;
    const limit = Math.max(1, Math.floor(numItems));
    // Pages by key, like `blobs.list`, since `paginate` is unavailable here.
    const docs = await ctx.db
      .query("pendingDeletes")
      .withIndex("by_container_status_and_key", (q) => {
        const failed = q.eq("container", args.container).eq("status", "failed");
        return cursor === null ? failed : failed.gt("key", cursor);
      })
      .take(limit + 1);
    const page = docs
      .slice(0, limit)
      .map(({ key, attempts, lastError }) => ({ key, attempts, lastError }));
    return {
      page,
      isDone: docs.length <= limit,
      continueCursor: page.at(-1)?.key ?? cursor ?? "",
    };
  },
});
