import { v } from "convex/values";
import { AzureBlob, completedUploadValidator } from "convex-azure-blob";
import type { OnUploadComplete } from "convex-azure-blob";
import { components, internal } from "./_generated/api.js";
import type { DataModel } from "./_generated/dataModel.js";
import {
  internalAction,
  internalMutation,
  mutation,
  query,
} from "./_generated/server.js";
import type { QueryCtx } from "./_generated/server.js";
import type { Auth } from "convex/server";

// Reads AZURE_STORAGE_ACCOUNT, AZURE_STORAGE_CONTAINER and either
// AZURE_STORAGE_ACCOUNT_KEY or the Entra ID settings (AZURE_TENANT_ID,
// AZURE_CLIENT_ID and AZURE_CLIENT_SECRET) from the deployment's environment
// variables.
const azureBlob = new AzureBlob(components.azureBlob);

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * This example has no auth provider configured, so every visitor shares one
 * "anonymous" identity. In a real app, throw here when there is no identity.
 */
async function getUserId(ctx: { auth: Auth }): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  return identity?.tokenIdentifier ?? "anonymous";
}

/** Returns the current user's image with this key, or throws. */
async function requireOwner(ctx: QueryCtx, key: string) {
  const image = await findImage(ctx, key);
  if (!image || image.owner !== (await getUserId(ctx))) {
    throw new Error("Not your image");
  }
  return image;
}

// The annotation is needed: without it, the types of this file's exports would
// depend on each other through `internal`.
const onComplete: OnUploadComplete = internal.example.saveImage;

// The functions the `useUploadFile` hook calls from the browser.
export const { generateUploadUrl, syncMetadata, getMetadata } =
  azureBlob.clientApi<DataModel>({
    // Checked against the browser's description of the file before upload,
    // and against what Azure actually stored before `onComplete` runs. A file
    // that breaks them is deleted.
    maxSize: MAX_IMAGE_BYTES,
    allowedContentTypes: ["image/*"],
    checkUpload: async (ctx) => {
      // Anyone may upload in this demo. A real app would require sign-in.
      const userId = await getUserId(ctx);
      // Keep each user's images under their own prefix.
      return {
        key: `users/${encodeURIComponent(userId)}/${crypto.randomUUID()}`,
      };
    },
    checkRead: requireOwner,
    checkDelete: requireOwner,
    onComplete,
  });

/**
 * Gets a new Entra ID signing key, daily from `crons.ts`. Does nothing when
 * using an account key.
 */
export const refreshAzureCredentials = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    await azureBlob.refreshCredentials(ctx);
    return null;
  },
});

/** The current user's images, newest first, with signed URLs to show them. */
export const listImages = query({
  args: {},
  returns: v.array(
    v.object({
      key: v.string(),
      url: v.string(),
      size: v.union(v.number(), v.null()),
      contentType: v.union(v.string(), v.null()),
    }),
  ),
  handler: async (ctx) => {
    const owner = await getUserId(ctx);
    const images = await ctx.db
      .query("images")
      .withIndex("by_owner", (q) => q.eq("owner", owner))
      .order("desc")
      .take(50);
    return await Promise.all(
      images.map(async ({ key }) => {
        const metadata = await azureBlob.getMetadata(ctx, key);
        return {
          key,
          url: await azureBlob.getUrl(ctx, key),
          size: metadata?.size ?? null,
          contentType: metadata?.contentType ?? null,
        };
      }),
    );
  },
});

/**
 * Deletes one of the current user's images. The image row and the blob's
 * metadata go in this transaction; the blob itself is deleted from Azure once
 * it commits, with retries.
 */
export const deleteImage = mutation({
  args: { key: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const image = await requireOwner(ctx, args.key);
    await azureBlob.deleteObject(ctx, args.key);
    await ctx.db.delete("images", image._id);
    return null;
  },
});

async function findImage(ctx: QueryCtx, key: string) {
  return await ctx.db
    .query("images")
    .withIndex("by_key", (q) => q.eq("key", key))
    .unique();
}

/**
 * Runs in the transaction that completes an upload. `owner` is the user the
 * upload URL was issued to, the only one who can complete it.
 */
export const saveImage = internalMutation({
  args: completedUploadValidator.fields,
  returns: v.null(),
  handler: async (ctx, { blob, owner }) => {
    await ctx.db.insert("images", {
      key: blob.key,
      owner: owner ?? "anonymous",
    });
    return null;
  },
});
