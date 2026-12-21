import Feather from "@expo/vector-icons/Feather";
import {
  type ComponentProps,
  type ComponentRef,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Platform, Pressable, View } from "react-native";
import Swipeable, {
  type SwipeableMethods,
  SwipeDirection,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import {
  ACTION_WIDTH,
  claimOpenRow,
  EDGE_GUARD,
  FINISH_AT,
  releaseOpenRow,
  type SwipeActions,
  swipeAllowed,
  watchSwipeAllowed,
} from "../lib/swipe";
import { radius, space, useColors } from "../lib/theme";
import { Text } from "./text";

// Starting a drag in the outer few points would fight the phone's own back swipe from either edge. One
// object for every render, because a new one makes the library rebuild the gesture.
const EDGES = { left: -EDGE_GUARD, right: -EDGE_GUARD };

// On the web a row must always let the browser scroll the list. The library asks for that (touch-action
// pan-y) but sets "none" each time `enabled` comes back on, and then the list stops scrolling. Its styles
// are inline, so only !important wins.
const SCROLLS = { dataSet: { swipeRow: "true" } } as object;
if (Platform.OS === "web" && typeof document !== "undefined") {
  const style = document.createElement("style");
  style.textContent = "[data-swipe-row] * { touch-action: pan-y !important; }";
  document.head.appendChild(style);
}

/**
 * A row you can swipe on a touch screen: right far enough finishes it (`onFinish`, the same thing the
 * circle does), left shows Reschedule and Delete. The buttons are only drawn while the row is open, so a
 * closed row adds no keyboard stops or screen reader targets; both actions are also in the item's sheet.
 */
export function SwipeRow(props: {
  actions: SwipeActions;
  /** Don't swipe for now (several rows are being selected). */
  still: boolean;
  /** The item's title, for the buttons' labels. */
  label: string;
  onFinish: () => void;
  onReschedule: () => void;
  onDelete: () => void;
  /** What the row sits on; the page by default. */
  background?: string;
  children: React.ReactNode;
}) {
  const colors = useColors();
  const swipe = useRef<SwipeableMethods>(null);
  const box = useRef<ComponentRef<typeof View>>(null);
  const rect = useRef<{ x: number; y: number; width: number; height: number } | null>(null);
  /** What to do once the row has closed (Delete). */
  const afterClose = useRef<(() => void) | null>(null);
  // Whether the buttons and the Done hint are drawn. Nothing is drawn at rest, so the row looks as it always
  // did. It switches on when a drag starts, whichever way: the library reports the first move's direction
  // as "left" even for a drag to the right, so the direction can't pick a side. The row covers the other.
  const [active, setActive] = useState(false);
  // Not while a finger scrolls (the library's pan only looks at sideways distance, so a mostly vertical drag
  // that drifts sideways would open the row) and never for a mouse. See lib/swipe.ts.
  const allowed = useSyncExternalStore(watchSwipeAllowed, swipeAllowed, () => true);
  const me = useRef({
    close: () => swipe.current?.close(),
    rect: () => rect.current,
  }).current;

  // A row that goes away while open (deleted, or moved to another list) must not stay claimed.
  useEffect(() => () => releaseOpenRow(me), [me]);

  const buttons: {
    label: string;
    icon: ComponentProps<typeof Feather>["name"];
    run: () => void;
    fg: string;
    bg: string;
  }[] = [];
  if (props.actions.reschedule)
    buttons.push({
      label: "Reschedule",
      icon: "calendar",
      run: props.onReschedule,
      fg: colors.deep,
      bg: colors.tint,
    });
  buttons.push({
    label: "Delete",
    icon: "trash-2",
    run: props.onDelete,
    fg: colors.danger,
    bg: colors.dangerBg,
  });

  return (
    <View ref={box} {...SCROLLS}>
      <Swipeable
        ref={swipe}
        enabled={allowed && !props.still}
        hitSlop={EDGES}
        leftThreshold={props.actions.finish ? FINISH_AT : undefined}
        overshootLeft={false}
        overshootRight={false}
        onSwipeableOpenStartDrag={() => setActive(true)}
        onSwipeableWillOpen={(dir) => {
          if (dir === SwipeDirection.RIGHT) {
            // Far enough: finish it exactly as the circle would, then put the row back.
            props.onFinish();
            swipe.current?.close();
            return;
          }
          box.current?.measureInWindow((x, y, width, height) => {
            rect.current = { x, y, width, height };
          });
          claimOpenRow(me);
        }}
        onSwipeableClose={() => {
          setActive(false);
          releaseOpenRow(me);
          const next = afterClose.current;
          afterClose.current = null;
          next?.();
        }}
        renderLeftActions={
          props.actions.finish
            ? () => (
                // Only a hint of what the swipe does, so it is hidden from screen readers.
                <View
                  aria-hidden
                  importantForAccessibility="no-hide-descendants"
                  pointerEvents="none"
                  style={{
                    width: ACTION_WIDTH,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: space.xs,
                    backgroundColor: active ? colors.solid : "transparent",
                  }}
                >
                  {active ? (
                    <>
                      <Feather name="check" size={16} color="#fff" />
                      <Text style={{ fontSize: 14, fontWeight: "600", color: "#fff" }}>Done</Text>
                    </>
                  ) : null}
                </View>
              )
            : undefined
        }
        renderRightActions={() => (
          // The empty box keeps its width when closed, so the swipe knows how far to open.
          <View style={{ width: buttons.length * ACTION_WIDTH, flexDirection: "row" }}>
            {active
              ? buttons.map((b) => (
                  <Pressable
                    key={b.label}
                    onPress={() => {
                      // Delete waits until the row has closed: taking an open row off the screen mid-gesture
                      // makes the gesture library throw.
                      if (b.label === "Delete") afterClose.current = b.run;
                      else b.run();
                      swipe.current?.close();
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={`${b.label} ${props.label}`}
                    style={{
                      width: ACTION_WIDTH,
                      alignItems: "center",
                      justifyContent: "center",
                      gap: space.xs,
                      backgroundColor: b.bg,
                      borderRadius: radius.chip,
                    }}
                  >
                    <Feather name={b.icon} size={16} color={b.fg} />
                    <Text style={{ fontSize: 13, fontWeight: "600", color: b.fg }}>{b.label}</Text>
                  </Pressable>
                ))
              : null}
          </View>
        )}
        // While it slides the row needs a background, so the buttons don't show through.
        childrenContainerStyle={active ? { backgroundColor: props.background ?? colors.bg } : undefined}
      >
        {props.children}
      </Swipeable>
    </View>
  );
}
