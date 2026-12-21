/// <reference types="vite/client" />

import { describe, expect, it, vi } from "vitest";

/**
 * Each of the edge app's modules must load first, on its own, in a fresh module graph. A circular import
 * can leave a binding unset only for one starting order, so every start-up order is tried.
 */
const modules = Object.keys(import.meta.glob("../src/**/*.ts")).sort();

describe("module loading order", () => {
  it("finds the modules", () => {
    expect(modules.length).toBeGreaterThan(5);
  });
  for (const path of modules) {
    it(`loads ${path.replace("../src/", "")} first`, async () => {
      vi.resetModules();
      await expect(import(/* @vite-ignore */ path)).resolves.toBeDefined();
    });
  }
});
