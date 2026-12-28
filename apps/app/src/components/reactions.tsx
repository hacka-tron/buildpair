import { useEffect, useRef, useState } from "react";
import { Animated, Platform, Pressable, View } from "react-native";
import { pressedState } from "../lib/accessibility";
import { useColors } from "../lib/theme";
import { Emoji } from "./emoji";
import { type HoverState, Icon, type IconName } from "./kit";
import { Text } from "./text";

/**
 * Reactions the way Teams does them: a small floating bar of quick reactions appears on a message's top
 * edge when you hover it (or press and hold on a phone), each emoji grows under the pointer, and the
 * reactions sit as pills hanging off the message's bottom edge. A new reaction lands with a bounce, and
 * hovering a pill shows who reacted.
 */

export const QUICK_REACTIONS = ["👍", "❤️", "🔥", "😂", "🙌", "👏"];

const native = Platform.OS !== "web";

/** Copy needs the browser's clipboard (phones would need a native module). */
const COPYABLE = typeof navigator !== "undefined" && Boolean(navigator.clipboard);

function MenuItem(props: { icon: IconName; label: string; danger?: boolean; onPress: () => void }) {
  const colors = useColors();
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityRole="menuitem"
      style={(state) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 12,
        minHeight: 44,
        // The web adds `hovered`; React Native's type doesn't list it.
        backgroundColor: (state as HoverState).hovered ? colors.hover : "transparent",
      })}
    >
      <Icon name={props.icon} size={14} color={props.danger ? colors.danger : colors.sub} />
      <Text style={{ fontSize: 13, color: props.danger ? colors.danger : colors.ink }}>{props.label}</Text>
    </Pressable>
  );
}

/** One emoji in the bar: grows when pointed at or pressed. */
function BarEmoji(props: { emoji: string; onPress: () => void }) {
  const scale = useRef(new Animated.Value(1)).current;
  const to = (v: number) =>
    Animated.spring(scale, { toValue: v, friction: 5, tension: 220, useNativeDriver: native }).start();
  return (
    <Pressable
      onPress={props.onPress}
      onHoverIn={() => to(1.35)}
      onHoverOut={() => to(1)}
      onPressIn={() => to(1.2)}
      onPressOut={() => to(1)}
      accessibilityRole="button"
      accessibilityLabel={`React ${props.emoji}`}
      style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
    >
      <Animated.View style={{ transform: [{ scale }] }}>
        <Emoji emoji={props.emoji} size={24} />
      </Animated.View>
    </Pressable>
  );
}

/**
 * The floating bar of quick reactions. `side` is the bubble edge it's anchored to (its outer edge, so a
 * short bubble's bar grows into the empty side), and it fades and slides in when it appears.
 */
export function ReactionBar(props: {
  visible: boolean;
  side: "left" | "right";
  /** Missing where nothing can be added (an archived space): the bar is then only More. */
  onReact?: (emoji: string) => void;
  /** Missing for your own messages. */
  onReport?: () => void;
  /** The message's words, for "Copy text" in the More menu. */
  text?: string;
  /** The pointer is over the bar itself, so it stays. */
  onHoverIn?: () => void;
  onHoverOut?: () => void;
}) {
  const colors = useColors();
  const v = useRef(new Animated.Value(0)).current;
  const [mounted, setMounted] = useState(props.visible);
  const [menu, setMenu] = useState(false);
  useEffect(() => {
    if (props.visible) setMounted(true);
    else setMenu(false);
    Animated.timing(v, { toValue: props.visible ? 1 : 0, duration: 140, useNativeDriver: native }).start(
      ({ finished }) => {
        if (finished && !props.visible) setMounted(false);
      },
    );
  }, [props.visible, v]);
  const { onReact } = props;
  if (!mounted || (!onReact && !props.onReport && !(props.text && COPYABLE))) return null;
  return (
    <Animated.View
      onPointerEnter={props.onHoverIn}
      onPointerLeave={props.onHoverOut}
      style={{
        position: "absolute",
        top: -36,
        [props.side]: 8,
        zIndex: 10,
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: 4,
        borderRadius: 14,
        backgroundColor: colors.card,
        // A hairline keeps its edge in dark mode, where a shadow doesn't show.
        borderWidth: 1,
        borderColor: colors.line,
        shadowColor: "#151A26",
        shadowOpacity: 0.16,
        shadowRadius: 12,
        shadowOffset: { width: 0, height: 4 },
        elevation: 6,
        opacity: v,
        transform: [
          { translateY: v.interpolate({ inputRange: [0, 1], outputRange: [6, 0] }) },
          { scale: v.interpolate({ inputRange: [0, 1], outputRange: [0.92, 1] }) },
        ],
      }}
    >
      {onReact ? QUICK_REACTIONS.map((e) => <BarEmoji key={e} emoji={e} onPress={() => onReact(e)} />) : null}
      {/* Less common actions wait behind More, like Teams, so Report isn't one slip away from a reaction. */}
      <Pressable
        onPress={() => setMenu((m) => !m)}
        accessibilityRole="button"
        accessibilityLabel="More actions"
        aria-expanded={menu}
        style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name="more-horizontal" size={20} color={colors.sub} />
      </Pressable>
      {menu ? (
        <View
          style={{
            position: "absolute",
            top: 46,
            [props.side]: 0,
            minWidth: 150,
            paddingVertical: 4,
            borderRadius: 10,
            backgroundColor: colors.card,
            borderWidth: 1,
            borderColor: colors.line,
            shadowColor: "#000",
            shadowOpacity: 0.18,
            shadowRadius: 10,
            shadowOffset: { width: 0, height: 3 },
            elevation: 6,
          }}
        >
          {props.text && COPYABLE ? (
            <MenuItem
              icon="copy"
              label="Copy text"
              onPress={() => {
                void navigator.clipboard.writeText(props.text ?? "").catch(() => undefined);
                setMenu(false);
              }}
            />
          ) : null}
          {props.onReport ? (
            <MenuItem
              icon="flag"
              label="Report"
              danger
              onPress={() => {
                setMenu(false);
                props.onReport?.();
              }}
            />
          ) : null}
          {!props.onReport && !(props.text && COPYABLE) ? (
            <Text style={{ fontSize: 13, color: colors.faint, paddingHorizontal: 12, paddingVertical: 8 }}>
              Nothing else here
            </Text>
          ) : null}
        </View>
      ) : null}
    </Animated.View>
  );
}

