import { describe, expect, it } from "vitest";
import { createImageEngine } from "./canvas-engine";
import type { EncodePlan, RasterCodec, SourceDimensions } from "./raster-codec";
import type { CompressionProfile } from "../../core/types";
import { computeGain, extrapolateByArea } from "./plan";

// A deterministic stand-in for the pixel codec: it models a real encoder well
// enough to test the ENGINE's orchestration (resize decision, quality mapping,
// gain math, sampling extrapolation) without pixels. happy-dom cannot encode
// (getContext('2d') is null, convertToBlob returns 0 bytes), so the pixel-level
// "PNG really becomes a smaller file" guarantee is proven by the browser E2E
// suite (T5), exactly as the convertisseur does for its canvas.ts.
function fakeCodec(
  source: SourceDimensions,
  bytesPerPixel = 0.1,
  fallbackMime?: string,
): {
  codec: RasterCodec;
  plans: EncodePlan[];
} {
  const plans: EncodePlan[] = [];
  const codec: RasterCodec = {
    reencode(_data, _mime, planFor) {
      const plan = planFor(source);
      plans.push(plan);
      const area = plan.targetWidth * plan.targetHeight;
      const quality = plan.quality ?? 1;
      const size = Math.max(1, Math.round(area * quality * bytesPerPixel));
      return Promise.resolve(
        new Blob([new Uint8Array(size)], { type: fallbackMime ?? plan.mimeType }),
      );
    },
  };
  return { codec, plans };
}

function fileOf(sizeBytes: number, name: string, type: string): File {
  const data = new Uint8Array(sizeBytes);
  data.set(type === "image/png" ? [137, 80, 78, 71, 13, 10, 26, 10] : [255, 216, 255]);
  return new File([data], name, { type });
}

const maximum: CompressionProfile = { level: "maximum", imageQuality: 55, maxDimension: 1920 };
const light: CompressionProfile = { level: "light", imageQuality: 85 };

