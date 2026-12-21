import { newId, parseQuickAdd, type SpaceState, weekProgress } from "@buildpair/domain";
import type { Item, Repeat } from "@buildpair/protocol";
import { Redirect, router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { ItemSheet } from "../components/item-sheet";
import {
  Avatar,
  Card,
  Chip,
  ChipRow,
  Fab,
  Faces,
  Icon,
  ItemRow,
  SectionHeader,
  Sheet,
  SpaceTile,
} from "../components/kit";
import { kindOf, NO_SCHEDULE, type Schedule, SchedulePanel, scheduleLabel } from "../components/schedule";
import { SelectionBar, useSelection } from "../components/selection";
import { PageHeader, Shell, useWide } from "../components/shell";
import { Text, TextInput } from "../components/text";
import { Button, ErrorText } from "../components/ui";
import type { SpaceSummary } from "../lib/api";
import { authClient } from "../lib/auth";
import { localToday, longDate } from "../lib/format";
import { inviteToFollow, useDropOpenedInvite } from "../lib/invite";
import { useShortcuts } from "../lib/shortcuts";
import { applyChange, useSpaces, useSpaceViews } from "../lib/spaces";
import { TEMPLATES, type Template } from "../lib/templates";
import { radius, space, useColors } from "../lib/theme";
import { deleteItem, isTicked, notify, toggle, useHeld, useHidden } from "../lib/ticks";

/**
 * What's on today: anything open that's due today or earlier, habits, top-level things without a
 * date, and goal steps that are due.
 */
function forToday(item: Item, today: string, view: SpaceState | undefined) {
  if (item.status !== "open") return false;
  if (item.parentId) {
    if (view?.items[item.parentId]?.status !== "open") return false;
    return Boolean(item.dueOn && item.dueOn <= today);
  }
  return !item.dueOn || item.dueOn <= today;
}

type Place = "late" | "today" | "anytime" | "done" | null;

/**
 * Where an item shows on Today. Late things gather in Overdue, things with no date in Anytime (folded),
 * and the rest under their space. A just-ticked item keeps its place for a moment, so a mis-tap is easy
 * to undo, and then it moves to its space's done items.
 */
function placeOf(item: Item, today: string, view: SpaceState | undefined, held: ReadonlySet<string>): Place {
  const ticked = doneOnDay(item, today);
  if (ticked && !held.has(item.id)) return "done";
  // A repeating to-do has already moved on to its next date; keep it where it was while it settles.
  if (ticked && item.repeat) {
    const was = view?.rolledFrom[item.id]?.[today];
    return was && was < today ? "late" : "today";
  }
  if (!ticked && (!forToday(item, today, view) || skippedToday(item, today))) return null;
  if (item.kind === "habit") return "today";
  if (!item.dueOn) return item.parentId ? null : "anytime";
  if (item.dueOn > today) return null;
  return item.dueOn < today ? "late" : "today";
}

// Items finished before finish days were recorded fall back to their due day.
const doneOnDay = (item: Item, today: string) =>
  item.doneOn.includes(today) ||
  (item.kind !== "habit" && item.status === "done" && item.doneOn.length === 0 && item.dueOn === today);
const skippedToday = (item: Item, today: string) => item.skippedOn.includes(today);

/** An invite link opened signed out comes back here after sign-in with its token; carry on to the join screen. */
export default function Index() {
  const { token } = useLocalSearchParams<{ token?: string | string[] }>();
  const to = inviteToFollow(token);
  useDropOpenedInvite();
  if (to) return <Redirect href={to as "/join/[token]"} />;
  return <Today />;
}

function Today() {
  const colors = useColors();
  const wide = useWide();
  const today = localToday();
  const { data: session } = authClient.useSession();
  const userId = session?.user.id ?? "";
  const { spaces, error } = useSpaces();
  const waiting = (spaces ?? []).reduce((n, s) => n + (s.role === "owner" ? (s.requests ?? 0) : 0), 0);
  const ids = useMemo(() => (spaces ?? []).map((s) => s.id), [spaces]);
  const views = useSpaceViews(ids, userId);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const params = useLocalSearchParams<{ add?: string }>();
  const [adding, setAdding] = useState(params.add === "1");
  useEffect(() => {
    if (params.add === "1") setAdding(true);
  }, [params.add]);
  const [showUpcoming, setShowUpcoming] = useState(true);
  const selection = useSelection();
  // A goal just made from a template opens as soon as it shows up in the space.
  const [toOpen, setToOpen] = useState<{ spaceId: string; itemId: string } | null>(null);
  useEffect(() => {
    const item = toOpen && views[toOpen.spaceId]?.items[toOpen.itemId];
    if (!toOpen || !item) return;
    setOpened({ spaceId: toOpen.spaceId, item });
    setToOpen(null);
  }, [toOpen, views]);
  const [problem, setProblem] = useState("");
  const [opened, setOpened] = useState<{ spaceId: string; item: Item; edit?: boolean } | null>(null);
  // What a swipe on a row does besides finishing it: Reschedule opens the sheet on its Edit form.
  const swipeFor = (item: Item, spaceId: string, view: SpaceState | undefined) => ({
    userId,
    onReschedule: () => setOpened({ spaceId, item, edit: true }),
    onDelete: () => deleteItem(item, view?.items, userId, (c) => applyChange(spaceId, userId, c)),
  });
  // Q adds something from anywhere on Today (on the web, when you're not typing).
  useShortcuts({ q: () => setAdding(true) }, !adding);

  const held = useHeld();
  const hidden = useHidden();
  const groups = (spaces ?? []).map((s) => {
    const view = views[s.id];
    // Your own things only: what others share shows in their spaces, not on your list.
    const all = Object.values(view?.items ?? {}).filter((i) => i.ownerId === userId && !hidden.has(i.id));
    const by = (where: Place) => all.filter((i) => placeOf(i, today, view, held) === where);
    return {
      space: s,
      view,
      open: by("today"),
      doneToday: by("done"),
      late: by("late"),
      anytime: by("anytime"),
    };
  });
  const late = groups.flatMap((g) => g.late.map((item) => ({ item, space: g.space, view: g.view })));
  const anytime = groups.flatMap((g) => g.anytime.map((item) => ({ item, space: g.space, view: g.view })));
  const shown = groups.filter((g) => g.open.length + g.doneToday.length > 0);
  const left =
    groups.reduce((n, g) => n + g.open.filter((i) => !isTicked(i, today)).length, 0) +
    late.filter(({ item }) => !isTicked(item, today)).length;
  // Late things move to today in one go (keeping their times), with Undo putting the old days back.
  const moveLateToToday = () => {
    const targets = late.filter(({ item }) => !isTicked(item, today));
    const failed = targets
      .map(({ item, space: s }) =>
        applyChange(s.id, userId, { type: "item.edit", payload: { itemId: item.id, dueOn: today } }),
      )
      .filter(Boolean);
    if (failed.length) return setProblem(failed[0] ?? "");
    notify(targets.length === 1 ? "Moved to today" : `${targets.length} moved to today`, () => {
      for (const { item, space: s } of targets)
        applyChange(s.id, userId, {
          type: "item.edit",
          payload: { itemId: item.id, dueOn: item.dueOn, dueTime: item.dueTime },
        });
    });
  };
  const [showAnytime, setShowAnytime] = useState(false);
  const row = (
    { item, space: s, view }: { item: Item; space: SpaceSummary; view: SpaceState | undefined },
    withSpace: boolean,
  ) => (
    <ItemRow
      key={item.id}
      item={item}
      today={today}
      meta={(withSpace ? [s.name, metaFor(item, today, view)] : [metaFor(item, today, view)])
        .filter(Boolean)
        .join(" · ")}
      selection={selection.rowProps(item, s.id, userId)}
      swipe={swipeFor(item, s.id, view)}
      onOpen={() => setOpened({ spaceId: s.id, item })}
      onToggle={() => setProblem(toggle(item, today, (c) => applyChange(s.id, userId, c)) ?? "")}
      quietToday
    />
  );
  const done = groups.reduce((n, g) => n + g.doneToday.length, 0);
  // Open things due in the next two weeks, and goals with any deadline, soonest first, so nothing added
  // for later drops out of sight.
  const horizon = localToday(new Date(Date.now() + 14 * 86400000));
  const upcoming = groups
    .flatMap(({ space: s, view }) =>
      Object.values(view?.items ?? {})
        .filter(
          (i) =>
            i.ownerId === userId &&
            (i.status === "open" || held.has(i.id)) &&
            // A repeating to-do done today shows as done above, not again as its next one.
            !(i.repeat && i.doneOn.includes(today)) &&
            !hidden.has(i.id) &&
            i.kind !== "habit" &&
            i.dueOn !== null &&
            i.dueOn > today &&
            (i.kind === "goal" || i.dueOn <= horizon) &&
            (!i.parentId || view?.items[i.parentId]?.status === "open"),
        )
        .map((item) => ({ item, space: s, view })),
    )
    .sort((a, b) =>
      `${a.item.dueOn}${a.item.dueTime ?? "99"}`.localeCompare(`${b.item.dueOn}${b.item.dueTime ?? "99"}`),
    );

  return (
    <Shell active="today">
      <ScrollView
        contentContainerStyle={{
          paddingHorizontal: wide ? 56 : 18,
          paddingTop: wide ? 36 : 22,
          paddingBottom: 120,
          maxWidth: wide ? 872 : 760,
          width: "100%",
          alignSelf: wide ? "flex-start" : "center",
        }}
      >
        <PageHeader
          title="Today"
          sub={`${longDate()} · ${left} left${done ? ` · ${done} done` : ""}`}
          right={
            wide ? (
              <View style={{ flexDirection: "row", gap: space.sm }}>
                {!selection.active && left + done > 0 ? (
                  <Button label="Select" kind="secondary" onPress={selection.start} />
                ) : null}
                <Button label="Add" onPress={() => setAdding(true)} />
              </View>
            ) : (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
                <Pressable
                  onPress={() => router.push("/upcoming")}
                  accessibilityRole="link"
                  accessibilityLabel="Upcoming"
                  hitSlop={8}
                >
                  <Icon name="calendar" size={21} color={colors.ink} />
                </Pressable>
                <Pressable
                  onPress={() => router.push("/activity")}
                  accessibilityRole="link"
                  accessibilityLabel={waiting ? `Activity, ${waiting} asking to join` : "Activity"}
                  hitSlop={8}
                >
                  <Icon name="bell" size={22} color={colors.ink} />
                  {waiting ? (
                    <View
                      style={{
                        position: "absolute",
                        top: -2,
                        right: -2,
                        width: 9,
                        height: 9,
                        borderRadius: 5,
                        backgroundColor: colors.solid,
                      }}
                    />
                  ) : null}
                </Pressable>
                <Pressable
                  onPress={() => router.push("/profile")}
                  accessibilityRole="link"
                  accessibilityLabel="Your profile"
                  hitSlop={8}
                >
                  <Avatar id={userId || "me"} name={session?.user.name || "?"} size={34} />
                </Pressable>
              </View>
            )
          }
        />
        <ErrorText>{error || problem}</ErrorText>
        {spaces && spaces.length === 0 ? <FirstRun /> : null}
        {late.length ? (
          <View style={{ marginTop: space.md }}>
            <SectionHeader
              open={!collapsed.late}
              onToggle={() => setCollapsed((c) => ({ ...c, late: !c.late }))}
              right={
                <Pressable onPress={moveLateToToday} accessibilityRole="button" hitSlop={8}>
                  <Text style={{ fontSize: 13, fontWeight: "600", color: colors.deep }}>Move to today</Text>
                </Pressable>
              }
            >
              <Text style={{ fontSize: 15, fontWeight: "700", color: colors.ink }}>Overdue</Text>
              <Text style={{ fontSize: 12, color: colors.faint }}>{late.length}</Text>
            </SectionHeader>
            {!collapsed.late ? (
              <View style={{ paddingLeft: wide ? 22 : 0 }}>{late.map((l) => row(l, true))}</View>
            ) : null}
          </View>
        ) : null}
        {spaces?.length && shown.length === 0 && late.length === 0 ? (
          <View style={{ paddingVertical: space.xl, alignItems: "center", gap: 4 }}>
            <Icon name="sun" size={22} color={colors.faint} />
            <Text style={{ fontSize: 15, fontWeight: "600", color: colors.ink }}>
              {done ? "All done for today" : "Nothing planned for today"}
            </Text>
            <Text style={{ fontSize: 13, color: colors.faint }}>
              {anytime.length
                ? "Pick something from Anytime below, or add with the +."
                : "Add something with the +."}
            </Text>
          </View>
        ) : null}
        {shown.map(({ space: s, view, open, doneToday }) => {
          const isOpen = !collapsed[s.id];
          const people = Object.values(view?.members ?? {})
            .filter((m) => m.userId !== userId)
            .map((m) => ({ id: m.userId, name: m.name }));
          return (
            <View key={s.id} style={{ marginTop: space.md }}>
              <SectionHeader
                open={isOpen}
                onToggle={() => setCollapsed((c) => ({ ...c, [s.id]: !c[s.id] }))}
                right={
                  <Pressable
                    onPress={() => router.push({ pathname: "/spaces/[id]", params: { id: s.id } })}
                    accessibilityRole="link"
                    accessibilityLabel={`Open ${s.name}`}
                    hitSlop={8}
                    style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
                  >
                    {people.length ? (
                      <Faces people={people} size={28} />
                    ) : (
                      <Text style={{ fontSize: 15, color: colors.sub }}>Only you</Text>
                    )}
                    <Icon name="chevron-right" size={16} color={colors.faint} />
                  </Pressable>
                }
              >
                <SpaceTile id={s.id} symbol={s.symbol} size={28} />
                <Text
                  style={{
                    flexShrink: 1,
                    fontSize: 19,
                    fontWeight: "800",
                    letterSpacing: -0.4,
                    color: colors.ink,
                  }}
                >
                  {s.name}
                </Text>
                {open.length + doneToday.length > 0 ? (
                  <Text
                    accessibilityLabel={`${doneToday.length} of ${open.length + doneToday.length} done`}
                    style={{ fontSize: 15, color: colors.sub, flexShrink: 0 }}
                  >
                    {doneToday.length} of {open.length + doneToday.length}
                  </Text>
                ) : null}
              </SectionHeader>
              {isOpen ? (
                <View style={{ paddingLeft: wide ? 22 : 0 }}>
                  {[...open, ...doneToday].map((item) => row({ item, space: s, view }, false))}
                </View>
              ) : null}
            </View>
          );
        })}
        {upcoming.length ? (
          <View style={{ marginTop: space.xl }}>
            <SectionHeader open={showUpcoming} onToggle={() => setShowUpcoming((v) => !v)}>
              <Text style={{ fontSize: 15, fontWeight: "700", color: colors.ink }}>Coming up</Text>
              <Text style={{ fontSize: 12, color: colors.faint }}>Next two weeks, and goals</Text>
            </SectionHeader>
            {showUpcoming ? (
              <View style={{ paddingLeft: wide ? 22 : 0 }}>
                {upcoming.map(({ item, space: s, view }) => (
                  <ItemRow
                    key={item.id}
                    item={item}
                    today={today}
                    meta={[s.name, metaFor(item, today, view)].filter(Boolean).join(" · ")}
                    selection={selection.rowProps(item, s.id, userId)}
                    swipe={swipeFor(item, s.id, view)}
                    onOpen={() => setOpened({ spaceId: s.id, item })}
                    onToggle={() =>
                      setProblem(toggle(item, today, (c) => applyChange(s.id, userId, c)) ?? "")
                    }
                  />
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
        {anytime.length ? (
          <View style={{ marginTop: space.xl }}>
            <SectionHeader open={showAnytime} onToggle={() => setShowAnytime((v) => !v)}>
              <Text style={{ fontSize: 15, fontWeight: "700", color: colors.ink }}>Anytime</Text>
              <Text style={{ fontSize: 12, color: colors.faint }}>No date · {anytime.length}</Text>
            </SectionHeader>
            {showAnytime ? (
              <View style={{ paddingLeft: wide ? 22 : 0 }}>{anytime.map((a) => row(a, true))}</View>
            ) : null}
          </View>
        ) : null}
      </ScrollView>
      {selection.active ? (
        <SelectionBar
          picked={selection.picked}
          today={today}
          wide={wide}
          onClear={selection.clear}
          apply={(spaceId, change) => applyChange(spaceId, userId, change)}
        />
      ) : !wide ? (
        <Fab label="Add" onPress={() => setAdding(true)} />
      ) : null}
      <QuickAdd
        visible={adding}
        onClose={() => setAdding(false)}
        spaces={spaces ?? []}
        wide={wide}
        onAdd={(spaceId, draft) =>
          applyChange(spaceId, userId, { type: "item.create", payload: { itemId: newId(), ...draft } })
        }
        onTemplate={(spaceId, t) => {
          const itemId = newId();
          const problem = applyChange(spaceId, userId, {
            type: "item.create",
            payload:
              t.kind === "habit"
                ? { itemId, kind: "habit", title: t.title, timesPerWeek: t.timesPerWeek ?? 3 }
                : {
                    itemId,
                    kind: "goal",
                    title: t.title,
                    dueOn: localToday(new Date(Date.now() + (t.weeks ?? 4) * 7 * 86400000)),
                  },
          });
          if (problem) return problem;
          for (const step of t.steps ?? [])
            applyChange(spaceId, userId, {
              type: "item.create",
              payload: { itemId: newId(), kind: "todo", title: step, parentId: itemId },
            });
          // Open the new goal so its steps (and where to add more) are right there.
          if (t.kind === "goal") setToOpen({ spaceId, itemId });
          return null;
        }}
      />
      <ItemSheet
        key={opened?.item.id ?? "none"}
        startInEdit={opened?.edit}
        item={opened?.item ?? null}
        spaceId={opened?.spaceId ?? ""}
        view={opened ? views[opened.spaceId] : undefined}
        userId={userId}
        today={today}
        wide={wide}
        onClose={() => setOpened(null)}
        apply={(change) => (opened ? applyChange(opened.spaceId, userId, change) : null)}
      />
    </Shell>
  );
}

function metaFor(item: Item, today: string, view: SpaceState | undefined) {
  if (item.kind === "habit") {
    const p = weekProgress(item, today);
    return `${p.done} of ${p.target} this week`;
  }
  const parent = item.parentId ? view?.items[item.parentId]?.title : undefined;
  if (parent) return `Step of ${parent}`;
  if (item.kind === "goal") {
    const steps = Object.values(view?.items ?? {}).filter((i) => i.parentId === item.id);
    return `${steps.filter((i) => i.status === "done").length} of ${steps.length} steps`;
  }
  return undefined;
}

function FirstRun() {
  const colors = useColors();
  return (
    <Card style={{ paddingVertical: space.xl, gap: space.md, marginTop: space.lg }}>
      <Text style={{ fontSize: 17, fontWeight: "700", color: colors.ink }}>Start with a space</Text>
      <Text style={{ fontSize: 14, color: colors.sub, lineHeight: 20 }}>
        A space is a list and one chat for something you're working on. Make one, add a few things to it, then
        invite someone to keep you honest.
      </Text>
      <View style={{ alignSelf: "flex-start" }}>
        <Button
          label="Make a space"
          onPress={() => router.push({ pathname: "/spaces", params: { new: "1" } })}
        />
      </View>
    </Card>
  );
}

type Draft = {
  kind: "todo" | "habit" | "goal";
  title: string;
  dueOn: string | null;
  dueTime: string | null;
  timesPerWeek: number | null;
  repeat: Repeat | null;
};

/**
 * Plain-words add: type "dentist friday 3pm" or "gym 4x a week" and the schedule is read from the words.
 * The date chip shows what was understood and opens the picker to change it.
 */
function QuickAdd(props: {
  visible: boolean;
  onClose: () => void;
  spaces: SpaceSummary[];
  wide: boolean;
  /** Returns why it couldn't add, or null when it worked. */
  onAdd: (spaceId: string, draft: Draft) => string | null;
  /** Creates a template's goal and steps (or habit) in a space; returns why not, or null. */
  onTemplate: (spaceId: string, template: Template) => string | null;
}) {
  const colors = useColors();
  const today = localToday();
  const [text, setText] = useState("");
  const [spaceId, setSpaceId] = useState<string | null>(null);
  // A schedule picked by hand wins over the words; "keep as typed" ignores the words.
  const [picked, setPicked] = useState<Schedule | null>(null);
  const [asTyped, setAsTyped] = useState(false);
  const [panel, setPanel] = useState<null | "when" | "space">(null);
  const [error, setError] = useState("");
  const [added, setAdded] = useState("");
  const chosen = spaceId ?? props.spaces[0]?.id ?? null;
  const parsed = parseQuickAdd(text, today);
  const fromWords = !asTyped && parsed.understood.length > 0;
  const schedule: Schedule =
    picked ??
    (fromWords
      ? {
          dueOn: parsed.dueOn,
          dueTime: parsed.dueTime,
          timesPerWeek: parsed.timesPerWeek,
          deadline: parsed.kind === "goal",
          repeat: parsed.repeat,
        }
      : // Adding from Today with no date means today, like Things. The date chip can clear it.
        { ...NO_SCHEDULE, dueOn: today });
  const title = fromWords ? parsed.title : text.trim();
  const reset = () => {
    setText("");
    setPicked(null);
    setAsTyped(false);
    setPanel(null);
    setError("");
  };
  const add = () => {
    if (!title || !chosen) return;
    const problem = props.onAdd(chosen, {
      kind: kindOf(schedule),
      title,
      dueOn: schedule.timesPerWeek ? null : schedule.dueOn,
      dueTime: schedule.timesPerWeek || schedule.deadline ? null : schedule.dueTime,
      timesPerWeek: schedule.timesPerWeek,
      repeat: schedule.timesPerWeek || schedule.deadline || !schedule.dueOn ? null : schedule.repeat,
    });
    if (problem) return setError(problem);
    // The box stays open for the next one, like Todoist. Close it when you're done.
    reset();
    setAdded(
      `Added to ${props.spaces.find((s) => s.id === chosen)?.name ?? "your space"}. Add another, or close.`,
    );
  };
  const space_ = props.spaces.find((s) => s.id === chosen);
  return (
    <Sheet
      visible={props.visible}
      onClose={() => {
        setPanel(null);
        setAdded("");
        props.onClose();
      }}
      title="Add"
      wide={props.wide}
    >
      {props.spaces.length === 0 ? (
        <Text style={{ fontSize: 14, color: colors.sub }}>Make a space first, then add things to it.</Text>
      ) : (
        <>
          <TextInput
            autoFocus
            value={text}
            onChangeText={(t) => {
              setText(t);
              setError("");
              setAdded("");
            }}
            onSubmitEditing={add}
            submitBehavior="submit"
            // The web only reads this one; without it the box loses focus after each add.
            blurOnSubmit={false}
            placeholder="Dentist friday 3pm, or gym 4x a week"
            placeholderTextColor={colors.faint}
            accessibilityLabel="What to add"
            style={{
              fontSize: 17,
              color: colors.ink,
              borderWidth: 1,
              borderColor: colors.control,
              borderRadius: radius.control,
              paddingHorizontal: space.md,
              paddingVertical: 12,
              outlineColor: colors.outline,
            }}
          />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, alignItems: "center" }}>
            <Chip
              on={panel === "when" || schedule !== NO_SCHEDULE}
              onPress={() => setPanel(panel === "when" ? null : "when")}
              leading={
                <Icon name={schedule.timesPerWeek ? "repeat" : "calendar"} size={14} color={colors.deep} />
              }
            >
              {scheduleLabel(schedule, today)}
            </Chip>
            <Chip
              on={panel === "space"}
              onPress={() => setPanel(panel === "space" ? null : "space")}
              leading={space_ ? <SpaceTile id={space_.id} symbol={space_.symbol} size={16} /> : undefined}
            >
              {space_?.name ?? "Space"}
            </Chip>
            {fromWords && !picked ? (
              <Pressable
                onPress={() => setAsTyped(true)}
                accessibilityRole="button"
                accessibilityLabel="Keep the words as typed"
                hitSlop={6}
                style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
              >
                <Text style={{ fontSize: 12, color: colors.faint }}>
                  Read "{parsed.understood.join(" ")}" as the{" "}
                  {kindOf(schedule) === "habit" || schedule.repeat ? "repeat" : "date"}
                </Text>
                <Icon name="x" size={12} color={colors.faint} />
              </Pressable>
            ) : null}
          </View>
          {panel === "when" ? (
            <SchedulePanel mode="any" value={schedule} onChange={(next) => setPicked(next)} />
          ) : null}
          {panel === "space" ? (
            <ChipRow label="Add to">
              {props.spaces.map((s) => (
                <Chip
                  key={s.id}
                  on={chosen === s.id}
                  onPress={() => {
                    setSpaceId(s.id);
                    setPanel(null);
                  }}
                  leading={<SpaceTile id={s.id} symbol={s.symbol} size={16} />}
                >
                  {s.name}
                </Chip>
              ))}
            </ChipRow>
          ) : null}
          {!text.trim() ? (
            <ChipRow label="Or start from a template">
              {TEMPLATES.map((t) => (
                <Chip
                  key={t.label}
                  on={false}
                  onPress={() => {
                    if (!chosen) return;
                    const problem = props.onTemplate(chosen, t);
                    if (problem) return setError(problem);
                    reset();
                    props.onClose();
                  }}
                >
                  {t.label}
                </Chip>
              ))}
            </ChipRow>
          ) : null}
          {title ? (
            <Text style={{ fontSize: 13, color: colors.sub }}>
              Adds{" "}
              <Text style={{ fontWeight: "600", color: colors.ink }}>
                {kindOf(schedule) === "habit"
                  ? "a habit"
                  : kindOf(schedule) === "goal"
                    ? "a goal"
                    : schedule.repeat
                      ? "a repeating to-do"
                      : "a to-do"}
              </Text>{" "}
              called <Text style={{ fontWeight: "600", color: colors.ink }}>{title}</Text>
              {kindOf(schedule) === "goal" ? ". Open it after to add steps." : "."}
            </Text>
          ) : null}
          <ErrorText>{error}</ErrorText>
          {added ? (
            <Text accessibilityLiveRegion="polite" style={{ fontSize: 13, color: colors.sub }}>
              {added}
            </Text>
          ) : null}
          <Button label="Add" onPress={add} disabled={!title} />
        </>
      )}
    </Sheet>
  );
}
