import { chromium } from "playwright";

const userDataDir =
  "C:\\Users\\GIGABYTE\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data";

const context = await chromium.launchPersistentContext(userDataDir, {
  executablePath:
    "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
  headless: false,
  args: ["--profile-directory=Default"],
});

const page = context.pages()[0] ?? (await context.newPage());

await page.goto("https://chatgpt.com");

console.log("Brave Default profile opened successfully.");
