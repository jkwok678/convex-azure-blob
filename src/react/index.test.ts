import { afterEach, describe, expect, test, vi } from "vitest";
import { uploadFile } from "./index.js";
import type { UploadHints } from "./index.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function setup(status = 201) {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => {
    calls.push("put");
    return new Response(null, { status });
  });
  vi.stubGlobal("fetch", fetchMock);
  const functions = {
    generateUploadUrl: vi.fn(async (_hints: UploadHints) => {
      calls.push("generateUploadUrl");
      return {
        url: "https://acct.blob.core.windows.net/c1/k1?sig=x",
        key: "k1",
        uploadToken: "t1",
      };
    }),
    syncMetadata: vi.fn(async (_args: { key: string; uploadToken: string }) => {
      calls.push("syncMetadata");
      return null;
    }),
  };
  return { calls, fetchMock, functions };
}

describe("uploadFile", () => {
  test("gets a URL, uploads, then syncs, and returns the key", async () => {
    const { calls, fetchMock, functions } = setup();
    const file = new Blob(["hello"], { type: "image/png" });

    expect(await uploadFile(file, functions)).toBe("k1");

    expect(calls).toEqual(["generateUploadUrl", "put", "syncMetadata"]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://acct.blob.core.windows.net/c1/k1?sig=x");
    expect(init.method).toBe("PUT");
    expect(init.headers).toEqual({
      "x-ms-blob-type": "BlockBlob",
      "Content-Type": "image/png",
    });
    expect(init.body).toBe(file);
    expect(functions.generateUploadUrl).toHaveBeenCalledWith({
      size: 5,
      contentType: "image/png",
    });
    expect(functions.syncMetadata).toHaveBeenCalledWith({
      key: "k1",
      uploadToken: "t1",
    });
  });

  test("sends a File's name with its size and type", async () => {
    const { functions } = setup();
    await uploadFile(
      new File(["hi"], "notes.txt", { type: "text/plain" }),
      functions,
    );
    expect(functions.generateUploadUrl).toHaveBeenCalledWith({
      size: 2,
      contentType: "text/plain",
      fileName: "notes.txt",
    });
  });

  test("falls back to a generic content type", async () => {
    const { fetchMock, functions } = setup();
    await uploadFile(new Blob(["x"]), functions);
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      "Content-Type": "application/octet-stream",
    });
    // But does not claim that type to the server.
    expect(functions.generateUploadUrl).toHaveBeenCalledWith({ size: 1 });
  });

  test("does not sync when the upload fails", async () => {
    const { functions } = setup(403);
    await expect(uploadFile(new Blob(["x"]), functions)).rejects.toThrow(
      "Upload to Azure Blob Storage failed: 403",
    );
    expect(functions.syncMetadata).not.toHaveBeenCalled();
  });
});

/** A stand-in for the browser's XMLHttpRequest, driven by the test. */
class FakeXhr {
  static last: FakeXhr;
  method = "";
  url = "";
  headers: Record<string, string> = {};
  body: unknown;
  status = 0;
  aborted = false;
  upload: { onprogress?: (event: ProgressEvent) => void } = {};
  onload?: () => void;
  onerror?: () => void;
  onabort?: () => void;
  constructor() {
    FakeXhr.last = this;
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body: unknown) {
    this.body = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  progress(loaded: number, total: number) {
    this.upload.onprogress?.({
      loaded,
      total,
      lengthComputable: true,
    } as ProgressEvent);
  }
  finish(status: number) {
    this.status = status;
    this.onload?.();
  }
}

/** Waits for pending promise callbacks, such as the step after a mutation. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("uploadFile with onProgress", () => {
  test("reports progress through XMLHttpRequest", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const { functions } = setup();
    const file = new Blob(["0123456789"], { type: "text/plain" });
    const progress: number[] = [];

    const done = uploadFile(file, functions, {
      onProgress: (p) => progress.push(p.progress),
    });
    await flush();
    const xhr = FakeXhr.last;
    expect(xhr.method).toBe("PUT");
    expect(xhr.url).toBe("https://acct.blob.core.windows.net/c1/k1?sig=x");
    expect(xhr.headers).toEqual({
      "x-ms-blob-type": "BlockBlob",
      "Content-Type": "text/plain",
    });
    expect(xhr.body).toBe(file);
    xhr.progress(4, 10);
    xhr.progress(10, 10);
    xhr.finish(201);

    expect(await done).toBe("k1");
    expect(progress).toEqual([0.4, 1, 1]);
    expect(functions.syncMetadata).toHaveBeenCalled();
  });

  test("does not sync when Azure refuses the upload", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const { functions } = setup();
    const done = uploadFile(new Blob(["x"]), functions, {
      onProgress: () => {},
    });
    await flush();
    FakeXhr.last.finish(403);
    await expect(done).rejects.toThrow(
      "Upload to Azure Blob Storage failed: 403",
    );
    expect(functions.syncMetadata).not.toHaveBeenCalled();
  });

  test("rejects if onProgress throws, mid-upload or at the end", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const { functions } = setup();
    const failing = (at: number) => ({
      onProgress: ({ progress }: { progress: number }) => {
        if (progress >= at) throw new Error(`Bad callback at ${at}`);
      },
    });

    const mid = uploadFile(new Blob(["0123456789"]), functions, failing(0.5));
    await flush();
    FakeXhr.last.progress(5, 10);
    await expect(mid).rejects.toThrow("Bad callback at 0.5");
    expect(FakeXhr.last.aborted).toBe(true);

    const end = uploadFile(new Blob(["x"]), functions, failing(1));
    await flush();
    FakeXhr.last.finish(201);
    await expect(end).rejects.toThrow("Bad callback at 1");
    expect(functions.syncMetadata).not.toHaveBeenCalled();
  });

  test("rejects on a network error", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const { functions } = setup();
    const done = uploadFile(new Blob(["x"]), functions, {
      onProgress: () => {},
    });
    await flush();
    FakeXhr.last.onerror?.();
    await expect(done).rejects.toThrow("Upload to Azure Blob Storage failed");
    expect(functions.syncMetadata).not.toHaveBeenCalled();
  });
});

describe("uploadFile with a signal", () => {
  test("does nothing if already aborted", async () => {
    const { calls, functions } = setup();
    await expect(
      uploadFile(new Blob(["x"]), functions, { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toEqual([]);
  });

  test("passes the signal to fetch", async () => {
    const { fetchMock, functions } = setup();
    const controller = new AbortController();
    await uploadFile(new Blob(["x"]), functions, {
      signal: controller.signal,
    });
    expect(fetchMock.mock.calls[0][1].signal).toBe(controller.signal);
  });

  test("aborts an upload in progress and does not sync", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const { functions } = setup();
    const controller = new AbortController();
    const done = uploadFile(new Blob(["x"]), functions, {
      onProgress: () => {},
      signal: controller.signal,
    });
    await flush();
    controller.abort(new Error("User cancelled"));
    await expect(done).rejects.toThrow("User cancelled");
    expect(FakeXhr.last.aborted).toBe(true);
    expect(functions.syncMetadata).not.toHaveBeenCalled();
  });

  test("does not sync if aborted once the file is sent", async () => {
    const { functions } = setup();
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        controller.abort();
        return new Response(null, { status: 201 });
      }),
    );
    await expect(
      uploadFile(new Blob(["x"]), functions, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(functions.syncMetadata).not.toHaveBeenCalled();
  });
});
