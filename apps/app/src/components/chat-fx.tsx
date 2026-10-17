import { type ReactNode, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Easing, Platform, Text, View } from "react-native";
import { colors } from "../lib/theme";

/**
 * The small motions that make the chat feel alive (see docs/design/chat-study.md): messages pop in,
 * typing dots bounce, a heart bursts on double-tap, and some words make emoji fall, WeChat style.
 * Everything here stays still when the device asks for reduced motion.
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

const EMOJI = /^(?:\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|\p{Emoji_Modifier})*\s*){1,3}$/u;

/** A message of one to three emoji and nothing else, shown big without a bubble. */
export const isBigEmoji = (text: string) => EMOJI.test(text.trim());

/** Words that make emoji fall when the message arrives, and the emoji they bring. */
const EFFECTS: [RegExp, string][] = [
  [/\b(?:happy birthday|hbd)\b|生日快乐/i, "🎂"],
  [/\bcongrat(?:s|ulations)\b|恭喜/i, "🎉"],
  [/\b(?:shipped|launched|ship it|we're live|it's live)\b/i, "🚀"],
  [/\blet'?s go+\b/i, "🔥"],
  [/\bproud of you\b/i, "🌟"],
  [/🎉/u, "🎉"],
];

export function effectFor(text: string): string | null {
  for (const [re, emoji] of EFFECTS) if (re.test(text)) return emoji;
  return null;
}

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

/** "Dana is typing" with three bouncing dots. */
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
  if (props.names.length === 0) return null;
  const who =
    props.names.length === 1
      ? `${props.names[0]} is typing`
      : props.names.length === 2
        ? `${props.names[0]} and ${props.names[1]} are typing`
        : "Several people are typing";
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

/** A heart that swells and fades over a message after a double-tap. */
export function HeartBurst(props: { onDone: () => void }) {
  const v = useRef(new Animated.Value(0)).current;
  const done = useRef(props.onDone);
  done.current = props.onDone;
  useEffect(() => {
    Animated.timing(v, { toValue: 1, duration: reduced ? 1 : 650, useNativeDriver: native }).start(() =>
      done.current(),
    );
  }, [v]);
  return (
    <Animated.Text
      pointerEvents="none"
      selectable={false}
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        top: -14,
        textAlign: "center",
        userSelect: "none",
        fontSize: 40,
        opacity: v.interpolate({ inputRange: [0, 0.2, 0.7, 1], outputRange: [0, 1, 1, 0] }),
        transform: [{ scale: v.interpolate({ inputRange: [0, 0.3, 1], outputRange: [0.3, 1.2, 1.4] }) }],
      }}
    >
      ❤️
    </Animated.Text>
  );
}

/** One falling piece of a rain: an emoji, or a colored scrap of confetti. */
function Drop(props: { emoji?: string; color?: string; height: number; onDone?: () => void }) {
  const y = useRef(new Animated.Value(0)).current;
  const [spec] = useState(() => ({
    left: `${Math.random() * 92}%` as const,
    delay: Math.random() * 700,
    duration: 1600 + Math.random() * 1200,
    spin: (Math.random() - 0.5) * 720,
    size: props.emoji ? 22 + Math.random() * 16 : 8 + Math.random() * 6,
  }));
  const done = useRef(props.onDone);
  done.current = props.onDone;
  useEffect(() => {
    Animated.sequence([
      Animated.delay(spec.delay),
      Animated.timing(y, {
        toValue: 1,
        duration: spec.duration,
        easing: Easing.in(Easing.quad),
        useNativeDriver: native,
      }),
    ]).start(() => done.current?.());
  }, [y, spec]);
  const transform = [
    { translateY: y.interpolate({ inputRange: [0, 1], outputRange: [-60, props.height + 60] }) },
    { rotate: y.interpolate({ inputRange: [0, 1], outputRange: ["0deg", `${spec.spin}deg`] }) },
  ];
  return props.emoji ? (
    <Animated.Text style={{ position: "absolute", top: 0, left: spec.left, fontSize: spec.size, transform }}>
      {props.emoji}
    </Animated.Text>
  ) : (
    <Animated.View
      style={{
        position: "absolute",
        top: 0,
        left: spec.left,
        width: spec.size,
        height: spec.size * 0.45,
        borderRadius: 2,
        backgroundColor: props.color,
        transform,
      }}
    />
  );
}

const CONFETTI = ["#4169E1", "#2F9E5B", "#E0A526", "#D14D72", "#7A5CD6", "#2BA3B5"];

/**
 * Emoji (or confetti, with no emoji) falling across the area it's placed in, once. Nothing shows when
 * the device asks for reduced motion.
 */
export function Rain(props: { emoji: string | null; height: number; onDone: () => void }) {
  const count = props.emoji ? 22 : 60;
  const left = useRef(count);
  const [drops] = useState(() => Array.from({ length: count }, (_, i) => i));
  useEffect(() => {
    if (reduced) props.onDone();
  }, [props.onDone]);
  if (reduced) return null;
  return (
    <View
      pointerEvents="none"
      style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, overflow: "hidden" }}
    >
      {drops.map((i) => (
        <Drop
          key={i}
          emoji={props.emoji ?? undefined}
          color={CONFETTI[i % CONFETTI.length]}
          height={props.height}
          onDone={() => {
            left.current -= 1;
            if (left.current === 0) props.onDone();
          }}
        />
      ))}
    </View>
  );
}
