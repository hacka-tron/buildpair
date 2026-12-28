import { newId, parseQuickAdd, type SpaceState, sameSymbol, weekProgress } from "@buildpair/domain";
import type { Item } from "@buildpair/protocol";
import type { Change } from "@buildpair/sync";
import { router, useIsFocused, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, Share, View } from "react-native";
import { Chat } from "../../components/chat";
import { GoalCard, GoalStrip } from "../../components/goal";
import { ItemSheet } from "../../components/item-sheet";
import { Avatar, BlockedNotice, Faces, Icon, ItemRow, Sheet, SpaceTile } from "../../components/kit";
import { EndingEditor } from "../../components/nudge";
import { ProfileSummary } from "../../components/profile-summary";
import { SelectionBar, useSelection } from "../../components/selection";
import { Shell, useWide } from "../../components/shell";
import { SpaceSettings } from "../../components/space-settings";
import { Text, TextInput, type TextInputHandle } from "../../components/text";
import { Button, ErrorText } from "../../components/ui";
import {
  answerRequest,
  createInvite,
  type JoinRequest,
  listRequests,
  type ReportReason,
  removeMember,
  resetInvites,
  sendReport,
} from "../../lib/api";
import { isArchived, waitingToJoin } from "../../lib/archived";
import { authClient } from "../../lib/auth";
import { block, unblock, useBlocked } from "../../lib/blocks";
import { cheersByItem } from "../../lib/cheers";
import { dueLabel, localToday, personName } from "../../lib/format";
import { goalProgress, pickGoal, toDoCount } from "../../lib/goal";
import {
  aloneInSpace,
  blockedCount,
  memberTag,
  peopleLabel,
  peopleSummary,
  phoneSeparators,
  shownMembers,
  spacePeople,
} from "../../lib/hold-back";
import { onRequestsChanged } from "../../lib/request-notices";
import { useShortcuts } from "../../lib/shortcuts";
import { applyChange, markSpaceGone, patchSpace, refreshSpaces, useSpaces } from "../../lib/spaces";
import { sparkFor, sparkLabel } from "../../lib/spark";
import { shownSymbol } from "../../lib/symbols";
import { radius, space, useColors } from "../../lib/theme";
import { deleteItem, notify, toggle, useHeld, useHidden } from "../../lib/ticks";
import { markRead, useReadAtOpen } from "../../lib/unread";
import { useVisibleSpace } from "../../lib/visible-spaces";

