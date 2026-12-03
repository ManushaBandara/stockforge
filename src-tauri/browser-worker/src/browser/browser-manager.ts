import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  chromium,
  type BrowserContext,
  type Download,
  type Locator,
  type Page,
} from "playwright";

import type {
  AuthenticationStatusResult,
  BrowserProfile,
  BrowserStateResult,
  ImageGenerateResult,
} from "../protocol/types.ts";

export type BrowserConnectionState = BrowserStateResult["connectionState"];

export class BrowserManagerError extends Error {
  constructor(
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

type ContextLauncher = (
  profilePath: string,
  options: {
    headless: false;
    args: string[];
    executablePath?: string;
    channel?: "chrome" | "msedge";
    viewport: null;
    slowMo: number;
    acceptDownloads: true;
    timeout: number;
  },
) => Promise<BrowserContext>;

type ImageExtension = "png" | "jpg" | "webp" | "gif";

interface GeneratedImage {
  bytes: Buffer;
  extension: ImageExtension;
}

export function detectImageFormat(bytes: Buffer): ImageExtension | null {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    return "png";
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "jpg";
  }
  if (
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "webp";
  }
  if (
    bytes.length >= 6 &&
    ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))
  ) {
    return "gif";
  }
  return null;
}

function validateImage(bytes: Buffer): GeneratedImage {
  if (bytes.length < 1024) {
    throw new Error(
      `Downloaded image is suspiciously small (${bytes.length} bytes).`,
    );
  }
  const extension = detectImageFormat(bytes);
  if (!extension) {
    throw new Error("Downloaded content is not a recognized image.");
  }
  return { bytes, extension };
}

interface ManagedProfile {
  context?: BrowserContext;
  automationPage?: Page;
  profilePath?: string;
  startup?: Promise<void>;
  closePromise?: Promise<void>;
  state: BrowserConnectionState;
}

interface AuthenticationControl {
  role: string;
  name: string;
}

interface AuthenticationPageObservation {
  url: string;
  loading: boolean;
  bodyText: string;
  controls: AuthenticationControl[];
}

export function classifyAuthenticationState(
  profile: BrowserProfile,
  observation: AuthenticationPageObservation,
): AuthenticationStatusResult["authenticationState"] {
  let hostname: string;
  let pathname: string;
  try {
    const url = new URL(observation.url);
    hostname = url.hostname.toLowerCase();
    pathname = url.pathname.toLowerCase();
  } catch {
    return "unknown";
  }

  const expectedDomain =
    profile === "chatgpt"
      ? hostname === "chatgpt.com" ||
        hostname.endsWith(".chatgpt.com") ||
        hostname === "openai.com" ||
        hostname.endsWith(".openai.com")
      : hostname === "gemini.google.com" || hostname === "accounts.google.com";
  if (!expectedDomain || observation.loading) {
    return "unknown";
  }

  const visibleUi = `${observation.bodyText}\n${observation.controls
    .map((control) => control.name)
    .join("\n")}`;
  const challenge =
    /\b(?:captcha|recaptcha|verify|verification|two[- ]step|two[- ]factor|2fa|multi[- ]factor|\bmfa\b|security challenge|security code|one-time code|unusual traffic|suspicious activity|access denied|temporarily blocked|checking your browser|confirm your identity)\b/i.test(
      visibleUi,
    ) || /\/(?:challenge|captcha)(?:\/|$)/i.test(pathname);
  if (challenge) {
    return "unknown";
  }

  const buttons = observation.controls.filter(
    (control) => control.role === "button",
  );
  const unauthenticated = buttons.some((control) =>
    profile === "chatgpt"
      ? /^log in$/i.test(control.name.trim())
      : /^sign in$/i.test(control.name.trim()),
  );
  const authenticated = buttons.some((control) =>
    profile === "chatgpt"
      ? /^(?:open )?(?:user|profile|account) menu$/i.test(control.name.trim())
      : /^google account(?:\s*[:(].*)?$/i.test(control.name.trim()),
  );

  if (authenticated === unauthenticated) {
    return "unknown";
  }
  return authenticated ? "authenticated" : "unauthenticated";
}

async function detectHumanVerification(page: Page): Promise<boolean> {
  const url = page.url().toLowerCase();
  if (/(?:challenge|captcha|verify)/.test(url)) {
    return true;
  }
  const body = await page
    .locator("body")
    .innerText()
    .catch(() => "");
  return /verify you are human|confirm you.re not a robot|complete the captcha|unusual activity|security verification/i.test(
    body,
  );
}

async function waitForGeneratedImage(
  page: Page,
  profile: BrowserProfile,
  previousSources: Set<string>,
): Promise<Locator> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (await detectHumanVerification(page)) {
      throw new BrowserManagerError(
        "HUMAN_VERIFICATION_REQUIRED",
        "Complete the verification manually in the open browser, then retry image generation.",
      );
    }

    const images = page.locator("img");
    const count = await images.count().catch(() => 0);
    for (let index = count - 1; index >= 0; index--) {
      const image = images.nth(index);
      const details = await image
        .evaluate((element) => {
          if (!(element instanceof HTMLImageElement)) return null;
          const rect = element.getBoundingClientRect();
          return {
            alt: element.alt,
            src: element.currentSrc || element.src,
            width: element.naturalWidth,
            height: element.naturalHeight,
            complete: element.complete,
            visible:
              rect.width > 0 &&
              rect.height > 0 &&
              getComputedStyle(element).visibility !== "hidden" &&
              getComputedStyle(element).display !== "none",
            inAssistantContent: Boolean(
              element.closest(
                '[data-message-author-role="assistant"], model-response, .response-container',
              ),
            ),
          };
        })
        .catch(() => null);

      if (
        !details ||
        !details.src ||
        !details.complete ||
        !details.visible ||
        details.width < 256 ||
        details.height < 256
      ) {
        continue;
      }

      const isNewImage = !previousSources.has(details.src);
      const generatedAlt =
        isNewImage && /^generated image\b/i.test(details.alt.trim());
      const newAssistantImage =
        isNewImage && (details.inAssistantContent || profile === "gemini");
      if (generatedAlt || newAssistantImage) {
        return image;
      }
    }

    await page.waitForTimeout(1_500);
  }
  throw new BrowserManagerError(
    "IMAGE_GENERATION_TIMEOUT",
    "Timed out waiting for the generated image. Check the open browser and try again.",
  );
}

