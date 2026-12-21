/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

/**
 * No file in `src` may import another in a circle (imports that are only types don't count, they leave no
 * trace at run time). A circle can leave a value unset when the Worker starts, which no other test notices.
 */
const files = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;

const IMPORT = /^\s*(?:import|export)\s+(type\s+)?(?:([^;"]*?)\s+from\s+)?"(\.[^"]+)"/gm;

/** "db/../x" and "./y" worked out against a folder, both without the leading "src/". */
function resolve(dir: string[], spec: string) {
  const parts = [...dir];
  for (const part of spec.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }
  return parts.join("/");
}

/** The files each file loads at run time, by path inside `src`. */
function graph(sources: Record<string, string>) {
  const known = new Set(Object.keys(sources).map((p) => p.replace("../src/", "")));
  const edges = new Map<string, string[]>();
  for (const [path, text] of Object.entries(sources)) {
    const file = path.replace("../src/", "");
    const dir = file.split("/").slice(0, -1);
    const out: string[] = [];
    for (const [, typeOnly, what, spec] of text.matchAll(IMPORT)) {
      if (typeOnly || !spec) continue;
      const names = what?.match(/^\{([^}]*)\}$/)?.[1];
      if (names?.split(",").every((n) => !n.trim() || n.trim().startsWith("type "))) continue;
      const base = resolve(dir, spec);
      const target = [`${base}.ts`, `${base}/index.ts`].find((t) => known.has(t));
      if (target) out.push(target);
    }
    edges.set(file, out);
  }
  return edges;
}

/** One circle as a list of files, or null. */
function findCycle(edges: Map<string, string[]>): string[] | null {
  const state = new Map<string, 1 | 2>();
  const walk = (node: string, trail: string[]): string[] | null => {
    state.set(node, 1);
    for (const next of edges.get(node) ?? []) {
      if (state.get(next) === 1) return [...trail.slice(trail.indexOf(next)), node, next].filter(Boolean);
      if (!state.has(next)) {
        const found = walk(next, [...trail, node]);
        if (found) return found;
      }
    }
    state.set(node, 2);
    return null;
  };
  for (const node of edges.keys())
    if (!state.has(node)) {
      const found = walk(node, []);
      if (found) return found;
    }
  return null;
}

describe("import cycles in src", () => {
  it("sees the files", () => {
    expect(graph(files).size).toBeGreaterThan(5);
  });
  it("finds a circle when there is one", () => {
    const edges = new Map([
      ["a.ts", ["b.ts"]],
      ["b.ts", ["a.ts"]],
    ]);
    expect(findCycle(edges)).not.toBeNull();
  });
  it("reads every way of importing, and leaves out types", () => {
    const from = (line: string) =>
      graph({ "../src/a.ts": `${line}\n`, "../src/b.ts": "" }).get("a.ts")?.length;
    for (const line of [
      'import "./b";',
      'import { x } from "./b";',
      'import b, { type X } from "./b";',
      'import * as b from "./b";',
      'export * from "./b";',
    ])
      expect([line, from(line)]).toEqual([line, 1]);
    for (const line of ['import type { X } from "./b";', 'import { type X, type Y } from "./b";'])
      expect([line, from(line)]).toEqual([line, 0]);
  });
  it("has none", () => {
    expect(findCycle(graph(files))).toBeNull();
  });
});
