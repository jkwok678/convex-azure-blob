/**
 * Azure Blob Storage SAS signing, using only Web Crypto so it runs in the
 * default Convex runtime (queries, mutations and actions) and in browsers.
 *
 * Signs with either the storage account key (a service SAS) or a key issued to
 * a Microsoft Entra ID identity (a user delegation SAS).
 *
 * References:
 * https://learn.microsoft.com/rest/api/storageservices/create-service-sas
 * https://learn.microsoft.com/rest/api/storageservices/create-user-delegation-sas
 */

/**
 * The storage service version the SAS is signed for. The string-to-sign layout
 * depends on this version, so it is pinned rather than configurable. The user
 * delegation layout changes in 2025-07-05 and again in 2026-04-06.
 */
export const SAS_VERSION = "2022-11-02";

/**
 * The permissions this library signs, in the order Azure requires them to
 * appear in the `sp` field.
 *
 * - `r`: read the blob's content and properties.
 * - `c`: write a new blob, but not overwrite an existing one.
 * - `w`: create or overwrite the blob.
 * - `d`: delete the blob.
 */
const PERMISSION_ORDER = "rcwd";

export type BlobSasPermission = "r" | "c" | "w" | "d";

export type BlobLocation = {
  /** The storage account name. */
  accountName: string;
  /** The container the blob lives in. */
  containerName: string;
  /** The blob's name within the container. May contain `/`. */
  blobName: string;
  /**
   * The blob service endpoint. Defaults to
   * `https://<accountName>.blob.core.windows.net`. Set this for Azurite
   * (`http://127.0.0.1:10000/devstoreaccount1`) or sovereign clouds.
   */
  endpoint?: string;
};

/**
 * A key from Azure's Get User Delegation Key operation, which signs on behalf
 * of an Entra ID identity. A SAS signed with it grants no more than that
 * identity's own roles do, and stops working when the key expires.
 *
 * Every field but `value` is sent in the URL and signed, so keep them exactly
 * as Azure returned them.
 */
export type UserDelegationKey = {
  /** The object ID of the identity the key was issued to. */
  signedObjectId: string;
  /** The Entra ID tenant of that identity. */
  signedTenantId: string;
  /** When the key becomes valid, as an ISO 8601 UTC time. */
  signedStart: string;
  /** When the key expires, at most 7 days after it was issued. */
  signedExpiry: string;
  /** The storage service the key is for: `b` for blobs. */
  signedService: string;
  /** The service version that issued the key. */
  signedVersion: string;
  /** The base64-encoded signing key. A secret. */
  value: string;
};

/** What to sign with: exactly one of the two kinds of key. */
export type SasCredential =
  | {
      /** The base64-encoded storage account key. */
      accountKey: string;
      userDelegationKey?: undefined;
    }
  | { userDelegationKey: UserDelegationKey; accountKey?: undefined };

type BlobSasFields = BlobLocation & {
  /** One or more of `r`, `c`, `w`, `d`, in any order. */
  permissions: string;
  /** When the SAS stops being valid, as a Date or milliseconds since epoch. */
  expiresOn: Date | number;
  /** When the SAS becomes valid. Omit for "immediately". */
  startsOn?: Date | number;
} & SasResponseHeaders;

export type BlobSasOptions = BlobSasFields & SasCredential;

/**
 * Response headers that Azure returns in place of the blob's own when the URL
 * is used to read it. Only honoured on reads.
 */
export type SasResponseHeaders = {
  /** Overrides `Cache-Control` (`rscc`). */
  cacheControl?: string;
  /** Overrides `Content-Disposition` (`rscd`). */
  contentDisposition?: string;
  /** Overrides `Content-Encoding` (`rsce`). */
  contentEncoding?: string;
  /** Overrides `Content-Language` (`rscl`). */
  contentLanguage?: string;
  /** Overrides `Content-Type` (`rsct`). */
  contentType?: string;
};

/** The query parameter for each response header, in string-to-sign order. */
const RESPONSE_HEADER_PARAMS = [
  ["cacheControl", "rscc"],
  ["contentDisposition", "rscd"],
  ["contentEncoding", "rsce"],
  ["contentLanguage", "rscl"],
  ["contentType", "rsct"],
] as const;

/** The query parameter for each delegation key field, in string-to-sign order. */
const DELEGATION_KEY_PARAMS = [
  ["signedObjectId", "skoid"],
  ["signedTenantId", "sktid"],
  ["signedStart", "skt"],
  ["signedExpiry", "ske"],
  ["signedService", "sks"],
  ["signedVersion", "skv"],
] as const;

/** Encodes a blob name for a URL path, keeping its `/` separators. */
export function blobPath(blobName: string): string {
  return blobName.split("/").map(encodeURIComponent).join("/");
}

/** The storage account's blob endpoint, without a trailing slash. */
export function serviceUrl(
  location: Pick<BlobLocation, "accountName" | "endpoint">,
): string {
  return (
    location.endpoint ?? `https://${location.accountName}.blob.core.windows.net`
  ).replace(/\/+$/, "");
}

/** The unsigned URL of a blob. */
export function blobUrl(location: BlobLocation): string {
  const container = encodeURIComponent(location.containerName);
  return `${serviceUrl(location)}/${container}/${blobPath(location.blobName)}`;
}

