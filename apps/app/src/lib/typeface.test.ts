import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.tsx$/.test(n) ? [p] : [];
  });

describe("the typeface", () => {
  it("is applied through the shared Text and TextInput, so no screen imports react-native's own", () => {
    const offenders = files(SRC)
      .filter((f) => !f.endsWith(join("components", "text.tsx")))
      .filter((f) => {
        const imports = [
          ...readFileSync(f, "utf8").matchAll(/import\s*\{([^}]*)\}\s*from\s*"react-native";/g),
        ];
        return imports.some((m) => /(^|,)\s*(Text|TextInput)\s*(,|$)/.test(m[1]!));
      });
    expect(offenders.map((f) => f.slice(SRC.length))).toEqual([]);
  });
});