export default function SpaceScreen() {
  const colors = useColors();
  const {
    id,
    item: itemParam,
    edit: editParam,
    hi: hiParam,
    invite: inviteParam,
  } = useLocalSearchParams<{ id: string; item?: string; edit?: string; hi?: string; invite?: string }>();
  const wide = useWide();
  const today = localToday();
  const { data: session } = authClient.useSession();
  const userId = session?.user.id ?? "";
  const { sync, view, pendingIds, connected, online, typing, error, blocksKnown } = useVisibleSpace(
    id,
    userId,
  );
  // Archived spaces too: one opened by its address is still there.
  const { all: spaces, gone } = useSpaces();
  const summary = spaces?.find((s) => s.id === id);
  const name = view.name || summary?.name || "";
  const purpose = view.purpose || summary?.purpose || "";
  const color = view.seq > 0 ? view.color : (summary?.color ?? null);
  const symbol = shownSymbol(summary?.symbol, view);
  // Opened from Today's "Invite someone": the invite sheet is already open.
  const [inviting, setInviting] = useState(inviteParam === "1");
  // "Say hi" and "Invite someone" are used once, when the screen opens. They are then taken out of the address,
  // so a reload or Back does not do them again.
  const focusBox = useRef(hiParam === "1");
  useEffect(() => {
    if (hiParam || inviteParam) router.setParams({ hi: undefined, invite: undefined });
  }, [hiParam, inviteParam]);
  const [settings, setSettings] = useState(false);
  const isOwner = view.members[userId]?.role === "owner";
  const archived = isArchived(view, summary);
  const waiting = waitingToJoin(isOwner, archived, summary?.requests);
  // Worked out from the shared state alone, so every member sees the same number. `today` is a
  // dependency only so it is worked out again when the day rolls over.
  const spark = useMemo(() => {
    void today;
    return sparkFor(view, Date.now(), Intl.DateTimeFormat().resolvedOptions().timeZone);
  }, [view, today]);
  // The room is the source of truth; bring the list (sidebar, Spaces tab) in line when it differs.
  useEffect(() => {
    // Only once connected: a copy saved on the device can be older than the list.
    if (!summary || !view.name || !connected) return;
    const color = view.color ?? null;
    const symbol = view.symbol ?? null;
    if (
      view.name !== summary.name ||
      view.purpose !== summary.purpose ||
      color !== (summary.color ?? null) ||
      !sameSymbol(symbol, summary.symbol)
    )
      patchSpace(id, { name: view.name, purpose: view.purpose, color, symbol });
  }, [id, summary, connected, view.name, view.purpose, view.color, view.symbol]);
  const [opened, setOpened] = useState<Item | null>(null);
  // Set when a swipe's Reschedule sent us here: the item opens on its Edit form.
  const [openInEdit, setOpenInEdit] = useState(false);
  // Opened from Upcoming or ⌘K with an item in mind: show it once the space has loaded. What we were sent
  // for is read once, when the screen opens, and forgotten after showing it, so it can't open twice.
  const pendingItem = useRef<{ id: string; edit: boolean } | undefined>(
    itemParam ? { id: itemParam, edit: editParam === "1" } : undefined,
  );
  useEffect(() => {
    const want = pendingItem.current;
    const found = want && view.items[want.id];
    if (want && found) {
      pendingItem.current = undefined;
      setOpened(found);
      setOpenInEdit(want.edit);
    }
  }, [view.items]);
  const blocked = useBlocked();
  // Where this person had read to when the space opened, kept for the "new messages" line. Everything in
  // the chat counts as seen while the space is open, but only once that position has been taken.
  const readAt = useReadAtOpen(id, userId, view.seq > 0);
  const lastSeq = view.messages.at(-1)?.seq ?? 0;
  useEffect(() => {
    // Not while we don't know who is blocked: the lines left out would be marked as read too.
    if (view.seq > 0 && readAt.settled && blocksKnown) markRead(id, lastSeq);
  }, [id, lastSeq, view.seq, readAt.settled, blocksKnown]);
  /** The person whose sheet is open (report, block, remove), and the message being reported if any. */
  const [person, setPerson] = useState<{ userId: string; messageId?: string } | null>(null);
  const [peopleOpen, setPeopleOpen] = useState(false);

  const nameOf = (uid: string) => (uid === userId ? "You" : personName(view, uid));
  const members = Object.values(view.members);
  // A blocked person is still a member and can read what you write, so they leave the faces, the names and
  // "here now", but the space is never described as yours alone.
  const who = spacePeople(view, userId, blocked);
  const others = who.known ? who.others : [];
  const blockedOthers = who.known ? who.blockedOthers : 0;
  // Until you are in the member list the space can't be described: it says nothing about people.
  const peopleKnown = blocksKnown && who.known;
  const items = useMemo(() => Object.values(view.items).filter((i) => !i.parentId), [view.items]);
  const held = useHeld();
  const hidden = useHidden();
  // The goal on top (a phone's strip, a wide screen's card) leaves the list; other goals stay in it.
  const goal = useMemo(() => pickGoal(items.filter((i) => !hidden.has(i.id))), [items, hidden]);
  const progress = useMemo(() => (goal ? goalProgress(goal, view.items) : null), [goal, view.items]);
  // A just-ticked item keeps its place for a moment. Ones finished today stay in the list, quiet, below the
  // open ones; older ones fold into Done, newest first.
  const listed = items.filter((i) => !hidden.has(i.id) && i.id !== goal?.id);
  const open = listed.filter((i) => i.status === "open" || held.has(i.id));
  const finished = listed
    .filter((i) => i.status !== "open" && !held.has(i.id))
    .sort((a, b) => (b.doneOn.at(-1) ?? b.createdAt).localeCompare(a.doneOn.at(-1) ?? a.createdAt));
  const finishedToday = finished.filter((i) => i.status === "done" && i.doneOn.at(-1) === today);
  const finishedBefore = finished.filter((i) => !finishedToday.includes(i));
  // Who high fived each finished item, from the chat's finished-item lines (people you blocked left out).
  const cheers = useMemo(
    () => cheersByItem(view.messages, view.reactions, blocked),
    [view.messages, view.reactions, blocked],
  );

  const [notice, setNotice] = useState("");
  const run = (change: Change): boolean => {
    const problem = applyChange(id, userId, change);
    setNotice(problem ?? "");
    return problem === null;
  };
  /** Nudge someone. A slip can be taken back from the notice for five seconds. */
  const nudge = (targetId: string) => {
    const target = view.members[targetId];
    // Never yourself, never someone you blocked (you wouldn't see their reply).
    if (!target || targetId === userId || blocked.has(targetId)) return;
    const messageId = newId();
    if (!run({ type: "nudge.send", payload: { messageId, targetId } })) return;
    notify(`You nudged ${target.name} 👋`, () => {
      run({ type: "nudge.undo", payload: { messageId } });
    });
  };
  const setEnding = (text: string) => run({ type: "nudge.ending", payload: { text } });
  const complete = (item: Item) => setNotice(toggle(item, today, (c) => applyChange(id, userId, c)) ?? "");
  // "+ Add to <space>" reads plain words the same way quick add does ("gym 4x a week", "rent friday").
  const add = (text: string) => {
    const p = parseQuickAdd(text, today);
    return run({
      type: "item.create",
      payload: {
        itemId: newId(),
        kind: p.kind,
        title: p.title,
        dueOn: p.dueOn,
        dueTime: p.dueTime,
        timesPerWeek: p.timesPerWeek,
        repeat: p.repeat,
      },
    });
  };
  const selection = useSelection();
  // X starts selecting, when there is something of yours to select. The bar stops it.
  const selectable = open.some((i) => i.ownerId === userId && i.status === "open");
  useShortcuts(
    { x: !archived && !selection.active && selectable ? selection.start : undefined },
    useIsFocused(),
  );
  // Archived while something that changes the space was open: it closes, and doesn't reopen if brought back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when it becomes archived.
  useEffect(() => {
    if (!archived) return;
    setSettings(false);
    setInviting(false);
    selection.clear();
  }, [archived]);
  const peopleDescription = peopleSummary(
    others.map((m) => m.name),
    blockedOthers,
  );

  const status = connected
    ? online.filter((u) => u !== userId).length
      ? `${online.filter((u) => u !== userId).length} here now`
      : ""
    : "Connecting… your changes are saved and will send";

  const [addFocus, setAddFocus] = useState(0);
  const people = (uids: readonly string[]) => uids.map((u) => ({ id: u, name: personName(view, u) }));
  const itemsPanel = (
    <ItemsPanel
      readOnly={archived}
      items={open}
      finishedToday={finishedToday}
      finished={finishedBefore}
      cheersFor={(item) => people(cheers.get(item.id) ?? [])}
      goalCard={
        wide && goal && progress ? (
          <GoalCard goal={goal} progress={progress} today={today} onOpen={() => setOpened(goal)} />
        ) : null
      }
      focusAdd={addFocus}
      blocksKnown={blocksKnown}
      loaded={view.seq > 0}
      spaceName={name}
      today={today}
      view={view}
      onToggle={complete}
      onOpen={setOpened}
      swipeFor={(item) => ({
        userId,
        onReschedule: () => {
          setOpened(item);
          setOpenInEdit(true);
        },
        onDelete: () => deleteItem(item, view.items, userId, (c) => applyChange(id, userId, c)),
      })}
      onAdd={add}
      wide={wide}
      selectionFor={(item) => selection.rowProps(item, id, userId)}
    />
  );

  const chat = (
    <Chat
      view={view}
      pendingIds={pendingIds}
      userId={userId}
      nameOf={nameOf}
      nameFor={(uid) => personName(view, uid)}
      spaceName={name}
      wide={wide}
      // Opened from "Say hi" on Today: the message box is ready to type in. Nothing is sent by itself.
      focusOnOpen={focusBox.current}
      readOnly={archived}
      header={wide ? undefined : itemsPanel}
      empty={
        !archived && view.seq > 0 && blocksKnown && aloneInSpace(view, userId) ? (
          <EmptySpace
            wide={wide}
            hasItems={items.length > 0}
            onInvite={() => setInviting(true)}
            onAdd={() => setAddFocus((n) => n + 1)}
          />
        ) : undefined
      }
      readUpTo={readAt.at}
      openedAt={readAt.since}
      blocked={blocked}
      connected={connected}
      loaded={view.seq > 0}
      blocksKnown={blocksKnown}
      typing={typing}
      onNudge={nudge}
      onReport={(m) => setPerson({ userId: m.authorId, messageId: m.id })}
      onReact={(messageId, emoji) => run({ type: "reaction.toggle", payload: { messageId, emoji } })}
      onSend={(body) => run({ type: "message.send", payload: { messageId: newId(), body } })}
      onSticker={(sticker) => run({ type: "sticker.send", payload: { messageId: newId(), sticker } })}
      onTyping={() => sync.typing()}
    />
  );

  const problem = error?.reason ?? notice;
  const errorBar = (
    <>
      {blocksKnown ? null : (
        <View style={{ paddingVertical: space.sm, paddingHorizontal: space.lg }}>
          <BlockedNotice />
        </View>
      )}
      {archived ? (
        <ArchivedNotice
          isOwner={isOwner || summary?.role === "owner"}
          onBringBack={() => run({ type: "space.archive", payload: { archived: false } })}
        />
      ) : null}
      {problem ? (
        <Pressable
          onPress={() => {
            sync.dismissError();
            setNotice("");
          }}
          accessibilityRole="button"
          style={{ paddingVertical: space.sm, paddingHorizontal: space.lg, backgroundColor: colors.dangerBg }}
        >
          <ErrorText>{problem} Tap to dismiss.</ErrorText>
        </Pressable>
      ) : null}
    </>
  );

  const inviteSheet = (
    <InviteSheet
      spaceId={id}
      spaceName={name}
      isOwner={isOwner}
      visible={inviting}
      wide={wide}
      onClose={() => setInviting(false)}
    />
  );

  const sheets = (
    <>
      <ItemSheet
        key={opened?.id ?? "none"}
        startInEdit={openInEdit}
        item={opened}
        spaceId={id}
        view={view}
        userId={userId}
        today={today}
        wide={wide}
        onClose={() => {
          setOpened(null);
          setOpenInEdit(false);
        }}
        apply={(change) => applyChange(id, userId, change)}
      />
      {archived ? null : inviteSheet}
      {person ? (
        <PersonSheet
          key={`${person.userId}-${person.messageId ?? ""}`}
          spaceId={id}
          userId={person.userId}
          messageId={person.messageId}
          name={personName(view, person.userId)}
          member={Boolean(view.members[person.userId])}
          isOwner={isOwner}
          blocked={blocked.has(person.userId)}
          isMe={person.userId === userId}
          archived={archived}
          onNudge={() => {
            setPerson(null);
            nudge(person.userId);
          }}
          wide={wide}
          onClose={() => setPerson(null)}
        />
      ) : null}
      {peopleOpen && !wide ? (
        <Sheet visible onClose={() => setPeopleOpen(false)} title="People" wide={false}>
          {blocksKnown ? (
            <People
              readOnly={archived}
              members={members}
              blocked={blocked}
              online={online}
              userId={userId}
              spaceId={id}
              ending={view.endings[userId] ?? ""}
              onEnding={setEnding}
              onInvite={() => {
                setPeopleOpen(false);
                setInviting(true);
              }}
              onPerson={(uid) => {
                setPeopleOpen(false);
                setPerson({ userId: uid });
              }}
            />
          ) : (
            <BlockedNotice />
          )}
        </Sheet>
      ) : null}
      {settings && !archived ? (
        <SpaceSettings
          spaceId={id}
          name={name}
          purpose={purpose}
          color={color}
          symbol={symbol}
          listed={Boolean(summary?.listed)}
          wide={wide}
          onClose={() => setSettings(false)}
          apply={(change) => applyChange(id, userId, change)}
          onSaved={(patch) => patchSpace(id, patch)}
        />
      ) : null}
      {selection.active && !archived ? (
        <SelectionBar
          picked={selection.picked}
          today={today}
          wide={wide}
          onClear={selection.clear}
          apply={(spaceId, change) => applyChange(spaceId, userId, change)}
          userId={userId}
          itemsOf={() => view.items}
          onDrop={selection.drop}
          menu={selection.menu}
          onCloseMenu={selection.closeMenu}
        />
      ) : null}
    </>
  );

  if (gone.includes(id)) {
    return (
      <Shell active={{ spaceId: id }} tabs={false}>
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            padding: space.xl,
            gap: space.md,
          }}
        >
          <Text style={{ fontSize: 17, fontWeight: "700", color: colors.ink }}>This space is gone</Text>
          <Text style={{ fontSize: 14, color: colors.sub, textAlign: "center", maxWidth: 360 }}>
            Its owner deleted it, or you're no longer in it.
          </Text>
          <Button label="Back to your spaces" kind="secondary" onPress={() => router.replace("/spaces")} />
        </View>
      </Shell>
    );
  }

  const flame = spark ? (
    <Text
      accessibilityRole="image"
      accessibilityLabel={sparkLabel(spark)}
      numberOfLines={1}
      style={{ opacity: spark.dimmed ? 0.4 : 1 }}
    >
      🔥 {spark.days}
    </Text>
  ) : null;
  const subtitle = phoneSeparators({ people: peopleKnown, flame: Boolean(flame), status: Boolean(status) });
  const waitingLabel = waiting ? `Invite people, ${waiting} waiting to join` : "Invite people";
  // Its changes are all refused in an archived space, where "Bring it back" is the one thing to do.
  const settingsButton =
    isOwner && !archived ? (
      <Pressable
        onPress={() => setSettings(true)}
        accessibilityRole="button"
        accessibilityLabel="Space settings"
        style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
      >
        {/* The canvas's settings icon is two horizontal sliders: this glyph's vertical ones, turned. */}
        <View style={{ transform: [{ rotate: "90deg" }] }}>
          <Icon name="sliders" size={22} color={colors.ink} />
        </View>
      </Pressable>
    ) : null;

  if (wide) {
    const faces = shownMembers(members, userId, blocked).sort(
      (a, b) => Number(b.userId === userId) - Number(a.userId === userId),
    );
    return (
      <Shell active={{ spaceId: id }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.lg,
            paddingHorizontal: 32,
            paddingVertical: 14,
            borderBottomWidth: 1,
            borderColor: colors.line,
          }}
        >
          <SpaceTile id={id} symbol={symbol} size={46} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text
              numberOfLines={1}
              accessibilityRole="header"
              style={{
                fontSize: 26,
                lineHeight: 30,
                fontWeight: "800",
                letterSpacing: -0.8,
                color: colors.ink,
              }}
            >
              {name || "Loading…"}
            </Text>
            <Text numberOfLines={1} style={{ marginTop: 2, fontSize: 15, color: colors.sub }}>
              {[purpose, status].filter(Boolean).join(" · ")}
            </Text>
          </View>
          {flame ? (
            <Text style={{ flexShrink: 0, fontSize: 17, fontWeight: "700", color: colors.ink }}>{flame}</Text>
          ) : null}
          {peopleKnown && faces.length ? (
            <View
              accessible
              accessibilityLabel={`${faces.length} ${faces.length === 1 ? "person" : "people"}: ${faces.map((m) => (m.userId === userId ? "You" : m.name)).join(", ")}${others.length === 0 && blockedOthers > 0 ? `, ${blockedCount(blockedOthers)}` : ""}`}
              style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
            >
              <Faces people={faces.map((m) => ({ id: m.userId, name: m.name }))} size={34} max={4} />
              {faces.length > 4 ? (
                <Text style={{ fontSize: 13, fontWeight: "700", color: colors.sub }}>
                  +{faces.length - 4}
                </Text>
              ) : null}
              {others.length === 0 && blockedOthers > 0 ? (
                <Text style={{ fontSize: 13, color: colors.sub }}>{blockedCount(blockedOthers)}</Text>
              ) : null}
            </View>
          ) : null}
          {archived ? null : (
            <Button
              label={waiting ? `Invite · ${waiting} waiting` : "Invite"}
              onPress={() => setInviting(true)}
            />
          )}
          {settingsButton}
        </View>
        {errorBar}
        <View style={{ flex: 1, flexDirection: "row" }}>
          <View style={{ flex: 1, minWidth: 0 }}>{chat}</View>
          <ScrollView
            style={{ width: 340, flexGrow: 0, borderLeftWidth: 1, borderColor: colors.line }}
            contentContainerStyle={{ paddingVertical: 22, paddingHorizontal: 26, gap: space.xl }}
          >
            {itemsPanel}
            {blocksKnown ? (
              <People
                readOnly={archived}
                members={members}
                blocked={blocked}
                online={online}
                userId={userId}
                spaceId={id}
                ending={view.endings[userId] ?? ""}
                onEnding={setEnding}
                onInvite={() => setInviting(true)}
                onPerson={(uid) => setPerson({ userId: uid })}
              />
            ) : null}
          </ScrollView>
        </View>
        {sheets}
      </Shell>
    );
  }

  return (
    <Shell active={{ spaceId: id }} tabs={false}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingVertical: 10,
            paddingLeft: 4,
            paddingRight: 6,
            borderBottomWidth: 1,
            borderColor: colors.line,
          }}
        >
          <Pressable
            onPress={() => (router.canGoBack() ? router.back() : router.replace("/spaces"))}
            accessibilityRole="button"
            accessibilityLabel="Back to spaces"
            style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
          >
            <Icon name="chevron-left" size={26} color={colors.ink} />
          </Pressable>
          <SpaceTile id={id} symbol={symbol} size={36} />
          <Pressable
            onPress={() => setPeopleOpen(true)}
            accessibilityRole="button"
            accessibilityLabel={peopleLabel(name, peopleDescription, peopleKnown)}
            style={{ flex: 1, minWidth: 0, marginLeft: 10, minHeight: 44, justifyContent: "center" }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: 20,
                lineHeight: 24,
                fontWeight: "800",
                letterSpacing: -0.4,
                color: colors.ink,
              }}
            >
              {name || "Loading…"}
            </Text>
            <Text numberOfLines={1} style={{ fontSize: 14, color: colors.sub }}>
              {/* With other people held back this would say "Only you", which may be untrue. */}
              {peopleKnown ? peopleDescription : ""}
              {flame ? (
                <Text>
                  {subtitle.comma}
                  {flame}
                </Text>
              ) : null}
              {subtitle.dot}
              {status}
            </Text>
          </Pressable>
          {archived ? null : (
            <Pressable
              onPress={() => setInviting(true)}
              accessibilityRole="button"
              accessibilityLabel={waitingLabel}
              style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
            >
              <Icon name="user-plus" size={22} color={colors.ink} />
              {waiting ? (
                <View
                  style={{
                    position: "absolute",
                    top: 4,
                    right: 2,
                    minWidth: 18,
                    height: 18,
                    borderRadius: 9,
                    paddingHorizontal: 4,
                    backgroundColor: colors.solid,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: "#fff", fontSize: 11, fontWeight: "700" }}>{waiting}</Text>
                </View>
              ) : null}
            </Pressable>
          )}
          {settingsButton}
        </View>
        {errorBar}
        {goal && progress ? (
          <GoalStrip
            goal={goal}
            progress={progress}
            toDo={
              // Only your own to-dos are known until we know who you blocked, so the count waits.
              blocksKnown
                ? toDoCount(
                    items.filter((i) => !hidden.has(i.id)),
                    goal,
                  )
                : null
            }
            onOpen={() => setOpened(goal)}
          />
        ) : null}
        {chat}
      </KeyboardAvoidingView>
      {sheets}
    </Shell>
  );
}

