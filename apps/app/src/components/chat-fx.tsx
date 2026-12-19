import { type ReactNode, useEffect, useRef } from "react";
import { AccessibilityInfo, Animated, Easing, Platform, Text, View } from "react-native";
import { colors } from "../lib/theme";

/**
 * The small motions that make the chat feel alive (see docs/design/chat-study.md). Everything here stays
 * still when the device asks for reduced motion.
 */

// The web has no native animation driver; asking for it there only logs a warning.
const native = Platform.OS !== "web";

let reduced = false;
void AccessibilityInfo.isReduceMotionEnabled?.()
  .then((on) => {
    reduced = on;
  })
  .catch(() => undefined);
AccessibilityInfo.addEventListener?.("reduceMotionChanged", (on) => {
  reduced = on;
});

/** Grows in from slightly small, once, when `animate` is true at first render. */
export function PopIn(props: { animate: boolean; children: ReactNode; from?: "left" | "right" | "center" }) {
  const progress = useRef(new Animated.Value(props.animate && !reduced ? 0 : 1)).current;
  useEffect(() => {
    if (!props.animate || reduced) return;
    Animated.spring(progress, { toValue: 1, friction: 6, tension: 120, useNativeDriver: native }).start();
  }, [props.animate, progress]);
  const shift = props.from === "right" ? 16 : props.from === "left" ? -16 : 0;
  return (
    <Animated.View
      style={{
        opacity: progress,
        transform: [
          { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [0.85, 1] }) },
          { translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [shift, 0] }) },
        ],
      }}
    >
      {props.children}
    </Animated.View>
  );
}

/** Who is typing, in words: "Dana is typing", "Dana and Sam are typing", "Dana, Sam and 2 others are typing". */
export function typingLine(names: string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return `${names[0]} is typing`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing`;
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]} are typing`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} others are typing`;
}

/** "Dana is typing" with three bouncing dots (still when the device asks for reduced motion). */
export function TypingDots(props: { names: string[] }) {
  const dots = useRef([0, 1, 2].map(() => new Animated.Value(0))).current;
  useEffect(() => {
    if (reduced) return;
    const loops = dots.map((d, i) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(i * 140),
          Animated.timing(d, {
            toValue: 1,
            duration: 260,
            easing: Easing.out(Easing.quad),
            useNativeDriver: native,
          }),
          Animated.timing(d, {
            toValue: 0,
            duration: 260,
            easing: Easing.in(Easing.quad),
            useNativeDriver: native,
          }),
          Animated.delay((2 - i) * 140 + 200),
        ]),
      ),
    );
    for (const l of loops) l.start();
    return () => {
      for (const l of loops) l.stop();
    };
  }, [dots]);
  const who = typingLine(props.names);
  return (
    <View
      accessibilityLiveRegion="polite"
      accessibilityLabel={who}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 16,
        paddingVertical: 6,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          gap: 4,
          backgroundColor: colors.tint,
          borderRadius: 14,
          paddingHorizontal: 12,
          paddingVertical: 10,
        }}
      >
        {dots.map((d, i) => (
          <Animated.View
            // biome-ignore lint/suspicious/noArrayIndexKey: three fixed dots
            key={i}
            style={{
              width: 7,
              height: 7,
              borderRadius: 4,
              backgroundColor: colors.sub,
              transform: [{ translateY: d.interpolate({ inputRange: [0, 1], outputRange: [0, -4] }) }],
            }}
          />
        ))}
      </View>
      <Text style={{ fontSize: 12, color: colors.faint }}>{who}</Text>
    </View>
  );
}
