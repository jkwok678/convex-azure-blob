/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    blobs: {
      get: FunctionReference<
        "query",
        "internal",
        { container: string; key: string },
        {
          container: string;
          contentType?: string;
          etag: string;
          key: string;
          lastModified: number;
          size: number;
        } | null,
        Name
      >;
      list: FunctionReference<
        "query",
        "internal",
        {
          container: string;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          prefix?: string;
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            container: string;
            contentType?: string;
            etag: string;
            key: string;
            lastModified: number;
            size: number;
          }>;
        },
        Name
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        { container: string; key: string; settle?: boolean },
        boolean,
        Name
      >;
      upsert: FunctionReference<
        "mutation",
        "internal",
        {
          container: string;
          contentType?: string;
          etag: string;
          key: string;
          lastModified: number;
          settle?: boolean;
          size: number;
        },
        null,
        Name
      >;
    };
    delegationKeys: {
      load: FunctionReference<
        "query",
        "internal",
        { identity: string },
        {
          signedExpiry: string;
          signedObjectId: string;
          signedService: string;
          signedStart: string;
          signedTenantId: string;
          signedVersion: string;
          value: string;
        } | null,
        Name
      >;
      save: FunctionReference<
        "mutation",
        "internal",
        {
          identity: string;
          key: {
            signedExpiry: string;
            signedObjectId: string;
            signedService: string;
            signedStart: string;
            signedTenantId: string;
            signedVersion: string;
            value: string;
          };
        },
        null,
        Name
      >;
    };
    deletes: {
      enqueue: FunctionReference<
        "mutation",
        "internal",
        { container: string; key: string; url: string },
        null,
        Name
      >;
      listFailed: FunctionReference<
        "query",
        "internal",
        {
          container: string;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{ attempts: number; key: string; lastError?: string }>;
        },
        Name
      >;
    };
    uploads: {
      claim: FunctionReference<
        "mutation",
        "internal",
        { container: string; key: string; owner?: string; token: string },
        {
          allowedContentTypes?: Array<string>;
          claimedAt: number;
          context?: Record<string, any>;
          id: string;
          maxSize?: number;
          owner?: string;
        },
        Name
      >;
      complete: FunctionReference<
        "mutation",
        "internal",
        {
          blob: {
            container: string;
            contentType?: string;
            etag: string;
            key: string;
            lastModified: number;
            size: number;
          };
          claimedAt: number;
          id: string;
          onComplete: string;
        },
        null,
        Name
      >;
      create: FunctionReference<
        "mutation",
        "internal",
        {
          allowedContentTypes?: Array<string>;
          cleanupAt: number;
          cleanupUrl: string;
          container: string;
          context?: Record<string, any>;
          expiresAt: number;
          key: string;
          maxSize?: number;
          owner?: string;
          token: string;
        },
        null,
        Name
      >;
      release: FunctionReference<
        "mutation",
        "internal",
        { claimedAt: number; id: string; succeeded: boolean },
        null,
        Name
      >;
    };
  };
