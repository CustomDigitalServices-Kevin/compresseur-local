// @vitest-environment node
// Verrouille la lecture des codes de sortie qpdf.
//
// Regression vecue en production le 2026-07-20 : un vrai PDF de formation
// (9 Mo, exporte par un outil tiers) faisait sortir qpdf en 3, traite alors
// comme un echec, si bien que la compression echouait sur la majorite des
// documents reels. Les fixtures generees par pdf-lib sortent toutes en 0 et
// ne pouvaient donc pas reveler le probleme.
//
// https://qpdf.readthedocs.io/en/stable/cli.html
import { describe, it, expect } from "vitest";

import { QPDF_EXIT_WARNINGS, createQpdfRunner, isAcceptableQpdfExit } from "./structural";
import { loadQpdfWasmForNode } from "../../test/qpdf-node";
import { buildTextPdfBytes } from "../../test/pdf-fixtures";

it("retries qpdf loading after a transient failure and caches the successful module", async () => {
  let attempts = 0;
  const run = createQpdfRunner(() => {
    attempts += 1;
    return attempts === 1 ? Promise.reject(new Error("offline")) : loadQpdfWasmForNode();
  });
  const input = await buildTextPdfBytes(1);
  await expect(run([], input)).rejects.toThrow("offline");
  for (let i = 0; i < 2; i++) {
    const output = await run([], input);
    expect(new TextDecoder().decode(output.subarray(0, 5))).toBe("%PDF-");
  }
  expect(attempts).toBe(2);
}, 120_000);

describe("qpdf exit codes", () => {
  it("0 : aucun avertissement, sortie exploitable", () => {
    expect(isAcceptableQpdfExit(0)).toBe(true);
  });

  it("3 : avertissements SANS erreur, le fichier est bien produit", () => {
    expect(QPDF_EXIT_WARNINGS).toBe(3);
    expect(isAcceptableQpdfExit(QPDF_EXIT_WARNINGS)).toBe(true);
  });

  it("2 : erreurs, rien d'exploitable n'est produit", () => {
    expect(isAcceptableQpdfExit(2)).toBe(false);
  });

  it("tout autre code reste un echec", () => {
    for (const code of [1, 4, 5, 127, -1]) {
      expect(isAcceptableQpdfExit(code)).toBe(false);
    }
  });
});
