import { useIsFocused } from "expo-router";
import {
  type ComponentRef,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Platform, type ScrollView } from "react-native";
import { applyChange } from "../lib/spaces";
import { touching } from "../lib/swipe";
import { useColors } from "../lib/theme";
import { notify } from "../lib/ticks";
import type { Day, DayEntry } from "../lib/upcoming";
import { canMove, dayUnder, moveDate } from "../lib/upcoming-move";
import { ContextMenu } from "./context-menu";
import { ItemRow } from "./kit";

const calendar = (date: string) => new Date(`${date}T12:00:00`);
export const weekday = (date: string) => calendar(date).toLocaleDateString("en-US", { weekday: "long" });
const fullDay = (date: string) =>
  calendar(date).toLocaleDateString("en-US", {
    weekday: "long",
    month: "short",
    day: "numeric",
  });

type Start = { id: string; x: number; y: number; pointerId: number };
type Menu = { id: string; x: number; y: number };

export function useUpcomingMove(
  wide: boolean,
  days: Day[],
  userId: string,
  hidden: ReadonlySet<string>,
  today: string,
) {
  const enabled = useIsFocused() && wide && Platform.OS === "web";
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const dragged = useRef(false);
  const ghost = useRef<HTMLDivElement>(null);
  const [start, setStart] = useState<Start | null>(null);
  const [dragging, setDragging] = useState(false);
  const [target, setTarget] = useState<string | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const id = start?.id ?? menu?.id;
  const entry =
    enabled && id && !hidden.has(id)
      ? days.flatMap((d) => d.entries).find((e) => e.item.id === id && canMove(e.item, userId))
      : undefined;

  function move(date: string | null) {
    if (!entry) return;
    const edits = moveDate(entry.item, userId, date);
    if (!edits || !date) return;
    const problem = applyChange(entry.spaceId, userId, edits.change);
    if (problem) return notify(problem);
    notify(`Moved to ${weekday(date)}`, () => {
      const refused = applyChange(entry.spaceId, userId, edits.undo);
      if (refused) notify(refused);
    });
  }

  // The list can change underneath a stationary mouse. Read the current row even on release.
  const source = useEffectEvent(() => entry?.item.dueOn ?? null);
  const drop = useEffectEvent(move);
  const present = !!entry;
  useLayoutEffect(() => {
    if (!present) {
      setMenu(null);
      setStart(null);
      return;
    }
    if (!start) return;
    const list = scroll.current?.getScrollableNode() as unknown as HTMLElement;
    const { pointerId } = start;
    let { x, y } = start;
    let frame = 0;
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const cancel = () => setStart(null);
    let over: string | null = null;
    /** The day a drop would move it to: the one under the pointer, unless it's there already. */
    const hit = () => {
      over = dayUnder(
        x,
        y,
        list.getBoundingClientRect(),
        Array.from(list.querySelectorAll<HTMLElement>("[data-day]"), (el) => ({
          date: el.dataset.day!,
          box: el.getBoundingClientRect(),
        })),
        over,
      );
      return over === source() ? null : over;
    };
    const track = () => {
      const box = list.getBoundingClientRect();
      if (x >= box.left && x < box.right && y >= box.top && y < box.bottom) {
        if (y < box.top + 44) list.scrollTop -= 10;
        else if (y > box.bottom - 44) list.scrollTop += 10;
      }
      const date = hit();
      setTarget(date);
      if (ghost.current) {
        ghost.current.style.left = `${Math.min(window.innerWidth - ghost.current.offsetWidth, Math.max(0, x - 20))}px`;
        // Leave the instruction above the floating row readable.
        const day = date && list.querySelector(`[data-day="${date}"]`);
        const top = day ? Math.max(y - 28, day.getBoundingClientRect().top + 71) : y - 28;
        ghost.current.style.top = `${top}px`;
      }
      frame = requestAnimationFrame(track);
    };
    window.addEventListener(
      "pointermove",
      (e) => {
        if (e.pointerId !== pointerId) return;
        if (!(e.buttons & 1)) return cancel();
        x = e.clientX;
        y = e.clientY;
        if (dragged.current || Math.hypot(x - start.x, y - start.y) < 5) return;
        // Capture on the list so a row moving or unmounting can't steal the release.
        list.setPointerCapture(pointerId);
        dragged.current = true;
        setDragging(true);
        track();
      },
      options,
    );
    window.addEventListener(
      "pointerup",
      (e) => {
        if (e.pointerId !== pointerId) return;
        x = e.clientX;
        y = e.clientY;
        if (dragged.current && e.button === 0) drop(hit());
        cancel();
      },
      options,
    );
    window.addEventListener(
      "pointercancel",
      (e) => {
        if (e.pointerId === pointerId) cancel();
      },
      options,
    );
    window.addEventListener("blur", cancel, options);
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape") cancel();
      },
      options,
    );
    return () => {
      listeners.abort();
      cancelAnimationFrame(frame);
      if (list.hasPointerCapture(pointerId)) list.releasePointerCapture(pointerId);
      setDragging(false);
      setTarget(null);
    };
  }, [start, present]);

  function row(e: DayEntry, children: ReactNode) {
    if (!enabled || !canMove(e.item, userId)) return children;
    const id = e.item.id;
    const down = (event: ReactPointerEvent<HTMLFieldSetElement>) => {
      if (start) return;
      dragged.current = false;
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      if ((event.target as Element).closest('[role="checkbox"]')) return;
      setStart({ id, x: event.clientX, y: event.clientY, pointerId: event.pointerId });
    };
    return (
      <fieldset
        key={id}
        style={{
          border: 0,
          padding: 0,
          margin: 0,
          minWidth: 0,
          userSelect: "none",
          opacity: dragging && start?.id === id ? 0.4 : 1,
        }}
        onPointerDown={down}
        onClickCapture={(event) => {
          // Escape can release capture while the mouse is still down over the original button.
          if (dragged.current && event.detail) event.stopPropagation();
        }}
        onContextMenu={(event) => {
          if (touching()) return;
          event.preventDefault();
          if (!start) setMenu({ id, x: event.clientX, y: event.clientY });
        }}
        onKeyDown={(event) => {
          if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          if (!start) setMenu({ id, x: rect.left, y: rect.bottom });
        }}
      >
        {children}
      </fieldset>
    );
  }

  const colors = useColors();
  const overlay =
    entry && menu ? (
      <ContextMenu
        label="Move to another day"
        at={menu}
        onClose={() => setMenu(null)}
        actions={days
          .filter((d) => d.date !== entry.item.dueOn)
          .map(({ date }) => ({
            label: `Move to ${fullDay(date)}`,
            enabled: true,
            run: () => {
              setMenu(null);
              move(date);
            },
          }))}
      />
    ) : entry && dragging ? (
      <div
        ref={ghost}
        inert
        style={{
          position: "fixed",
          pointerEvents: "none",
          width: 560,
          boxSizing: "border-box",
          backgroundColor: colors.card,
          border: `1.5px solid ${colors.outline}`,
          borderRadius: 14,
          padding: "2px 16px 2px 44px",
          boxShadow: "0 10px 28px rgba(15,20,40,0.2)",
        }}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          width="20"
          height="20"
          fill="none"
          stroke={colors.sub}
          strokeWidth="3"
          strokeLinecap="round"
          style={{ position: "absolute", left: 10, top: 18 }}
        >
          <path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01" />
        </svg>
        <ItemRow item={entry.item} today={today} quietToday meta={entry.spaceName} onToggle={() => {}} />
      </div>
    ) : null;
  return { scroll, row, target, overlay };
}