/** One pill: emoji and count. It bounces when its count changes after it first showed. */
function Pill(props: {
  emoji: string;
  users: string[];
  mine: boolean;
  names: string;
  bounce: boolean;
  /** Missing when reactions can't change: the pill only says what's there. */
  onPress?: () => void;
}) {
  const colors = useColors();
  const pop = useRef(new Animated.Value(props.bounce ? 0 : 1)).current;
  const [tip, setTip] = useState(false);
  useEffect(() => {
    if (!props.bounce) return;
    pop.setValue(0);
    Animated.spring(pop, { toValue: 1, friction: 4, tension: 160, useNativeDriver: native }).start();
  }, [props.bounce, pop]);
  const emojiScale = pop.interpolate({ inputRange: [0, 0.6, 1], outputRange: [0.4, 1.35, 1] });
  return (
    <View>
      {tip ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            bottom: 34,
            left: 0,
            zIndex: 20,
            backgroundColor: colors.bar,
            borderRadius: 8,
            paddingHorizontal: 8,
            paddingVertical: 5,
            minWidth: 80,
            maxWidth: 220,
          }}
        >
          <Text style={{ fontSize: 12, color: "#fff" }}>
            {props.emoji} {props.names}
          </Text>
        </View>
      ) : null}
      <Pressable
        onPress={props.onPress}
        onHoverIn={() => setTip(true)}
        onHoverOut={() => setTip(false)}
        // 28 tall to look like the canvas, 44 to touch.
        hitSlop={{ top: 8, bottom: 8, left: 2, right: 2 }}
        accessibilityRole={props.onPress ? "button" : "image"}
        {...pressedState(props.onPress ? props.mine : undefined)}
        // Not a keyboard stop when there is nothing to press.
        {...(props.onPress ? {} : { tabIndex: -1 as const })}
        accessibilityLabel={`${props.emoji} ${props.users.length}, from ${props.names}`}
        style={({ pressed }: { pressed: boolean }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 3,
          minHeight: 28,
          paddingHorizontal: 9,
          borderRadius: 9,
          // Yours is filled and outlined in blue; others' are quiet. It hangs off the bubble's bottom edge.
          borderWidth: 1.5,
          borderColor: props.mine ? colors.outline : colors.line,
          backgroundColor: props.mine ? colors.tint : colors.card,
          transform: [{ scale: pressed && props.onPress ? 0.92 : 1 }],
        })}
      >
        <Animated.View style={{ transform: [{ scale: emojiScale }] }}>
          <Emoji emoji={props.emoji} size={17} />
        </Animated.View>
        <Text style={{ fontSize: 14, fontWeight: "700", color: props.mine ? colors.deep : colors.ink }}>
          {props.users.length}
        </Text>
      </Pressable>
    </View>
  );
}

/**
 * The reactions on a message, as pills overlapping its bottom edge. Reactions already there when it first
 * shows stay still; ones added later bounce in.
 */
export function ReactionSummary(props: {
  reactions: Record<string, string[]>;
  userId: string;
  nameOf: (userId: string) => string;
  align: "flex-start" | "flex-end";
  onReact?: (emoji: string) => void;
}) {
  const first = useRef<Record<string, number> | null>(null);
  if (first.current === null)
    first.current = Object.fromEntries(Object.entries(props.reactions).map(([e, u]) => [e, u.length]));
  const entries = Object.entries(props.reactions);
  if (entries.length === 0) return null;
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 4,
        alignSelf: props.align,
        marginTop: -9,
        marginHorizontal: 10,
        zIndex: 5,
      }}
    >
      {entries.map(([emoji, users]) => (
        <Pill
          // A new count remounts the pill, so it bounces.
          key={`${emoji}-${users.length}`}
          emoji={emoji}
          users={users}
          mine={users.includes(props.userId)}
          names={users.map(props.nameOf).join(", ")}
          bounce={first.current?.[emoji] !== users.length}
          onPress={props.onReact && (() => props.onReact?.(emoji))}
        />
      ))}
    </View>
  );
}
