import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { detectLocale, LOCALE_STORAGE_KEY, messages, persistLocale } from "./messages";

afterEach(() => {
  localStorage.clear();
});

describe("message catalog", () => {
  it("limits the output format setting to standalone images in both locales", () => {
    expect(messages.fr["advanced.note"]).toContain(
      "Le format de sortie concerne uniquement les images individuelles",
    );
    expect(messages.en["advanced.note"]).toContain(
      "The output format applies only to standalone images",
    );
  });

  it("explains the first online PDF compression on both pages in both languages", () => {
    for (const key of ["trust.offline.body", "privacy.local.body"] as const) {
      expect(messages.fr[key]).toContain("compressez un premier PDF en ligne");
      expect(messages.en[key]).toContain("compress a PDF online first");
    }
  });

  it("requires service worker control before the online PDF run in both locales and README", () => {
    const readme = readFileSync("README.md", "utf8");
    for (const key of ["trust.offline.body", "privacy.local.body"] as const) {
      for (const text of [messages.fr[key], readme]) {
        expect(text).toContain("service worker actif contrôle la page");
      }
      for (const text of [messages.en[key], readme]) {
        expect(text).toContain("active service worker controls the page");
      }
    }
  });

  it("exposes the exact same key set in both locales", () => {
    expect(Object.keys(messages.en).sort()).toEqual(Object.keys(messages.fr).sort());
  });

  it("never uses an em dash in French copy", () => {
    for (const [key, text] of Object.entries(messages.fr)) {
      expect(text.includes("—"), `fr key ${key} contains an em dash`).toBe(false);
    }
  });
});

describe("detectLocale", () => {
  it("prefers the locale persisted in localStorage", () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "fr");
    expect(detectLocale()).toBe("fr");
  });

  it("ignores a corrupted stored value and falls back to the navigator language", () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "de");
    // happy-dom reports an English navigator.language by default.
    expect(detectLocale()).toBe("en");
  });

  it("round-trips through persistLocale", () => {
    persistLocale("fr");
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("fr");
    expect(detectLocale()).toBe("fr");
  });
});
