import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unzipSync } from "fflate";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { EstimateRunInput } from "../core/estimator";
import { SAMPLE_THRESHOLD } from "../core/estimator";
import { LOCALE_STORAGE_KEY } from "../i18n/messages";
import { CompressionError, EngineNotRegisteredError } from "../core/types";
import type { CompressionResult } from "../core/types";
import { CompressionQueue } from "./CompressionQueue";
import {
  fakeRunner,
  levelSizedRunner,
  pngFile,
  renderWithLocale,
  resultOf,
  unknownFile,
} from "./test-utils";

// Downloads: jsdom/happy-dom cannot follow an <a download> click, so the two
// browser APIs the download path calls are observed directly.
let clickedAnchors: HTMLAnchorElement[] = [];
let downloadedBlobs: Blob[] = [];

beforeEach(() => {
  clickedAnchors = [];
  downloadedBlobs = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    if (blob instanceof Blob) downloadedBlobs.push(blob);
    return "blob:fake";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function mockClick(
    this: HTMLAnchorElement,
  ) {
    clickedAnchors.push(this);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function dropFile(file: File): Promise<void> {
  const input = screen.getByLabelText(/browse files|parcourir/i);
  await userEvent.upload(input, file);
}

function largePng(): File {
  const file = pngFile("grand.png");
  // Exercise the sampling threshold without allocating a 50 MiB fixture.
  Object.defineProperty(file, "size", { value: SAMPLE_THRESHOLD + 1 });
  return file;
}

function pendingResult() {
  let finish: ((result: CompressionResult) => void) | undefined;
  let fail: ((reason: Error) => void) | undefined;
  const promise = new Promise<CompressionResult>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { promise, finish, fail };
}

describe("CompressionQueue journey", () => {
  it("estimates all three levels on drop, then downloads the chosen one", async () => {
    const runner = levelSizedRunner();
    renderWithLocale(<CompressionQueue runner={runner} />);

    expect(screen.getByText(/No files yet/i)).toBeInTheDocument();

    await dropFile(pngFile("photo.png"));

    // Estimates land per level: 3000 / 2000 / 1000 bytes on a 4000-byte input.
    await screen.findByText("2.9 KB");
    await screen.findByText("2 KB");
    await screen.findByText("1000 B");
    expect(screen.getByText("-75%")).toBeInTheDocument();
    await screen.findByText(/Estimates ready/i);

    // Every level was estimated exactly once, without sampling (small file).
    expect(runner.calls.map((call) => call.level).sort()).toEqual(["balanced", "light", "maximum"]);
    expect(runner.calls.every((call: EstimateRunInput) => !call.allowSampling)).toBe(true);

    // Pick "Maximum", then download.
    await userEvent.click(screen.getByRole("radio", { name: /Maximum/i }));
    await userEvent.click(screen.getByRole("button", { name: "Download" }));

    await waitFor(() => {
      expect(clickedAnchors).toHaveLength(1);
    });
    expect(clickedAnchors[0]?.download).toBe("photo-min.png");
    await screen.findByText(/Compressed file downloaded/i);
  });

  it("shows a pending progress bar per level until the estimate lands", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = () => {
        resolve();
      };
    });
    const runner = fakeRunner(async (input): Promise<CompressionResult> => {
      await gate;
      return resultOf(4000, input.level === "maximum" ? 1000 : 2000);
    });
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile());

    // Three indeterminate <progress> elements, one per level, no inline style
    // (gotcha D9: styling comes from the stylesheet only).
    const bars = await screen.findAllByRole("progressbar");
    expect(bars).toHaveLength(3);
    for (const bar of bars) {
      expect(bar.tagName).toBe("PROGRESS");
      expect(bar.hasAttribute("style")).toBe(false);
      expect(bar).not.toHaveAttribute("value");
    }
    expect(screen.getByText(/Estimating savings/i)).toBeInTheDocument();

    release();
    await waitFor(() => {
      expect(screen.queryAllByRole("progressbar")).toHaveLength(0);
    });
  });

  it("labels a sampled estimate and recompresses the whole file at download", async () => {
    // First three calls are the per-level estimates, returned as sampled
    // extrapolations; the fourth is the exact compression run at download.
    let calls = 0;
    const runner = fakeRunner(() => {
      calls += 1;
      return Promise.resolve(
        calls <= 3
          ? resultOf(4000, 1500, { isEstimate: true, sampled: true })
          : resultOf(4000, 1400),
      );
    });
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile("big.png"));

    // Extrapolated numbers are flagged as estimates, one badge per level.
    await waitFor(() => {
      expect(screen.getAllByText("estimate")).toHaveLength(3);
    });
    await screen.findByText(/Estimates ready/i);

    await userEvent.click(screen.getByRole("button", { name: "Download" }));
    await waitFor(() => {
      expect(clickedAnchors).toHaveLength(1);
    });
    // A fourth run happened, with sampling disabled: the downloaded bytes are
    // the whole file, never the sample used for the estimate.
    expect(runner.calls).toHaveLength(4);
    expect(runner.calls[3]?.allowSampling).toBe(false);
  });

  it("blocks ZIP with a reason until every selected estimate is available", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = fakeRunner(async ({ file }) => {
      if (file.name === "slow.png") await gate;
      return resultOf(4000, 1000);
    });
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile("fast.png"));
    await screen.findByText(/Estimates ready/i);
    await dropFile(pngFile("slow.png"));
    await screen.findByText(/Estimating savings/i);
    const zip = screen.getByRole("button", { name: /Download all/i });
    expect(zip).toBeDisabled();
    expect(zip).toHaveAccessibleDescription(/Waiting for all selected results/i);
    release?.();
    await waitFor(() => {
      expect(zip).toBeEnabled();
    });
  });

  it("zips both selected results while an unselected level is pending", async () => {
    const maximum = pendingResult();
    const runner = fakeRunner(({ file, level }) =>
      file.name === "second.png" && level === "maximum"
        ? maximum.promise
        : Promise.resolve(resultOf(file.size, level === "balanced" ? 2000 : 3000)),
    );
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile("first.png"));
    await dropFile(pngFile("second.png"));
    await waitFor(() => {
      expect(screen.getAllByText("2 KB")).toHaveLength(2);
    });
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    const zip = screen.getByRole("button", { name: /Download all/i });
    expect(zip).toBeEnabled();
    await userEvent.click(zip);
    await waitFor(() => {
      expect(clickedAnchors[0]?.download).toBe("compressed.zip");
    });
    const blob = downloadedBlobs[0];
    if (blob === undefined) throw new Error("Missing ZIP blob");
    const entries = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    expect(entries["first-min.png"]).toHaveLength(2000);
    expect(entries["second-min.png"]).toHaveLength(2000);
    maximum.finish?.(resultOf(4000, 1000));
    await screen.findByText("1000 B");
  });

  it("blocks ZIP for a failed selected level until another level is chosen", async () => {
    const runner = fakeRunner(({ level }) =>
      level === "balanced"
        ? Promise.reject(new CompressionError("corrupted-file", "decode failed"))
        : Promise.resolve(resultOf(4000, 1000)),
    );
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile());
    await screen.findByText(/Estimates ready/i);
    const zip = screen.getByRole("button", { name: /Download all/i });
    expect(zip).toBeDisabled();
    expect(zip).toHaveAccessibleDescription(/choose another level/i);
    await userEvent.click(screen.getByRole("radio", { name: /Maximum/i }));
    expect(zip).toBeEnabled();
  });

  async function startPendingZip() {
    const full = pendingResult();
    const runner = fakeRunner(({ file, allowSampling }) => {
      if (file.size <= SAMPLE_THRESHOLD) return Promise.resolve(resultOf(file.size, 1000));
      return allowSampling
        ? Promise.resolve(resultOf(file.size, 2000, { sampled: true, isEstimate: true }))
        : full.promise;
    });
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile("petit.png"));
    await dropFile(largePng());
    const zip = screen.getByRole("button", { name: /Download all/i });
    await waitFor(() => {
      expect(zip).toBeEnabled();
    });
    await userEvent.click(zip);
    await screen.findByText("Preparing ZIP...");
    expect(runner.calls.at(-1)).toMatchObject({
      file: { name: "grand.png" },
      allowSampling: false,
    });
    return { full, runner };
  }

  it("cancels the whole ZIP when the queue is cleared during full compression", async () => {
    const { full, runner } = await startPendingZip();
    await userEvent.click(screen.getByRole("button", { name: "Clear list" }));
    expect(runner.cancelled()).toBe(1);
    await act(async () => {
      full.fail?.(new CompressionError("cancelled", "Queue cleared"));
      await expect(full.promise).rejects.toMatchObject({ code: "cancelled" });
    });
    await dropFile(pngFile("next.png"));
    await screen.findByText(/Estimates ready/i);
    expect(clickedAnchors).toHaveLength(0);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Download all/i })).toBeEnabled();
  });

  it("does not download a ZIP when full compression succeeds after clearing the queue", async () => {
    const { full } = await startPendingZip();
    await userEvent.click(screen.getByRole("button", { name: "Clear list" }));
    await act(async () => {
      full.finish?.(resultOf(SAMPLE_THRESHOLD + 1, 1500));
      await full.promise;
    });
    expect(screen.getByText(/No files yet/i)).toBeInTheDocument();
    expect(clickedAnchors).toHaveLength(0);
    expect(downloadedBlobs).toHaveLength(0);
  });

  it("discards the old ZIP and its failures after removing the last file", async () => {
    const { full, runner } = await startPendingZip();
    await userEvent.click(screen.getByRole("button", { name: "Remove petit.png" }));
    await userEvent.click(screen.getByRole("button", { name: "Remove grand.png" }));
    await dropFile(pngFile("next.png"));
    await screen.findByText(/Estimates ready/i);
    await act(async () => {
      full.fail?.(new CompressionError("corrupted-file", "Failed"));
      await expect(full.promise).rejects.toMatchObject({ code: "corrupted-file" });
    });
    expect(clickedAnchors).toHaveLength(0);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Download all/i })).toBeEnabled();
    expect(runner.cancelled()).toBe(1);
  });

  it.each(["ZIP", "single"])(
    "keeps new estimates pending after an older %s download finishes",
    async (mode) => {
      const full = pendingResult();
      const jpeg = pendingResult();
      const runner = fakeRunner(({ file, allowSampling, profile }) => {
        if (profile.convertFormat === "jpeg") return jpeg.promise;
        return allowSampling
          ? Promise.resolve(resultOf(file.size, 2000, { sampled: true, isEstimate: true }))
          : full.promise;
      });
      renderWithLocale(<CompressionQueue runner={runner} />);
      await dropFile(largePng());
      await screen.findByText(/Estimates ready/i);
      const download = screen.getByRole("button", { name: "Download" });
      await userEvent.click(
        mode === "ZIP" ? screen.getByRole("button", { name: /Download all/i }) : download,
      );
      await userEvent.click(screen.getByText("Advanced settings"));
      await userEvent.selectOptions(screen.getByLabelText(/Image output format/i), "jpeg");
      await userEvent.click(screen.getByRole("button", { name: /Apply and re-estimate/i }));
      await screen.findByText(/Estimating savings/i);
      await act(async () => {
        full.finish?.(resultOf(SAMPLE_THRESHOLD + 1, 1500, { mimeType: "image/webp" }));
        await full.promise;
      });
      expect(clickedAnchors[0]?.download).toBe(
        mode === "ZIP" ? "compressed.zip" : "grand-min.webp",
      );
      expect(download).toBeDisabled();
      expect(screen.getAllByRole("progressbar")).toHaveLength(3);
      jpeg.finish?.(resultOf(SAMPLE_THRESHOLD + 1, 1800, { mimeType: "image/jpeg" }));
      await screen.findByText(/Estimates ready/i);
      await userEvent.click(download);
      expect(clickedAnchors[1]?.download).toBe("grand-min.jpg");
    },
  );

  it.each(["ZIP", "single"])(
    "keeps other levels available after a failed %s compression",
    async (mode) => {
      const runner = fakeRunner(({ file, allowSampling, level }) => {
        if (allowSampling)
          return Promise.resolve(resultOf(file.size, 2000, { sampled: true, isEstimate: true }));
        if (level === "balanced")
          return Promise.reject(new CompressionError("corrupted-file", "Failed"));
        return Promise.resolve(resultOf(file.size, 1000));
      });
      renderWithLocale(<CompressionQueue runner={runner} />);
      await dropFile(largePng());
      await screen.findByText(/Estimates ready/i);
      const download = screen.getByRole("button", { name: "Download" });
      const zip = screen.getByRole("button", { name: /Download all/i });
      await userEvent.click(mode === "ZIP" ? zip : download);
      if (mode === "ZIP") {
        expect(await screen.findByRole("alert")).toHaveTextContent("grand.png");
        expect(download).toBeEnabled();
        expect(zip).toBeEnabled();
      } else {
        await screen.findByText(/Unreadable or corrupted file/i);
        expect(download).toBeDisabled();
        expect(zip).toBeDisabled();
      }
      expect(screen.getAllByRole("radio")).toHaveLength(3);
      await userEvent.click(screen.getByRole("button", { name: "Maximum" }));
      expect(screen.getByRole("radio", { name: /Maximum/i })).toBeChecked();
      expect(zip).toBeEnabled();
      expect(download).toBeEnabled();
      await userEvent.click(download);
      await screen.findByText(/Compressed file downloaded/i);
      expect(clickedAnchors[0]?.download).toBe("grand-min.png");
      expect(runner.calls.at(-1)?.level).toBe("maximum");
    },
  );

  it("zips both JPEGs and names the protected PDF excluded after estimation", async () => {
    const runner = fakeRunner(({ file }) =>
      file.type === "application/pdf"
        ? Promise.reject(new CompressionError("password-protected", "Encrypted PDF"))
        : Promise.resolve(resultOf(file.size, 1000, { mimeType: "image/jpeg" })),
    );
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(new File(["%PDF-1.7"], "locked.pdf", { type: "application/pdf" }));
    await screen.findByText(/Password-protected file/i);
    const zip = screen.getByRole("button", { name: /Download all/i });
    expect(zip).toBeDisabled();
    for (const name of ["first.jpg", "second.jpg"]) {
      const bytes = new Uint8Array(4000);
      bytes.set([255, 216, 255]);
      await dropFile(new File([bytes], name, { type: "image/jpeg" }));
    }
    await waitFor(() => {
      expect(screen.getAllByText(/Estimates ready/i)).toHaveLength(2);
    });
    expect(zip).toBeEnabled();
    await userEvent.click(zip);
    expect(await screen.findByRole("alert")).toHaveTextContent("locked.pdf");
    expect(clickedAnchors[0]?.download).toBe("compressed.zip");
    const blob = downloadedBlobs[0];
    if (blob === undefined) throw new Error("Missing ZIP blob");
    expect(Object.keys(unzipSync(new Uint8Array(await blob.arrayBuffer())))).toEqual([
      "first-min.jpg",
      "second-min.jpg",
    ]);
    expect(screen.getByText(/Password-protected file/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Compressed file downloaded/i)).toHaveLength(2);
  });

  it("zips both JPEGs and names the AVIF that failed only at the selected level", async () => {
    const runner = fakeRunner(({ file, level, profile }) => {
      if (
        file.type === "image/avif" &&
        profile.convertFormat === "original" &&
        level === "maximum"
      ) {
        return Promise.reject(new CompressionError("resize-unavailable", "Cannot resize AVIF"));
      }
      return Promise.resolve(resultOf(file.size, 1000, { mimeType: file.type }));
    });
    renderWithLocale(<CompressionQueue runner={runner} />);
    for (const name of ["first.jpg", "second.jpg"]) {
      const bytes = new Uint8Array(4000);
      bytes.set([255, 216, 255]);
      await dropFile(new File([bytes], name, { type: "image/jpeg" }));
    }
    await dropFile(
      new File(["0000ftypavif", new Uint8Array(2000)], "photo.avif", { type: "image/avif" }),
    );
    await userEvent.click(screen.getByText("Advanced settings"));
    await userEvent.selectOptions(screen.getByLabelText(/Image output format/i), "original");
    await userEvent.click(screen.getByRole("button", { name: /Apply and re-estimate/i }));
    await screen.findByText(/cannot be resized/i);
    const levels = within(screen.getByRole("group", { name: /photo\.avif/i }));
    await userEvent.click(levels.getByRole("radio", { name: /Maximum/i }));
    const zip = screen.getByRole("button", { name: /Download all/i });
    expect(zip).toBeEnabled();
    await userEvent.click(zip);
    expect(await screen.findByRole("alert")).toHaveTextContent("photo.avif");
    const blob = downloadedBlobs[0];
    if (blob === undefined) throw new Error("Missing ZIP blob");
    expect(Object.keys(unzipSync(new Uint8Array(await blob.arrayBuffer())))).toEqual([
      "first-min.jpg",
      "second-min.jpg",
    ]);
    expect(screen.getAllByText(/Compressed file downloaded/i)).toHaveLength(2);
    expect(levels.getByRole("radio", { name: /Maximum/i })).toBeChecked();
  });

  it("retries a failed full compression at the same level on the next ZIP click", async () => {
    let attempts = 0;
    const runner = fakeRunner(({ file, allowSampling }) => {
      if (file.size <= SAMPLE_THRESHOLD) return Promise.resolve(resultOf(file.size, 1000));
      if (allowSampling)
        return Promise.resolve(resultOf(file.size, 2000, { sampled: true, isEstimate: true }));
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error("Transient failure"));
      return Promise.resolve(resultOf(file.size, 1500));
    });
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile("petit.png"));
    await dropFile(largePng());
    const zip = screen.getByRole("button", { name: /Download all/i });
    await waitFor(() => {
      expect(zip).toBeEnabled();
    });
    await userEvent.click(zip);
    expect(await screen.findByRole("alert")).toHaveTextContent("grand.png");
    await userEvent.click(zip);
    await waitFor(() => {
      expect(clickedAnchors).toHaveLength(2);
    });
    const [first, second] = downloadedBlobs;
    if (!first || !second) throw new Error("Missing ZIP blob");
    expect(Object.keys(unzipSync(new Uint8Array(await first.arrayBuffer())))).toEqual([
      "petit-min.png",
    ]);
    const entries = unzipSync(new Uint8Array(await second.arrayBuffer()));
    expect(entries["petit-min.png"]).toHaveLength(1000);
    expect(entries["grand-min.png"]).toHaveLength(1500);
    expect(
      runner.calls
        .filter(({ file, allowSampling }) => file.name === "grand.png" && !allowSampling)
        .map(({ level }) => level),
    ).toEqual(["balanced", "balanced"]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("downloads valid ZIP entries and names each failed full compression", async () => {
    const estimates = new Map<string, number>();
    const runner = fakeRunner(({ file }) => {
      if (file.name === "good.png") return Promise.resolve(resultOf(4000, 1000));
      const count = estimates.get(file.name) ?? 0;
      estimates.set(file.name, count + 1);
      return count < 3
        ? Promise.resolve(resultOf(4000, 1500, { isEstimate: true, sampled: true }))
        : Promise.reject(new CompressionError("corrupted-file", "broken stream"));
    });
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile("bad.png"));
    await dropFile(pngFile("good.png"));
    await dropFile(pngFile("broken.png"));
    await waitFor(() => {
      expect(screen.getAllByText(/Estimates ready/i)).toHaveLength(3);
    });
    await userEvent.click(screen.getByRole("button", { name: /Download all/i }));
    await waitFor(() => {
      expect(clickedAnchors[0]?.download).toBe("compressed.zip");
    });
    const blob = downloadedBlobs[0];
    if (blob === undefined) throw new Error("Missing ZIP blob");
    expect(Object.keys(unzipSync(new Uint8Array(await blob.arrayBuffer())))).toEqual([
      "good-min.png",
    ]);
    const summary = await screen.findByText(/Missing from ZIP/i);
    expect(summary).toHaveTextContent("bad.png");
    expect(summary).toHaveTextContent("broken.png");
    expect(screen.getAllByText(/Compressed file downloaded/i)).toHaveLength(1);
    expect(screen.getAllByText(/Estimates ready/i)).toHaveLength(2);
    expect(screen.getAllByText("estimate")).toHaveLength(6);
  });

  it("shows all missing names without downloading an empty ZIP", async () => {
    let runs = 0;
    const runner = fakeRunner(() => {
      runs += 1;
      return runs <= 3
        ? Promise.resolve(resultOf(4000, 1000, { isEstimate: true, sampled: true }))
        : Promise.reject(new Error("compression failed"));
    });
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile("missing.png"));
    await screen.findByText(/Estimates ready/i);
    await userEvent.click(screen.getByRole("button", { name: /Download all/i }));
    expect(await screen.findByText(/Missing from ZIP/i)).toHaveTextContent("missing.png");
    expect(clickedAnchors).toHaveLength(0);
  });

  it("downloads every ready file as a single ZIP", async () => {
    const runner = levelSizedRunner();
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile("a.png"));
    await dropFile(pngFile("b.png"));
    await waitFor(() => {
      expect(screen.getAllByText(/Estimates ready/i)).toHaveLength(2);
    });

    await userEvent.click(screen.getByRole("button", { name: /Download all/i }));
    await waitFor(() => {
      expect(clickedAnchors).toHaveLength(1);
    });
    expect(clickedAnchors[0]?.download).toBe("compressed.zip");
  });

  it("applies a global level to every queued file", async () => {
    const runner = levelSizedRunner();
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile("a.png"));
    await dropFile(pngFile("b.png"));
    await waitFor(() => {
      expect(screen.getAllByText(/Estimates ready/i)).toHaveLength(2);
    });

    await userEvent.click(screen.getByRole("button", { name: "Light", pressed: false }));
    const lightRadios = screen.getAllByRole("radio", { name: /Light/i });
    expect(lightRadios).toHaveLength(2);
    for (const radio of lightRadios) {
      expect(radio).toBeChecked();
    }
  });

  it("removes a file from the queue", async () => {
    renderWithLocale(<CompressionQueue runner={levelSizedRunner()} />);
    await dropFile(pngFile("gone.png"));
    await screen.findByText("gone.png");
    await userEvent.click(screen.getByRole("button", { name: /Remove gone.png/i }));
    expect(screen.queryByText("gone.png")).not.toBeInTheDocument();
    expect(screen.getByText(/No files yet/i)).toBeInTheDocument();
  });
});

