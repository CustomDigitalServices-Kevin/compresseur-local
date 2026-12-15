import { useCallback, useId } from "react";
import type { ReactElement } from "react";
import type { ConvertFormat } from "../core/types";
import { useLocale } from "../i18n/locale-context";
import { DEFAULT_OVERRIDES } from "./queue-model";
import type { AdvancedOverrides } from "./queue-model";

export interface AdvancedDraft {
  quality: string;
  maxDimension: string;
  convertFormat: string;
}

interface AdvancedPanelProps {
  draft: AdvancedDraft;
  onChange: (draft: AdvancedDraft) => void;
  /** Called with the parsed overrides when the user applies (or resets) them. */
  onApply: (overrides: AdvancedOverrides) => void;
}

const CONVERT_FORMATS: readonly ConvertFormat[] = ["webp", "avif", "jpeg"];

function isConvertFormat(value: string): value is ConvertFormat {
  return value === "original" || (CONVERT_FORMATS as readonly string[]).includes(value);
}

function parseBoundedInt(raw: string, min: number, max: number): number | null {
  if (raw.trim() === "") return null;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) return null;
  return Math.min(max, Math.max(min, parsed));
}

/** Draft changes reach the worker only when the user applies them. */
export function AdvancedPanel({ draft, onChange, onApply }: AdvancedPanelProps): ReactElement {
  const { t } = useLocale();
  const { quality, maxDimension, convertFormat } = draft;
  const qualityId = useId();
  const dimensionId = useId();
  const formatId = useId();

  const handleApply = useCallback(() => {
    onApply({
      imageQuality: parseBoundedInt(quality, 1, 100),
      maxDimension: parseBoundedInt(maxDimension, 16, 100_000),
      convertFormat: isConvertFormat(convertFormat) ? convertFormat : null,
    });
  }, [convertFormat, maxDimension, onApply, quality]);

  const handleReset = useCallback(() => {
    onApply(DEFAULT_OVERRIDES);
  }, [onApply]);

  return (
    <details className="advanced">
      <summary>{t("advanced.title")}</summary>
      <div className="adv-body">
        <p className="adv-note">{t("advanced.note")}</p>
        <div className="adv-grid">
          <div className="field">
            <label htmlFor={qualityId}>{t("advanced.quality")}</label>
            <input
              id={qualityId}
              type="number"
              min={1}
              max={100}
              value={quality}
              onChange={(event) => {
                onChange({ ...draft, quality: event.target.value });
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={dimensionId}>{t("advanced.maxDimension")}</label>
            <input
              id={dimensionId}
              type="number"
              min={16}
              value={maxDimension}
              onChange={(event) => {
                onChange({ ...draft, maxDimension: event.target.value });
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={formatId}>{t("advanced.format")}</label>
            <select
              id={formatId}
              value={convertFormat}
              onChange={(event) => {
                onChange({ ...draft, convertFormat: event.target.value });
              }}
            >
              <option value="">{t("advanced.formatAuto")}</option>
              <option value="original">{t("advanced.formatKeep")}</option>
              {CONVERT_FORMATS.map((format) => (
                <option key={format} value={format}>
                  {format.toUpperCase()}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="adv-actions">
          <button type="button" className="btn btn-primary" onClick={handleApply}>
            {t("advanced.apply")}
          </button>
          <button type="button" className="btn btn-ghost" onClick={handleReset}>
            {t("advanced.reset")}
          </button>
        </div>
      </div>
    </details>
  );
}
