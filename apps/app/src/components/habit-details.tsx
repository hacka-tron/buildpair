import { habitMonth, habitSkips, type SpaceState, weekProgress, weeksInRow } from "@buildpair/domain";
import type { Item } from "@buildpair/protocol";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { localToday } from "../lib/format";
import { useColors } from "../lib/theme";
import { Icon } from "./kit";
import { Text } from "./text";

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const localDay = (at: string) => localToday(new Date(at));
const monthName = (month: string) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });

export function HabitDetails({
  item,
  today,
  view,
  actions,
  onClose,
}: {
  item: Item;
  today: string;
  view?: SpaceState;
  onClose: () => void;
  actions?: { done: () => void; skip: () => void; edit: () => void };
}) {
  const colors = useColors();
  const [month, setMonth] = useState(today.slice(0, 7));
  const grid = habitMonth(item, month, today, localDay(item.createdAt));
  const skips = habitSkips(item, view?.messages ?? [], month, localDay);
  const { done, target } = weekProgress(item, today);
  const weeks = weeksInRow(item, today);
  const name = monthName(month);
  const doneToday = item.doneOn.includes(today);

  const stat = (value: string, label: string) => (
    <View
      style={{
        flex: 1,
        backgroundColor: colors.surface,
        borderRadius: 14,
        paddingVertical: 12,
        paddingHorizontal: 14,
      }}
    >
      <Text style={{ fontSize: 20, lineHeight: 28, fontWeight: "800", color: colors.noteInk }}>{value}</Text>
      <Text style={{ fontSize: 14, lineHeight: 20, color: colors.noteInk }}>{label}</Text>
    </View>
  );
  const arrow = (to: string | null, icon: "chevron-left" | "chevron-right") =>
    to ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${monthName(to)} ${to.slice(0, 4)}`}
        onPress={() => setMonth(to)}
        style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name={icon} size={22} color={colors.ink} />
      </Pressable>
    ) : null;
  const button = (label: string, onPress: () => void, primary = false) => (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={{
        flex: primary ? 1 : undefined,
        minHeight: 44,
        paddingHorizontal: 16,
        borderRadius: 12,
        backgroundColor: primary ? colors.solid : colors.surface,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text style={{ fontSize: 15, fontWeight: "700", color: primary ? colors.onSolid : colors.noteInk }}>
        {label}
      </Text>
    </Pressable>
  );

  return (
    <>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginBottom: -10 }}>
        <Text
          style={{
            flex: 1,
            fontSize: 24,
            lineHeight: 29,
            fontWeight: "800",
            letterSpacing: -0.72,
            color: colors.ink,
          }}
        >
          {item.title}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close"
          onPress={onClose}
          style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="x" size={22} color={colors.ink} />
        </Pressable>
      </View>
      <Text style={{ fontSize: 15, lineHeight: 21, color: colors.sub }}>
        Habit{view?.name ? ` in ${view.name}` : ""}
        {target ? `, ${target} ${target === 1 ? "time" : "times"} a week` : ""}
      </Text>
      <View style={{ flexDirection: "row", gap: 10 }}>
        {stat(target ? `${done} of ${target}` : String(done), "this week")}
        {weeks >= 2 ? stat(`${weeks} weeks`, `in a row at ${target} or more`) : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", minHeight: 44 }}>
        <Text style={{ fontSize: 17, fontWeight: "700", color: colors.ink }}>{name}</Text>
        <Text style={{ flex: 1, paddingLeft: 10, fontSize: 14, color: colors.sub }}>
          {grid.count} {grid.count === 1 ? "day" : "days"} done
        </Text>
        {arrow(grid.previous, "chevron-left")}
        {arrow(grid.next, "chevron-right")}
      </View>
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", gap: 4 }}>
          {weekdays.map((day) => (
            <Text
              key={day}
              style={{ flex: 1, fontSize: 13, lineHeight: 18, color: colors.sub, textAlign: "center" }}
            >
              {day}
            </Text>
          ))}
        </View>
        {grid.rows.map((row) => (
          <View key={row.find((cell) => cell)?.day} style={{ flexDirection: "row", gap: 4 }}>
            {row.map((cell, i) => {
              if (!cell) return <View key={weekdays[i]} style={{ flex: 1 }} />;
              const { day, done } = cell;
              const now = day === today;
              const number = Number(day.slice(8));
              return (
                <View key={day} style={{ flex: 1, alignItems: "center" }}>
                  <View
                    accessible
                    accessibilityRole="image"
                    accessibilityLabel={`${now ? "Today, " : ""}${name} ${number}, ${done ? "done" : "not done"}`}
                    style={{
                      width: 38,
                      maxWidth: "100%",
                      height: 38,
                      borderRadius: 11,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: done ? colors.solid : undefined,
                      borderWidth: now ? 2 : 0,
                      borderColor: done ? colors.ink : colors.outline,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 15,
                        fontWeight: done || now ? "700" : "400",
                        color: done
                          ? colors.onSolid
                          : now
                            ? colors.blueText
                            : day > today
                              ? colors.sub
                              : colors.ink,
                      }}
                    >
                      {number}
                    </Text>
                  </View>
                </View>
              );
            })}
          </View>
        ))}
      </View>
      {skips.map(({ day, line }) => (
        <View key={day} style={{ borderTopWidth: 1, borderColor: colors.line, paddingTop: 12 }}>
          <Text style={{ fontSize: 15, lineHeight: 21, fontWeight: "700", color: colors.ink }}>
            Skipped {name} {Number(day.slice(8))}
          </Text>
          {line?.body ? (
            <Text style={{ fontSize: 15, lineHeight: 21, color: colors.sub }}>{line.body}</Text>
          ) : null}
        </View>
      ))}
      {actions ? (
        <View style={{ flexDirection: "row", gap: 10 }}>
          {!doneToday ? button("Done today", actions.done, true) : null}
          {!doneToday && !item.skippedOn.includes(today) ? button("Skip today", actions.skip) : null}
          {button("Edit", actions.edit)}
        </View>
      ) : null}
    </>
  );
}
