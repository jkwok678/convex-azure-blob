import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/** What the component records about one blob in Azure. */
export const blobFields = {
  /** The blob's name within its container. */
  key: v.string(),
  /** The container the blob lives in. */
  container: v.string(),
  /** Size in bytes. */
  size: v.number(),
  /** The blob's Content-Type, if Azure reported one. */
  contentType: v.optional(v.string()),
  /** The blob's ETag, which changes whenever its content does. */
  etag: v.string(),
  /** When Azure last modified the blob, in milliseconds since the epoch. */
  lastModified: v.number(),
};

/** The limits an upload must meet before it is synced. */
export const uploadLimitFields = {
  /** The largest allowed size, in bytes. */
  maxSize: v.optional(v.number()),
  /**
   * Allowed content types, such as `application/pdf` or `image/*`. Matched
   * without parameters and ignoring case.
   */
  allowedContentTypes: v.optional(v.array(v.string())),
};

/** Data the app attaches to an upload and gets back when it is synced. */
export const uploadContextValidator = v.record(v.string(), v.any());

/**
 * What `uploads.complete` passes to the app's `onComplete` mutation: the synced
 * blob, and the owner and context of the upload it came from.
 */
export const completedUploadFields = {
  blob: v.object(blobFields),
  owner: v.optional(v.string()),
  context: v.optional(uploadContextValidator),
};

/** An upload URL that has been issued but whose blob is not yet synced. */
export const pendingUploadFields = {
  container: v.string(),
  key: v.string(),
  /** A secret returned with the upload URL that the sync must present. */
  token: v.string(),
  /** The user the upload was issued to, if any. Only they may sync it. */
  owner: v.optional(v.string()),
  ...uploadLimitFields,
  context: v.optional(uploadContextValidator),
  /** When the upload URL expires, in milliseconds since the epoch. */
  expiresAt: v.number(),
  /**
   * `syncing` while an action is reading the blob and running `onUpload`, so
   * that concurrent syncs of the same key cannot both succeed. `cleaning` once
   * the cleanup job has taken the upload over, after which it cannot sync.
   */
  status: v.union(
    v.literal("pending"),
    v.literal("syncing"),
    v.literal("cleaning"),
  ),
  /** When the current sync started, so a crashed sync can be taken over. */
  syncStartedAt: v.optional(v.number()),
  /** The scheduled job that deletes the blob if it is never synced. */
  cleanupJobId: v.optional(v.id("_scheduled_functions")),
};

/** A blob delete that is queued, or that failed for good. */
export const pendingDeleteFields = {
  container: v.string(),
  key: v.string(),
  /**
   * The ETag of the blob when the delete was requested, if it was synced.
   * Sent as `If-Match`, so a blob written to the key since is not deleted.
   */
  etag: v.optional(v.string()),
  /** `failed` once retries run out or Azure refuses for good. */
  status: v.union(v.literal("pending"), v.literal("failed")),
  /** How many times the delete has been tried. */
  attempts: v.number(),
  /** Why the last attempt failed. */
  lastError: v.optional(v.string()),
  /** The scheduled job that makes the next attempt. */
  jobId: v.optional(v.id("_scheduled_functions")),
};

/**
 * A user delegation key, which signs URLs on behalf of an Entra ID identity.
 * The fields are those of `UserDelegationKey` in `shared/sas.ts`.
 */
export const delegationKeyFields = {
  signedObjectId: v.string(),
  signedTenantId: v.string(),
  signedStart: v.string(),
  signedExpiry: v.string(),
  signedService: v.string(),
  signedVersion: v.string(),
  /** The signing key. A secret, valid until `signedExpiry`. */
  value: v.string(),
};

export default defineSchema({
  blobs: defineTable(blobFields).index("by_container_and_key", [
    "container",
    "key",
  ]),
  pendingUploads: defineTable(pendingUploadFields).index(
    "by_container_and_key",
    ["container", "key"],
  ),
  pendingDeletes: defineTable(pendingDeleteFields)
    .index("by_container_and_key", ["container", "key"])
    .index("by_container_status_and_key", ["container", "status", "key"]),
  /** The current key for each storage account and app registration. */
  delegationKeys: defineTable({
    /** The blob endpoint, tenant ID and client ID, separated by spaces. */
    identity: v.string(),
    ...delegationKeyFields,
  }).index("by_identity", ["identity"]),
});
