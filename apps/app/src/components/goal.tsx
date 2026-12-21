import type { Item } from "@buildpair/protocol";
import { Pressable, View } from "react-native";
import { goalDate, toDoLabel } from "../lib/goal";
import { useColors } from "../lib/theme";
import { Text } from "./text";

type Progress = { done: number; total: number; fraction: number; label: string };

/** The bar: an outlined track with a solid fill. Decorative, since the words beside it say the same. */
function Bar({ fraction }: { fraction: number }) {
  const colors = useColors();
  return (
    <View
      aria-hidden
      style={{
        height: 12,
        borderRadius: 5,
        borderWidth: 2,
        borderColor: colors.outline,
        overflow: "hidden",
      }}
    >
      <View
        style={{ width: `${Math.round(fraction * 100)}%`, height: "100%", backgroundColor: colors.solid }}
      />
    </View>
  );
}

/** The space's goal on top of its list (wide screens): its date, name, progress bar and steps done. */
export function GoalCard(props: { goal: Item; progress: Progress; today: string; onOpen: () => void }) {
  const colors = useColors();
  const date = goalDate(props.goal.dueOn, props.today);
  return (
    <Pressable
      onPress={props.onOpen}
      accessibilityRole="button"
      accessibilityLabel={`${date}: ${props.goal.title}. ${props.progress.label}. Open the goal.`}
      style={{ backgroundColor: colors.tint, borderRadius: 18, paddingVertical: 16, paddingHorizontal: 18 }}
    >
      <Text style={{ fontSize: 14, fontWeight: "600", color: colors.noteInk }}>{date}</Text>
      <Text
        style={{
          marginTop: 3,
          marginBottom: 12,
          fontSize: 20,
          lineHeight: 24,
          fontWeight: "700",
          letterSpacing: -0.4,
          color: colors.noteInk,
        }}
      >
        {props.goal.title}
      </Text>
      <Bar fraction={props.progress.fraction} />
      <Text style={{ marginTop: 7, fontSize: 14, color: colors.noteInk }}>{props.progress.label}</Text>
    </Pressable>
  );
}

/** The goal as a strip above the chat on a phone: its name, how many to-dos are left, and the bar. */
export function GoalStrip(props: {
  goal: Item;
  progress: Progress;
  toDo: number | null;
  onOpen: () => void;
}) {
  const colors = useColors();
  return (
    <Pressable
      onPress={props.onOpen}
      accessibilityRole="button"
      accessibilityLabel={`Goal: ${props.goal.title}. ${[props.progress.label, toDoLabel(props.toDo)].filter(Boolean).join(". ")}. Open the goal.`}
      style={{
        backgroundColor: colors.tint,
        paddingTop: 9,
        paddingBottom: 11,
        paddingHorizontal: 16,
        minHeight: 44,
      }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12, marginBottom: 7 }}>
        <Text numberOfLines={1} style={{ flex: 1, fontSize: 15, fontWeight: "700", color: colors.noteInk }}>
          {props.goal.title}
        </Text>
        <Text style={{ fontSize: 15, color: colors.noteInk }}>{toDoLabel(props.toDo)}</Text>
      </View>
      <Bar fraction={props.progress.fraction} />
    </Pressable>
  );
}