async function tryDownloadButton(
  page: Page,
  image: Locator,
): Promise<GeneratedImage | null> {
  const scopes = [
    image.locator("xpath=.."),
    image.locator("xpath=../.."),
    image.locator("xpath=../../.."),
  ];

  for (const scope of scopes) {
    const controls = [
      scope.getByRole("button", { name: /download/i }),
      scope.locator('button[aria-label*="download" i]'),
      scope.locator("a[download]"),
    ];
    for (const controlLocator of controls) {
      const count = await controlLocator.count().catch(() => 0);
      for (let index = 0; index < count; index++) {
        const control = controlLocator.nth(index);
        if (!(await control.isVisible().catch(() => false))) continue;

        let downloadPromise: Promise<Download> | undefined;
        try {
          downloadPromise = page.waitForEvent("download", { timeout: 10_000 });
          await control.click({ timeout: 3_000 });
          const download = await downloadPromise;
          const temporaryPath = await download.path();
          if (temporaryPath) {
            return validateImage(await readFile(temporaryPath));
          }
        } catch {
          if (downloadPromise) void downloadPromise.catch(() => undefined);
        }
      }
    }
  }
  return null;
}

async function readImageSource(
  page: Page,
  src: string,
): Promise<GeneratedImage> {
  if (src.startsWith("data:image/")) {
    const match = src.match(/^data:image\/[^;,]+;base64,([\s\S]+)$/);
    if (!match) throw new Error("The generated image data URL is invalid.");
    return validateImage(Buffer.from(match[1], "base64"));
  }

  if (src.startsWith("blob:")) {
    const base64 = await page.evaluate(async (imageUrl) => {
      const response = await fetch(imageUrl);
      if (!response.ok) {
        throw new Error("Could not read the generated image blob.");
      }
      const blob = await response.blob();
      return await new Promise<string>((resolvePromise, rejectPromise) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result);
          const comma = result.indexOf(",");
          if (comma < 0) {
            rejectPromise(new Error("The generated image blob is invalid."));
            return;
          }
          resolvePromise(result.slice(comma + 1));
        };
        reader.onerror = () =>
          rejectPromise(new Error("Could not read the generated image blob."));
        reader.readAsDataURL(blob);
      });
    }, src);
    return validateImage(Buffer.from(base64, "base64"));
  }

  let imageUrl: URL;
  try {
    imageUrl = new URL(src, page.url());
  } catch {
    throw new Error("The generated image URL is invalid.");
  }
  if (imageUrl.protocol !== "https:" && imageUrl.protocol !== "http:") {
    throw new Error("The generated image URL uses an unsupported protocol.");
  }
  const response = await page.request.get(imageUrl.href, { timeout: 30_000 });
  if (!response.ok()) {
    throw new Error(
      `Could not download generated image (HTTP ${response.status()}).`,
    );
  }
  return validateImage(Buffer.from(await response.body()));
}

