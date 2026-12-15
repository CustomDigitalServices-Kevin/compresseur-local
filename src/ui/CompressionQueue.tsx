import { useCallback, useId, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { isAnimatedImage } from "../core/animation";
import { detectType } from "../core/detect";
import { downloadBlob } from "../core/download";
import { createInitialMatrix, estimateAll } from "../core/estimator";
import { createWorkerCompressionRunner } from "../core/runner";
import type { CompressionRunner } from "../core/runner";
import { createZip } from "../core/zip";
import type { ZipEntryFile } from "../core/zip";
import { COMPRESSION_LEVELS, CompressionError } from "../core/types";
import type {
  CompressionLevel,
  CompressionResult,
  EstimateMatrix,
  EstimateOutcome,
} from "../core/types";
import { useLocale } from "../i18n/locale-context";
import type { AdvancedDraft } from "./AdvancedPanel";
import { AdvancedPanel } from "./AdvancedPanel";
import { Dropzone } from "./Dropzone";
import { FileCard } from "./FileCard";
import { formatBytes, outputFileName } from "./format";
import {
  buildProfile,
  DEFAULT_OVERRIDES,
  errorCodeOf,
  hasSelectedResult,
  isDefaultOverrides,
} from "./queue-model";
import type { AdvancedOverrides, QueueItem } from "./queue-model";

let idSeq = 0;
function nextId(): string {
  idSeq += 1;
  return `job-${String(idSeq)}`;
}

function allLevelsFailed(matrix: EstimateMatrix): boolean {
  return COMPRESSION_LEVELS.every((level) => {
    const outcome = matrix[level];
    return outcome !== "pending" && "error" in outcome;
  });
}

function draftOf(overrides: AdvancedOverrides): AdvancedDraft {
  return {
    quality: overrides.imageQuality?.toString() ?? "",
    maxDimension: overrides.maxDimension?.toString() ?? "",
    convertFormat: overrides.convertFormat ?? "",
  };
}

interface CompressionQueueProps {
  active?: boolean;
  /**
   * Injection point for the compression backend. Defaults to the real Web
   * Worker runner; tests pass a deterministic implementation (see
   * core/runner.ts) because happy-dom has no Worker.
   */
  runner?: CompressionRunner;
}

export function CompressionQueue({
  runner,
  active = true,
}: CompressionQueueProps = {}): ReactElement {
  const { locale, t } = useLocale();
  const [items, setItems] = useState<QueueItem[]>([]);
  const [globalLevel, setGlobalLevel] = useState<CompressionLevel>("balanced");
  const [overrides, setOverrides] = useState<AdvancedOverrides>(DEFAULT_OVERRIDES);
  const [draft, setDraft] = useState(() => draftOf(DEFAULT_OVERRIDES));
  const [missing, setMissing] = useState<string[]>([]);
  const zipReasonId = useId();
  const [zipping, setZipping] = useState(false);
  const queueGeneration = useRef(0);
  const runnerRef = useRef<CompressionRunner | null>(runner ?? null);
  // Overrides are read inside async estimate callbacks; a ref keeps them fresh
  // without making estimate() depend on (and re-create with) every keystroke.
  const overridesRef = useRef<AdvancedOverrides>(overrides);
  overridesRef.current = overrides;

  const getRunner = useCallback((): CompressionRunner => {
    runnerRef.current ??= createWorkerCompressionRunner();
    return runnerRef.current;
  }, []);

  const patchItem = useCallback((id: string, patch: Partial<QueueItem>) => {
    setItems((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }, []);

  // Runs the three-level estimate for one item, updating the matrix cell by
  // cell as each level lands (progressive UI). Uses a level-aware runner so
  // advanced overrides flow into every level's profile.
  const estimateItem = useCallback(
    (id: string, file: File) => {
      const activeRunner = getRunner();
      const activeOverrides = overridesRef.current;
      void estimateAll(file, {
        run: (input) =>
          activeRunner.run({ ...input, profile: buildProfile(input.level, activeOverrides) }),
        onLevelDone: (level, outcome) => {
          if (activeOverrides !== overridesRef.current) return;
          setItems((prev) =>
            prev.map((item) =>
              item.id === id ? { ...item, matrix: { ...item.matrix, [level]: outcome } } : item,
            ),
          );
        },
      })
        .then((matrix) => {
          if (activeOverrides !== overridesRef.current) return;
          patchItem(id, { status: allLevelsFailed(matrix) ? "error" : "ready" });
        })
        .catch((error: unknown) => {
          patchItem(id, { status: "error", errorCode: errorCodeOf(error) });
        });
    },
    [getRunner, patchItem],
  );

  const addFiles = useCallback(
    (files: File[]) => {
      const generation = queueGeneration.current;
      setMissing([]);
      files.forEach((file) => {
        const id = nextId();
        // Include pending reads in the batch even before format detection finishes.
        setItems((prev) => [
          ...prev,
          {
            id,
            file,
            detected: null,
            matrix: createInitialMatrix(),
            selectedLevel: globalLevel,
            status: "estimating",
            errorCode: null,
          },
        ]);
        void file
          .arrayBuffer()
          .then((buffer) => {
            if (generation !== queueGeneration.current) return;
            if (isAnimatedImage(new Uint8Array(buffer))) {
              patchItem(id, { status: "error", errorCode: "animated-image" });
              return;
            }
            const detected = detectType(file.name, buffer);
            if (detected === null) {
              patchItem(id, { status: "error", errorCode: "unsupported-family" });
              return;
            }
            patchItem(id, { detected });
            estimateItem(id, file);
          })
          .catch(() => {
            patchItem(id, { status: "error", errorCode: "corrupted-file" });
          });
      });
    },
    [estimateItem, globalLevel, patchItem],
  );

  const handleSelectLevel = useCallback((id: string, level: CompressionLevel) => {
    setItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, selectedLevel: level } : item)),
    );
  }, []);

  const handleGlobalLevel = useCallback((level: CompressionLevel) => {
    setGlobalLevel(level);
    setItems((prev) => prev.map((item) => ({ ...item, selectedLevel: level })));
  }, []);

  // Re-run every estimate with the new overrides (or presets, when reset).
  const handleApplyOverrides = useCallback(
    (next: AdvancedOverrides) => {
      setMissing([]);
      setDraft(draftOf(next));
      setOverrides(next);
      overridesRef.current = next;
      setItems((prev) =>
        prev.map((item) =>
          item.detected === null
            ? item
            : { ...item, status: "estimating", errorCode: null, matrix: createInitialMatrix() },
        ),
      );
      items.forEach((item) => {
        if (item.detected !== null) estimateItem(item.id, item.file);
      });
    },
    [estimateItem, items],
  );

  // Produces the FULL compressed output for the selected level. When the
  // estimate was exact (isEstimate false) its blob is already the whole file;
  // when it was sampled, a fresh non-sampling compression is run at download
  // time (allowSampling false forces the exact path).
  const fullResultFor = useCallback(
    async (item: QueueItem): Promise<CompressionResult> => {
      const outcome = item.matrix[item.selectedLevel];
      if (outcome === "pending") throw new CompressionError("internal-error", "Estimate pending");
      if ("error" in outcome) throw new CompressionError(outcome.error, "Estimate failed");
      if (!outcome.isEstimate) return outcome;
      return getRunner().run({
        file: item.file,
        level: item.selectedLevel,
        profile: buildProfile(item.selectedLevel, overridesRef.current),
        allowSampling: false,
      });
    },
    [getRunner],
  );

  const recordDownload = useCallback((item: QueueItem, outcome: EstimateOutcome) => {
    const level = item.selectedLevel;
    setItems((prev) =>
      prev.map((current) => {
        // Applying settings replaces the estimates. Only update the exact cell used at launch.
        if (current.id !== item.id || current.matrix[level] !== item.matrix[level]) return current;
        const matrix = { ...current.matrix, [level]: outcome };
        if ("error" in outcome && allLevelsFailed(matrix)) {
          return { ...current, matrix, status: "error" };
        }
        const done = current.selectedLevel === level && !("error" in outcome);
        return { ...current, matrix, status: done ? "done" : "ready", errorCode: null };
      }),
    );
  }, []);

  const handleDownload = useCallback(
    (item: QueueItem) => {
      const generation = queueGeneration.current;
      patchItem(item.id, { status: "compressing" });
      fullResultFor(item)
        .then((result) => {
          if (generation !== queueGeneration.current) return;
          const name = outputFileName(
            item.file.name,
            item.detected?.family ?? null,
            result.blob.type,
          );
          downloadBlob(result.blob, name);
          recordDownload(item, result);
        })
        .catch((error: unknown) => {
          recordDownload(item, { error: errorCodeOf(error) });
        });
    },
    [fullResultFor, patchItem, recordDownload],
  );

  const handleClear = useCallback(() => {
    queueGeneration.current += 1;
    setZipping(false);
    runnerRef.current?.cancelAll();
    setItems([]);
    setDraft(draftOf(overrides));
    setMissing([]);
  }, [overrides]);

  const handleRemove = useCallback(
    (id: string) => {
      if (items.length === 1 && items[0]?.id === id) {
        handleClear();
        return;
      }
      setMissing([]);
      setItems((prev) => prev.filter((item) => item.id !== id));
    },
    [handleClear, items],
  );

  const zipItems = useMemo(() => items.filter(hasSelectedResult), [items]);
  const zipReason = items.some(
    (item) => item.status !== "error" && item.matrix[item.selectedLevel] === "pending",
  )
    ? t("queue.zipWaiting")
    : zipItems.length > 0
      ? null
      : t("queue.zipUnavailable");

  const handleDownloadAllZip = useCallback(() => {
    if (zipReason !== null || zipping || items.length === 0) return;
    const generation = queueGeneration.current;
    setMissing([]);
    setZipping(true);
    Promise.allSettled(
      zipItems.map(async (item) => {
        const result = await fullResultFor(item);
        const name = outputFileName(
          item.file.name,
          item.detected?.family ?? null,
          result.blob.type,
        );
        const data = new Uint8Array(await result.blob.arrayBuffer());
        return { entry: { name, data }, result };
      }),
    )
      .then((outcomes) => {
        if (generation !== queueGeneration.current) return;
        const entries: ZipEntryFile[] = [];
        const failures = items
          .filter((item) => !hasSelectedResult(item))
          .map((item) => item.file.name);
        outcomes.forEach((outcome, index) => {
          const item = zipItems[index];
          if (item === undefined) return;
          if (outcome.status === "fulfilled") {
            entries.push(outcome.value.entry);
          } else {
            failures.push(item.file.name);
          }
        });
        if (entries.length > 0) downloadBlob(createZip(entries), "compressed.zip");
        setMissing(failures);
        outcomes.forEach((outcome, index) => {
          const item = zipItems[index];
          if (item === undefined || outcome.status !== "fulfilled") return;
          recordDownload(item, outcome.value.result);
        });
      })
      .catch(() => {
        if (generation !== queueGeneration.current) return;
        setMissing(items.map((item) => item.file.name));
      })
      .finally(() => {
        if (generation === queueGeneration.current) setZipping(false);
      });
  }, [fullResultFor, items, recordDownload, zipItems, zipReason, zipping]);

  const totalBefore = useMemo(() => items.reduce((sum, item) => sum + item.file.size, 0), [items]);
  const hasCustom = !isDefaultOverrides(overrides);

  return (
    <div>
      {active && <Dropzone onFilesAdded={addFiles} />}

      {items.length === 0 ? (
        <p className="q-empty">{t("queue.empty")}</p>
      ) : (
        <div className="queue">
          <div className="q-head">
            <h2 className="q-title">
              {t("queue.title")}
              {hasCustom && <span className="badge-custom">{t("queue.customBadge")}</span>}
            </h2>
            <div className="q-actions">
              <div className="seg" role="group" aria-label={t("queue.globalLevelLabel")}>
                {COMPRESSION_LEVELS.map((level) => (
                  <button
                    key={level}
                    type="button"
                    className={globalLevel === level ? "seg-btn seg-btn-active" : "seg-btn"}
                    aria-pressed={globalLevel === level}
                    onClick={() => {
                      handleGlobalLevel(level);
                    }}
                  >
                    {t(`level.${level}`)}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="btn btn-primary"
                disabled={zipReason !== null || zipping}
                aria-describedby={zipReason === null ? undefined : zipReasonId}
                onClick={handleDownloadAllZip}
              >
                {zipping ? t("queue.zipWorking") : t("queue.downloadAllZip")}
              </button>
              <button type="button" className="btn btn-ghost" onClick={handleClear}>
                {t("queue.clear")}
              </button>
            </div>
          </div>

          {zipReason !== null && (
            <p id={zipReasonId} className="q-empty">
              {zipReason}
            </p>
          )}
          {missing.length > 0 && (
            <div role="alert" className="card-error">
              {t("queue.zipMissing")}
              <ul>
                {missing.map((name, index) => (
                  <li key={index}>{name}</li>
                ))}
              </ul>
            </div>
          )}
          <p className="q-empty" data-testid="queue-total">
            {formatBytes(totalBefore, locale)}
          </p>

          <ul className="file-list" aria-label={t("queue.title")}>
            {items.map((item) => (
              <FileCard
                key={item.id}
                item={item}
                onSelectLevel={handleSelectLevel}
                onDownload={handleDownload}
                onRemove={handleRemove}
              />
            ))}
          </ul>

          <AdvancedPanel draft={draft} onChange={setDraft} onApply={handleApplyOverrides} />
        </div>
      )}
    </div>
  );
}
