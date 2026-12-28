import { newId, parseQuickAdd, type SpaceState, weekProgress } from "@buildpair/domain";
import type { Item, ReminderChoice, Repeat } from "@buildpair/protocol";
import { Redirect, router, useIsFocused, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { ItemSheet } from "../components/item-sheet";
import {
  Avatar,
  BlockedNotice,
  Card,
  Chip,
  ChipRow,
  Faces,
  Icon,
  ItemRow,
  SectionHeader,
  Sheet,
  SpaceTile,
} from "../components/kit";
import { PeopleColumn, type PeopleView, QuietLine, usePeopleWidth } from "../components/people";
import { kindOf, NO_SCHEDULE, type Schedule, SchedulePanel, scheduleLabel } from "../components/schedule";
import { SelectionBar, useSelection } from "../components/selection";
import { PageHeader, Shell, useWide } from "../components/shell";
import { Text, TextInput } from "../components/text";
import { Button, ErrorText } from "../components/ui";
import { newestInvitation, openInvitations } from "../lib/add-people";
import type { SpaceSummary } from "../lib/api";
import { noSpaces } from "../lib/archived";
import { authClient } from "../lib/auth";
import { useBlockedState } from "../lib/blocks";
import { cheersByItem } from "../lib/cheers";
import { localToday, longDate, personName, repeatsLine } from "../lib/format";
import { peopleSummary, spacePeople } from "../lib/hold-back";
import { useInvitations } from "../lib/invitations";
import { inviteToFollow, useDropOpenedInvite } from "../lib/invite";
import { othersIn, quietPeople, recentWords } from "../lib/people";
import { setReminder } from "../lib/reminders";
import { useNewActivity } from "../lib/seen";
import { useShortcuts } from "../lib/shortcuts";
import { applyChange, useConfirmedSeqs, useSpaces } from "../lib/spaces";
import { TEMPLATES, type Template } from "../lib/templates";
import { radius, space, useColors } from "../lib/theme";
import { deleteItem, isTicked, notify, toggle, useHeld, useHidden } from "../lib/ticks";
import { useVisibleViews } from "../lib/visible-spaces";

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
  const { spaces, all, error } = useSpaces();
  const ids = useMemo(() => (spaces ?? []).map((s) => s.id), [spaces]);
  const views = useVisibleViews(ids, userId);
  const confirmed = useConfirmedSeqs(ids, userId);
  // Until the blocked list has arrived nothing of anyone else shows: not a note, a face, a cheer or a name.
  const { blocked, loaded: blocksLoaded } = useBlockedState();
  const invitations = useInvitations(userId);
  const invitedAt = newestInvitation(openInvitations(invitations.list, blocked));
  const newActivity = useNewActivity(spaces, views, confirmed, userId, blocked, blocksLoaded, invitedAt);
  const peopleWidth = usePeopleWidth();
  const yourPeople = useMemo<PeopleView>(() => {
    const list = spaces ?? [];
    const allLoaded = spaces !== null && list.every((s) => (views[s.id]?.seq ?? 0) > 0);
    if (!blocksLoaded)
      return {
        notes: [],
        quiet: [],
        alone: false,
        noSpaces: false,
        loading: true,
        settled: false,
        held: true,
      };
    const others = othersIn(list, views, userId, blocked);
    const loading = spaces === null || (others === 0 && !allLoaded);
    return {
      notes: recentWords(list, views, userId, blocked),
      quiet: quietPeople(list, views, userId, blocked),
      alone: !loading && others === 0,
      onlyBlocked: others === 0 && othersIn(list, views, userId, new Set()) > 0,
      noSpaces: spaces !== null && list.length === 0,
      loading,
      // Only now may the column say there is nothing new: every space has loaded.
      settled: !loading && allLoaded,
    };
  }, [spaces, views, userId, blocked, blocksLoaded]);
  // Who high fived a finished item shows beside its tick, as in the space.
  const cheersIn = useMemo(
    () =>
      blocksLoaded
        ? Object.fromEntries(
            Object.entries(views).map(([id, v]) => [id, cheersByItem(v.messages, v.reactions, blocked)]),
          )
        : {},
    [views, blocked, blocksLoaded],
  );
  const sayHi = (spaceId: string) =>
    router.push({ pathname: "/spaces/[id]", params: { id: spaceId, hi: "1" } });
  const openSpace = (spaceId: string) => router.push({ pathname: "/spaces/[id]", params: { id: spaceId } });
  // Invite someone: into the first space you own, with its invite sheet open, or make a space first.
  const invite = () => {
    const mine = (spaces ?? []).find((s) => s.role === "owner");
    if (mine) router.push({ pathname: "/spaces/[id]", params: { id: mine.id, invite: "1" } });
    else router.push({ pathname: "/spaces", params: { new: "1" } });
  };
  const peopleColumn = (inline: boolean) => (
    <PeopleColumn
      people={yourPeople}
      withQuiet={!inline}
      onOpenSpace={openSpace}
      onSayHi={sayHi}
      onInvite={invite}
      onActivity={() => router.push("/activity")}
    />
  );
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const params = useLocalSearchParams<{ add?: string }>();
  const [adding, setAdding] = useState(params.add === "1");
  useEffect(() => {
    // Used once: taken out of the address, so a reload or Back does not open the sheet again.
    if (params.add === "1") {
      setAdding(true);
      router.setParams({ add: undefined });
    }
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
    background?: string,
    overdue = false,
  ) => (
    <ItemRow
      key={item.id}
      item={item}
      today={today}
      {...metaProps(item, today, view, withSpace ? s.name : undefined)}
      pastWeekday={overdue}
      selection={selection.rowProps(item, s.id, userId)}
      swipe={{ ...swipeFor(item, s.id, view), background }}
      cheers={isTicked(item, today) ? cheerPeople(cheersIn[s.id]?.get(item.id), view) : undefined}
      onOpen={() => setOpened({ spaceId: s.id, item })}
      onToggle={() => setProblem(toggle(item, today, (c) => applyChange(s.id, userId, c)) ?? "")}
      quietToday
    />
  );
  const done = groups.reduce((n, g) => n + g.doneToday.length, 0);
  // Q adds something from anywhere on Today (on the web, when you're not typing). X starts selecting, as
  // the Select button does; the bar stops it.
  const canSelect = !selection.active && left + done > 0;
  const focused = useIsFocused();
  useShortcuts({ q: () => setAdding(true), x: canSelect ? selection.start : undefined }, !adding && focused);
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

  const header = (
    <PageHeader
      title="Today"
      alignBottom
      sub={`${longDate()}. ${left} left${done ? `, ${done} done` : ""}.`}
      right={
        wide ? (
          <View style={{ flexDirection: "row", gap: space.sm }}>
            {canSelect ? <Button label="Select" kind="secondary" onPress={selection.start} /> : null}
            <Button label="Add" onPress={() => setAdding(true)} />
          </View>
        ) : (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
            <Pressable
              onPress={() => router.push("/upcoming")}
              accessibilityRole="link"
              accessibilityLabel="Upcoming"
              style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
            >
              <Icon name="calendar" size={21} color={colors.ink} />
            </Pressable>
            <Pressable
              onPress={() => router.push("/activity")}
              accessibilityRole="link"
              accessibilityLabel={newActivity ? "Activity, something new" : "Activity"}
              style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
            >
              <Icon name="bell" size={22} color={colors.ink} />
              {newActivity ? (
                <View
                  style={{
                    position: "absolute",
                    top: 8,
                    right: 9,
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
              style={{ minHeight: 44, justifyContent: "center", paddingLeft: 4 }}
            >
              <Avatar id={userId || "me"} name={session?.user.name || "?"} size={38} />
            </Pressable>
          </View>
        )
      }
    />
  );
  // Narrower wide screens have no column. The quiet notice goes on top, as on a phone, and what people said
  // goes under the list.
  const inlinePeople = wide && !peopleWidth;
  return (
    <Shell active="today" add={{ label: "Add", onPress: () => setAdding(true) }}>
      <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
        <ScrollView
          style={{ flex: 1, minWidth: 0 }}
          contentContainerStyle={{
            paddingHorizontal: wide ? (peopleWidth && peopleWidth < 340 ? 36 : 56) : 18,
            paddingTop: wide ? 36 : 22,
            // Room for the selection bar, so the last row is not under it.
            paddingBottom: (wide ? 48 : 32) + (selection.active ? (wide ? 72 : 128) : 0),
            maxWidth: wide ? 872 : 760,
            width: "100%",
            alignSelf: wide ? "flex-start" : "center",
          }}
        >
          {header}
          <ErrorText>{error || problem}</ErrorText>
          {!peopleWidth ? (
            yourPeople.held ? (
              <View style={{ marginTop: 16 }}>
                <BlockedNotice />
              </View>
            ) : (
              <QuietLine person={yourPeople.quiet[0]} onSayHi={sayHi} />
            )
          ) : null}
          {noSpaces(all) === "none" ? <FirstRun /> : null}
          {noSpaces(all) === "archived" ? <AllArchived /> : null}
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
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
                <Pressable
                  onPress={() => setCollapsed((c) => ({ ...c, late: !c.late }))}
                  accessibilityRole="button"
                  aria-expanded={!collapsed.late}
                  accessibilityLabel={`${late.length} overdue`}
                  style={{ flex: 1, minHeight: 44, justifyContent: "center" }}
                >
                  <Text style={{ fontSize: 17, fontWeight: "700", color: colors.ink }}>
                    {late.length} overdue
                  </Text>
                </Pressable>
                <Pressable
                  onPress={moveLateToToday}
                  accessibilityRole="button"
                  style={{ minHeight: 44, justifyContent: "center" }}
                >
                  <Text style={{ fontSize: 15, fontWeight: "700", color: colors.deep }}>Move to today</Text>
                </Pressable>
              </View>
              {!collapsed.late ? <View>{late.map((l) => row(l, true, colors.block, true))}</View> : null}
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
            // Never a blocked person's face, and never counted.
            const who = spacePeople(view, userId, blocked);
            const others = (who.known ? who.others : []).map((m) => ({ id: m.userId, name: m.name }));
            const hiddenOthers = who.known ? who.blockedOthers : 0;
            const total = open.length + doneToday.length;
            return (
              <View key={s.id} style={{ marginTop: 28 }}>
                {/* The name folds the section. The faces and the count open the space. One tap each, as before. */}
                <SectionHeader
                  arrow={false}
                  open={isOpen}
                  onToggle={() => setCollapsed((c) => ({ ...c, [s.id]: !c[s.id] }))}
                  right={
                    <Pressable
                      onPress={() => openSpace(s.id)}
                      accessibilityRole="link"
                      accessibilityLabel={`Open ${s.name}, ${doneToday.length} of ${total} done`}
                      style={{ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 44 }}
                    >
                      {!blocksLoaded || !who.known ? null : others.length ? (
                        <Faces people={others} size={28} />
                      ) : (
                        <Text style={{ fontSize: 15, color: colors.sub }}>
                          {peopleSummary([], hiddenOthers)}
                        </Text>
                      )}
                      {/* Counts only your own to-dos, so they show while the blocked list loads. */}
                      {total > 0 && (!blocksLoaded || !who.known || others.length > 0 || hiddenOthers > 0) ? (
                        <Text style={{ fontSize: 15, color: colors.sub }}>
                          {doneToday.length} of {total}
                        </Text>
                      ) : null}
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
                </SectionHeader>
                {isOpen ? (
                  <View>{[...open, ...doneToday].map((item) => row({ item, space: s, view }, false))}</View>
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
                      {...metaProps(item, today, view, s.name)}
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
          {inlinePeople ? (
            <View
              style={{
                marginTop: space.xxl,
                backgroundColor: colors.tint,
                borderRadius: radius.block,
                padding: space.xl,
              }}
            >
              {peopleColumn(true)}
            </View>
          ) : null}
        </ScrollView>
        {peopleWidth ? (
          <ScrollView
            style={{ width: peopleWidth, flexGrow: 0, flexShrink: 0, backgroundColor: colors.tint }}
            contentContainerStyle={{ paddingTop: 44, paddingHorizontal: 28, paddingBottom: 32 }}
          >
            {peopleColumn(false)}
          </ScrollView>
        ) : null}
      </View>
      {selection.active ? (
        <SelectionBar
          picked={selection.picked}
          today={today}
          wide={wide}
          onClear={selection.clear}
          apply={(spaceId, change) => applyChange(spaceId, userId, change)}
          userId={userId}
          itemsOf={(spaceId) => views[spaceId]?.items}
          onDrop={selection.drop}
          menu={selection.menu}
          onCloseMenu={selection.closeMenu}
        />
      ) : null}
      <QuickAdd
        visible={adding}
        onClose={() => setAdding(false)}
        spaces={spaces ?? []}
        wide={wide}
        onAdd={(spaceId, draft, remind) => {
          const itemId = newId();
          const problem = applyChange(spaceId, userId, {
            type: "item.create",
            payload: { itemId, ...draft },
          });
          if (!problem && remind) setReminder(userId, spaceId, itemId, remind);
          return problem;
        }}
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

/** The people who high fived an item, with their names in this space. */
function cheerPeople(uids: readonly string[] | undefined, view: SpaceState | undefined) {
  return uids && view ? uids.map((id) => ({ id, name: personName(view, id) })) : undefined;
}

/**
 * A row's line under its title, and which of its signs that line already says (a habit's "Habit, ..." and a
 * repeating to-do's "Repeats ..."), so the row leaves out the tag or icon that would say it twice.
 */
function metaProps(item: Item, today: string, view: SpaceState | undefined, spaceName?: string) {
  const own = metaFor(item, today, view);
  return {
    meta: [spaceName, own].filter(Boolean).join(" · "),
    noHabitTag: item.kind === "habit",
    noRepeatIcon: Boolean(item.repeat) && item.kind !== "habit" && !item.parentId && item.kind !== "goal",
  };
}

function metaFor(item: Item, today: string, view: SpaceState | undefined) {
  if (item.kind === "habit") {
    const p = weekProgress(item, today);
    return `Habit, ${p.done} of ${p.target} this week`;
  }
  const parent = item.parentId ? view?.items[item.parentId]?.title : undefined;
  if (parent) return `Step of ${parent}`;
  if (item.kind === "goal") {
    const steps = Object.values(view?.items ?? {}).filter((i) => i.parentId === item.id);
    return `${steps.filter((i) => i.status === "done").length} of ${steps.length} steps`;
  }
  if (item.repeat) return repeatsLine(item.repeat);
  return undefined;
}

/** Every space is archived: not a new account, so it says where they are. */
function AllArchived() {
  const colors = useColors();
  return (
    <Card style={{ paddingVertical: space.xl, gap: space.md, marginTop: space.lg }}>
      <Text style={{ fontSize: 17, fontWeight: "700", color: colors.ink }}>Your spaces are archived</Text>
      <Text style={{ fontSize: 14, color: colors.sub, lineHeight: 20 }}>
        Nothing in them was deleted. You'll find them under Archived on the Spaces tab.
      </Text>
      <View style={{ alignSelf: "flex-start" }}>
        <Button label="Go to Spaces" onPress={() => router.push("/spaces")} />
      </View>
    </Card>
  );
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
  onAdd: (spaceId: string, draft: Draft, remind: ReminderChoice | null) => string | null;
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
  const [remind, setRemind] = useState<ReminderChoice | null>(null);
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
    setRemind(null);
    setPanel(null);
    setError("");
  };
  const add = () => {
    if (!title || !chosen) return;
    const draft: Draft = {
      kind: kindOf(schedule),
      title,
      dueOn: schedule.timesPerWeek ? null : schedule.dueOn,
      dueTime: schedule.timesPerWeek || schedule.deadline ? null : schedule.dueTime,
      timesPerWeek: schedule.timesPerWeek,
      repeat: schedule.timesPerWeek || schedule.deadline || !schedule.dueOn ? null : schedule.repeat,
    };
    // Only something with a date can have one.
    const problem = props.onAdd(chosen, draft, draft.dueOn ? remind : null);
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
      footer={props.spaces.length ? <Button label="Add" onPress={add} disabled={!title} /> : undefined}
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
            <SchedulePanel
              mode="any"
              value={schedule}
              onChange={(next) => setPicked(next)}
              remind={remind}
              onRemind={setRemind}
            />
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
        </>
      )}
    </Sheet>
  );
}
