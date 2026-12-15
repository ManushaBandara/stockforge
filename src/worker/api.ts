import type { ImageGenerationJob } from "./types";
import process from "node:process";
const WORKER_URL = process.env.STOCKFORGE_WORKER_URL;
const WORKER_TOKEN = process.env.STOCKFORGE_WORKER_TOKEN;

async function workerRequest<T>(
  path: string,
  method: "GET" | "POST" = "GET",
  body?: unknown,
): Promise<T> {
  if (!WORKER_URL || !WORKER_TOKEN) {
    throw new Error("Worker API configuration is missing.");
  }

  const response = await fetch(`${WORKER_URL}${path}`, {
    method,
    headers: {
      "x-worker-token": WORKER_TOKEN,
      ...(body !== undefined && {
        "Content-Type": "application/json",
      }),
    },
    ...(body !== undefined && {
      body: JSON.stringify(body),
    }),
  });

  if (!response.ok) {
    const message = await response.text();
    throw new Error(
      `Worker API request failed (${response.status}): ${message}`,
    );
  }

  return (await response.json()) as T;
}

export function getNextJob(): Promise<ImageGenerationJob | null> {
  return workerRequest<ImageGenerationJob | null>("/api/worker/next-job");
}

export function completeJob(jobId: string): Promise<{ success: boolean }> {
  return workerRequest(
    `/api/worker/jobs/${encodeURIComponent(jobId)}/complete`,
    "POST",
  );
}

export function failJob(
  jobId: string,
  errorMessage: string,
): Promise<{ success: boolean }> {
  return workerRequest(
    `/api/worker/jobs/${encodeURIComponent(jobId)}/fail`,
    "POST",
    { errorMessage },
  );
}

export async function uploadGeneratedImage(
  jobId: string,
  imageBytes: Uint8Array,
): Promise<{ success: boolean }> {
  if (!WORKER_URL || !WORKER_TOKEN) {
    throw new Error("Worker API configuration is missing.");
  }

  const response = await fetch(
    `${WORKER_URL}/api/worker/jobs/${encodeURIComponent(jobId)}/image`,
    {
      method: "POST",
      headers: {
        "x-worker-token": WORKER_TOKEN,
        "Content-Type": "application/octet-stream",
      },
      body: imageBytes as BodyInit,
    },
  );

  if (!response.ok) {
    const message = await response.text();
    throw new Error(`Image upload failed (${response.status}): ${message}`);
  }

  return (await response.json()) as { success: boolean };
}
