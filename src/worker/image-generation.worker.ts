import process from "node:process";
import { getBrowserContext, closeBrowser } from "./browser";
import { getNextJob } from "./api";

async function startWorker() {
  try {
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
