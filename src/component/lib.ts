import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx, QueryCtx } from "./_generated/server.js";
import type { WithoutSystemFields } from "convex/server";

type KeyedTable = "blobs" | "pendingUploads" | "pendingDeletes";

/** Finds a table's row for one key, if there is one. */
async function findByKey<Table extends KeyedTable>(
  ctx: QueryCtx,
  table: Table,
  container: string,
  key: string,
): Promise<Doc<Table> | null> {
  // The tables share this index, but TypeScript cannot see that through a
  // generic table name, so query as one of them.
  const row = await ctx.db
    .query(table as "blobs")
    .withIndex("by_container_and_key", (q) =>
      q.eq("container", container).eq("key", key),
    )
    .unique();
  return row as Doc<Table> | null;
}

/** Finds the row for one blob, if it has been synced. */
export const findBlob = (ctx: QueryCtx, container: string, key: string) =>
  findByKey(ctx, "blobs", container, key);

/** Records a blob's metadata, replacing any existing row for the same key. */
export async function recordBlob(
  ctx: MutationCtx,
  blob: WithoutSystemFields<Doc<"blobs">>,
) {
  const existing = await findBlob(ctx, blob.container, blob.key);
  if (existing) {
    await ctx.db.replace("blobs", existing._id, blob);
  } else {
    await ctx.db.insert("blobs", blob);
  }
}

/** Finds the pending upload for one key, if there is one. */
export const findPendingUpload = (
  ctx: QueryCtx,
  container: string,
  key: string,
) => findByKey(ctx, "pendingUploads", container, key);

/** Finds the queued or failed delete for one key, if there is one. */
export const findPendingDelete = (
  ctx: QueryCtx,
  container: string,
  key: string,
) => findByKey(ctx, "pendingDeletes", container, key);

/**
 * Forgets any pending upload or queued delete for a key, cancelling the jobs
 * that would act on it. Used when trusted server code writes or deletes the
 * key directly, which supersedes both.
 */
export async function settleKey(
  ctx: MutationCtx,
  container: string,
  key: string,
) {
  const upload = await findPendingUpload(ctx, container, key);
  if (upload) {
    await deleteWithJob(ctx, "pendingUploads", upload._id, upload.cleanupJobId);
  }
  const queued = await findPendingDelete(ctx, container, key);
  if (queued)
    await deleteWithJob(ctx, "pendingDeletes", queued._id, queued.jobId);
}

/** Deletes a row and cancels its job if the job has not started. */
export async function deleteWithJob<
  Table extends "pendingUploads" | "pendingDeletes",
>(
  ctx: MutationCtx,
  table: Table,
  id: Id<Table>,
  jobId: Id<"_scheduled_functions"> | undefined,
) {
  await ctx.db.delete(table, id);
  if (!jobId) return;
  const job = await ctx.db.system.get("_scheduled_functions", jobId);
  if (job?.state.kind === "pending") await ctx.scheduler.cancel(jobId);
}

/** Exponential backoff with jitter: about `initialMs * 2^attempt`, capped. */
export function retryDelay(
  attempt: number,
  initialMs: number,
  maxMs: number,
): number {
  const delay = Math.min(initialMs * 2 ** attempt, maxMs);
  return delay / 2 + Math.random() * (delay / 2);
}

/** How a request to Azure went. */
export type AzureOutcome =
  | { kind: "ok"; response: Response }
  /** 404, or 412 for a conditional request: the blob, or that version, is gone. */
  | { kind: "gone" }
  /** Throttled, a server error or a network error: worth retrying. */
  | { kind: "retry"; reason: string }
  /** Any other error, which retrying will not fix. */
  | { kind: "failed"; reason: string };

/** Makes a request to Azure with a pre-signed URL and classifies the result. */
export async function azureRequest(
  url: string,
  init: RequestInit,
): Promise<AzureOutcome> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    return { kind: "retry", reason: String(error) };
  }
  if (response.ok) return { kind: "ok", response };
  if (response.status === 404 || response.status === 412) {
    return { kind: "gone" };
  }
  const code = response.headers.get("x-ms-error-code");
  const reason = code ? `${response.status} ${code}` : `${response.status}`;
  return response.status === 429 || response.status >= 500
    ? { kind: "retry", reason }
    : { kind: "failed", reason };
}
