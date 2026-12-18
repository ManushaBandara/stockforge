import process from "node:process";
import type { ImageGenerationJob } from "./types";
import { getBrowserContext, closeBrowser } from "./browser";
import { getNextJob, failJob, uploadGeneratedImage } from "./api";

import {
  sendPrompt,
  detectHumanVerification,
  waitForGeneratedImage,
  downloadGeneratedImage,
  validateImage,
} from "./chatgpt";

import type { Page } from "playwright";

async function getExistingImageSources(page: Page): Promise<Set<string>> {
  const images = page.locator('img[alt^="Generated image" i]');
  const count = await images.count();

  const sources = new Set<string>();

  for (let index = 0; index < count; index++) {
    const source = await images
      .nth(index)
      .evaluate(
        (element: HTMLImageElement) => element.currentSrc || element.src,
      );

    if (source) {
      sources.add(source);
    }
  }

  return sources;
}

async function processJob(page: Page, job: ImageGenerationJob): Promise<void> {
  if (!job) {
    return;
  }

  console.log(`[Worker] Processing: ${job.name}`);
  console.log(`[Worker] Job ID: ${job.jobId}`);

  try {
    await detectHumanVerification(page);

    // Record existing images so we do not reuse an earlier result.
    const previousImageSources = await getExistingImageSources(page);

    console.log("[Worker] Submitting image prompt...");

    await sendPrompt(page, job.imagePrompt);

    console.log("[Worker] Waiting for generated image...");

    const image = await waitForGeneratedImage(page, previousImageSources);

    console.log("[Worker] Generated image detected.");

    const imageBytes = await downloadGeneratedImage(page, image);
    const imageFormat = validateImage(imageBytes);

    console.log(
      `[Worker] Image validated (${imageFormat}, ${imageBytes.length} bytes).`,
    );

    console.log("[Worker] Uploading image to Rust...");

    await uploadGeneratedImage(job.jobId, imageBytes);

    console.log(`[Worker] Job ${job.jobId} completed successfully.`);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    console.error(`[Worker] Job ${job.jobId} failed:`, errorMessage);

    try {
      await failJob(job.jobId, errorMessage);
      console.log(`[Worker] Job ${job.jobId} marked as failed.`);
    } catch (failureError) {
      console.error(
        `[Worker] Could not report job failure to Rust:`,
        failureError,
      );
    }
  }
}

async function startWorker(): Promise<void> {
  try {
    console.log("[Worker] Starting image generation worker...");

    const context = await getBrowserContext();
    const page = context.pages()[0] ?? (await context.newPage());

    await page.goto("https://chatgpt.com", {
      waitUntil: "domcontentloaded",
    });

    // Wait at least 15 seconds for ChatGPT to finish loading.
    console.log("[Worker] Waiting 15 seconds for ChatGPT to load...");
    await page.waitForTimeout(15000);
    console.log("[Worker] ChatGPT loading wait completed.");

    console.log("[Worker] ChatGPT opened successfully.");
    console.log("[Worker] Browser is ready.");

    await detectHumanVerification(page);

    let processed = 0;

    while (true) {
      console.log("[Worker] Checking for pending jobs...");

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

      await processJob(page, job);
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

void startWorker();
