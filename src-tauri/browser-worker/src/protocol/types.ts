export const PROTOCOL_VERSION = 1 as const;

export type WorkerOperation =
  | "health"
  | "shutdown"
  | "browser.start"
  | "browser.status"
  | "browser.auth"
  | "browser.close";
export type EmptyPayload = Record<string, never>;
export type BrowserProfile = "chatgpt" | "gemini";

export interface HealthRequest {
  protocolVersion: typeof PROTOCOL_VERSION;
  requestId: string;
  operation: "health";
  payload: EmptyPayload;
}

export interface ShutdownRequest {
  protocolVersion: typeof PROTOCOL_VERSION;
  requestId: string;
  operation: "shutdown";
  payload: EmptyPayload;
}

export interface BrowserAuthenticationRequest {
  protocolVersion: typeof PROTOCOL_VERSION;
  requestId: string;
  operation: "browser.auth";
  payload: { profile: BrowserProfile };
}

export interface BrowserStartRequest {
  protocolVersion: typeof PROTOCOL_VERSION;
  requestId: string;
  operation: "browser.start";
  payload: { profile: BrowserProfile; profilePath: string };
}

export interface BrowserStatusRequest {
  protocolVersion: typeof PROTOCOL_VERSION;
  requestId: string;
  operation: "browser.status";
  payload: { profile: BrowserProfile };
}

export interface BrowserCloseRequest {
  protocolVersion: typeof PROTOCOL_VERSION;
  requestId: string;
  operation: "browser.close";
  payload: { profile: BrowserProfile };
}

export type WorkerRequest =
  | HealthRequest
  | ShutdownRequest
  | BrowserStartRequest
  | BrowserStatusRequest
  | BrowserAuthenticationRequest
  | BrowserCloseRequest;

export interface WorkerSuccess<T extends object = Record<string, never>> {
  protocolVersion: typeof PROTOCOL_VERSION;
  requestId: string;
  success: true;
  result: T;
}

export interface WorkerFailure {
  protocolVersion: typeof PROTOCOL_VERSION;
  requestId: string | null;
  success: false;
  error: {
    code: string;
    message: string;
  };
}

export type WorkerResponse<T extends object = Record<string, never>> =
  | WorkerSuccess<T>
  | WorkerFailure;

export interface HealthResult {
  status: "ready";
  protocolVersion: typeof PROTOCOL_VERSION;
}

export interface ShutdownResult {
  status: "stopped";
}

export interface BrowserStateResult {
  provider: BrowserProfile;
  connectionState:
    | "not-started"
    | "starting"
    | "connected"
    | "disconnected"
    | "failed"
    | "closed";
  contextRunning: boolean;
  pageAvailable: boolean;
}

export interface AuthenticationStatusResult {
  provider: BrowserProfile;
  authenticationState: "authenticated" | "unauthenticated" | "unknown";
}