describe("image engine (compress)", () => {
  it("rejects animation before invoking the raster codec on both paths", async () => {
    const { codec, plans } = fakeCodec({ width: 100, height: 100 });
    const engine = createImageEngine({ codec, sampleThreshold: 10 });
    const file = new File(["RIFF0000WEBPANMF", new Uint8Array(4)], "movie.webp");
    await expect(engine.compress(file, light)).rejects.toMatchObject({ code: "animated-image" });
    await expect(engine.estimate?.(file, light)).rejects.toMatchObject({ code: "animated-image" });
    expect(plans).toHaveLength(0);
  });

  it("uses PNG bytes despite a JPEG name and MIME for exact and sampled plans", async () => {
    const { codec, plans } = fakeCodec({ width: 100, height: 100 });
    const engine = createImageEngine({ codec, sampleThreshold: 10 });
    const file = new File([fileOf(4000, "logo.png", "image/png")], "logo.jpg", {
      type: "image/jpeg",
    });
    await engine.compress(file, light);
    await engine.estimate?.(file, light);
    expect(plans.map((plan) => plan.mimeType)).toEqual(["image/png", "image/png"]);
    expect(plans.every((plan) => plan.quality === undefined)).toBe(true);
  });

  it("keeps PNG at stronger levels when the original format is requested", async () => {
    const { codec, plans } = fakeCodec({ width: 100, height: 100 });
    const engine = createImageEngine({ codec });
    await engine.compress(fileOf(4000, "logo.png", "image/png"), {
      ...maximum,
      convertFormat: "original",
    });
    expect(plans[0]?.mimeType).toBe("image/png");
  });

  it.each(["compress", "estimate"] as const)(
    "rejects a PNG fallback for an explicit AVIF conversion during %s",
    async (operation) => {
      const { codec, plans } = fakeCodec({ width: 2400, height: 1600 }, 0.1, "image/png");
      const engine = createImageEngine({ codec, sampleThreshold: 10 });
      const file = fileOf(4000, "photo.jpg", "image/jpeg");
      await expect(
        engine[operation]?.(file, { ...light, convertFormat: "avif" }),
      ).rejects.toMatchObject({ code: "output-format-unavailable" });
      expect(plans[0]?.mimeType).toBe("image/avif");
    },
  );

  it("keeps the original AVIF when the native fallback outputs PNG", async () => {
    const file = new File(["0000ftypavif", new Uint8Array(2000)], "photo.avif");
    const { codec } = fakeCodec({ width: 100, height: 100 }, 0.1, "image/png");
    const engine = createImageEngine({ codec });
    const result = await engine.compress(file, { ...maximum, convertFormat: "original" });
    expect(result.blob.type).toBe("image/avif");
    expect(await result.blob.arrayBuffer()).toEqual(await file.arrayBuffer());
  });

  it.each(["compress", "estimate"] as const)(
    "rejects a PNG fallback when resizing an AVIF in its original format during %s",
    async (operation) => {
      const file = new File(["0000ftypavif", new Uint8Array(2000)], "photo.avif");
      const { codec, plans } = fakeCodec({ width: 2400, height: 1600 }, 0.1, "image/png");
      const engine = createImageEngine({ codec, sampleThreshold: 10 });
      await expect(
        engine[operation]?.(file, { ...maximum, maxDimension: 600, convertFormat: "original" }),
      ).rejects.toMatchObject({ code: "resize-unavailable" });
      expect(plans[0]).toMatchObject({
        mimeType: "image/avif",
        targetWidth: 600,
        targetHeight: 400,
      });
    },
  );

  it("returns original bytes for a larger same-format result and signs conversion growth", async () => {
    const { codec } = fakeCodec({ width: 100, height: 100 });
    const engine = createImageEngine({ codec });
    const file = fileOf(100, "tiny.png", "image/png");
    const kept = await engine.compress(file, light);
    expect(kept.gainPercent).toBe(0);
    expect(kept.bytesAfter).toBe(100);
    expect(await kept.blob.arrayBuffer()).toEqual(await file.arrayBuffer());
    const converted = await engine.compress(file, { ...light, convertFormat: "jpeg" });
    expect(converted.blob.type).toBe("image/jpeg");
    expect(converted.bytesAfter).toBe(850);
    expect(converted.gainPercent).toBe(-750);
  });

  it("keeps a larger resized JPEG and reports its growth for exact and sampled results", async () => {
    const { codec, plans } = fakeCodec({ width: 3840, height: 2400 });
    const engine = createImageEngine({ codec, sampleThreshold: 10 });
    const file = fileOf(500_000, "photo.jpg", "image/jpeg");
    const profile = { ...maximum, imageQuality: 100, maxDimension: 3200 };
    const result = await engine.compress(file, profile);
    expect(plans[0]).toMatchObject({ targetWidth: 3200, targetHeight: 2000, quality: 1 });
    expect(result.blob.size).toBe(640_000);
    expect(result.gainPercent).toBeCloseTo(-28);
    const estimate = await engine.estimate?.(file, profile);
    expect(estimate?.sampled).toBe(true);
    expect(estimate?.bytesAfter).toBe(result.blob.size);
    expect(estimate?.gainPercent).toBeCloseTo(-28);
  });

  it("really shrinks a source file and reports the gain", async () => {
    const { codec, plans } = fakeCodec({ width: 800, height: 600 });
    const engine = createImageEngine({ codec });
    const result = await engine.compress(fileOf(200_000, "photo.jpg", "image/jpeg"), maximum);

    expect(result.isEstimate).toBe(false);
    expect(result.sampled).toBe(false);
    expect(result.bytesBefore).toBe(200_000);
    expect(result.bytesAfter).toBeLessThan(result.bytesBefore);
    expect(result.bytesAfter).toBe(Math.round(800 * 600 * 0.55 * 0.1));
    expect(result.gainPercent).toBeCloseTo(computeGain(200_000, result.bytesAfter));
    expect(plans[0]?.mimeType).toBe("image/jpeg");
    expect(plans[0]?.quality).toBeCloseTo(0.55);
    expect(plans[0]).toMatchObject({ targetWidth: 800, targetHeight: 600 });
  });

  it("produces a smaller output at maximum than at light for the same source", async () => {
    const source = { width: 800, height: 600 };
    const strong = await createImageEngine({ codec: fakeCodec(source).codec }).compress(
      fileOf(200_000, "photo.jpg", "image/jpeg"),
      maximum,
    );
    const gentle = await createImageEngine({ codec: fakeCodec(source).codec }).compress(
      fileOf(200_000, "photo.jpg", "image/jpeg"),
      light,
    );
    expect(strong.bytesAfter).toBeLessThan(gentle.bytesAfter);
  });

  it("applies the maxDimension cap when the source is larger", async () => {
    const { codec, plans } = fakeCodec({ width: 800, height: 600 });
    const engine = createImageEngine({ codec });
    await engine.compress(fileOf(200_000, "photo.jpg", "image/jpeg"), {
      level: "maximum",
      imageQuality: 55,
      maxDimension: 400,
    });
    expect(plans[0]).toMatchObject({ targetWidth: 400, targetHeight: 300 });
  });

  it("re-encodes to the requested convertFormat", async () => {
    const { codec, plans } = fakeCodec({ width: 100, height: 100 });
    const engine = createImageEngine({ codec });
    await engine.compress(fileOf(50_000, "icon.png", "image/png"), {
      level: "balanced",
      imageQuality: 75,
      convertFormat: "webp",
    });
    expect(plans[0]?.mimeType).toBe("image/webp");
  });

  it("plans a lossless png output (no quality) for a png source at light", async () => {
    const { codec, plans } = fakeCodec({ width: 100, height: 100 });
    const engine = createImageEngine({ codec });
    await engine.compress(fileOf(50_000, "icon.png", "image/png"), light);
    expect(plans[0]?.mimeType).toBe("image/png");
    expect(plans[0]?.quality).toBeUndefined();
  });

  it("plans a lossy webp output for a png source at the stronger levels", async () => {
    const { codec, plans } = fakeCodec({ width: 100, height: 100 });
    const engine = createImageEngine({ codec });
    await engine.compress(fileOf(50_000, "icon.png", "image/png"), {
      level: "balanced",
      imageQuality: 75,
      maxDimension: 2560,
    });
    expect(plans[0]?.mimeType).toBe("image/webp");
    expect(plans[0]?.quality).toBeCloseTo(0.75);
  });
});