async function downloadGeneratedImage(
  page: Page,
  image: Locator,
): Promise<GeneratedImage> {
  await image.scrollIntoViewIfNeeded().catch(() => undefined);
  await image.hover().catch(() => undefined);

  const buttonResult = await tryDownloadButton(page, image).catch(() => null);
  if (buttonResult) return buttonResult;

  const src = await image
    .evaluate((element) => {
      const imageElement = element as HTMLImageElement;
      return imageElement.currentSrc || imageElement.src;
    })
    .catch(() => "");
  if (!src) throw new Error("Could not identify the generated image URL.");
  return readImageSource(page, src);
}

export class BrowserManager {
  private readonly profiles = new Map<BrowserProfile, ManagedProfile>();
  private closing = false;
  private shutdownPromise?: Promise<void>;

  constructor(
    private readonly launchContext: ContextLauncher = (profilePath, options) =>
      chromium.launchPersistentContext(profilePath, options),
  ) {}

  getState(profile: BrowserProfile): BrowserStateResult {
    const managed = this.profiles.get(profile);
    const context = managed?.context;
    const contextRunning = Boolean(context && managed?.state === "connected");
    let pageAvailable = false;
    if (contextRunning && context) {
      try {
        pageAvailable = context.pages().some((page) => !page.isClosed());
      } catch {
        pageAvailable = false;
      }
    }

    return {
      provider: profile,
      connectionState: managed?.state ?? "not-started",
      contextRunning,
      pageAvailable,
    };
  }

  async getAuthenticationStatus(
    profile: BrowserProfile,
    targetPage?: Page,
  ): Promise<AuthenticationStatusResult> {
    const unknown: AuthenticationStatusResult = {
      provider: profile,
      authenticationState: "unknown",
    };
    const managed = this.profiles.get(profile);
    const context = managed?.context;
    if (!context || managed?.state !== "connected") {
      return unknown;
    }

    try {
      const browser = context.browser();
      if (browser && !browser.isConnected()) {
        return unknown;
      }
      const pages = targetPage
        ? [targetPage]
        : context.pages().filter((page) => !page.isClosed());
      if (pages.length !== 1) {
        return unknown;
      }

      const observation = await pages[0].evaluate(() => {
        const body = document.body;
        const controls = Array.from(
          document.querySelectorAll<HTMLElement>("button, [role='button']"),
        )
          .filter((element) => element.getClientRects().length > 0)
          .map((element) => ({
            role: element.getAttribute("role") ?? "button",
            name:
              element.getAttribute("aria-label") ||
              element.getAttribute("title") ||
              element.innerText.trim() ||
              element.querySelector("img")?.getAttribute("alt") ||
              "",
          }));
        return {
          url: location.href,
          loading: document.readyState !== "complete" || !body,
          bodyText: body?.innerText ?? "",
          controls,
        };
      });
      return {
        provider: profile,
        authenticationState: classifyAuthenticationState(profile, observation),
      };
    } catch {
      return unknown;
    }
  }

  async start(
    profile: BrowserProfile,
    profilePath: string,
    executablePath?: string,
    profileName?: string,
  ): Promise<BrowserStateResult> {
    if (this.closing) {
      throw new BrowserManagerError(
        "WORKER_SHUTTING_DOWN",
        "Worker is shutting down.",
      );
    }
    if (profile !== "chatgpt" && profile !== "gemini") {
      throw new BrowserManagerError(
        "INVALID_PROFILE",
        "Browser profile is not supported.",
      );
    }
    if (
      typeof profilePath !== "string" ||
      profilePath.length === 0 ||
      !isAbsolute(profilePath)
    ) {
      throw new BrowserManagerError(
        "INVALID_PROFILE_PATH",
        "profilePath must be a non-empty absolute directory path.",
      );
    }

    const managed = this.getOrCreateProfile(profile);
    if (managed.closePromise) {
      await managed.closePromise;
      return this.start(profile, profilePath, executablePath, profileName);
    }
    if (managed.context && managed.state === "connected") {
      return this.getState(profile);
    }
    if (managed.startup) {
      await managed.startup;
      return this.getState(profile);
    }

    const normalizedPath = resolve(profilePath);
    for (const [otherProfile, otherManaged] of this.profiles) {
      if (
        otherProfile !== profile &&
        otherManaged.profilePath &&
        this.normalizeForComparison(otherManaged.profilePath) ===
          this.normalizeForComparison(normalizedPath) &&
        (otherManaged.state === "starting" ||
          otherManaged.state === "connected")
      ) {
        throw new BrowserManagerError(
          "PROFILE_PATH_IN_USE",
          "The profile directory is already assigned to another provider.",
        );
      }
    }

    managed.profilePath = normalizedPath;
    managed.state = "starting";
    const startup = this.launchProfile(
      profile,
      normalizedPath,
      managed,
      executablePath,
      profileName,
    ).finally(() => {
      if (managed.startup === startup) {
        managed.startup = undefined;
      }
    });
    managed.startup = startup;
    await startup;
    return this.getState(profile);
  }