/** When a finished item was finished ("Done today", "Done Oct 3"), or that it won't be done. */
function finishedMeta(item: Item, today: string): string {
  if (item.status === "wont") return "Won't do";
  const on = item.doneOn.at(-1);
  if (!on) return "Done";
  if (on === today) return "Done today";
  const text = dueLabel(on, today).text;
  return `Done ${text === "Yesterday" ? "yesterday" : text}`;
}

/** Says the space is archived, under its header, with the owner's way back. */
function ArchivedNotice(props: { isOwner: boolean; onBringBack: () => void }) {
  const colors = useColors();
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: space.md,
        paddingVertical: space.sm,
        paddingHorizontal: space.lg,
        backgroundColor: colors.tint,
      }}
    >
      <Text
        accessibilityRole="alert"
        style={{ flex: 1, minWidth: 200, fontSize: 14, lineHeight: 20, color: colors.noteInk }}
      >
        This space is archived. Nothing new can be added.
        {props.isOwner ? "" : " Only its owner can bring it back."}
      </Text>
      {props.isOwner ? <Button label="Bring it back" onPress={props.onBringBack} /> : null}
    </View>
  );
}

/** The space's to-do list: the goal on top (wide screens), "To do", the rows, then "Add to this space". */
function ItemsPanel(props: {
  /** An archived space: rows open but don't tick, swipe or select, and there's no add field. */
  readOnly: boolean;
  /** False while others' to-dos are held back: "Nothing here yet" would be untrue. */
  blocksKnown: boolean;
  /** Whether the space has loaded: before that it has no to-dos yet, so "Nothing here yet" would be untrue. */
  loaded: boolean;
  items: Item[];
  /** Finished today: they stay in the list under the open ones, with who cheered. */
  finishedToday: Item[];
  /** Finished before today and won't-do items, newest first. */
  finished: Item[];
  cheersFor: (item: Item) => { id: string; name: string }[];
  /** The goal's card, on a wide screen. */
  goalCard: React.ReactNode;
  /** Changes when something asks for the add field (the empty space's button). */
  focusAdd: number;
  spaceName: string;
  today: string;
  view: SpaceState;
  onToggle: (item: Item) => void;
  onOpen: (item: Item) => void;
  /** What a swipe on one of your rows does besides finishing it. */
  swipeFor: (item: Item) => { userId: string; onReschedule: () => void; onDelete: () => void };
  /** Returns false when the change didn't go through, so the text stays for another try. */
  onAdd: (title: string) => boolean;
  wide: boolean;
  selectionFor: (item: Item) => ReturnType<ReturnType<typeof useSelection>["rowProps"]>;
}) {
  const colors = useColors();
  const [open, setOpen] = useState(true);
  const [showDone, setShowDone] = useState(false);
  const [title, setTitle] = useState("");
  const input = useRef<TextInputHandle>(null);
  const { focusAdd } = props;
  useEffect(() => {
    if (!focusAdd) return;
    setOpen(true);
    // After the list has opened, so the field exists.
    setTimeout(() => input.current?.focus(), 0);
  }, [focusAdd]);
  const add = () => {
    if (!title.trim()) return;
    if (props.onAdd(title.trim())) setTitle("");
  };
  const row = (
    item: Item,
    meta: string | undefined,
    cheers?: { id: string; name: string }[],
    selectable = false,
  ) => (
    <ItemRow
      key={item.id}
      item={item}
      today={props.today}
      onToggle={() => props.onToggle(item)}
      onOpen={() => props.onOpen(item)}
      readOnly={props.readOnly}
      swipe={props.readOnly ? undefined : { ...props.swipeFor(item), background: colors.bg }}
      meta={meta}
      cheers={cheers}
      selection={selectable && !props.readOnly ? props.selectionFor(item) : undefined}
    />
  );
  const nothing = props.items.length + props.finishedToday.length + props.finished.length === 0;
  const body = (
    <>
      {!props.blocksKnown || !props.loaded ? null : nothing ? (
        <Text style={{ fontSize: 15, color: colors.sub, paddingVertical: space.sm }}>Nothing here yet.</Text>
      ) : props.items.length === 0 && props.finishedToday.length === 0 ? (
        <Text style={{ fontSize: 15, color: colors.sub, paddingVertical: space.sm }}>Nothing open.</Text>
      ) : null}
      {props.items.map((item) => row(item, itemMeta(item, props.today, props.view), undefined, true))}
      {props.finishedToday.map((item) => row(item, undefined, props.cheersFor(item)))}
      {props.finished.length ? (
        <View>
          <Pressable
            onPress={() => setShowDone((v) => !v)}
            accessibilityRole="button"
            aria-expanded={showDone}
            style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 }}
          >
            <Icon name={showDone ? "chevron-down" : "chevron-right"} size={14} color={colors.faint} />
            <Text style={{ fontSize: 15, color: colors.sub }}>Done · {props.finished.length}</Text>
          </Pressable>
          {showDone
            ? props.finished.map((item) =>
                row(
                  item,
                  finishedMeta(item, props.today),
                  item.status === "done" ? props.cheersFor(item) : undefined,
                ),
              )
            : null}
        </View>
      ) : null}
      {props.readOnly ? null : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 14, minHeight: 48 }}>
          <Icon name="plus" size={24} color={colors.blueText} />
          <TextInput
            ref={input}
            value={title}
            onChangeText={setTitle}
            onSubmitEditing={add}
            submitBehavior="submit"
            // The web only reads this one; without it the box loses focus after each add.
            blurOnSubmit={false}
            placeholder="Add to this space"
            placeholderTextColor={colors.blueText}
            accessibilityLabel={`Add to ${props.spaceName || "this space"}`}
            style={{
              flex: 1,
              minHeight: 44,
              fontSize: 17,
              color: colors.ink,
              fontWeight: "700",
              outlineColor: colors.outline,
            }}
          />
        </View>
      )}
    </>
  );
  return (
    <View style={{ paddingHorizontal: props.wide ? 0 : space.lg, paddingBottom: props.wide ? 0 : space.md }}>
      {props.goalCard}
      {props.wide ? (
        <Text
          accessibilityRole="header"
          style={{
            marginTop: props.goalCard ? 22 : 0,
            marginBottom: 2,
            fontSize: 18,
            fontWeight: "700",
            letterSpacing: -0.4,
            color: colors.ink,
          }}
        >
          To do
        </Text>
      ) : (
        <Pressable
          onPress={() => setOpen((o) => !o)}
          accessibilityRole="button"
          aria-expanded={open}
          style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 }}
        >
          <Icon name={open ? "chevron-down" : "chevron-right"} size={16} color={colors.faint} />
          <Text style={{ fontSize: 18, fontWeight: "700", letterSpacing: -0.4, color: colors.ink }}>
            To do
          </Text>
        </Pressable>
      )}
      {open || props.wide ? <View>{body}</View> : null}
    </View>
  );
}

