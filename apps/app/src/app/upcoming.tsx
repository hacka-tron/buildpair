import { weekProgress } from "@buildpair/domain";
import type { Item } from "@buildpair/protocol";
import { router } from "expo-router";
import { useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import { BackLink, ItemRow } from "../components/kit";
import { PageHeader, pageStyle, Shell, useWide } from "../components/shell";
import { Text } from "../components/text";
import { ErrorText } from "../components/ui";
import { useUpcomingMove, weekday } from "../components/upcoming-move";
import { authClient } from "../lib/auth";
import { localToday } from "../lib/format";
import { applyChange, useSpaces } from "../lib/spaces";
import { radius, space, useColors } from "../lib/theme";
import { deleteItem, toggle, useHidden } from "../lib/ticks";
import { type DayEntry, upcoming } from "../lib/upcoming";
import { useVisibleViews } from "../lib/visible-spaces";

/** "Today", "Tomorrow", then "Monday, Oct 19". */
const dayTitle = (date: string, today: string, tomorrow: string) => {
  if (date === today) return "Today";
  if (date === tomorrow) return "Tomorrow";
  return new Date(`${date}T12:00:00`).toLocaleDateString(undefined, {
    weekday: "long",
    month: "short",
    day: "numeric",
  });
};

/**
 * The next seven days as one agenda, the way Things and Todoist show Upcoming: late things first, then a
 * heading per day with that day's things under it as ordinary rows you can tick. Empty days stay as a
 * single quiet line so the week still reads in order.
 */
export default function Upcoming() {
  const colors = useColors();
  const wide = useWide();
  const today = localToday();
  const { data: session } = authClient.useSession();
  const userId = session?.user.id ?? "";
  const { spaces, error } = useSpaces();
  const ids = useMemo(() => (spaces ?? []).map((s) => s.id), [spaces]);
  const views = useVisibleViews(ids, userId);
  const hidden = useHidden();
  const [problem, setProblem] = useState("");
  const { days, habits } = upcoming(spaces ?? [], views, userId, today);
  const move = useUpcomingMove(wide, days, userId, hidden, today);
  const tomorrow = days[1]?.date ?? "";
  const shown = (entries: DayEntry[]) => entries.filter((e) => !hidden.has(e.item.id));
  const late = shown(days[0]?.entries.filter((e) => e.late) ?? []);

  // A swipe's Reschedule opens the item in its space, straight on the Edit form.
  const swipeFor = (item: Item, spaceId: string) => ({
    userId,
    onReschedule: () =>
      router.push({ pathname: "/spaces/[id]", params: { id: spaceId, item: item.id, edit: "1" } }),
    onDelete: () => deleteItem(item, views[spaceId]?.items, userId, (c) => applyChange(spaceId, userId, c)),
  });

  const row = (e: DayEntry) =>
    move.row(
      e,
      <ItemRow
        key={e.item.id}
        item={e.item}
        today={today}
        quietToday
        meta={e.spaceName}
        swipe={swipeFor(e.item, e.spaceId)}
        onOpen={() =>
          router.push({
            pathname: "/spaces/[id]",
            params: { id: e.spaceId, item: e.item.parentId ?? e.item.id },
          })
        }
        onToggle={() => setProblem(toggle(e.item, today, (c) => applyChange(e.spaceId, userId, c)) ?? "")}
      />,
    );

  return (
    <Shell active="upcoming" tabs={!wide ? false : undefined}>
      <ScrollView ref={move.scroll} contentContainerStyle={pageStyle(wide, 80)}>
        {!wide ? <BackLink /> : null}
        <PageHeader title="Upcoming" sub="The next seven days, across your spaces" />
        <ErrorText>{error || problem}</ErrorText>

        {late.length ? (
          <View
            style={{
              marginTop: space.lg,
              backgroundColor: colors.block,
              borderRadius: radius.block,
              paddingTop: 4,
              paddingHorizontal: 18,
              paddingBottom: 8,
            }}
          >
            <View style={{ minHeight: 44, justifyContent: "center" }}>
              <Text accessibilityRole="header" style={{ fontSize: 17, fontWeight: "700", color: colors.ink }}>
                {late.length} overdue
              </Text>
            </View>
            {late.map((e) => row(e))}
          </View>
        ) : null}

        {days.map((d, i) => {
          const target = move.target === d.date;
          const entries = shown(d.entries.filter((e) => !e.late));
          const title = dayTitle(d.date, today, tomorrow);
          return (
            <View
              key={d.date}
              {...({ dataSet: { day: d.date } } as object)}
              style={
                target
                  ? {
                      marginTop: space.lg,
                      marginHorizontal: -14,
                      paddingHorizontal: 14,
                      paddingVertical: 10,
                      borderWidth: 2,
                      borderColor: colors.outline,
                      borderRadius: 14,
                      backgroundColor: colors.tint,
                    }
                  : {
                      marginTop: space.lg,
                      paddingTop: space.sm,
                      borderTopWidth: days[i - 1]?.date === move.target ? 0 : 1,
                      borderColor: colors.line,
                    }
              }
            >
              <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
                <Text
                  style={{
                    fontSize: target ? 17 : 15,
                    lineHeight: target ? 24 : undefined,
                    fontWeight: "700",
                    color: !target && d.date === today ? colors.deep : colors.ink,
                  }}
                >
                  {title}
                </Text>
                {target ? null : entries.length ? (
                  <Text style={{ fontSize: 12, color: colors.faint }}>{entries.length}</Text>
                ) : (
                  <Text style={{ fontSize: 13, color: colors.faint }}>Nothing planned</Text>
                )}
              </View>
              {target ? (
                <Text
                  style={{
                    fontSize: 14,
                    lineHeight: 20,
                    color: colors.noteInk,
                    paddingTop: 4,
                    paddingBottom: 62,
                  }}
                >
                  Let go to move it to {weekday(d.date)}
                </Text>
              ) : null}
              {entries.map((e) => row(e))}
            </View>
          );
        })}

        {habits.length ? (
          <View style={{ marginTop: space.xl }}>
            <Text style={{ fontSize: 15, fontWeight: "700", color: colors.ink }}>Habits this week</Text>
            {habits.map((h) => {
              const p = weekProgress(h.item, today);
              return (
                <ItemRow
                  key={h.item.id}
                  item={h.item}
                  today={today}
                  meta={`${h.spaceName} · ${p.done} of ${p.target} this week`}
                  swipe={swipeFor(h.item, h.spaceId)}
                  onOpen={() =>
                    router.push({ pathname: "/spaces/[id]", params: { id: h.spaceId, item: h.item.id } })
                  }
                  onToggle={() =>
                    setProblem(toggle(h.item, today, (c) => applyChange(h.spaceId, userId, c)) ?? "")
                  }
                />
              );
            })}
          </View>
        ) : null}
      </ScrollView>
      {move.overlay}
    </Shell>
  );
}
