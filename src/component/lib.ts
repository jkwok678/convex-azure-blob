import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx, QueryCtx } from "./_generated/server.js";

/** Finds the row for one blob, if it has been synced. */
export async function findBlob(ctx: QueryCtx, container: string, key: string) {
  return await ctx.db
    .query("blobs")
    .withIndex("by_container_and_key", (q) =>
      q.eq("container", container).eq("key", key),
    )
    .unique();
}

/** Finds the pending upload for one key, if there is one. */
export async function findPendingUpload(
  ctx: QueryCtx,
  container: string,
  key: string,
) {
  return await ctx.db
    .query("pendingUploads")
    .withIndex("by_container_and_key", (q) =>
      q.eq("container", container).eq("key", key),
    )
    .unique();
}

/**
 * Forgets the pending upload for a key, if any, and cancels its cleanup. Used
 * when trusted server code syncs or deletes the key directly.
 */
export async function settlePendingUpload(
  ctx: MutationCtx,
  container: string,
  key: string,
) {
  const pending = await findPendingUpload(ctx, container, key);
  if (pending) await deletePendingUpload(ctx, pending);
}

/** Deletes a pending upload and cancels its cleanup if it has not started. */
export async function deletePendingUpload(
  ctx: MutationCtx,
  pending: Pick<Doc<"pendingUploads">, "_id" | "cleanupJobId">,
) {
  await ctx.db.delete("pendingUploads", pending._id);
  if (pending.cleanupJobId) await cancelIfPending(ctx, pending.cleanupJobId);
}

async function cancelIfPending(
  ctx: MutationCtx,
  jobId: Id<"_scheduled_functions">,
) {
  const job = await ctx.db.system.get("_scheduled_functions", jobId);
  if (job?.state.kind === "pending") await ctx.scheduler.cancel(jobId);
}