/** Generates the SAS query string (without a leading `?`) for one blob. */
export async function generateBlobSasToken(
  options: BlobSasOptions,
): Promise<string> {
  const { accountName, containerName, blobName } = options;
  if (!accountName) throw new Error("accountName is required");
  if (!containerName) throw new Error("containerName is required");
  if (!blobName) throw new Error("blobName is required");

  const permissions = normalizePermissions(options.permissions);
  const start =
    options.startsOn === undefined ? "" : formatTime(options.startsOn);
  const expiry = formatTime(options.expiresOn);
  const signer = signerFor(options, start, expiry);
  // Plain HTTP is only allowed when the endpoint itself is plain HTTP, which
  // in practice means a local emulator.
  const protocol = options.endpoint?.startsWith("http://")
    ? "https,http"
    : "https";
  const resource = "b";
  const responseHeaders = RESPONSE_HEADER_PARAMS.map(([option, param]) => {
    const value = options[option] ?? "";
    // A line break would shift the fields of the string-to-sign.
    if (/[\r\n]/.test(value)) {
      throw new Error(`${option} must not contain line breaks`);
    }
    return { param, value };
  });

  const stringToSign = [
    permissions,
    start,
    expiry,
    // The canonicalized resource uses the decoded blob name.
    `/blob/${accountName}/${containerName}/${blobName}`,
    ...signer.fields,
    "", // signedIP
    protocol,
    SAS_VERSION,
    resource,
    "", // signedSnapshotTime
    "", // signedEncryptionScope
    ...responseHeaders.map(({ value }) => value),
  ].join("\n");

  const params = new URLSearchParams();
  params.set("sv", SAS_VERSION);
  params.set("sr", resource);
  params.set("sp", permissions);
  if (start) params.set("st", start);
  params.set("se", expiry);
  params.set("spr", protocol);
  for (const { param, value } of signer.params) params.set(param, value);
  for (const { param, value } of responseHeaders) {
    if (value) params.set(param, value);
  }
  params.set("sig", await hmacSha256Base64(signer.key, stringToSign));
  return params.toString();
}

/** Generates a full signed URL for one blob. */
export async function generateBlobSasUrl(
  options: BlobSasOptions,
): Promise<string> {
  return `${blobUrl(options)}?${await generateBlobSasToken(options)}`;
}

type Signer = {
  /** The key to sign with, and what to call it in errors. */
  key: { name: string; base64: string };
  /** The string-to-sign fields between the resource and the IP range. */
  fields: string[];
  /** The query parameters that tell Azure which key was used. */
  params: { param: string; value: string }[];
};

/** Works out what the two kinds of SAS do differently. */
function signerFor(
  credential: SasCredential,
  start: string,
  expiry: string,
): Signer {
  const { userDelegationKey: key } = credential;
  if (!key) {
    if (!credential.accountKey) throw new Error("accountKey is required");
    return {
      key: { name: "accountKey", base64: credential.accountKey },
      fields: [""], // signedIdentifier
      params: [],
    };
  }
  if (!key.value) throw new Error("userDelegationKey.value is required");
  const params = DELEGATION_KEY_PARAMS.map(([field, param]) => {
    const value = key[field];
    if (!value) throw new Error(`userDelegationKey.${field} is required`);
    return { param, value };
  });
  // Azure would accept such a URL now and refuse it once the key expires, so
  // fail here instead. Written so that an unreadable time fails too.
  if (!(Date.parse(expiry) <= Date.parse(key.signedExpiry))) {
    throw new Error(
      `The URL would outlive its signing key: it expires at ${expiry}, ` +
        `but the user delegation key expires at ${key.signedExpiry}`,
    );
  }
  if (start && !(Date.parse(start) >= Date.parse(key.signedStart))) {
    throw new Error(
      `The URL would be valid before its signing key: it starts at ${start}, ` +
        `but the user delegation key starts at ${key.signedStart}`,
    );
  }
  return {
    key: { name: "userDelegationKey.value", base64: key.value },
    fields: [
      ...params.map(({ value }) => value),
      "", // signedAuthorizedUserObjectId
      "", // signedUnauthorizedUserObjectId
      "", // signedCorrelationId
    ],
    params,
  };
}

function normalizePermissions(permissions: string): string {
  if (permissions.length === 0) {
    throw new Error("At least one permission is required");
  }
  for (const permission of permissions) {
    if (!PERMISSION_ORDER.includes(permission)) {
      throw new Error(`Unsupported SAS permission: ${permission}`);
    }
  }
  return [...PERMISSION_ORDER].filter((p) => permissions.includes(p)).join("");
}

/** Formats a time as ISO 8601 UTC to the second, e.g. 2026-01-02T03:04:05Z. */
function formatTime(time: Date | number): string {
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) throw new Error("Invalid SAS time");
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

async function hmacSha256Base64(
  signingKey: Signer["key"],
  message: string,
): Promise<string> {
  let keyBytes: Uint8Array<ArrayBuffer>;
  try {
    keyBytes = Uint8Array.from(atob(signingKey.base64), (c) => c.charCodeAt(0));
  } catch {
    throw new Error(`${signingKey.name} must be base64-encoded`);
  }
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message),
  );
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
}
