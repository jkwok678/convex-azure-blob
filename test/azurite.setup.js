// Vitest global setup: starts two in-memory Azurite blob emulators on free
// ports, one for the account key and one for Entra ID, creates a container in
// each, and tells the tests where to find them. Needs `openssl` on the PATH.
import { execFile, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// The well-known Azurite development account. Not a secret.
const ACCOUNT = "devstoreaccount1";
const KEY =
  "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";
const CONTAINER = "integration";
const API_VERSION = "2022-11-02";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * Creates the container with Shared Key authorization. A blob SAS cannot
 * create containers, and the component never needs to, so this lives here
 * rather than in the library.
 */
async function createContainer(endpoint) {
  const date = new Date().toUTCString();
  const stringToSign = [
    "PUT",
    ...Array(11).fill(""),
    `x-ms-date:${date}`,
    `x-ms-version:${API_VERSION}`,
    // Azurite's path-style URLs repeat the account name.
    `/${ACCOUNT}/${ACCOUNT}/${CONTAINER}`,
    "restype:container",
  ].join("\n");
  const signature = createHmac("sha256", Buffer.from(KEY, "base64"))
    .update(stringToSign, "utf8")
    .digest("base64");
  return await fetch(`${endpoint}/${CONTAINER}?restype=container`, {
    method: "PUT",
    headers: {
      "x-ms-date": date,
      "x-ms-version": API_VERSION,
      Authorization: `SharedKey ${ACCOUNT}:${signature}`,
    },
  });
}

/** Starts an in-memory Azurite on a free port. */
async function startAzurite(...args) {
  const port = await freePort();
  const bin = fileURLToPath(
    new URL("../node_modules/.bin/azurite-blob", import.meta.url),
  );
  const azurite = spawn(
    bin,
    ["--inMemoryPersistence", "--silent", "--blobPort", String(port), ...args],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  return { port, stop: () => azurite.kill() };
}

/** Waits for Azurite to accept requests, then creates the container. */
async function prepareContainer(endpoint) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    let failure;
    try {
      const response = await createContainer(endpoint);
      if (response.status === 201 || response.status === 409) return;
      failure = new Error(
        `Azurite refused to create the container: ${response.status} ` +
          (await response.text()),
      );
      // The proxy's answer while Azurite is still starting.
      if (response.status !== 502) throw failure;
    } catch (error) {
      if (error === failure || error?.cause?.code !== "ECONNREFUSED") {
        throw error;
      }
      failure = error;
    }
    if (Date.now() > deadline) throw failure;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Plain HTTP, signing with the account key. */
async function setupAccountKey(onStop) {
  const { port, stop } = await startAzurite();
  onStop(stop);
  const endpoint = `http://127.0.0.1:${port}/${ACCOUNT}`;
  await prepareContainer(endpoint);
  return {
    accountName: ACCOUNT,
    accountKey: KEY,
    containerName: CONTAINER,
    endpoint,
  };
}

/**
 * Azurite accepting Entra ID tokens, which it only does over HTTPS. The tests
 * talk to it through a plain HTTP proxy, so they need not trust its
 * certificate. The proxy also plays the part of Entra ID's token endpoint.
 */
async function setupEntra(onStop) {
  const certs = mkdtempSync(join(tmpdir(), "azurite-"));
  onStop(() => rmSync(certs, { recursive: true, force: true }));
  const [keyFile, certFile] = ["key.pem", "cert.pem"].map((name) =>
    join(certs, name),
  );
  await promisify(execFile)("openssl", [
    ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
    ...["-subj", "/CN=127.0.0.1", "-keyout", keyFile, "-out", certFile],
  ]);
  const { port, stop } = await startAzurite(
    ...["--oauth", "basic", "--cert", certFile, "--key", keyFile],
  );
  onStop(stop);

  const credentials = {
    tenantId: "22222222-2222-2222-2222-222222222222",
    clientId: "33333333-3333-3333-3333-333333333333",
    clientSecret: "s3cret&=+ x",
  };
  const proxy = createHttpServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (request.url === `/${credentials.tenantId}/oauth2/v2.0/token`) {
      const { status, json } = issueToken(credentials, body.toString());
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(json));
      return;
    }
    const upstream = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        path: request.url,
        method: request.method,
        headers: { ...request.headers, "content-length": body.length },
        rejectUnauthorized: false,
      },
      (answer) => {
        response.writeHead(answer.statusCode, answer.headers);
        answer.pipe(response);
      },
    );
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    upstream.end(body);
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  onStop(() => {
    proxy.close();
    proxy.closeAllConnections();
  });

  const authorityHost = `http://127.0.0.1:${proxy.address().port}`;
  const endpoint = `${authorityHost}/${ACCOUNT}`;
  await prepareContainer(endpoint);
  return {
    accountName: ACCOUNT,
    containerName: CONTAINER,
    endpoint,
    authorityHost,
    ...credentials,
  };
}

/** Answers a client credentials request with a token Azurite accepts. */
function issueToken({ tenantId, clientId, clientSecret }, form) {
  const params = new URLSearchParams(form);
  if (
    params.get("grant_type") !== "client_credentials" ||
    params.get("scope") !== "https://storage.azure.com/.default" ||
    params.get("client_id") !== clientId ||
    params.get("client_secret") !== clientSecret
  ) {
    return {
      status: 401,
      json: { error: "invalid_client", error_codes: [7000215] },
    };
  }
  const now = Math.floor(Date.now() / 1000);
  // `--oauth basic` checks the claims but not the signature.
  const token = [
    { alg: "RS256", typ: "JWT" },
    {
      aud: "https://storage.azure.com",
      iss: `https://sts.windows.net/${tenantId}/`,
      iat: now - 60,
      nbf: now - 60,
      exp: now + 3600,
      oid: "11111111-1111-1111-1111-111111111111",
      tid: tenantId,
    },
    "unsigned",
  ].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"));
  return {
    status: 200,
    json: {
      token_type: "Bearer",
      expires_in: 3599,
      access_token: token.join("."),
    },
  };
}

export default async function setup(project) {
  const stops = [];
  const onStop = (stop) => stops.push(stop);
  const teardown = () => stops.reverse().forEach((stop) => stop());
  try {
    const [accountKey, entra] = await Promise.all([
      setupAccountKey(onStop),
      setupEntra(onStop),
    ]);
    project.provide("azurite", accountKey);
    project.provide("azuriteEntra", entra);
  } catch (error) {
    teardown();
    throw error;
  }
  return teardown;
}
