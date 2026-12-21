import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

/**
 * Screens must draw spaces through `useVisibleViews` and `useVisibleSpace`, which leave other people out until
 * the blocked list is known. A screen that reads a space's view straight from the sync layer would show
 * everyone first.
 */
it("no screen or part reads a space's view without holding back", () => {
  const files = readdirSync(new URL("../", import.meta.url), { recursive: true, withFileTypes: true });
  const bad: string[] = [];
  for (const f of files) {
    if (!f.isFile() || !/\.tsx$/.test(f.name) || f.name.endsWith(".test.tsx")) continue;
    const path = `${f.parentPath}/${f.name}`;
    const text = readFileSync(path, "utf8");
    if (/\buseSpaceViews\b|\buseSpace\(/.test(text)) bad.push(path);
  }
  expect(bad).toEqual([]);
});