/** A space with only you in it: what to do first. */
function EmptySpace(props: { wide: boolean; hasItems: boolean; onInvite: () => void; onAdd: () => void }) {
  const colors = useColors();
  return (
    <View style={{ gap: 18 }}>
      <View>
        <Text
          accessibilityRole="header"
          style={{
            fontSize: props.wide ? 32 : 28,
            lineHeight: props.wide ? 36 : 31,
            fontWeight: "800",
            letterSpacing: -0.9,
            color: colors.ink,
          }}
        >
          It's just you in here
        </Text>
        <Text style={{ marginTop: 10, fontSize: 17, lineHeight: 25, color: colors.sub }}>
          Bring one person who would notice if you went quiet. What you finish shows up in this chat, and they
          can cheer you on.
        </Text>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
        <Button label="Invite someone" onPress={props.onInvite} />
        {props.hasItems ? null : <Button label="Add a first to-do" kind="secondary" onPress={props.onAdd} />}
      </View>
    </View>
  );
}

function itemMeta(item: Item, today: string, view: SpaceState): string | undefined {
  if (item.kind === "habit") {
    const p = weekProgress(item, today);
    return `${p.done} of ${p.target} this week`;
  }
  if (item.kind === "goal") {
    const steps = Object.values(view.items).filter((i) => i.parentId === item.id);
    return `${steps.filter((i) => i.status === "done").length} of ${steps.length} steps`;
  }
  return undefined;
}

