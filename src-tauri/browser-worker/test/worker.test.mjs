import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import {
  BrowserManager,
  classifyAuthenticationState,
  detectImageFormat,
} from "../dist/browser/browser-manager.js";
import { chromium } from "playwright";
import { existsSync } from "node:fs";

const packageDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workerPath = resolve(packageDirectory, "dist/index.js");
const protocolVersion = 1;

function startWorker() {
  const child = spawn(process.execPath, [workerPath], {
    cwd: packageDirectory,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const queuedResponses = [];
  const waitingReaders = [];
  const stderrChunks = [];

  output.on("line", (line) => {
    const response = JSON.parse(line);
    const reader = waitingReaders.shift();
    if (reader) {
      reader.resolve(response);
    } else {
      queuedResponses.push(response);
    }
  });
  child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
  child.on("error", (error) => {
    for (const reader of waitingReaders.splice(0)) {
      reader.reject(error);
    }
  });

  function nextResponse() {
    if (queuedResponses.length > 0) {
      return Promise.resolve(queuedResponses.shift());
    }
    return new Promise((resolveResponse, rejectResponse) => {
      waitingReaders.push({ resolve: resolveResponse, reject: rejectResponse });
    });
  }

  return {
    child,
    closed,
    stderrChunks,
    sendRaw(line) {
      const response = nextResponse();
      child.stdin.write(`${line}\n`);
      return response;
    },
    send(request) {
      return this.sendRaw(JSON.stringify(request));
    },
    async stop() {
      child.stdin.end();
      const [code, signal] = await once(child, "close");
      return { code, signal };
    },
  };
}

function request(requestId, operation, payload = {}) {
  return { protocolVersion, requestId, operation, payload };
}

test("worker starts, answers health without launching a browser, and shuts down", async () => {
  const worker = startWorker();
  const health = await worker.send(request("health-1", "health"));

  assert.deepEqual(health, {
    protocolVersion,
    requestId: "health-1",
    success: true,
    result: { status: "ready", protocolVersion },
  });

  const shutdown = await worker.send(request("shutdown-1", "shutdown"));
  assert.equal(shutdown.success, true);
  assert.equal(shutdown.result.status, "stopped");
  assert.deepEqual(await worker.closed, [0, null]);
  assert.equal(Buffer.concat(worker.stderrChunks).length, 0);
});

test("processes multiple requests in one worker process", async () => {
  const worker = startWorker();
  const responses = await Promise.all([
    worker.send(request("health-a", "health")),
    worker.send(request("health-b", "health")),
    worker.send(request("health-c", "health")),
  ]);

  assert.deepEqual(
    responses.map((response) => response.requestId),
    ["health-a", "health-b", "health-c"],
  );
  assert.ok(responses.every((response) => response.success));
  await worker.send(request("shutdown", "shutdown"));
  assert.deepEqual(await worker.closed, [0, null]);
});

test("malformed JSON returns a controlled error and the process continues", async () => {
  const worker = startWorker();
  const malformed = await worker.sendRaw("{not-json");

  assert.equal(malformed.success, false);
  assert.equal(malformed.error.code, "INVALID_JSON");
  assert.equal(malformed.requestId, null);
  assert.equal(
    (await worker.send(request("after-error", "health"))).success,
    true,
  );

  await worker.send(request("shutdown", "shutdown"));
  assert.deepEqual(await worker.closed, [0, null]);
});

test("unknown operations return a controlled error", async () => {
  const worker = startWorker();
  const response = await worker.send(
    request("future-op", "chatgpt-image-generation"),
  );

  assert.equal(response.success, false);
  assert.equal(response.requestId, "future-op");
  assert.equal(response.error.code, "UNKNOWN_OPERATION");

  await worker.send(request("shutdown", "shutdown"));
  assert.deepEqual(await worker.closed, [0, null]);
});

test("browser start validates provider and absolute profile path", async () => {
  const worker = startWorker();
  const invalidProfile = await worker.send(
    request("invalid-profile", "browser.status", { profile: "other" }),
  );
  const emptyPath = await worker.send(
    request("empty-path", "browser.start", {
      profile: "chatgpt",
      profilePath: "",
    }),
  );
  const relativePath = await worker.send(
    request("relative-path", "browser.start", {
      profile: "chatgpt",
      profilePath: "profiles/chatgpt",
    }),
  );

  assert.equal(invalidProfile.error.code, "INVALID_PROFILE");
  assert.equal(emptyPath.error.code, "INVALID_PROFILE_PATH");
  assert.equal(relativePath.error.code, "INVALID_PROFILE_PATH");
  await worker.send(request("shutdown", "shutdown"));
  assert.deepEqual(await worker.closed, [0, null]);
});

test("image generation validates its absolute download directory", async () => {
  const worker = startWorker();
  const response = await worker.send(
    request("image-path", "image.generate", {
      profile: "chatgpt",
      profilePath: resolve(tmpdir(), "stockforge-chatgpt-profile"),
      prompt: "A still life of a glass vase",
      downloadDirectory: "relative-downloads",
    }),
  );

  assert.equal(response.error.code, "INVALID_DOWNLOAD_PATH");
  await worker.send(request("shutdown", "shutdown"));
  assert.deepEqual(await worker.closed, [0, null]);
});

test("browser status reports lifecycle state without authentication claims", async () => {
  const worker = startWorker();
  const response = await worker.send(
    request("status", "browser.status", { profile: "gemini" }),
  );

  assert.deepEqual(response.result, {
    provider: "gemini",
    connectionState: "not-started",
    contextRunning: false,
    pageAvailable: false,
  });
  await worker.send(request("shutdown", "shutdown"));
  assert.deepEqual(await worker.closed, [0, null]);
});

function fakeContext() {
  const listeners = new Map();
  let closed = false;
  const page = {
    isClosed: () => closed,
    goto: async () => {},
  };
  return {
    on(event, listener) {
      listeners.set(event, listener);
    },
    browser: () => null,
    pages: () => (closed ? [] : [page]),
    newPage: async () => page,
    close: async () => {
      closed = true;
      listeners.get("close")?.();
    },
    page,
  };
}

test("repeated and concurrent starts reuse one persistent context", async () => {
  const profilePath = resolve(tmpdir(), "stockforge-chatgpt-profile");
  const launches = [];
  const manager = new BrowserManager(async (path, options) => {
    launches.push({ path, options });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    return fakeContext();
  });

  const states = await Promise.all([
    manager.start("chatgpt", profilePath),
    manager.start("chatgpt", profilePath),
    manager.start("chatgpt", profilePath),
  ]);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].path, profilePath);
  assert.deepEqual(launches[0].options, {
    headless: false,
    args: ["--start-maximized"],
    viewport: null,
    slowMo: 100,
    acceptDownloads: true,
    timeout: 30_000,
  });
  assert.ok(
    states.every((state) => state.contextRunning && state.pageAvailable),
  );
  await manager.shutdown();
});