  async close(profile: BrowserProfile): Promise<BrowserStateResult> {
    const managed = this.getOrCreateProfile(profile);
    if (!managed.closePromise) {
      const closePromise = this.closeProfile(managed).finally(() => {
        if (managed.closePromise === closePromise) {
          managed.closePromise = undefined;
        }
      });
      managed.closePromise = closePromise;
    }
    await managed.closePromise;
    return this.getState(profile);
  }

  async generateImage(
    profile: BrowserProfile,
    profilePath: string,
    prompt: string,
    downloadDirectory: string,
    executablePath?: string,
    profileName?: string,
    onProgress?: (
      progress: "waiting-for-login" | "generating" | "downloading",
    ) => Promise<void>,
  ): Promise<ImageGenerateResult> {
    if (!prompt.trim()) {
      throw new BrowserManagerError("INVALID_PROMPT", "Image prompt is empty.");
    }
    if (!isAbsolute(downloadDirectory)) {
      throw new BrowserManagerError(
        "INVALID_DOWNLOAD_PATH",
        "Download directory must be absolute.",
      );
    }

    await this.start(profile, profilePath, executablePath, profileName);
    const managed = this.profiles.get(profile);
    const context = managed?.context;
    if (!context) {
      throw new BrowserManagerError(
        "BROWSER_UNAVAILABLE",
        "Browser is unavailable.",
      );
    }
    const page =
      managed.automationPage && !managed.automationPage.isClosed()
        ? managed.automationPage
        : await context.newPage();
    managed.automationPage = page;
    const siteUrl =
      profile === "chatgpt"
        ? "https://chatgpt.com/"
        : "https://gemini.google.com/app";

    try {
      await page.goto(siteUrl, {
        waitUntil: "domcontentloaded",
        timeout: 45_000,
      });
      let authentication = await this.getAuthenticationStatus(profile, page);
      if (authentication.authenticationState !== "authenticated") {
        await onProgress?.("waiting-for-login");
        const loginDeadline = Date.now() + 10 * 60 * 1000;
        while (
          Date.now() < loginDeadline &&
          !page.isClosed() &&
          authentication.authenticationState !== "authenticated"
        ) {
          await page.waitForTimeout(2000);
          authentication = await this.getAuthenticationStatus(profile, page);
        }
      }
      if (authentication.authenticationState !== "authenticated") {
        throw new BrowserManagerError(
          "AUTHENTICATION_REQUIRED",
          `Sign-in to ${profile === "chatgpt" ? "ChatGPT" : "Gemini"} was not completed. The browser was left open for this attempt.`,
        );
      }
      await onProgress?.("generating");

      const createImageButton = page
        .getByRole("button", { name: /create images?/i })
        .last();
      const toolsButton = page.getByRole("button", { name: /tools/i }).last();
      if (await createImageButton.isVisible().catch(() => false)) {
        await createImageButton.click();
      } else if (await toolsButton.isVisible().catch(() => false)) {
        await toolsButton.click();
        const imageMenuItem = page
          .getByRole("menuitem", { name: /create image/i })
          .last();
        await imageMenuItem.waitFor({ state: "visible", timeout: 10_000 });
        await imageMenuItem.click();
      } else {
        throw new BrowserManagerError(
          "IMAGE_TOOL_UNAVAILABLE",
          `The ${profile === "chatgpt" ? "ChatGPT" : "Gemini"} image-generation control is unavailable.`,
        );
      }

      const previousSources = new Set(
        await page.locator("img").evaluateAll((elements) =>
          elements
            .filter(
              (element): element is HTMLImageElement =>
                element instanceof HTMLImageElement,
            )
            .map((image) => image.currentSrc || image.src)
            .filter(Boolean),
        ),
      );
      const composer = page.getByRole("textbox").last();
      await composer.waitFor({ state: "visible", timeout: 30_000 });
      await composer.fill(prompt);
      await composer.press("Enter");
      const generatedImage = await waitForGeneratedImage(
        page,
        profile,
        previousSources,
      );

      await onProgress?.("downloading");
      const imageResult = await downloadGeneratedImage(page, generatedImage);
      await mkdir(downloadDirectory, { recursive: true });
      const filePath = join(
        downloadDirectory,
        `${basename(profile)}-${crypto.randomUUID()}.${imageResult.extension}`,
      );
      await writeFile(filePath, imageResult.bytes, { flag: "wx" });
      return { filePath };
    } catch (error) {
      if (error instanceof BrowserManagerError) throw error;
      throw new BrowserManagerError(
        "IMAGE_GENERATION_FAILED",
        "Image generation or download failed. Check the browser session and try again.",
        { cause: error },
      );
    }
  }

