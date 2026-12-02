import { mkdir } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";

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
    args?: string[];
    executablePath?: string;
    channel?: "chrome" | "msedge";
  },
) => Promise<BrowserContext>;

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

      const images =
        profile === "chatgpt"
          ? page.locator('[data-message-author-role="assistant"] img')
          : page.locator("model-response img, .response-container img");
      const imageCount = await images.count();
      const composer = page.getByRole("textbox").last();
      await composer.waitFor({ state: "visible", timeout: 30_000 });
      await composer.fill(prompt);
      await composer.press("Enter");
      const generatedImage = images.last();
      await page.waitForFunction(
        ({ selector, previousCount }) =>
          document.querySelectorAll(selector).length > previousCount,
        {
          selector:
            profile === "chatgpt"
              ? '[data-message-author-role="assistant"] img'
              : "model-response img, .response-container img",
          previousCount: imageCount,
        },
        { timeout: 180_000 },
      );
      await generatedImage.waitFor({ state: "visible", timeout: 20_000 });
      await generatedImage.click();

      const downloadButton = page
        .getByRole("button", { name: /download/i })
        .last();
      await downloadButton.waitFor({ state: "visible", timeout: 20_000 });
      await mkdir(downloadDirectory, { recursive: true });
      const downloadPromise = page.waitForEvent("download", {
        timeout: 45_000,
      });
      await onProgress?.("downloading");
      await downloadButton.click();
      const download = await downloadPromise;
      const extension = extname(download.suggestedFilename()) || ".png";
      const safeExtension = /^\.[a-z0-9]{2,5}$/i.test(extension)
        ? extension
        : ".png";
      const filePath = join(
        downloadDirectory,
        `${basename(profile)}-${crypto.randomUUID()}${safeExtension}`,
      );
      await download.saveAs(filePath);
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
        ...(profileName
          ? { args: [`--profile-directory=${profileName}`] }
          : {}),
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