test("generated image format detection accepts supported signatures only", () => {
  assert.equal(
    detectImageFormat(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    "png",
  );
  assert.equal(detectImageFormat(Buffer.from([0xff, 0xd8, 0xff])), "jpg");
  assert.equal(detectImageFormat(Buffer.from("RIFFxxxxWEBP")), "webp");
  assert.equal(detectImageFormat(Buffer.from("GIF89a")), "gif");
  assert.equal(
    detectImageFormat(Buffer.from("<html>not an image</html>")),
    null,
  );
});

test("closing one provider leaves the other provider running", async () => {
  const manager = new BrowserManager(async () => fakeContext());
  const chatgptPath = resolve(tmpdir(), "stockforge-chatgpt-profile");
  const geminiPath = resolve(tmpdir(), "stockforge-gemini-profile");

  await manager.start("chatgpt", chatgptPath);
  await manager.start("gemini", geminiPath);
  const chatgpt = await manager.close("chatgpt");
  const gemini = manager.getState("gemini");

  assert.equal(chatgpt.contextRunning, false);
  assert.equal(gemini.contextRunning, true);
  await manager.shutdown();
});

test("providers cannot share an active persistent profile directory", async () => {
  const manager = new BrowserManager(async () => fakeContext());
  const profilePath = resolve(tmpdir(), "stockforge-shared-profile");
  await manager.start("chatgpt", profilePath);

  await assert.rejects(manager.start("gemini", profilePath), {
    code: "PROFILE_PATH_IN_USE",
  });
  await manager.shutdown();
});

test("shutdown closes every managed provider context", async () => {
  const contexts = [];
  const manager = new BrowserManager(async () => {
    const context = fakeContext();
    contexts.push(context);
    return context;
  });
  await manager.start(
    "chatgpt",
    resolve(tmpdir(), "stockforge-chatgpt-shutdown"),
  );
  await manager.start(
    "gemini",
    resolve(tmpdir(), "stockforge-gemini-shutdown"),
  );

  await manager.shutdown();
  assert.equal(contexts.length, 2);
  assert.equal(manager.getState("chatgpt").contextRunning, false);
  assert.equal(manager.getState("gemini").contextRunning, false);
  assert.equal(
    contexts.every((context) => context.pages().length === 0),
    true,
  );
});

test("a failed startup can be retried without stale manager state", async () => {
  let attempts = 0;
  const manager = new BrowserManager(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("simulated launch failure");
    return fakeContext();
  });
  const profilePath = resolve(tmpdir(), "stockforge-retry-profile");

  await assert.rejects(manager.start("chatgpt", profilePath), {
    code: "BROWSER_START_FAILED",
  });
  assert.equal(manager.getState("chatgpt").contextRunning, false);
  assert.equal(
    (await manager.start("chatgpt", profilePath)).contextRunning,
    true,
  );
  assert.equal(attempts, 2);
  await manager.shutdown();
});

