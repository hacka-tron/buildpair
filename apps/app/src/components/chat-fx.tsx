import { type ReactNode, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Easing, Platform, View } from "react-native";
import { useColors } from "../lib/theme";
import { Faces } from "./kit";
import { Text } from "./text";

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

/** Whether to keep things still (the device asked for reduced motion). */
export const stillMotion = () => reduced;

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
export function TypingDots(props: { people: { id: string; name: string }[]; wide?: boolean }) {
  const colors = useColors();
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
  const who = typingLine(props.people.map((p) => p.name));
  return (
    <View
      accessibilityLiveRegion="polite"
      accessibilityLabel={who}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 9,
        width: "100%",
        maxWidth: 760 + (props.wide ? 64 : 0),
        alignSelf: "center",
        paddingHorizontal: props.wide ? 32 : 14,
        paddingVertical: 6,
      }}
    >
      <View aria-hidden>
        <Faces people={props.people.slice(0, 2)} size={26} />
      </View>
      <View
        aria-hidden
        style={{
          flexDirection: "row",
          gap: 4,
          backgroundColor: colors.bg,
          borderWidth: 1.5,
          borderColor: colors.outline,
          borderRadius: 11,
          paddingHorizontal: 11,
          paddingVertical: 9,
        }}
      >
        {dots.map((d, i) => (
          <Animated.View
            // biome-ignore lint/suspicious/noArrayIndexKey: three fixed dots
            key={i}
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: colors.sub,
              transform: [{ translateY: d.interpolate({ inputRange: [0, 1], outputRange: [0, -4] }) }],
            }}
          />
        ))}
      </View>
      <Text style={{ flexShrink: 1, fontSize: 14, color: colors.sub }}>{who}</Text>
    </View>
  );
}

/**
 * A heart that swells and fades over a message after a double-tap. It fills the (relatively placed)
 * parent and centers the heart in it, so give it the bubble's own box.
 */
export function HeartBurst(props: { onDone: () => void }) {
  const v = useRef(new Animated.Value(0)).current;
  const done = useRef(props.onDone);
  done.current = props.onDone;
  useEffect(() => {
    Animated.timing(v, { toValue: 1, duration: 650, useNativeDriver: native }).start(() => done.current());
  }, [v]);
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        alignItems: "center",
        justifyContent: "center",
        zIndex: 8,
      }}
    >
      <Animated.Text
        selectable={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{
          userSelect: "none",
          fontSize: 40,
          opacity: v.interpolate({ inputRange: [0, 0.2, 0.7, 1], outputRange: [0, 1, 1, 0] }),
          transform: [{ scale: v.interpolate({ inputRange: [0, 0.3, 1], outputRange: [0.3, 1.2, 1.4] }) }],
        }}
      >
        ❤️
      </Animated.Text>
    </View>
  );
}

/** Confetti colors (bright pieces that read on a light or a dark chat). */
const CONFETTI = ["#4169E1", "#2F9E5B", "#E0A526", "#D14D72", "#7A5CD6", "#2BA3B5"];
const RAIN_MS = 2800;

/**
 * Emoji (or confetti, with no emoji) falling once across the box it's placed in, then `onDone`. Light on
 * purpose: a few pieces, under three seconds. It never takes taps, is hidden from screen readers, and
 * draws nothing when the device asks for reduced motion.
 */
export function Rain(props: { emoji: string | null; height: number; onDone: () => void }) {
  const t = useRef(new Animated.Value(0)).current;
  const done = useRef(props.onDone);
  done.current = props.onDone;
  const [drops] = useState(() =>
    Array.from({ length: props.emoji ? 14 : 36 }, (_, i) => ({
      left: `${2 + Math.random() * 90}%` as const,
      start: Math.random() * 0.4,
      spin: (Math.random() - 0.5) * 540,
      size: props.emoji ? 22 + Math.random() * 12 : 8 + Math.random() * 6,
      color: CONFETTI[i % CONFETTI.length] as string,
    })),
  );
  useEffect(() => {
    if (reduced) {
      done.current();
      return;
    }
    const anim = Animated.timing(t, {
      toValue: 1,
      duration: RAIN_MS,
      easing: Easing.linear,
      useNativeDriver: native,
    });
    anim.start(({ finished }) => {
      if (finished) done.current();
    });
    return () => anim.stop();
  }, [t]);
  if (reduced) return null;
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      aria-hidden
      style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, overflow: "hidden", zIndex: 20 }}
    >
      {drops.map((d, i) => {
        const transform = [
          {
            translateY: t.interpolate({
              inputRange: [d.start, 1],
              outputRange: [-40, props.height + 40],
              extrapolate: "clamp",
            }),
          },
          {
            rotate: t.interpolate({
              inputRange: [d.start, 1],
              outputRange: ["0deg", `${d.spin}deg`],
              extrapolate: "clamp",
            }),
          },
        ];
        const fade = t.interpolate({ inputRange: [0, 0.75, 1], outputRange: [1, 1, 0] });
        return props.emoji ? (
          <Animated.Text
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed set of drops
            key={i}
            selectable={false}
            style={{
              position: "absolute",
              top: 0,
              left: d.left,
              fontSize: d.size,
              opacity: fade,
              transform,
              userSelect: "none",
            }}
          >
            {props.emoji}
          </Animated.Text>
        ) : (
          <Animated.View
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed set of drops
            key={i}
            style={{
              position: "absolute",
              top: 0,
              left: d.left,
              width: d.size,
              height: d.size * 0.45,
              borderRadius: 2,
              backgroundColor: d.color,
              opacity: fade,
              transform,
            }}
          />
        );
      })}
    </View>
  );
}
