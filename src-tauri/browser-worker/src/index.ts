import { stdin, stderr, stdout } from "node:process";
import { isAbsolute } from "node:path";

import {
  BrowserManager,
  BrowserManagerError,
} from "./browser/browser-manager.ts";
import { readJsonLines } from "./protocol/reader.ts";
import {
  PROTOCOL_VERSION,
  type HealthResult,
  type AuthenticationStatusResult,
  type BrowserStateResult,
  type ShutdownResult,
  type WorkerFailure,
  type WorkerRequest,
  type WorkerResponse,
} from "./protocol/types.ts";
import { writeResponse } from "./protocol/writer.ts";

const browsers = new BrowserManager();

function diagnostic(message: string): void {
  stderr.write(`stockforge-browser-worker: ${message}\n`);
}

function failure(
  requestId: string | null,
  code: string,
  message: string,
): WorkerFailure {
  return {
    protocolVersion: PROTOCOL_VERSION,
    requestId,
    success: false,
    error: { code, message },
  };
}

function parseRequest(
  line: string,
): { request: WorkerRequest } | { response: WorkerFailure } {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return {
      response: failure(null, "INVALID_JSON", "Input line is not valid JSON."),
    };
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {
      response: failure(
        null,
        "INVALID_REQUEST",
        "Request must be a JSON object.",
      ),
    };
  }

  const candidate = value as Record<string, unknown>;
  const requestId =
    typeof candidate.requestId === "string" && candidate.requestId.length > 0
      ? candidate.requestId
      : null;

  if (requestId === null) {
    return {
      response: failure(
        null,
        "INVALID_REQUEST",
        "requestId must be a non-empty string.",
      ),
    };
  }
  if (candidate.protocolVersion !== PROTOCOL_VERSION) {
    return {
      response: failure(
        requestId,
        "UNSUPPORTED_PROTOCOL_VERSION",
        `Supported protocol version is ${PROTOCOL_VERSION}.`,
      ),
    };
  }
  if (typeof candidate.operation !== "string") {
    return {
      response: failure(
        requestId,
        "INVALID_REQUEST",
        "operation must be a string.",
      ),
    };
  }
  if (
    candidate.operation !== "health" &&
    candidate.operation !== "shutdown" &&
    candidate.operation !== "browser.start" &&
    candidate.operation !== "browser.status" &&
    candidate.operation !== "browser.auth" &&
    candidate.operation !== "browser.close"
  ) {
    return {
      response: failure(
        requestId,
        "UNKNOWN_OPERATION",
        "Operation is not supported.",
      ),
    };
  }

  if (
    typeof candidate.payload !== "object" ||
    candidate.payload === null ||
    Array.isArray(candidate.payload)
  ) {
    return {
      response: failure(
        requestId,
        "INVALID_REQUEST",
        "payload must be a JSON object.",
      ),
    };
  }
  const payload = candidate.payload as Record<string, unknown>;
  if (candidate.operation === "health" || candidate.operation === "shutdown") {
    if (Object.keys(payload).length !== 0) {
      return {
        response: failure(
          requestId,
          "INVALID_REQUEST",
          "payload must be an empty JSON object.",
        ),
      };
    }
  } else {
    const allowedKeys =
      candidate.operation === "browser.start"
        ? ["profile", "profilePath"]
        : ["profile"];
    if (Object.keys(payload).some((key) => !allowedKeys.includes(key))) {
      return {
        response: failure(
          requestId,
          "INVALID_REQUEST",
          "payload contains unsupported fields.",
        ),
      };
    }
    if (payload.profile !== "chatgpt" && payload.profile !== "gemini") {
      return {
        response: failure(
          requestId,
          "INVALID_PROFILE",
          "Browser profile is not supported.",
        ),
      };
    }
    if (candidate.operation === "browser.start") {
      if (
        typeof payload.profilePath !== "string" ||
        payload.profilePath.length === 0
      ) {
        return {
          response: failure(
            requestId,
            "INVALID_PROFILE_PATH",
            "profilePath must be a non-empty string.",
          ),
        };
      }
      if (!isAbsolute(payload.profilePath)) {
        return {
          response: failure(
            requestId,
            "INVALID_PROFILE_PATH",
            "profilePath must be an absolute directory path.",
          ),
        };
      }
    }
  }

  return { request: candidate as unknown as WorkerRequest };
}

async function handleRequest(
  request: WorkerRequest,
): Promise<
  WorkerResponse<
    | HealthResult
    | ShutdownResult
    | BrowserStateResult
    | AuthenticationStatusResult
  >
> {
  if (request.operation === "health") {
    return {
      protocolVersion: PROTOCOL_VERSION,
      requestId: request.requestId,
      success: true,
      result: { status: "ready", protocolVersion: PROTOCOL_VERSION },
    };
  }

  if (request.operation === "shutdown") {
    await browsers.shutdown();
    return {
      protocolVersion: PROTOCOL_VERSION,
      requestId: request.requestId,
      success: true,
      result: { status: "stopped" },
    };
  }

  const result =
    request.operation === "browser.start"
      ? await browsers.start(
          request.payload.profile,
          request.payload.profilePath,
        )
      : request.operation === "browser.status"
        ? browsers.getState(request.payload.profile)
        : request.operation === "browser.auth"
          ? await browsers.getAuthenticationStatus(request.payload.profile)
          : await browsers.close(request.payload.profile);
  return {
    protocolVersion: PROTOCOL_VERSION,
    requestId: request.requestId,
    success: true,
    result,
  };
}

async function run(): Promise<void> {
  let shutdownRequested = false;

  try {
    for await (const line of readJsonLines(stdin)) {
      const parsed = parseRequest(line);
      if ("response" in parsed) {
        await writeResponse(stdout, parsed.response);
        continue;
      }

      try {
        const response = await handleRequest(parsed.request);
        await writeResponse(stdout, response);
        if (parsed.request.operation === "shutdown") {
          shutdownRequested = true;
          break;
        }
      } catch (error) {
        if (error instanceof BrowserManagerError) {
          await writeResponse(
            stdout,
            failure(parsed.request.requestId, error.code, error.message),
          );
          continue;
        }
        diagnostic("request processing failed");
        await writeResponse(
          stdout,
          failure(
            parsed.request.requestId,
            "INTERNAL_ERROR",
            "Request processing failed.",
          ),
        );
      }
    }
  } finally {
    await browsers.shutdown();
  }

  if (shutdownRequested) {
    stdin.pause();
  }
}

process.on("unhandledRejection", () => {
  diagnostic("unexpected asynchronous failure; shutting down");
  void browsers.shutdown().then(
    () => {
      process.exitCode = 1;
    },
    () => {
      process.exitCode = 1;
    },
  );
});

void run().catch(() => {
  diagnostic("worker terminated after an unexpected failure");
  process.exitCode = 1;
});