  async shutdown(): Promise<void> {
    if (!this.shutdownPromise) {
      this.closing = true;
      this.shutdownPromise = Promise.allSettled(
        (["chatgpt", "gemini"] as const).map((profile) => this.close(profile)),
      ).then(() => undefined);
    }
    await this.shutdownPromise;
  }

  private async launchProfile(
    profile: BrowserProfile,
    profilePath: string,
    managed: ManagedProfile,
    executablePath?: string,
    profileName?: string,
  ): Promise<void> {
    let context: BrowserContext | undefined;
    try {
      context = await this.launchContext(profilePath, {
        headless: false,
        args: [
          "--start-maximized",
          ...(profileName ? [`--profile-directory=${profileName}`] : []),
        ],
        viewport: null,
        slowMo: 100,
        acceptDownloads: true,
        timeout: 30_000,
        ...(executablePath ? { executablePath } : {}),
      });
      if (this.closing) {
        await context.close();
        throw new BrowserManagerError(
          "WORKER_SHUTTING_DOWN",
          "Worker is shutting down.",
        );
      }

      managed.context = context;
      managed.state = "connected";
      context.on("close", () => {
        if (managed.context === context) {
          managed.context = undefined;
          managed.automationPage = undefined;
          managed.profilePath = undefined;
          managed.state = "closed";
        }
      });

      const browser = context.browser();
      browser?.on("disconnected", () => {
        if (managed.context === context) {
          managed.context = undefined;
          managed.automationPage = undefined;
          managed.profilePath = undefined;
          managed.state = "disconnected";
        }
      });

      const url =
        profile === "chatgpt"
          ? "https://chatgpt.com/"
          : "https://gemini.google.com/app";
      const page =
        context.pages().find((candidate) => {
          try {
            return candidate.url() === "about:blank";
          } catch {
            return false;
          }
        }) ?? (await context.newPage());
      managed.automationPage = page;
      await page.goto(url, { waitUntil: "domcontentloaded" });
    } catch (error) {
      if (context) {
        try {
          await context.close();
        } catch {
          // Preserve the startup error while still attempting to release the context.
        }
      }
      managed.context = undefined;
      managed.automationPage = undefined;
      managed.profilePath = undefined;
      managed.state = this.closing ? "closed" : "failed";
      if (error instanceof BrowserManagerError) {
        throw error;
      }
      throw new BrowserManagerError(
        "BROWSER_START_FAILED",
        "The selected browser profile could not be opened. Close all windows of that browser and try again.",
        { cause: error },
      );
    }
  }

  private async closeProfile(managed: ManagedProfile): Promise<void> {
    if (managed.startup) {
      try {
        await managed.startup;
      } catch {
        // A failed startup leaves no usable context to close.
      }
    }

    const context = managed.context;
    if (context) {
      try {
        await context.close();
      } finally {
        if (managed.context === context) {
          managed.context = undefined;
          managed.automationPage = undefined;
          managed.profilePath = undefined;
          managed.state = "closed";
        }
      }
    } else if (managed.state !== "failed" && managed.state !== "disconnected") {
      managed.automationPage = undefined;
      managed.profilePath = undefined;
      managed.state = "closed";
    }
  }

  private normalizeForComparison(profilePath: string): string {
    const normalizedPath = resolve(profilePath);
    return process.platform === "win32"
      ? normalizedPath.toLowerCase()
      : normalizedPath;
  }

  private getOrCreateProfile(profile: BrowserProfile): ManagedProfile {
    let managed = this.profiles.get(profile);
    if (!managed) {
      managed = { state: "not-started" };
      this.profiles.set(profile, managed);
    }
    return managed;
  }
}