describe("image engine (estimate)", () => {
  it("returns an exact result for files under the threshold", async () => {
    const { codec } = fakeCodec({ width: 800, height: 600 });
    const engine = createImageEngine({ codec });
    const result = await engine.estimate?.(fileOf(200_000, "photo.jpg", "image/jpeg"), maximum);
    expect(result?.isEstimate).toBe(false);
    expect(result?.sampled).toBe(false);
  });

  it("samples a down-scaled copy and extrapolates by area for large files", async () => {
    const source = { width: 4000, height: 3000 };
    const { codec } = fakeCodec(source);
    const engine = createImageEngine({ codec, sampleThreshold: 10 });
    const result = await engine.estimate?.(fileOf(300_000, "huge.jpg", "image/jpeg"), maximum);

    expect(result?.isEstimate).toBe(true);
    expect(result?.sampled).toBe(true);
    // sample capped to 1000px -> 1000x750 (area 750000), q0.55 -> 41250 bytes.
    const sampleAfter = Math.round(1000 * 750 * 0.55 * 0.1);
    expect(result?.blob.size).toBe(sampleAfter);
    // extrapolated to the real target (1920x1440, area 2764800).
    const expectedFull = extrapolateByArea(sampleAfter, 1000 * 750, 1920 * 1440);
    expect(result?.bytesAfter).toBe(expectedFull);
    expect(result?.bytesBefore).toBe(300_000);
    expect(result?.gainPercent).toBeCloseTo(computeGain(300_000, expectedFull));
  });
});
