import type { CompressionEngine } from "../../core/engine";
import { CompressionError } from "../../core/types";
import type { CompressionProfile, CompressionResult } from "../../core/types";
import type { ImageSourceFormat } from "./plan";
import type { EncodePlan, RasterCodec, SourceDimensions } from "./raster-codec";
import {
  computeGain,
  computeTargetDimensions,
  extrapolateByArea,
  imageSourceFormat,
  qualityToUnit,
  selectOutputMime,
} from "./plan";

// Image engine orchestration: profile -> encode plan (format, dimensions,
// quality), real compression via a RasterCodec, and the sampled-estimate path
// for large files. The pixel work is entirely behind the RasterCodec seam:
// production wires the jSquash WASM codecs with a native-canvas fallback (see
// module.ts), tests inject a deterministic fake.

/** Above this size, estimate() samples a down-scaled copy and extrapolates. */
export const DEFAULT_SAMPLE_THRESHOLD = 50 * 1024 * 1024;
/** Longest side of the sample compressed during a large-file estimate. */
export const SAMPLE_MAX_DIMENSION = 1000;

export interface ImageEngineDeps {
  codec: RasterCodec;
  /** Overridable so tests can trigger the sampling path on small fixtures. */
  sampleThreshold?: number;
}

function buildPlan(
  format: ImageSourceFormat,
  profile: CompressionProfile,
  maxDimension: number | undefined,
  captured: { dims: SourceDimensions | null },
): (dims: SourceDimensions) => EncodePlan {
  const mimeType = selectOutputMime(format, profile.convertFormat, profile.level);
  const quality = qualityToUnit(profile.imageQuality);
  return (dims) => {
    captured.dims = dims;
    const target = computeTargetDimensions(dims, maxDimension);
    const base = { targetWidth: target.width, targetHeight: target.height, mimeType };
    // A png output is lossless (Oxipng): omit quality so codecs take their
    // lossless path instead of a meaningless lossy parameter.
    return mimeType === "image/png" ? base : { ...base, quality };
  };
}

function checkOutputFormat(profile: CompressionProfile, output: Blob): void {
  const format = profile.convertFormat;
  if (format !== undefined && format !== "original" && output.type !== `image/${format}`) {
    throw new CompressionError("output-format-unavailable", `Cannot encode ${format}`);
  }
}

function keepOriginalOnFormatChange(profile: CompressionProfile, resized: boolean): boolean {
  if (profile.convertFormat !== "original") return false;
  if (resized) {
    throw new CompressionError("resize-unavailable", "Cannot resize in the original format");
  }
  return true;
}

async function compressReal(
  codec: RasterCodec,
  file: File,
  profile: CompressionProfile,
): Promise<CompressionResult> {
  const data = await file.arrayBuffer();
  const captured: { dims: SourceDimensions | null } = { dims: null };
  const format = imageSourceFormat(data);
  const sourceMime = `image/${format}`;
  const encoded = await codec.reencode(
    data,
    sourceMime,
    buildPlan(format, profile, profile.maxDimension, captured),
  );
  checkOutputFormat(profile, encoded);
  const resized =
    captured.dims !== null &&
    profile.maxDimension !== undefined &&
    Math.max(captured.dims.width, captured.dims.height) > profile.maxDimension;
  const blob =
    (!resized && encoded.type === sourceMime && encoded.size > file.size) ||
    (encoded.type !== sourceMime && keepOriginalOnFormatChange(profile, resized))
      ? new Blob([data], { type: sourceMime })
      : encoded;
  const bytesBefore = file.size;
  const bytesAfter = blob.size;
  return {
    bytesBefore,
    bytesAfter,
    gainPercent: computeGain(bytesBefore, bytesAfter),
    blob,
    isEstimate: false,
    sampled: false,
  };
}

async function estimateSampled(
  codec: RasterCodec,
  file: File,
  profile: CompressionProfile,
): Promise<CompressionResult> {
  const data = await file.arrayBuffer();
  const captured: { dims: SourceDimensions | null } = { dims: null };
  // Compress a small sample: cap the sample to SAMPLE_MAX_DIMENSION, but never
  // below any tighter maxDimension the profile already asks for.
  const sampleCap =
    profile.maxDimension === undefined
      ? SAMPLE_MAX_DIMENSION
      : Math.min(SAMPLE_MAX_DIMENSION, profile.maxDimension);
  const format = imageSourceFormat(data);
  const sourceMime = `image/${format}`;
  const sampleBlob = await codec.reencode(
    data,
    sourceMime,
    buildPlan(format, profile, sampleCap, captured),
  );
  checkOutputFormat(profile, sampleBlob);

  const source = captured.dims;
  const bytesBefore = file.size;
  if (source === null) {
    // The codec never reported dimensions (should not happen); fall back to the
    // measured sample size as a conservative estimate rather than inventing one.
    return {
      bytesBefore,
      bytesAfter: sampleBlob.size,
      gainPercent: computeGain(bytesBefore, sampleBlob.size),
      blob: sampleBlob,
      isEstimate: true,
      sampled: true,
    };
  }

  const sampleDims = computeTargetDimensions(source, sampleCap);
  const targetDims = computeTargetDimensions(source, profile.maxDimension);
  const projected = extrapolateByArea(
    sampleBlob.size,
    sampleDims.width * sampleDims.height,
    targetDims.width * targetDims.height,
  );
  const resized = targetDims.width !== source.width || targetDims.height !== source.height;
  const bytesAfter =
    sampleBlob.type !== sourceMime && keepOriginalOnFormatChange(profile, resized)
      ? bytesBefore
      : sampleBlob.type === sourceMime && !resized
        ? Math.min(bytesBefore, projected)
        : projected;
  return {
    bytesBefore,
    bytesAfter,
    gainPercent: computeGain(bytesBefore, bytesAfter),
    blob: sampleBlob,
    isEstimate: true,
    sampled: true,
  };
}

export function createImageEngine(deps: ImageEngineDeps): CompressionEngine {
  const threshold = deps.sampleThreshold ?? DEFAULT_SAMPLE_THRESHOLD;
  return {
    compress: (file, profile) => compressReal(deps.codec, file, profile),
    estimate: (file, profile) =>
      file.size > threshold
        ? estimateSampled(deps.codec, file, profile)
        : compressReal(deps.codec, file, profile),
  };
}
