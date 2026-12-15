import { chromium, type BrowserContext } from "playwright";

const USER_DATA_DIR =
  "C:\\Users\\GIGABYTE\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data";

const BRAVE_EXECUTABLE =
  "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";

let context: BrowserContext | null = null;

export async function getBrowserContext(): Promise<BrowserContext> {
  if (context) {
    return context;
  }

  context = await chromium.launchPersistentContext(USER_DATA_DIR, {
    executablePath: BRAVE_EXECUTABLE,
    headless: false,
    args: ["--profile-directory=Default"],
  });

  return context;
}

export async function closeBrowser(): Promise<void> {
  if (!context) return;

  await context.close();
  context = null;
}
