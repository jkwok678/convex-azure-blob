"use client";

import { useAction, useMutation } from "convex/react";
import type { FunctionReference } from "convex/server";
import { useCallback } from "react";

/** What the browser tells `generateUploadUrl` about the file. */
export type UploadHints = {
  size?: number;
  contentType?: string;
  fileName?: string;
};

/** What `generateUploadUrl` returns. */
export type UploadUrl = { url: string; key: string; uploadToken: string };

/**
 * The functions `useUploadFile` needs, as exported from your app by
 * `azureBlob.clientApi()`. Pass the module they live in, e.g. `api.files`.
 */
export type UploadApi = {
  generateUploadUrl: FunctionReference<
    "mutation",
    "public",
    UploadHints,
    UploadUrl
  >;
  // The result is ignored, so any action with these arguments will do.
  syncMetadata: FunctionReference<
    "action",
    "public",
    { key: string; uploadToken: string },
    unknown
  >;
};

/**
 * Uploads a file straight from the browser to Azure Blob Storage: gets a
 * signed URL, `PUT`s the file to it, then syncs the blob's metadata into
 * Convex. Exported for use outside React; in components use `useUploadFile`.
 *
 * The file's size, type and name are sent to `generateUploadUrl` first, so
 * the server can refuse it before any bytes are uploaded.
 *
 * @returns The key of the uploaded blob.
 */
export async function uploadFile(
  file: Blob,
  functions: {
    generateUploadUrl: (hints: UploadHints) => Promise<UploadUrl>;
    syncMetadata: (args: {
      key: string;
      uploadToken: string;
    }) => Promise<unknown>;
  },
): Promise<string> {
  const { url, key, uploadToken } = await functions.generateUploadUrl(
    hintsFor(file),
  );
  const response = await fetch(url, {
    method: "PUT",
    headers: {
      "x-ms-blob-type": "BlockBlob",
      "Content-Type": file.type || "application/octet-stream",
    },
    body: file,
  });
  if (!response.ok) {
    throw new Error(`Upload to Azure Blob Storage failed: ${response.status}`);
  }
  await functions.syncMetadata({ key, uploadToken });
  return key;
}

/** Describes a `File` or `Blob` without assuming `File` exists. */
function hintsFor(file: Blob): UploadHints {
  const name = (file as { name?: unknown }).name;
  return {
    size: file.size,
    ...(file.type ? { contentType: file.type } : {}),
    ...(typeof name === "string" && name ? { fileName: name } : {}),
  };
}

/**
 * Returns a function that uploads a file to Azure Blob Storage and resolves
 * to its key.
 *
 * ```tsx
 * const uploadFile = useUploadFile(api.files);
 * const key = await uploadFile(event.target.files[0]);
 * ```
 */
export function useUploadFile(api: UploadApi) {
  const generateUploadUrl = useMutation(api.generateUploadUrl);
  const syncMetadata = useAction(api.syncMetadata);
  return useCallback(
    (file: Blob) => uploadFile(file, { generateUploadUrl, syncMetadata }),
    [generateUploadUrl, syncMetadata],
  );
}
