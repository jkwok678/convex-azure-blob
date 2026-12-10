import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "./_generated/server.js";
import type { Doc } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { findBlob, settlePendingUpload } from "./lib.js";
import { blobFields } from "./schema.js";

const blobValidator = v.object(blobFields);

/** Strips system fields, so apps never depend on the component's row IDs. */
function toBlob(doc: Doc<"blobs">) {
  const { _id, _creationTime, ...blob } = doc;
  return blob;
}

/**
 * Whether to also forget the key's pending upload, if any, and cancel the job
 * that would delete its blob. Set by trusted server code that syncs or deletes
 * a key directly, rather than through the upload token.
 */
const settlePendingUploadArg = v.optional(v.boolean());

/** Settles the key's pending upload if asked, then finds its blob row. */
async function prepare(
  ctx: MutationCtx,
  { container, key }: { container: string; key: string },
  settle: boolean | undefined,
) {
  if (settle) await settlePendingUpload(ctx, container, key);
  return await findBlob(ctx, container, key);
}

/** Records a blob's metadata, replacing any existing row for the same key. */
export const upsert = mutation({
  args: { ...blobFields, settlePendingUpload: settlePendingUploadArg },
  returns: v.null(),
  handler: async (ctx, { settlePendingUpload, ...args }) => {
    const existing = await prepare(ctx, args, settlePendingUpload);
    if (existing) {
      await ctx.db.replace("blobs", existing._id, args);
    } else {
      await ctx.db.insert("blobs", args);
    }
    return null;
  },
});

/** Returns a blob's metadata, or null if it has not been synced. */
export const get = query({
  args: { container: v.string(), key: v.string() },
  returns: v.union(blobValidator, v.null()),
  handler: async (ctx, args) => {
    const doc = await findBlob(ctx, args.container, args.key);
    return doc ? toBlob(doc) : null;
  },
});

/**
 * Lists the synced blobs in a container, ordered by key, optionally only those
 * whose key starts with `prefix`.
 *
 * `ctx.db.paginate()` is not available inside components, so this pages
 * manually: the cursor is the last key of the previous page.
 */
export const list = query({
  args: {
    container: v.string(),
    paginationOpts: paginationOptsValidator,
    prefix: v.optional(v.string()),
  },
  returns: v.object({
    page: v.array(blobValidator),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    const { numItems, cursor } = args.paginationOpts;
    const prefix = args.prefix ?? "";
    const limit = Math.max(1, Math.floor(numItems));
    // Keys sharing a prefix sort together, from the prefix itself up to (but
    // not including) its successor. A cursor from before the prefix, or from
    // another listing, must not widen the range, so start at the later one.
    const upper = prefix ? prefixEnd(prefix) : null;
    const docs = await ctx.db
      .query("blobs")
      .withIndex("by_container_and_key", (q) => {
        const inContainer = q.eq("container", args.container);
        const from =
          cursor !== null && cursor >= prefix
            ? inContainer.gt("key", cursor)
            : inContainer.gte("key", prefix);
        return upper === null ? from : from.lt("key", upper);
      })
      .take(limit + 1);
    // Only needed when the prefix has no simple successor (see prefixEnd).
    const end = docs.findIndex((doc) => !doc.key.startsWith(prefix));
    const matching = end === -1 ? docs : docs.slice(0, end);
    const page = matching.slice(0, limit).map(toBlob);
    return {
      page,
      isDone: matching.length <= limit,
      continueCursor: page.at(-1)?.key ?? cursor ?? "",
    };
  },
});

/**
 * The smallest string greater than every string starting with `prefix`: the
 * prefix with its last character incremented. Returns null in the rare cases
 * where that is not a plain character (a surrogate, or the end of a range),
 * and the caller then stops at the first key without the prefix instead.
 */
function prefixEnd(prefix: string): string | null {
  const last = prefix.charCodeAt(prefix.length - 1);
  const next = last + 1;
  if ((last >= 0xd7ff && last <= 0xdfff) || next > 0xffff) return null;
  return prefix.slice(0, -1) + String.fromCharCode(next);
}

/** Removes a blob's metadata. Returns whether a row existed. */
export const remove = mutation({
  args: {
    container: v.string(),
    key: v.string(),
    settlePendingUpload: settlePendingUploadArg,
  },
  returns: v.boolean(),
  handler: async (ctx, { settlePendingUpload, ...args }) => {
    const existing = await prepare(ctx, args, settlePendingUpload);
    if (!existing) return false;
    await ctx.db.delete("blobs", existing._id);
    return true;
  },
});
