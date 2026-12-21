import { type ComponentRef, useRef } from "react";
import { Modal, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { radius, space, useColors } from "../lib/theme";
import type { HoverState } from "./kit";
import { Text } from "./text";

export interface MenuAction {
  label: string;
  /** The key that does the same. */
  hint?: string;
  enabled: boolean;
  danger?: boolean;
  run: () => void;
}

const WIDTH = 220;
const ROW = 36;
const PAD = 6;

/**
 * A menu at the pointer (web). Arrow keys move, Enter picks, Escape or a click outside closes it. The keys
 * shown beside the actions are the screen's shortcuts, which the screen handles.
 */
export function ContextMenu(props: {
  /** What a screen reader calls it. */
  label: string;
  at: { x: number; y: number };
  actions: MenuAction[];
  onClose: () => void;
}) {
  const colors = useColors();
  const window_ = useWindowDimensions();
  const rows = useRef<(ComponentRef<typeof View> | null)[]>([]);
  const cursor = useRef(0);
  const enabled = props.actions.flatMap((a, i) => (a.enabled ? [i] : []));
  const focus = (i: number | undefined) => {
    if (i === undefined) return;
    cursor.current = i;
    (rows.current[i] as unknown as { focus?: () => void } | null)?.focus?.();
  };
  const onKeyDown = (e: { key: string; preventDefault: () => void }) => {
    const at = enabled.indexOf(cursor.current);
    const to: Record<string, number> = {
      ArrowDown: at + 1,
      ArrowUp: at - 1,
      Home: 0,
      End: enabled.length - 1,
    };
    const next = to[e.key];
    if (next === undefined) return;
    e.preventDefault();
    focus(enabled[(next + enabled.length) % enabled.length]);
  };
  // Kept on screen when the click was near the right or bottom edge.
  const height = props.actions.length * ROW + PAD * 2 + 2;
  const left = Math.max(space.sm, Math.min(props.at.x, window_.width - WIDTH - space.sm));
  const top = Math.max(space.sm, Math.min(props.at.y, window_.height - height - space.sm));
  return (
    <Modal
      transparent
      visible
      animationType="none"
      onRequestClose={props.onClose}
      onShow={() => focus(enabled[0])}
    >
      <Pressable
        onPress={props.onClose}
        // Not a keyboard stop: Escape closes it.
        tabIndex={-1}
        aria-hidden
        // A right-click outside closes it too, without the browser's menu on top.
        {...({
          onContextMenu: (e: { preventDefault: () => void }) => {
            e.preventDefault();
            props.onClose();
          },
        } as object)}
        style={StyleSheet.absoluteFill}
      />
      <View
        role="group"
        aria-label={props.label}
        {...({
          onKeyDown,
          onContextMenu: (e: { preventDefault: () => void }) => e.preventDefault(),
        } as object)}
        style={{
          position: "absolute",
          left,
          top,
          width: WIDTH,
          padding: PAD,
          borderRadius: radius.control,
          backgroundColor: colors.card,
          borderWidth: 1,
          borderColor: colors.line,
          boxShadow: "0 12px 32px -8px rgba(15,20,40,0.35)",
        }}
      >
        {props.actions.map((a, i) => (
          <Pressable
            key={a.label}
            ref={(el) => {
              rows.current[i] = el;
            }}
            onPress={a.run}
            disabled={!a.enabled}
            // The pointer and the arrows share one highlight.
            onHoverIn={() => (a.enabled ? focus(i) : undefined)}
            onFocus={() => {
              cursor.current = i;
            }}
            accessibilityRole="button"
            style={(state) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: space.md,
              height: ROW,
              paddingHorizontal: 10,
              borderRadius: radius.chip,
              opacity: a.enabled ? 1 : 0.4,
              backgroundColor: (state as HoverState & { focused?: boolean }).focused
                ? colors.tint
                : "transparent",
            })}
          >
            <Text style={{ flex: 1, fontSize: 14, color: a.danger ? colors.danger : colors.ink }}>
              {a.label}
            </Text>
            {a.hint ? (
              <Text aria-hidden style={{ fontSize: 12, color: colors.sub }}>
                {a.hint}
              </Text>
            ) : null}
          </Pressable>
        ))}
      </View>
    </Modal>
  );
}
