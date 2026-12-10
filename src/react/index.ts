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

/** How much of a file has been sent to Azure. */
export type UploadProgress = {
  /** Bytes sent so far. */
  loaded: number;
  /** Bytes to send in total. */
  total: number;
  /** `loaded / total`, from 0 to 1. */
  progress: number;
};

/** Options for `uploadFile` and the function `useUploadFile` returns. */
export type UploadOptions = {
  /**
   * Called as the file is sent. Uses `XMLHttpRequest`, since `fetch` cannot
   * report upload progress.
   */
  onProgress?: (progress: UploadProgress) => void;
  /**
   * Cancels the upload. Rejects with the signal's reason (an `AbortError` by
   * default). It is checked before each step, so aborting after the file is
   * sent still skips the sync, but a sync already running is not stopped. An
   * upload that is never synced is cleaned up by the server.
   */
  signal?: AbortSignal;
};

/** The functions `uploadFile` calls, e.g. from `useMutation` and `useAction`. */
export type UploadFunctions = {
  generateUploadUrl: (hints: UploadHints) => Promise<UploadUrl>;
  syncMetadata: (args: {
    key: string;
    uploadToken: string;
  }) => Promise<unknown>;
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
  functions: UploadFunctions,
  options: UploadOptions = {},
): Promise<string> {
  const { onProgress, signal } = options;
  throwIfAborted(signal);
  const { url, key, uploadToken } = await functions.generateUploadUrl(
    hintsFor(file),
  );
  throwIfAborted(signal);
  const status = onProgress
    ? await putWithProgress(url, file, onProgress, signal)
    : await putWithFetch(url, file, signal);
  if (status < 200 || status >= 300) {
    throw new Error(`Upload to Azure Blob Storage failed: ${status}`);
  }
  throwIfAborted(signal);
  await functions.syncMetadata({ key, uploadToken });
  return key;
}

const blobHeaders = (file: Blob) => ({
  "x-ms-blob-type": "BlockBlob",
  "Content-Type": file.type || "application/octet-stream",
});

async function putWithFetch(
  url: string,
  file: Blob,
  signal: AbortSignal | undefined,
): Promise<number> {
  const response = await fetch(url, {
    method: "PUT",
    headers: blobHeaders(file),
    body: file,
    ...(signal ? { signal } : {}),
  });
  return response.status;
}

function putWithProgress(
  url: string,
  file: Blob,
  onProgress: (progress: UploadProgress) => void,
  signal: AbortSignal | undefined,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const settle = <T>(finish: (value: T) => void, value: T) => {
      signal?.removeEventListener("abort", abort);
      finish(value);
    };
    // If onProgress throws, stop the upload and reject with its error,
    // rather than leave the promise hanging.
    let callbackError: { error: unknown } | undefined;
    const report = (loaded: number, total: number) => {
      try {
        onProgress({
          loaded,
          total,
          progress: total > 0 ? Math.min(1, loaded / total) : 1,
        });
      } catch (error) {
        callbackError ??= { error };
        xhr.abort();
      }
    };
    xhr.open("PUT", url);
    for (const [name, value] of Object.entries(blobHeaders(file))) {
      xhr.setRequestHeader(name, value);
    }
    xhr.upload.onprogress = (event) =>
      report(event.loaded, event.lengthComputable ? event.total : file.size);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) report(file.size, file.size);
      if (callbackError) settle(reject, callbackError.error);
      else settle(resolve, xhr.status);
    };
    xhr.onerror = () =>
      settle(reject, new Error("Upload to Azure Blob Storage failed"));
    xhr.onabort = () =>
      settle(reject, callbackError ? callbackError.error : abortReason(signal));
    signal?.addEventListener("abort", abort, { once: true });
    xhr.send(file);
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new DOMException("Upload aborted", "AbortError");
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
 * const key = await uploadFile(file, {
 *   onProgress: ({ progress }) => setProgress(progress),
 *   signal: controller.signal,
 * });
 * ```
 */
export function useUploadFile(api: UploadApi) {
  const generateUploadUrl = useMutation(api.generateUploadUrl);
  const syncMetadata = useAction(api.syncMetadata);
  return useCallback(
    (file: Blob, options?: UploadOptions) =>
      uploadFile(file, { generateUploadUrl, syncMetadata }, options),
    [generateUploadUrl, syncMetadata],
  );
}
