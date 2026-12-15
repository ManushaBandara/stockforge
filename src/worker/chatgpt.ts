import type { Locator, Page } from "playwright";

const IMAGE_TIMEOUT = 180_000;
const MIN_IMAGE_SIZE = 20 * 1024;

export async function findVisibleComposer(page: Page): Promise<Locator> {
  const selectors = [
    "#prompt-textarea",
    "textarea[placeholder]",
    '[contenteditable="true"][data-placeholder]',
    '[contenteditable="true"][role="textbox"]',
    '[contenteditable="true"]',
  ];

  for (const selector of selectors) {
    const candidates = page.locator(selector);
    const count = await candidates.count();

    for (let index = 0; index < count; index++) {
      const candidate = candidates.nth(index);

      if (await candidate.isVisible()) {
        return candidate;
      }
    }
  }

  throw new Error("ChatGPT prompt composer was not found.");
}

export async function sendPrompt(page: Page, prompt: string): Promise<void> {
  if (!prompt.trim()) {
    throw new Error("Image generation prompt is empty.");
  }

  const composer = await findVisibleComposer(page);

  await composer.fill(prompt);

  const sendButtons = [
    page.locator('button[data-testid="send-button"]'),
    page.getByRole("button", { name: /^send prompt$/i }),
    page.getByRole("button", { name: /^send$/i }),
  ];

  for (const button of sendButtons) {
    if (
      (await button.count()) > 0 &&
      (await button.last().isVisible()) &&
      (await button.last().isEnabled())
    ) {
      await button.last().click();
      return;
    }
  }

  await composer.press("Enter");
}

export async function detectHumanVerification(page: Page): Promise<void> {
  const currentUrl = page.url();

  if (/challenge|captcha|verify/i.test(currentUrl)) {
    throw new Error(
      "ChatGPT requires human verification. Complete it manually and restart the job.",
    );
  }

  const bodyText = await page
    .locator("body")
    .innerText()
    .catch(() => "");

  if (
    /verify (that )?you are human|human verification|captcha|unusual activity|security verification/i.test(
      bodyText,
    )
  ) {
    throw new Error(
      "ChatGPT requires human verification. Complete it manually and restart the job.",
    );
  }
}

export async function waitForGeneratedImage(
  page: Page,
  previousImageSources: Set<string>,
): Promise<Locator> {
  const deadline = Date.now() + IMAGE_TIMEOUT;
  const images = page.locator('img[alt^="Generated image" i]');

  while (Date.now() < deadline) {
    await detectHumanVerification(page);

    const count = await images.count();

    for (let index = count - 1; index >= 0; index--) {
      const image = images.nth(index);

      if (!(await image.isVisible())) {
        continue;
      }

      const source = await image.evaluate(
        (element: HTMLImageElement) => element.currentSrc || element.src,
      );

      if (!source || previousImageSources.has(source)) {
        continue;
      }

      const isReady = await image.evaluate(
        (element: HTMLImageElement) =>
          element.complete &&
          element.naturalWidth >= 256 &&
          element.naturalHeight >= 256,
      );

      if (isReady) {
        return image;
      }
    }

    await page.waitForTimeout(1_000);
  }

  throw new Error(
    `Timed out waiting for ChatGPT to generate an image (${IMAGE_TIMEOUT / 1000}s).`,
  );
}

async function readImageSource(
  page: Page,
  source: string,
): Promise<Uint8Array> {
  if (source.startsWith("data:image/")) {
    const match = source.match(/^data:image\/[^;,]+;base64,(.+)$/s);

    if (!match) {
      throw new Error("Generated image has an invalid data URL.");
    }

    return new Uint8Array(Buffer.from(match[1], "base64"));
  }

  if (source.startsWith("blob:")) {
    const base64 = await page.evaluate(async (url) => {
      const response = await fetch(url);

      if (!response.ok) {
        throw new Error("Failed to read generated image blob.");
      }

      const blob = await response.blob();

      return await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();

        reader.onload = () => {
          const result = reader.result;

          if (typeof result !== "string") {
            reject(new Error("Failed to convert image blob."));
            return;
          }

          resolve(result.split(",")[1]);
        };

        reader.onerror = () => reject(new Error("Failed to read image blob."));

        reader.readAsDataURL(blob);
      });
    }, source);

    return new Uint8Array(Buffer.from(base64, "base64"));
  }

  if (/^https?:\/\//i.test(source)) {
    const response = await page.request.get(source);

    if (!response.ok()) {
      throw new Error(
        `Failed to download generated image (${response.status()}).`,
      );
    }

    return new Uint8Array(await response.body());
  }

  throw new Error("Unsupported generated image source.");
}

export async function downloadGeneratedImage(
  page: Page,
  image: Locator,
): Promise<Uint8Array> {
  // Prefer the generated image's direct source.
  const source = await image.evaluate(
    (element: HTMLImageElement) => element.currentSrc || element.src,
  );

  try {
    return await readImageSource(page, source);
  } catch (sourceError) {
    // Fall back to ChatGPT's download button.
    const downloadButtons = page.locator(
      'button[aria-label*="Download" i], button[data-testid*="download" i]',
    );

    const count = await downloadButtons.count();

    for (let index = count - 1; index >= 0; index--) {
      const button = downloadButtons.nth(index);

      if (!(await button.isVisible()) || !(await button.isEnabled())) {
        continue;
      }

      try {
        const downloadPromise = page.waitForEvent("download", {
          timeout: 15_000,
        });

        await button.click();

        const download = await downloadPromise;
        const stream = await download.createReadStream();

        if (!stream) {
          throw new Error("Failed to read downloaded image.");
        }

        const chunks: Buffer[] = [];

        for await (const chunk of stream) {
          chunks.push(Buffer.from(chunk));
        }

        return new Uint8Array(Buffer.concat(chunks));
      } catch {
        // Try another available download button.
      }
    }

    throw new Error(
      `Unable to retrieve generated image: ${
        sourceError instanceof Error ? sourceError.message : String(sourceError)
      }`,
    );
  }
}

export function validateImage(bytes: Uint8Array): "png" | "jpeg" | "webp" {
  if (bytes.length < MIN_IMAGE_SIZE) {
    throw new Error(`Generated image is too small (${bytes.length} bytes).`);
  }

  const isPng =
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47;

  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;

  const isWebp =
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50;

  if (isPng) return "png";
  if (isJpeg) return "jpeg";
  if (isWebp) return "webp";

  throw new Error("Generated image has an unsupported or invalid file format.");
}