function People(props: {
  /** An archived space: nobody to invite and no nudge ending to set. Leaving still works. */
  readOnly: boolean;
  members: { userId: string; name: string; role: string }[];
  /** People you blocked stay listed, marked, so they can be unblocked or removed. */
  blocked: ReadonlySet<string>;
  online: readonly string[];
  userId: string;
  spaceId: string;
  /** Your nudge ending here, and how to change it (false if it didn't go through). */
  ending: string;
  onEnding: (text: string) => boolean;
  onInvite: () => void;
  onPerson: (userId: string) => void;
}) {
  const colors = useColors();
  const me = props.members.find((m) => m.userId === props.userId);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState("");
  const leave = async () => {
    setError("");
    try {
      await removeMember(props.spaceId, props.userId);
      markSpaceGone(props.spaceId);
      void refreshSpaces();
      router.replace("/");
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <View style={{ gap: space.sm }}>
      <Text style={{ fontSize: 13, fontWeight: "700", color: colors.ink }}>People</Text>
      {props.members.map((m) => {
        const isBlocked = props.blocked.has(m.userId);
        // A blocked person never shows as here now.
        const here = !isBlocked && props.online.includes(m.userId);
        const self = m.userId === props.userId;
        return (
          <Pressable
            key={m.userId}
            disabled={self}
            onPress={() => props.onPerson(m.userId)}
            accessibilityRole={self ? undefined : "button"}
            accessibilityLabel={
              self
                ? undefined
                : isBlocked
                  ? `${m.name}, blocked: unblock or remove`
                  : `${m.name}: ${props.readOnly ? "" : "nudge, "}report, block or remove`
            }
            style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44 }}
          >
            <Avatar id={m.userId} name={m.name} size={28} online={here} />
            <Text style={{ flex: 1, fontSize: 14, color: colors.ink }}>
              {self ? `${m.name} (you)` : m.name}
            </Text>
            <Text style={{ fontSize: 12, color: here ? colors.blueText : colors.faint }}>
              {memberTag(m, here, isBlocked)}
            </Text>
          </Pressable>
        );
      })}
      {props.readOnly ? null : (
        <Pressable
          onPress={props.onInvite}
          accessibilityRole="button"
          style={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text style={{ fontSize: 14, fontWeight: "600", color: colors.deep }}>+ Invite people</Text>
        </Pressable>
      )}
      {me && !props.readOnly ? (
        <EndingEditor key={props.ending} ending={props.ending} onSave={props.onEnding} />
      ) : null}
      {me?.role === "supporter" ? (
        leaving ? (
          <View style={{ gap: space.sm }}>
            <Text style={{ fontSize: 13, color: colors.sub }}>
              Leave this space? You'll stop seeing it. Your messages stay in its chat.
            </Text>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <View style={{ flex: 1 }}>
                <Button label="Stay" kind="secondary" onPress={() => setLeaving(false)} />
              </View>
              <View style={{ flex: 1 }}>
                <Button label="Leave" onPress={leave} />
              </View>
            </View>
            <ErrorText>{error}</ErrorText>
          </View>
        ) : (
          <Pressable
            onPress={() => setLeaving(true)}
            accessibilityRole="button"
            style={{ minHeight: 44, justifyContent: "center" }}
          >
            <Text style={{ fontSize: 13, color: colors.sub }}>Leave this space</Text>
          </Pressable>
        )
      ) : null}
    </View>
  );
}

