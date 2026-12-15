import { getBrowserContext, closeBrowser } from "./browser";
import type { ImageGenerationJob } from "./types";

const WORKER_URL = process.env.STOCKFORGE_WORKER_URL;
const WORKER_TOKEN = process.env.STOCKFORGE_WORKER_TOKEN;

async function getNextJob(): Promise<ImageGenerationJob | null> {
  if (!WORKER_URL || !WORKER_TOKEN) {
    throw new Error("Worker API configuration is missing.");
  }

  const response = await fetch(`${WORKER_URL}/api/worker/next-job`, {
    method: "GET",
    headers: {
      "x-worker-token": WORKER_TOKEN,
    },
  });

  if (!response.ok) {
    throw new Error(
      `Worker API request failed: ${response.status} ${response.statusText}`,
    );
  }

  return (await response.json()) as ImageGenerationJob | null;
}

async function startWorker() {
  try {
    if (!WORKER_URL || !WORKER_TOKEN) {
      throw new Error(
        "STOCKFORGE_WORKER_URL or STOCKFORGE_WORKER_TOKEN is missing.",
      );
    }

    console.log("[Worker] Starting image generation worker...");

    const context = await getBrowserContext();
    const page = context.pages()[0] ?? (await context.newPage());

    await page.goto("https://chatgpt.com");

    console.log("[Worker] ChatGPT opened successfully.");
    console.log("[Worker] Browser is ready.");
    console.log("[Worker] Checking for pending jobs...");

    let processed = 0;

    while (true) {
      const job = await getNextJob();

      if (!job) {
        console.log("[Worker] No more pending jobs.");
        break;
      }

      processed++;

      console.log(`[Worker] Job ${processed} retrieved.`);
      console.log(`[Worker] Stock idea: ${job.name}`);
      console.log(`[Worker] Job ID: ${job.jobId}`);
      console.log(`[Worker] Attempt: ${job.attemptCount}`);

      // Image generation will be implemented in the next step.
    }

    console.log(`[Worker] Queue finished. Retrieved ${processed} job(s).`);
  } catch (error) {
    console.error("[Worker] Execution failed:", error);
    process.exitCode = 1;
  } finally {
    await closeBrowser();
    console.log("[Worker] Browser closed.");
  }
}

process.on("SIGINT", async () => {
  await closeBrowser();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  await closeBrowser();
  process.exit(0);
});

startWorker();