describe("CompressionQueue error states", () => {
  it.each([
    ["fr", /Les images animées ne sont pas prises en charge/i],
    ["en", /Animated images are not supported/i],
  ] as const)("identifies extended AVIF sequence boxes in %s", async (locale, message) => {
    const runner = levelSizedRunner();
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    try {
      renderWithLocale(<CompressionQueue runner={runner} />);
      await dropFile(
        new File(
          [
            new Uint8Array([0, 0, 0, 1]),
            "ftyp",
            new Uint8Array([0, 0, 0, 0, 0, 0, 0, 44]),
            "avis",
            new Uint8Array(4),
            "avisaviomsf1miafMA1B",
          ],
          "sequence.avif",
        ),
      );
      await screen.findByText(message);
      expect(runner.calls).toHaveLength(0);
    } finally {
      localStorage.removeItem(LOCALE_STORAGE_KEY);
    }
  });

  it("updates the error for the selected global level when all estimates fail", async () => {
    const runner = fakeRunner(({ level }) =>
      Promise.reject(
        new CompressionError(
          level === "maximum" ? "password-protected" : "internal-error",
          "Failed",
        ),
      ),
    );
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(new File(["%PDF-1.7"], "locked.pdf", { type: "application/pdf" }));
    await screen.findByText(/Internal error/i);
    await userEvent.click(screen.getByRole("button", { name: "Maximum" }));
    await screen.findByText(/Password-protected file/i);
    expect(screen.queryByText(/Internal error/i)).not.toBeInTheDocument();
  });

  it("shows the password error when all PDF estimates fail", async () => {
    const runner = fakeRunner(() =>
      Promise.reject(new CompressionError("password-protected", "encrypted PDF")),
    );
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(new File(["%PDF-1.7"], "locked.pdf", { type: "application/pdf" }));
    await screen.findByText(/Password-protected file/i);
    expect(screen.queryByText(/Internal error/i)).not.toBeInTheDocument();
  });

  it("rejects animated WebP, PNG, GIF and AVIF before estimation", async () => {
    const runner = levelSizedRunner();
    renderWithLocale(<CompressionQueue runner={runner} />);
    const frame = [44, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 68, 1, 0];
    const files = [
      new File(
        [
          "RIFF0000WEBPVP8X",
          new Uint8Array([10, 0, 0, 0]),
          new Uint8Array(10),
          "ANMF",
          new Uint8Array(4),
        ],
        "a.webp",
      ),
      new File([pngFile("a.png", 8), new Uint8Array(4), "acTL", new Uint8Array(4)], "a.png"),
      new File(["GIF89a", new Uint8Array([1, 0, 1, 0, 0, 0, 0, ...frame, ...frame, 59])], "a.gif"),
      new File([new Uint8Array([0, 0, 0, 16]), "ftypavis", new Uint8Array(4)], "a.avif"),
    ];
    await userEvent.upload(screen.getByLabelText(/Browse files/i), files);
    await waitFor(() => {
      expect(screen.getAllByText(/Animated images are not supported/i)).toHaveLength(4);
    });
    expect(runner.calls).toHaveLength(0);
  });

  it("rejects an unsupported format with a clear message and no level grid", async () => {
    renderWithLocale(<CompressionQueue runner={levelSizedRunner()} />);
    await dropFile(unknownFile("notes.txt"));

    await screen.findByText(/Unsupported format/i);
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download" })).toBeDisabled();
  });

  it("explains a missing engine instead of failing silently", async () => {
    const runner = fakeRunner(() => Promise.reject(new EngineNotRegisteredError("pdf")));
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile("photo.png"));

    // Every level failed: the card switches to the error state, page intact.
    await screen.findByText(/Compression failed/i);
    expect(screen.getByText("photo.png")).toBeInTheDocument();
  });

  it("surfaces a corrupted file reported by the engine at download time", async () => {
    // The first three calls are the per-level estimates (returned as sampled
    // estimates, so downloading must re-run a full compression); that fourth
    // call is the one that fails.
    let calls = 0;
    const runner = fakeRunner(() => {
      calls += 1;
      return calls <= 3
        ? Promise.resolve(resultOf(4000, 2000, { isEstimate: true, sampled: true }))
        : Promise.reject(new CompressionError("corrupted-file", "broken stream"));
    });
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile("broken.png"));
    await screen.findByText(/Estimates ready/i);

    await userEvent.click(screen.getByRole("button", { name: "Download" }));
    await screen.findByText(/Unreadable or corrupted file/i);
    expect(clickedAnchors).toHaveLength(0);
  });

  it("keeps the other levels usable when a single level fails", async () => {
    const runner = fakeRunner((input) =>
      input.level === "balanced"
        ? Promise.reject(new CompressionError("internal-error", "level crashed"))
        : Promise.resolve(resultOf(4000, 1000)),
    );
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile("partial.png"));

    await screen.findByText("failed");
    await screen.findByText(/Estimates ready/i);
    const list = screen.getByRole("list");
    expect(within(list).getAllByText("1000 B").length).toBeGreaterThan(0);
  });
});

