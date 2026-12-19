/// <reference types="node" />

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

it("uses ARIA state props that work on native and web", () => {
  const files = readdirSync(new URL("../", import.meta.url), { recursive: true, withFileTypes: true });
  const offenders = files
    .filter((file) => file.isFile() && /\.[jt]sx?$/.test(file.name) && !/\.test\.[jt]sx?$/.test(file.name))
    .map((file) => join(file.parentPath, file.name))
    .filter((path) => /\baccessibilityState\b/.test(readFileSync(path, "utf8")));
  expect(offenders, "Use aria-checked, aria-selected, aria-expanded or aria-disabled instead").toEqual([]);
});
