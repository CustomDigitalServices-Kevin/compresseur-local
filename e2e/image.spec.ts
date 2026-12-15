import { expect, test } from "@playwright/test";
import { stat } from "node:fs/promises";
import { ensureFixtures } from "./fixtures";
import {
  addFile,
  decodeInBrowser,
  downloadResult,
  gainPercent,
  openApp,
  selectLevel,
  sniffFormat,
  waitForEstimate,
} from "./helpers";

test.describe("image codec recovery", () => {
  test.use({ serviceWorkers: "block" });

  test("retries MozJPEG in the same worker after the encoder download fails", async ({
    page,
    context,
  }) => {
    const fixtures = await ensureFixtures();
    let offline = true;
    let blocked = 0;
    let retried = 0;
    await context.route("**/mozjpeg_enc-*.wasm", async (route) => {
      if (offline) {
        blocked += 1;
        await route.abort();
      } else {
        retried += 1;
        await route.continue();
      }
    });
    await openApp(page);
    await addFile(page, fixtures.jpeg);
    const ready = page.locator(".btn-download:enabled");
    await expect(ready).toHaveCount(1);
    expect(blocked).toBeGreaterThan(0);
    const fallbacks: string[] = [];
    page.on("console", (message) => {
      if (message.text().includes("falling back to the native canvas codec")) {
        fallbacks.push(message.text());
      }
    });
    offline = false;
    await addFile(page, fixtures.jpeg);
    await expect(ready).toHaveCount(2);
    expect(retried).toBeGreaterThan(0);
    expect(fallbacks).toEqual([]);
    await expect(page.locator(".file-card").last().locator(".level-size")).toHaveCount(3);
  });
});

test.describe("image compression", () => {
  test("shows a visible outline on the dropzone when tabbing to the file input", async ({
    page,
  }) => {
    await openApp(page);
    await page.getByTestId("locale-toggle").focus();
    await page.keyboard.press("Tab");
    await expect(page.locator('input[type="file"]')).toBeFocused();
    await expect(page.getByTestId("dropzone")).toHaveCSS("outline-style", "solid");
    await expect(page.getByTestId("dropzone")).toHaveCSS("outline-width", "2px");
  });

  test("compresses a real JPEG photo and the output decodes in the browser", async ({ page }) => {
    const fixtures = await ensureFixtures();
    const before = (await stat(fixtures.jpeg)).size;

    await openApp(page);
    await addFile(page, fixtures.jpeg);
    await waitForEstimate(page, "maximum");
    await selectLevel(page, "maximum");

    const output = await downloadResult(page);
    const gain = gainPercent(before, output.bytes.length);
    console.log(
      `[e2e] JPEG maximum: ${String(before)} -> ${String(output.bytes.length)} bytes (${gain.toFixed(1)}% gain), name=${output.name}, format=${sniffFormat(output.bytes)}`,
    );

    expect(sniffFormat(output.bytes)).toBe("jpeg");
    expect(output.name).toBe("photo-min.jpg");
    expect(output.bytes.length).toBeLessThan(before);
    expect(gain).toBeGreaterThan(0);

    const decoded = await decodeInBrowser(page, output.bytes);
    // The maximum preset caps the longest side at 1920 (source is 2400x1600).
    expect(decoded.width).toBe(1920);
    expect(decoded.height).toBe(1280);
  });

  test("honors the maximum dimension when a quality 100 JPEG grows", async ({ page }) => {
    const { jpeg } = await ensureFixtures();
    const before = (await stat(jpeg)).size;
    await openApp(page);
    await addFile(page, jpeg);
    await waitForEstimate(page, "balanced");
    await page.locator(".advanced summary").click();
    await page.locator('.advanced input[max="100"]').fill("100");
    await page.locator('.advanced input[min="16"]').fill("2304");
    await page.locator(".adv-actions .btn-primary").click();
    await waitForEstimate(page, "balanced");
    const output = await downloadResult(page);
    expect(sniffFormat(output.bytes)).toBe("jpeg");
    expect(await decodeInBrowser(page, output.bytes)).toEqual({ width: 2304, height: 1536 });
    expect(output.bytes.length).toBeGreaterThan(before);
  });

  test("compresses a real PNG photo and the output decodes in the browser", async ({ page }) => {
    const fixtures = await ensureFixtures();
    const before = (await stat(fixtures.png)).size;

    await openApp(page);
    await addFile(page, fixtures.png);
    await waitForEstimate(page, "maximum");
    await selectLevel(page, "maximum");

    const output = await downloadResult(page);
    const format = sniffFormat(output.bytes);
    const gain = gainPercent(before, output.bytes.length);
    console.log(
      `[e2e] PNG maximum: ${String(before)} -> ${String(output.bytes.length)} bytes (${gain.toFixed(1)}% gain), name=${output.name}, format=${format}`,
    );

    // PNG at maximum is re-encoded to lossy WebP (plan.ts selectOutputMime),
    // so the download must be named .webp -- not .png with WebP bytes inside.
    expect(format).toBe("webp");
    expect(output.name).toBe("photo-min.webp");
    expect(output.bytes.length).toBeLessThan(before);
    expect(gain).toBeGreaterThan(0);

    const decoded = await decodeInBrowser(page, output.bytes);
    expect(decoded.width).toBe(1920);
    expect(decoded.height).toBe(1280);
  });

  test("keeps PNG lossless at the light level", async ({ page }) => {
    const fixtures = await ensureFixtures();
    const before = (await stat(fixtures.png)).size;

    await openApp(page);
    await addFile(page, fixtures.png);
    await waitForEstimate(page, "light");
    await selectLevel(page, "light");

    const output = await downloadResult(page);
    const gain = gainPercent(before, output.bytes.length);
    console.log(
      `[e2e] PNG light: ${String(before)} -> ${String(output.bytes.length)} bytes (${gain.toFixed(1)}% gain), format=${sniffFormat(output.bytes)}`,
    );

    expect(sniffFormat(output.bytes)).toBe("png");
    expect(output.name).toBe("photo-min.png");
    const decoded = await decodeInBrowser(page, output.bytes);
    // Lossless path: full resolution preserved.
    expect(decoded.width).toBe(2400);
    expect(decoded.height).toBe(1600);
  });
});