async function removeProfileDirectoryWithRetries(profilePath) {
  const retryableErrors = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);
  const maxRetries = process.platform === "win32" ? 5 : 0;

  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(profilePath, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!retryableErrors.has(error.code) || attempt >= maxRetries) {
        throw error;
      }
      await new Promise((resolvePromise) =>
        setTimeout(resolvePromise, 50 * (attempt + 1)),
      );
    }
  }
}

test("Chromium reuses persistent profile data when its binary is installed", async (context) => {
  const executablePath = chromium.executablePath();
  if (!existsSync(executablePath)) {
    context.skip(
      `Chromium is missing; install it with: npx playwright install chromium`,
    );
    return;
  }

  const profilePath = await mkdtemp(
    join(tmpdir(), "stockforge-persistent-test-"),
  );
  const openContexts = new Set();
  try {
    const first = await chromium.launchPersistentContext(profilePath, {
      headless: false,
    });
    openContexts.add(first);
    await first.addCookies([
      {
        name: "persistence-check",
        value: "present",
        domain: "example.com",
        path: "/",
        expires: Math.floor(Date.now() / 1000) + 5 * 60,
      },
    ]);
    assert.equal(
      (await first.cookies("https://example.com/")).some(
        (cookie) =>
          cookie.name === "persistence-check" && cookie.value === "present",
      ),
      true,
      "test cookie should be present before closing the first context",
    );
    await first.close();
    openContexts.delete(first);

    const second = await chromium.launchPersistentContext(profilePath, {
      headless: false,
    });
    openContexts.add(second);
    const cookies = await second.cookies("https://example.com/");
    assert.equal(
      cookies.some(
        (cookie) =>
          cookie.name === "persistence-check" && cookie.value === "present",
      ),
      true,
      `reopened context cookies: ${JSON.stringify(cookies)}`,
    );
    await second.close();
    openContexts.delete(second);
  } finally {
    const closeResults = await Promise.allSettled(
      [...openContexts].map(async (browserContext) => {
        await browserContext.close();
        openContexts.delete(browserContext);
      }),
    );
    const closeFailure = closeResults.find(
      (result) => result.status === "rejected",
    );
    if (closeFailure) {
      throw closeFailure.reason;
    }
    await removeProfileDirectoryWithRetries(profilePath);
  }
});

test("browser.auth returns unknown when no provider page is available", async () => {
  const worker = startWorker();
  const response = await worker.send(
    request("auth-unavailable", "browser.auth", { profile: "chatgpt" }),
  );

  assert.deepEqual(response.result, {
    provider: "chatgpt",
    authenticationState: "unknown",
  });
  await worker.send(request("shutdown", "shutdown"));
  assert.deepEqual(await worker.closed, [0, null]);
});

function authenticationObservation(profile, controls, overrides = {}) {
  return {
    url:
      profile === "chatgpt"
        ? "https://chatgpt.com/"
        : "https://gemini.google.com/app",
    loading: false,
    bodyText: "",
    controls,
    ...overrides,
  };
}

test("authentication classifier recognizes positive controls and sign-in CTAs", () => {
  assert.equal(
    classifyAuthenticationState(
      "chatgpt",
      authenticationObservation("chatgpt", [
        { role: "button", name: "Open profile menu" },
      ]),
    ),
    "authenticated",
  );
  assert.equal(
    classifyAuthenticationState(
      "gemini",
      authenticationObservation("gemini", [
        { role: "button", name: "Google Account: Signed in" },
      ]),
    ),
    "authenticated",
  );
  assert.equal(
    classifyAuthenticationState(
      "chatgpt",
      authenticationObservation("chatgpt", [
        { role: "button", name: "Log in" },
      ]),
    ),
    "unauthenticated",
  );
  assert.equal(
    classifyAuthenticationState(
      "gemini",
      authenticationObservation("gemini", [
        { role: "button", name: "Sign in" },
      ]),
    ),
    "unauthenticated",
  );
});

test("loading, unexpected, challenge, and conflicting UI return unknown", () => {
  const chatgptLogin = [{ role: "button", name: "Log in" }];
  assert.equal(
    classifyAuthenticationState(
      "chatgpt",
      authenticationObservation("chatgpt", chatgptLogin, { loading: true }),
    ),
    "unknown",
  );
  assert.equal(
    classifyAuthenticationState(
      "chatgpt",
      authenticationObservation("chatgpt", [], {
        url: "https://example.com/",
      }),
    ),
    "unknown",
  );
  assert.equal(
    classifyAuthenticationState(
      "chatgpt",
      authenticationObservation("chatgpt", chatgptLogin, {
        bodyText: "Verify that you're human",
      }),
    ),
    "unknown",
  );
  assert.equal(
    classifyAuthenticationState(
      "chatgpt",
      authenticationObservation("chatgpt", [
        ...chatgptLogin,
        { role: "button", name: "Open profile menu" },
      ]),
    ),
    "unknown",
  );
  assert.equal(
    classifyAuthenticationState(
      "gemini",
      authenticationObservation("gemini", [], {
        url: "https://gemini.google.com/challenge/captcha",
      }),
    ),
    "unknown",
  );
});
