import { getBrowserContext, closeBrowser } from "./browser";

async function startWorker() {
  try {
    console.log("[Worker] Starting image generation worker...");

    const context = await getBrowserContext();

    const page = context.pages()[0] ?? (await context.newPage());

    await page.goto("https://chatgpt.com");

    console.log("[Worker] ChatGPT opened successfully.");
    console.log("[Worker] Browser is ready.");
  } catch (error) {
    console.error("[Worker] Startup failed:", error);

    await closeBrowser();

    process.exitCode = 1;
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
