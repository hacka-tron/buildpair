import type { SpaceColor } from "@buildpair/protocol";

export function colorPatch(choice: SpaceColor | null | undefined, saved: SpaceColor | null) {
  return choice !== undefined && choice !== saved ? { color: choice } : {};
}