describe("CompressionQueue advanced settings", () => {
  it("separates automatic format selection from keeping the original", async () => {
    const runner = levelSizedRunner();
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile());
    await screen.findByText(/Estimates ready/i);
    await userEvent.click(screen.getByText("Advanced settings"));
    const format = screen.getByLabelText(/Image output format/i);
    expect(format).toHaveDisplayValue("Automatic (based on level)");
    await userEvent.selectOptions(format, "Keep original format");
    await userEvent.click(screen.getByRole("button", { name: /Apply and re-estimate/i }));
    expect(runner.calls.slice(3).map((call) => call.profile.convertFormat)).toEqual([
      "original",
      "original",
      "original",
    ]);
  });

  it("shows the applied settings after clearing and refilling the queue", async () => {
    const runner = levelSizedRunner();
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile());
    await screen.findByText(/Estimates ready/i);
    await userEvent.click(screen.getByText("Advanced settings"));
    await userEvent.type(screen.getByLabelText(/Maximum dimension/i), "100");
    await userEvent.click(screen.getByRole("button", { name: /Apply and re-estimate/i }));
    await userEvent.click(screen.getByRole("button", { name: "Clear list" }));
    await dropFile(pngFile("next.png"));
    await screen.findByText(/Estimates ready/i);
    await userEvent.click(screen.getByText("Advanced settings"));
    expect(runner.calls.at(-1)?.profile.maxDimension).toBe(100);
    expect(screen.getByLabelText(/Maximum dimension/i)).toHaveValue(100);
  });

  it("restores the applied dimension after removing the last file with an unsaved edit", async () => {
    const runner = levelSizedRunner();
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile("photo.png"));
    await screen.findByText(/Estimates ready/i);
    await userEvent.click(screen.getByText("Advanced settings"));
    const dimension = screen.getByLabelText(/Maximum dimension/i);
    await userEvent.type(dimension, "100");
    await userEvent.click(screen.getByRole("button", { name: /Apply and re-estimate/i }));
    await userEvent.clear(dimension);
    await userEvent.type(dimension, "200");
    expect(dimension).toHaveValue(200);
    await userEvent.click(screen.getByRole("button", { name: "Remove photo.png" }));
    await dropFile(pngFile("next.png"));
    await screen.findByText(/Estimates ready/i);
    await userEvent.click(screen.getByText("Advanced settings"));
    expect(runner.calls.at(-1)?.profile.maxDimension).toBe(100);
    expect(screen.getByLabelText(/Maximum dimension/i)).toHaveValue(100);
  });

  it("overrides the preset profile and re-estimates every file", async () => {
    const runner = levelSizedRunner();
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile("photo.png"));
    await screen.findByText(/Estimates ready/i);
    const initialCalls = runner.calls.length;

    await userEvent.click(screen.getByText("Advanced settings"));
    await userEvent.type(screen.getByLabelText(/Image quality/i), "40");
    await userEvent.type(screen.getByLabelText(/Maximum dimension/i), "1024");
    await userEvent.selectOptions(screen.getByLabelText(/Image output format/i), "webp");
    await userEvent.click(screen.getByRole("button", { name: /Apply and re-estimate/i }));

    await waitFor(() => {
      expect(runner.calls.length).toBe(initialCalls + 3);
    });
    for (const call of runner.calls.slice(initialCalls)) {
      expect(call.profile.imageQuality).toBe(40);
      expect(call.profile.maxDimension).toBe(1024);
      expect(call.profile.convertFormat).toBe("webp");
    }
    expect(screen.getByText("custom settings")).toBeInTheDocument();

    // The converted format drives the downloaded file extension.
    await screen.findByText(/Estimates ready/i);
    await userEvent.click(screen.getByRole("button", { name: "Download" }));
    await waitFor(() => {
      expect(clickedAnchors).toHaveLength(1);
    });
    expect(clickedAnchors[0]?.download).toBe("photo-min.webp");
  });

  it("clamps an out-of-range quality into 1..100", async () => {
    const runner = levelSizedRunner();
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile());
    await screen.findByText(/Estimates ready/i);
    const initialCalls = runner.calls.length;

    await userEvent.click(screen.getByText("Advanced settings"));
    await userEvent.type(screen.getByLabelText(/Image quality/i), "999");
    await userEvent.click(screen.getByRole("button", { name: /Apply and re-estimate/i }));

    await waitFor(() => {
      expect(runner.calls.length).toBe(initialCalls + 3);
    });
    expect(runner.calls[initialCalls]?.profile.imageQuality).toBe(100);
  });

  it("restores the presets on reset", async () => {
    const runner = levelSizedRunner();
    renderWithLocale(<CompressionQueue runner={runner} />);
    await dropFile(pngFile());
    await screen.findByText(/Estimates ready/i);

    await userEvent.click(screen.getByText("Advanced settings"));
    await userEvent.type(screen.getByLabelText(/Image quality/i), "40");
    await userEvent.click(screen.getByRole("button", { name: /Apply and re-estimate/i }));
    await screen.findByText("custom settings");

    await userEvent.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => {
      expect(screen.queryByText("custom settings")).not.toBeInTheDocument();
    });
    const last = runner.calls[runner.calls.length - 1];
    expect(last?.profile.imageQuality).toBe(55);
  });
});
