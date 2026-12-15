// @vitest-environment node
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { CodecLoadError, codecLoaders } from "./codec-loaders";

it("retries PNG decoder initialization after a failed fetch", async () => {
  const require = createRequire(import.meta.url);
  const bytes = await readFile(require.resolve("@jsquash/png/codec/pkg/squoosh_png_bg.wasm"));
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(
      new Response(bytes, { headers: { "Content-Type": "application/wasm" } }),
    );
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const decode = async () => (await codecLoaders.loadPng()).decode(new Uint8Array(png).buffer);
  try {
    await expect(decode()).rejects.toThrow("offline");
    await expect(decode()).resolves.toMatchObject({ width: 1, height: 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  } finally {
    fetchSpy.mockRestore();
  }
});

it("retries the image WASM loader after a failed fetch", async () => {
  const require = createRequire(import.meta.url);
  const bytes = await readFile(require.resolve("@jsquash/oxipng/codec/pkg/squoosh_oxipng_bg.wasm"));
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(
      new Response(bytes, { headers: { "Content-Type": "application/wasm" } }),
    );
  try {
    await expect(codecLoaders.loadOxipng()).rejects.toBeInstanceOf(CodecLoadError);
    const codec = await codecLoaders.loadOxipng();
    await expect(codecLoaders.loadOxipng()).resolves.toBe(codec);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  } finally {
    fetchSpy.mockRestore();
  }
});
