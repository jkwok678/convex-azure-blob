import { v } from "convex/values";
import { mutation, query } from "./_generated/server.js";
import type { QueryCtx } from "./_generated/server.js";
import { delegationKeyFields } from "./schema.js";

const findKey = (ctx: QueryCtx, identity: string) =>
  ctx.db
    .query("delegationKeys")
    .withIndex("by_identity", (q) => q.eq("identity", identity))
    .unique();

/** Returns the key cached for an identity, even if it has expired. */
export const load = query({
  args: { identity: v.string() },
  returns: v.union(v.object(delegationKeyFields), v.null()),
  handler: async (ctx, args) => {
    const doc = await findKey(ctx, args.identity);
    if (!doc) return null;
    const { _id, _creationTime, identity: _identity, ...key } = doc;
    return key;
  },
});

/**
 * Caches a key for an identity, replacing the one before it. URLs signed with
 * that one still work, because Azure checks them against the key's own expiry.
 */
export const save = mutation({
  args: { identity: v.string(), key: v.object(delegationKeyFields) },
  returns: v.null(),
  handler: async (ctx, { identity, key }) => {
    const existing = await findKey(ctx, identity);
    if (!existing) {
      await ctx.db.insert("delegationKeys", { identity, ...key });
      return null;
    }
    // Concurrent refreshes can finish out of order; keep the later key.
    if (Date.parse(existing.signedExpiry) > Date.parse(key.signedExpiry)) {
      return null;
    }
    await ctx.db.replace("delegationKeys", existing._id, { identity, ...key });
    return null;
  },
});
