/** The limits an upload must meet before it is synced. */
export type UploadLimits = {
  /** The largest allowed size, in bytes. */
  maxSize?: number;
  /**
   * Allowed content types, such as `application/pdf` or `image/*`. Matched
   * ignoring case and parameters such as `charset`.
   */
  allowedContentTypes?: string[];
};

/** What is known about a file: from the browser before upload, or Azure after. */
type FileFacts = { size?: number; contentType?: string };

/**
 * Explains why a file breaks the limits, or returns null if it does not.
 * Facts that are unknown are not checked, so this works on the browser's
 * hints before upload as well as on Azure's answer after it.
 */
export function limitViolation(
  file: FileFacts,
  limits: UploadLimits,
  { requireContentType = false } = {},
): string | null {
  const { maxSize, allowedContentTypes } = limits;
  if (maxSize !== undefined && file.size !== undefined && file.size > maxSize) {
    return `File is too large: ${file.size} bytes, the limit is ${maxSize}`;
  }
  if (allowedContentTypes === undefined) return null;
  if (file.contentType === undefined) {
    return requireContentType ? "File has no content type" : null;
  }
  const type = mediaType(file.contentType);
  const allowed = allowedContentTypes.some((pattern) => {
    const wanted = mediaType(pattern);
    return wanted.endsWith("/*")
      ? type.startsWith(wanted.slice(0, -1))
      : type === wanted;
  });
  return allowed ? null : `File type is not allowed: ${type || "(none)"}`;
}

/** Validates limits when they are set, so mistakes fail at the call site. */
export function assertValidLimits(limits: UploadLimits): void {
  if (limits.maxSize !== undefined && !(limits.maxSize >= 0)) {
    throw new Error("maxSize must not be negative");
  }
  for (const pattern of limits.allowedContentTypes ?? []) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(mediaType(pattern))) {
      throw new Error(`Invalid content type pattern: ${pattern}`);
    }
  }
}

/** `Text/Plain; charset=utf-8` -> `text/plain`. */
function mediaType(contentType: string): string {
  return contentType.split(";")[0].trim().toLowerCase();
}
