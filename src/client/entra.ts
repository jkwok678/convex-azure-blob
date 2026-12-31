/**
 * Gets user delegation keys from Azure, by signing in to Microsoft Entra ID as
 * an app registration. Needs `fetch`, so it only runs in actions.
 */
import { SAS_VERSION } from "../shared/sas.js";
import type { UserDelegationKey } from "../shared/sas.js";

/** An Entra ID app registration to sign in as. */
export type EntraCredential = {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  /** Where to sign in. Defaults to `https://login.microsoftonline.com`. */
  authorityHost?: string;
};

/** The longest Azure lets a key last, in milliseconds. */
const MAX_KEY_LIFETIME = 7 * 24 * 60 * 60 * 1000;
/** How far Azure's clock may differ from Convex's, in milliseconds. */
const CLOCK_SKEW = 15 * 60 * 1000;

/** When a key requested at `now` expires, to the second as Azure expects. */
export function newKeyExpiry(now: number): string {
  // Short of the limit, in case Azure's clock is behind.
  return isoTime(now + MAX_KEY_LIFETIME - CLOCK_SKEW);
}

/** The resource ID is the same for every storage account and cloud. */
const STORAGE_SCOPE = "https://storage.azure.com/.default";

/**
 * Requests a key that lasts as long as Azure allows. `serviceUrl` is the
 * storage account's blob endpoint, without a trailing slash.
 */
export async function requestDelegationKey(
  credential: EntraCredential,
  serviceUrl: string,
): Promise<UserDelegationKey> {
  const token = await signIn(credential);
  const now = Date.now();
  // In the past, so the key is already valid if Azure's clock is behind.
  const start = isoTime(now - CLOCK_SKEW);
  const expiry = newKeyExpiry(now);
  const response = await fetch(
    `${serviceUrl}/?restype=service&comp=userdelegationkey`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/xml",
        "x-ms-date": new Date(now).toUTCString(),
        "x-ms-version": SAS_VERSION,
      },
      body:
        '<?xml version="1.0" encoding="utf-8"?>' +
        `<KeyInfo><Start>${start}</Start><Expiry>${expiry}</Expiry></KeyInfo>`,
    },
  );
  if (!response.ok) {
    const code = response.headers.get("x-ms-error-code");
    throw new Error(
      "Azure Blob Storage refused to issue a user delegation key: " +
        [response.status, code].filter(Boolean).join(" ") +
        (response.status === 403
          ? ". The app registration needs the Storage Blob Delegator role on " +
            "the storage account"
          : ""),
    );
  }
  return parseDelegationKey(await response.text());
}

/** Signs in with the client credentials flow and returns an access token. */
async function signIn(credential: EntraCredential): Promise<string> {
  const { tenantId, clientId, clientSecret } = credential;
  const authority = (
    credential.authorityHost || "https://login.microsoftonline.com"
  ).replace(/\/+$/, "");
  const response = await fetch(
    `${authority}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope: STORAGE_SCOPE,
      }).toString(),
    },
  );
  const body = (await response.json().catch(() => ({}))) as {
    access_token?: unknown;
    error?: unknown;
    error_codes?: unknown;
  };
  if (response.ok && typeof body.access_token === "string") {
    return body.access_token;
  }
  // Only the codes: `error_description` is long and names the tenant and app.
  const codes = Array.isArray(body.error_codes)
    ? body.error_codes.map((code) => `AADSTS${code}`)
    : [];
  throw new Error(
    "Microsoft Entra ID sign-in failed: " +
      [response.status, body.error, ...codes].filter(Boolean).join(" "),
  );
}

/**
 * Reads the `<UserDelegationKey>` response. Its values are GUIDs, times and
 * base64, none of which XML escapes, and Convex has no XML parser.
 */
function parseDelegationKey(xml: string): UserDelegationKey {
  const read = (tag: string) => {
    const value = new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(xml)?.[1].trim();
    if (!value) {
      throw new Error(`Azure's user delegation key response has no ${tag}`);
    }
    return value;
  };
  return {
    signedObjectId: read("SignedOid"),
    signedTenantId: read("SignedTid"),
    signedStart: read("SignedStart"),
    signedExpiry: read("SignedExpiry"),
    signedService: read("SignedService"),
    signedVersion: read("SignedVersion"),
    value: read("Value"),
  };
}

/** ISO 8601 UTC to the second, as Azure expects. */
function isoTime(time: number): string {
  return new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z");
}
