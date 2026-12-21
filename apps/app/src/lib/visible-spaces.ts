import type { SpaceState } from "@buildpair/domain";
import { useMemo } from "react";
import { useBlockedState } from "./blocks";
import { holdBack, notBlocked } from "./hold-back";
import { useSpaceViews } from "./spaces";
import { useSpace } from "./use-space";

/** `holdBack` for each space, until the blocked list is known. Otherwise the very same views. */
export function useVisibleViews(ids: readonly string[], userId: string): Record<string, SpaceState> {
  const views = useSpaceViews(ids, userId);
  const { loaded } = useBlockedState();
  return useMemo(
    () =>
      loaded ? views : Object.fromEntries(Object.entries(views).map(([id, v]) => [id, holdBack(v, userId)])),
    [views, loaded, userId],
  );
}

/** One open space for its screen: its view held back the same way, and nobody else shown as here or typing. */
export function useVisibleSpace(spaceId: string, userId: string) {
  const space = useSpace(spaceId, userId);
  const { blocked, loaded } = useBlockedState();
  const view = useMemo(
    () => (loaded ? space.view : holdBack(space.view, userId)),
    [space.view, loaded, userId],
  );
  return loaded
    ? {
        ...space,
        view,
        online: notBlocked(space.online, blocked),
        typing: notBlocked(space.typing, blocked),
        blocksKnown: true,
      }
    : { ...space, view, online: [], typing: [], blocksKnown: false };
}
