import type { EntraCredential } from "./entra.js";

/** Options that say which storage container to use and how to sign in to it. */
export type ConnectionOptions = {
  /** Storage account name. Defaults to `AZURE_STORAGE_ACCOUNT`. */
  accountName?: string;
  /**
   * Base64 storage account key. Defaults to `AZURE_STORAGE_ACCOUNT_KEY`. Not
   * needed when signing in with Entra ID; see `tenantId`.
   */
  accountKey?: string;
  /** Container name. Defaults to `AZURE_STORAGE_CONTAINER`. */
  containerName?: string;
  /**
   * Blob service endpoint. Defaults to `AZURE_STORAGE_ENDPOINT`, then to
   * `https://<accountName>.blob.core.windows.net`. Set this for Azurite or
   * sovereign clouds.
   */
  endpoint?: string;
  /**
   * Signs in to Microsoft Entra ID as an app registration, instead of using
   * the account key: its tenant ID. Defaults to `AZURE_TENANT_ID`.
   *
   * Needs `clientId` and `clientSecret` too, and `refreshCredentials` to run
   * daily. The app registration needs the Storage Blob Delegator role on the
   * storage account, and Storage Blob Data Contributor on the container.
   *
   * If the environment variables for both are set, the account key is used.
   */
  tenantId?: string;
  /** The app registration's client ID. Defaults to `AZURE_CLIENT_ID`. */
  clientId?: string;
  /** The app registration's secret. Defaults to `AZURE_CLIENT_SECRET`. */
  clientSecret?: string;
  /**
   * Where to sign in to Entra ID. Defaults to `AZURE_AUTHORITY_HOST`, then to
   * `https://login.microsoftonline.com`. Set this for sovereign clouds.
   */
  authorityHost?: string;
};

type Location = {
  accountName: string;
  containerName: string;
  endpoint?: string;
};

/** A connection that signs in with Entra ID. */
export type EntraConfig = Location & {
  entra: EntraCredential;
  accountKey?: undefined;
};

export type Config =
  EntraConfig | (Location & { accountKey: string; entra?: undefined });

/**
 * Fills in options from environment variables, and throws if any are missing.
 */
export function resolveConfig(options: ConnectionOptions): Config {
  const missing: string[] = [];
  const required = (option: string | undefined, envVar: string) => {
    const value = option ?? process.env[envVar] ?? "";
    if (!value) missing.push(envVar);
    return value;
  };
  const accountName = required(options.accountName, "AZURE_STORAGE_ACCOUNT");
  const auth = usesEntra(options)
    ? {
        entra: {
          tenantId: required(options.tenantId, "AZURE_TENANT_ID"),
          clientId: required(options.clientId, "AZURE_CLIENT_ID"),
          clientSecret: required(options.clientSecret, "AZURE_CLIENT_SECRET"),
          authorityHost:
            options.authorityHost ?? process.env.AZURE_AUTHORITY_HOST,
        },
      }
    : { accountKey: required(options.accountKey, "AZURE_STORAGE_ACCOUNT_KEY") };
  const containerName = required(
    options.containerName,
    "AZURE_STORAGE_CONTAINER",
  );
  if (missing.length > 0) {
    throw new Error(
      `Azure Blob Storage is not configured. Set ${missing.join(", ")} ` +
        "with `npx convex env set`, or pass the values to `new AzureBlob()`.",
    );
  }
  const endpoint = options.endpoint ?? process.env.AZURE_STORAGE_ENDPOINT;
  return { accountName, containerName, endpoint, ...auth };
}

/**
 * Options win over environment variables. Among the latter the account key
 * wins, because `AZURE_CLIENT_ID` and the like are shared by every Azure
 * library, and setting them for another one must not change this one.
 */
function usesEntra(options: ConnectionOptions): boolean {
  const inOptions = [
    options.tenantId,
    options.clientId,
    options.clientSecret,
  ].some(Boolean);
  if (inOptions && options.accountKey) {
    throw new Error(
      "Pass either accountKey or tenantId, clientId and clientSecret to " +
        "`new AzureBlob()`, not both",
    );
  }
  if (inOptions) return true;
  if (options.accountKey || process.env.AZURE_STORAGE_ACCOUNT_KEY) return false;
  return Boolean(
    process.env.AZURE_TENANT_ID ||
    process.env.AZURE_CLIENT_ID ||
    process.env.AZURE_CLIENT_SECRET,
  );
}