const REASONS: { value: ReportReason; label: string }[] = [
  { value: "harassment", label: "Harassment or bullying" },
  { value: "inappropriate", label: "Inappropriate or offensive" },
  { value: "spam", label: "Spam" },
  { value: "other", label: "Something else" },
];

/** Someone in the space: report them (or one of their messages), block them, or as the owner remove them. */
function PersonSheet(props: {
  spaceId: string;
  userId: string;
  messageId?: string;
  name: string;
  member: boolean;
  isOwner: boolean;
  blocked: boolean;
  isMe: boolean;
  /** No nudging in an archived space. Report, block and remove still work. */
  archived: boolean;
  /** The way to nudge that works without a double tap. */
  onNudge: () => void;
  wide: boolean;
  onClose: () => void;
}) {
  const colors = useColors();
  const [mode, setMode] = useState<null | "report">(props.messageId ? "report" : null);
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const act = async (work: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setError("");
    try {
      await work();
      setDone(message);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const title =
    mode === "report" ? (props.messageId ? "Report this message" : `Report ${props.name}`) : props.name;
  return (
    <Sheet visible onClose={props.onClose} title={title} wide={props.wide}>
      {done ? (
        <>
          <Text style={{ fontSize: 14, color: colors.ink, lineHeight: 20 }}>{done}</Text>
          <Button label="Done" onPress={props.onClose} />
        </>
      ) : mode === "report" ? (
        <>
          <Text style={{ fontSize: 14, color: colors.sub }}>
            What's wrong? We look at every report within a day.
          </Text>
          {REASONS.map((r) => (
            <Button
              key={r.value}
              label={r.label}
              kind={reason === r.value ? "primary" : "secondary"}
              selected={reason === r.value}
              onPress={() => setReason(r.value)}
            />
          ))}
          <TextInput
            value={note}
            onChangeText={setNote}
            placeholder="Anything else we should know (optional)"
            placeholderTextColor={colors.faint}
            multiline
            maxLength={1000}
            style={{
              borderWidth: 1,
              borderColor: colors.control,
              borderRadius: radius.control,
              paddingHorizontal: space.md,
              paddingVertical: 12,
              fontSize: 16,
              minHeight: 70,
              textAlignVertical: "top",
              color: colors.ink,
              outlineColor: colors.outline,
            }}
          />
          <ErrorText>{error}</ErrorText>
          <Button
            label="Send report"
            busy={busy}
            disabled={!reason}
            onPress={() =>
              act(
                () =>
                  sendReport({
                    spaceId: props.spaceId,
                    userId: props.userId,
                    messageId: props.messageId,
                    reason: reason!,
                    note: note.trim() || undefined,
                  }),
                props.blocked
                  ? "Thanks for telling us. We'll look at it within a day."
                  : `Thanks for telling us. We'll look at it within a day. You can also block ${props.name} so you don't see their messages.`,
              )
            }
          />
        </>
      ) : (
        <>
          <ProfileSummary userId={props.userId} self={false} />
          {props.member && !props.blocked && !props.isMe && !props.archived ? (
            <Button label={`Nudge ${props.name} 👋`} onPress={props.onNudge} />
          ) : null}
          <Button label={`Report ${props.name}`} kind="secondary" onPress={() => setMode("report")} />
          <Button
            label={props.blocked ? `Unblock ${props.name}` : `Block ${props.name}`}
            kind="secondary"
            busy={busy}
            onPress={() =>
              act(
                () => (props.blocked ? unblock(props.userId) : block(props.userId)),
                props.blocked
                  ? `${props.name} is unblocked. You'll see their messages again.`
                  : `${props.name} is blocked. You won't see their messages or reactions, and they can't ask to join your spaces.`,
              )
            }
          />
          {props.isOwner && props.member ? (
            <Button
              label={`Remove ${props.name} from this space`}
              kind="secondary"
              busy={busy}
              onPress={() =>
                act(
                  () => removeMember(props.spaceId, props.userId),
                  `${props.name} is out of this space. Their messages stay in the chat.`,
                )
              }
            />
          ) : null}
          <ErrorText>{error}</ErrorText>
        </>
      )}
    </Sheet>
  );
}

function InviteSheet(props: {
  spaceId: string;
  spaceName: string;
  isOwner: boolean;
  visible: boolean;
  wide: boolean;
  onClose: () => void;
}) {
  const colors = useColors();
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [requests, setRequests] = useState<JoinRequest[]>([]);
  const [answering, setAnswering] = useState("");
  const { spaceId, isOwner, visible } = props;
  // Read when the sheet opens, and again on every notice for this space (or after a reconnect, which names none).
  useEffect(() => {
    if (!visible || !isOwner) return;
    const load = () =>
      listRequests(spaceId)
        .then((r) => setRequests(r.requests))
        .catch((e: Error) => setError(e.message));
    load();
    const off = onRequestsChanged((id) => {
      if (!id || id === spaceId) load();
    });
    return () => {
      off();
    };
  }, [spaceId, isOwner, visible]);
  const make = async () => {
    setBusy(true);
    setError("");
    try {
      setLink((await createInvite(props.spaceId)).url);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const answer = async (who: string, choice: "approve" | "decline", supportBack = false) => {
    setAnswering(who);
    setError("");
    try {
      const done = await answerRequest(props.spaceId, who, choice, supportBack);
      setRequests((r) => r.filter((x) => x.userId !== who));
      void refreshSpaces();
      if (done.supportBackJoined === false)
        setError("They're in. We couldn't add you to their space just now, so ask them for a link.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setAnswering("");
    }
  };
  const reset = async () => {
    setError("");
    try {
      await resetInvites(props.spaceId);
      setLink("");
      setCopied(false);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const share = async () => {
    if (Platform.OS === "web") {
      try {
        await navigator.clipboard.writeText(link);
        setCopied(true);
      } catch {
        setError("Couldn't copy. Select the link and copy it yourself.");
      }
      return;
    }
    await Share.share({ message: `Join my space "${props.spaceName}" on Buildpair: ${link}` });
  };
  return (
    <Sheet
      visible={props.visible}
      onClose={props.onClose}
      title={`Invite to ${props.spaceName}`}
      wide={props.wide}
    >
      <Text style={{ fontSize: 14, color: colors.sub, lineHeight: 20 }}>
        {props.isOwner
          ? "People who open the link ask to join. You approve each one. Once in, they see what's here (except things you've kept to yourself) and can chat."
          : "People who open the link ask to join. The owner approves each one."}
      </Text>
      {link ? (
        <>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
              backgroundColor: colors.tint,
              borderRadius: radius.control,
              padding: space.md,
            }}
          >
            <Icon name="link" size={16} color={colors.noteInk} />
            <Text
              selectable
              numberOfLines={1}
              style={{ flex: 1, fontSize: 14, fontWeight: "600", color: colors.noteInk }}
            >
              {link}
            </Text>
          </View>
          <Button
            label={Platform.OS === "web" ? (copied ? "Copied" : "Copy link") : "Share link"}
            onPress={share}
          />
        </>
      ) : (
        <Button label="Make an invite link" onPress={make} busy={busy} />
      )}
      {props.isOwner && requests.length ? (
        <View style={{ gap: space.sm }}>
          <Text style={{ fontSize: 13, fontWeight: "700", color: colors.ink }}>Asking to join</Text>
          {requests.map((r) => (
            <View key={r.userId} style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <Avatar id={r.userId} name={r.name} size={28} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={{ fontSize: 14, color: colors.ink }}>{r.name}</Text>
                {r.note ? (
                  <Text numberOfLines={3} style={{ fontSize: 12, color: colors.sub }}>
                    From Discover: "{r.note}"
                  </Text>
                ) : null}
                {r.mutual ? (
                  <Text numberOfLines={2} style={{ fontSize: 12, color: colors.sub }}>
                    Suggests supporting each other: {r.mutual.name}, {r.mutual.purpose}
                  </Text>
                ) : null}
                {r.mutual ? (
                  <Pressable
                    onPress={() => answer(r.userId, "approve", true)}
                    disabled={answering === r.userId}
                    accessibilityRole="button"
                    hitSlop={6}
                  >
                    <Text style={{ fontSize: 12, fontWeight: "700", color: colors.deep }}>
                      Let in and support {r.mutual.name} back
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              <Button
                label="Decline"
                kind="secondary"
                disabled={answering === r.userId}
                onPress={() => answer(r.userId, "decline")}
              />
              <Button
                label="Let in"
                disabled={answering === r.userId}
                onPress={() => answer(r.userId, "approve")}
              />
            </View>
          ))}
        </View>
      ) : null}
      {props.isOwner ? (
        <Pressable onPress={reset} accessibilityRole="button" hitSlop={8} style={{ alignSelf: "center" }}>
          <Text style={{ fontSize: 13, fontWeight: "600", color: colors.deep }}>Stop all old links</Text>
        </Pressable>
      ) : null}
      <ErrorText>{error}</ErrorText>
    </Sheet>
  );
}
