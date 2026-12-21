import {
  newId,
  parseQuickAdd,
  readReflection,
  type SpaceState,
  sameSymbol,
  weekProgress,
} from "@buildpair/domain";
import type { Item, Message } from "@buildpair/protocol";
import type { Change } from "@buildpair/sync";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AppState,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Share,
  View,
} from "react-native";
import { HeartBurst, PopIn, Rain, stillMotion, TypingDots } from "../../components/chat-fx";
import { ItemSheet } from "../../components/item-sheet";
import { Avatar, Card, Faces, Icon, ItemRow, SectionHeader, Sheet, SpaceTile } from "../../components/kit";
import { EndingEditor, NudgeAvatar } from "../../components/nudge";
import { ProfileSummary } from "../../components/profile-summary";
import { ReactionBar, ReactionSummary } from "../../components/reactions";
import { SelectionBar, useSelection } from "../../components/selection";
import { Shell, useWide } from "../../components/shell";
import { SpaceSettings } from "../../components/space-settings";
import { Text, TextInput } from "../../components/text";
import { Button, ErrorText } from "../../components/ui";
import { pressedState } from "../../lib/accessibility";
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
import { authClient } from "../../lib/auth";
import { isBigEmoji } from "../../lib/big-emoji";
import { block, unblock, useBlocked } from "../../lib/blocks";
import { effectFor } from "../../lib/celebrate";
import { runs } from "../../lib/chat";
import { chatBox } from "../../lib/chat-box";
import { ago, dueLabel, localToday, peopleLine, personName } from "../../lib/format";
import { nudgeLine } from "../../lib/nudge";
import { onRequestsChanged } from "../../lib/request-notices";
import { applyChange, markSpaceGone, patchSpace, refreshSpaces, useSpaces } from "../../lib/spaces";
import { sparkFor, sparkLabel } from "../../lib/spark";
import { nudgeFor } from "../../lib/supporting";
import { shownSymbol } from "../../lib/symbols";
import { radius, space, useColors } from "../../lib/theme";
import { deleteItem, notify, toggle, useHeld, useHidden } from "../../lib/ticks";
import { markRead, useReadPositions } from "../../lib/unread";
import { useSpace } from "../../lib/use-space";

export default function SpaceScreen() {
  const colors = useColors();
  const {
    id,
    item: itemParam,
    edit: editParam,
  } = useLocalSearchParams<{ id: string; item?: string; edit?: string }>();
  const wide = useWide();
  const today = localToday();
  const { data: session } = authClient.useSession();
  const userId = session?.user.id ?? "";
  const { sync, view, pendingIds, connected, online, typing, error } = useSpace(id, userId);
  const { spaces, gone } = useSpaces();
  const summary = spaces?.find((s) => s.id === id);
  const name = view.name || summary?.name || "";
  const purpose = view.purpose || summary?.purpose || "";
  const color = view.seq > 0 ? view.color : (summary?.color ?? null);
  const symbol = shownSymbol(summary?.symbol, view);
  const [inviting, setInviting] = useState(false);
  const [settings, setSettings] = useState(false);
  const isOwner = view.members[userId]?.role === "owner";
  const waiting = isOwner ? (summary?.requests ?? 0) : 0;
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
  // Everything in the chat counts as seen while the space is open.
  useReadPositions(userId);
  const lastSeq = view.messages.at(-1)?.seq ?? 0;
  useEffect(() => {
    if (view.seq > 0) markRead(id, lastSeq);
  }, [id, lastSeq, view.seq]);
  /** The person whose sheet is open (report, block, remove), and the message being reported if any. */
  const [person, setPerson] = useState<{ userId: string; messageId?: string } | null>(null);
  const [peopleOpen, setPeopleOpen] = useState(false);

  const nameOf = (uid: string) => (uid === userId ? "You" : personName(view, uid));
  const members = Object.values(view.members);
  const others = members.filter((m) => m.userId !== userId);
  const items = useMemo(() => Object.values(view.items).filter((i) => !i.parentId), [view.items]);
  const held = useHeld();
  const hidden = useHidden();
  // A just-ticked item keeps its place for a moment; finished ones fold into Done, newest first.
  const open = items.filter((i) => !hidden.has(i.id) && (i.status === "open" || held.has(i.id)));
  const finished = items
    .filter((i) => !hidden.has(i.id) && i.status !== "open" && !held.has(i.id))
    .sort((a, b) => (b.doneOn.at(-1) ?? b.createdAt).localeCompare(a.doneOn.at(-1) ?? a.createdAt));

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

  const status = connected
    ? online.filter((u) => u !== userId).length
      ? `${online.filter((u) => u !== userId).length} here now`
      : ""
    : "Connecting… your changes are saved and will send";

  const itemsPanel = (
    <ItemsPanel
      items={open}
      finished={finished}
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
      spaceName={name}
      header={wide ? undefined : itemsPanel}
      blocked={blocked}
      connected={connected}
      loaded={view.seq > 0}
      typing={typing}
      onNudge={nudge}
      onReport={(m) => setPerson({ userId: m.authorId, messageId: m.id })}
      onReact={(messageId, emoji) => run({ type: "reaction.toggle", payload: { messageId, emoji } })}
      onSend={(body) => run({ type: "message.send", payload: { messageId: newId(), body } })}
      onTyping={() => sync.typing()}
    />
  );

  const problem = error?.reason ?? notice;
  const errorBar = problem ? (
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
  ) : null;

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
      {inviteSheet}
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
          <People
            members={members}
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
        </Sheet>
      ) : null}
      {settings ? (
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
      {selection.active ? (
        <SelectionBar
          picked={selection.picked}
          today={today}
          wide={wide}
          onClear={selection.clear}
          apply={(spaceId, change) => applyChange(spaceId, userId, change)}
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

  const sparkCount = spark ? (
    <Text
      accessibilityRole="image"
      accessibilityLabel={sparkLabel(spark)}
      numberOfLines={1}
      style={{
        flexShrink: 0,
        fontSize: 15,
        fontWeight: "700",
        color: colors.ink,
        opacity: spark.dimmed ? 0.4 : 1,
      }}
    >
      🔥 {spark.days}
    </Text>
  ) : null;

  if (wide) {
    return (
      <Shell active={{ spaceId: id }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.md,
            paddingHorizontal: space.xl,
            paddingVertical: space.lg,
            borderBottomWidth: 1,
            borderColor: colors.line,
          }}
        >
          <SpaceTile id={id} symbol={symbol} size={46} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <Text style={{ flexShrink: 1, fontSize: 19, fontWeight: "700", color: colors.ink }}>
                {name || "Loading…"}
              </Text>
              {sparkCount}
            </View>
            <Text numberOfLines={1} style={{ fontSize: 13, color: colors.sub }}>
              {purpose}
              {members.length ? ` · ${members.length} ${members.length === 1 ? "person" : "people"}` : ""}
              {status ? ` · ${status}` : ""}
            </Text>
          </View>
          {isOwner ? (
            <Pressable
              onPress={() => setSettings(true)}
              accessibilityRole="button"
              accessibilityLabel="Space settings"
              hitSlop={8}
              style={{ padding: space.sm }}
            >
              <Icon name="settings" size={18} color={colors.sub} />
            </Pressable>
          ) : null}
          <Button
            label={waiting ? `Invite · ${waiting} waiting` : "Invite"}
            kind="secondary"
            onPress={() => setInviting(true)}
          />
        </View>
        {errorBar}
        <View style={{ flex: 1, flexDirection: "row" }}>
          <View style={{ flex: 1, minWidth: 0 }}>{chat}</View>
          <ScrollView
            style={{ width: 330, flexGrow: 0, borderLeftWidth: 1, borderColor: colors.line }}
            contentContainerStyle={{ padding: space.xl, gap: space.xl }}
          >
            {itemsPanel}
            <People
              members={members}
              online={online}
              userId={userId}
              spaceId={id}
              ending={view.endings[userId] ?? ""}
              onEnding={setEnding}
              onInvite={() => setInviting(true)}
              onPerson={(uid) => setPerson({ userId: uid })}
            />
          </ScrollView>
        </View>
        {sheets}
      </Shell>
    );
  }

  return (
    <Shell active={{ spaceId: id }} tabs={false}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
        <View style={{ paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space.md, gap: 4 }}>
          <Pressable
            onPress={() => (router.canGoBack() ? router.back() : router.replace("/spaces"))}
            accessibilityRole="button"
            accessibilityLabel="Back to spaces"
            hitSlop={10}
            style={{
              flexDirection: "row",
              alignItems: "center",
              alignSelf: "flex-start",
              paddingVertical: 4,
            }}
          >
            <Icon name="chevron-left" size={18} color={colors.sub} />
            <Text style={{ fontSize: 14, color: colors.sub }}>Spaces</Text>
          </Pressable>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
            <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <Text
                style={{
                  flexShrink: 1,
                  fontSize: 28,
                  fontWeight: "800",
                  letterSpacing: -0.6,
                  color: colors.ink,
                }}
              >
                {name || "Loading…"}
              </Text>
              {sparkCount}
            </View>
            {others.length ? (
              <Faces people={others.map((m) => ({ id: m.userId, name: m.name }))} size={26} />
            ) : null}
            {isOwner ? (
              <Pressable
                onPress={() => setSettings(true)}
                accessibilityRole="button"
                accessibilityLabel="Space settings"
                hitSlop={8}
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 18,
                  borderWidth: 1,
                  borderColor: colors.line,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Icon name="settings" size={16} color={colors.ink} />
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => setInviting(true)}
              accessibilityRole="button"
              accessibilityLabel={waiting ? `Invite people, ${waiting} waiting to join` : "Invite people"}
              hitSlop={8}
              style={{
                width: 36,
                height: 36,
                borderRadius: 18,
                borderWidth: 1,
                borderColor: colors.line,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="user-plus" size={16} color={colors.ink} />
              {waiting ? (
                <View
                  style={{
                    position: "absolute",
                    top: -4,
                    right: -4,
                    minWidth: 16,
                    height: 16,
                    borderRadius: 8,
                    paddingHorizontal: 4,
                    backgroundColor: colors.solid,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: "#fff", fontSize: 10, fontWeight: "700" }}>{waiting}</Text>
                </View>
              ) : null}
            </Pressable>
          </View>
          <Pressable
            onPress={() => setPeopleOpen(true)}
            accessibilityRole="button"
            accessibilityLabel="People"
          >
            <Text numberOfLines={1} style={{ fontSize: 13, color: colors.sub }}>
              {peopleLine(["You", ...others.map((m) => m.name)])}
              {status ? ` · ${status}` : ""}
            </Text>
          </Pressable>
        </View>
        {errorBar}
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

function ItemsPanel(props: {
  items: Item[];
  /** Finished and won't-do items, newest first. */
  finished: Item[];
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
  selectionFor: (item: Item) => { active: boolean; selected: boolean; onSelect?: () => void };
}) {
  const colors = useColors();
  const [open, setOpen] = useState(true);
  const [showDone, setShowDone] = useState(false);
  const [title, setTitle] = useState("");
  const add = () => {
    if (!title.trim()) return;
    if (props.onAdd(title.trim())) setTitle("");
  };
  const body = (
    <>
      {props.items.length === 0 ? (
        <Text style={{ fontSize: 13, color: colors.faint, paddingVertical: space.md }}>
          Nothing open. Add the first thing below.
        </Text>
      ) : null}
      {props.items.map((item) => (
        <ItemRow
          key={item.id}
          item={item}
          today={props.today}
          onToggle={() => props.onToggle(item)}
          onOpen={() => props.onOpen(item)}
          swipe={{ ...props.swipeFor(item), background: props.wide ? colors.bg : colors.card }}
          meta={itemMeta(item, props.today, props.view)}
          selection={props.selectionFor(item)}
        />
      ))}
      {props.finished.length ? (
        <View style={{ borderBottomWidth: 1, borderColor: colors.line }}>
          <SectionHeader open={showDone} onToggle={() => setShowDone((v) => !v)}>
            <Text style={{ fontSize: 13, color: colors.sub }}>Done · {props.finished.length}</Text>
          </SectionHeader>
          {showDone
            ? props.finished.map((item) => (
                <ItemRow
                  key={item.id}
                  item={item}
                  today={props.today}
                  onToggle={() => props.onToggle(item)}
                  onOpen={() => props.onOpen(item)}
                  swipe={{ ...props.swipeFor(item), background: props.wide ? colors.bg : colors.card }}
                  meta={finishedMeta(item, props.today)}
                />
              ))
            : null}
        </View>
      ) : null}
      <TextInput
        value={title}
        onChangeText={setTitle}
        onSubmitEditing={add}
        submitBehavior="submit"
        // The web only reads this one; without it the box loses focus after each add.
        blurOnSubmit={false}
        placeholder={`+ Add to ${props.spaceName || "this space"}`}
        placeholderTextColor={colors.deep}
        accessibilityLabel={`Add to ${props.spaceName}`}
        style={{
          paddingVertical: 12,
          fontSize: 16,
          color: colors.ink,
          fontWeight: "500",
          outlineColor: colors.outline,
        }}
      />
    </>
  );
  return (
    <View style={{ paddingHorizontal: props.wide ? 0 : space.lg, paddingBottom: props.wide ? 0 : space.md }}>
      <SectionHeader
        open={open}
        onToggle={() => setOpen((o) => !o)}
        right={<Text style={{ fontSize: 12, color: colors.faint }}>{props.items.length} open</Text>}
      >
        <Text style={{ fontSize: 13, fontWeight: "700", color: colors.ink }}>In this space</Text>
      </SectionHeader>
      {open ? props.wide ? <View>{body}</View> : <Card>{body}</Card> : null}
      {!props.wide ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, marginTop: space.lg }}>
          <Icon name="chevron-down" size={14} color={colors.faint} />
          <Text style={{ fontSize: 13, fontWeight: "700", color: colors.ink }}>Chat</Text>
        </View>
      ) : null}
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
  members: { userId: string; name: string; role: string }[];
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
        const here = props.online.includes(m.userId);
        const self = m.userId === props.userId;
        return (
          <Pressable
            key={m.userId}
            disabled={self}
            onPress={() => props.onPerson(m.userId)}
            accessibilityRole={self ? undefined : "button"}
            accessibilityLabel={self ? undefined : `${m.name}: nudge, report, block or remove`}
            style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 4 }}
          >
            <Avatar id={m.userId} name={m.name} size={28} online={here} />
            <Text style={{ flex: 1, fontSize: 14, color: colors.ink }}>
              {self ? `${m.name} (you)` : m.name}
            </Text>
            <Text style={{ fontSize: 12, color: here ? colors.blueText : colors.faint }}>
              {here ? "Here now" : m.role === "owner" ? "Owner" : "Supporter"}
            </Text>
          </Pressable>
        );
      })}
      <Pressable onPress={props.onInvite} accessibilityRole="button" style={{ paddingVertical: 6 }}>
        <Text style={{ fontSize: 14, fontWeight: "600", color: colors.deep }}>+ Invite people</Text>
      </Pressable>
      {me ? <EndingEditor key={props.ending} ending={props.ending} onSave={props.onEnding} /> : null}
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
            style={{ paddingVertical: 6 }}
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
          {props.member && !props.blocked && !props.isMe ? (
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

/** A chat row. Messages know whether they start or end a run from one person, to group them. */
type Row =
  | { kind: "message"; message: Message; first: boolean; last: boolean }
  | { kind: "day"; label: string; key: string };

/** Reactions with blocked people taken out (and emoji nobody else used dropped). */
function withoutBlocked(byEmoji: Record<string, string[]>, blocked: ReadonlySet<string>) {
  if (blocked.size === 0) return byEmoji;
  return Object.fromEntries(
    Object.entries(byEmoji)
      .map(([emoji, users]) => [emoji, users.filter((u) => !blocked.has(u))] as const)
      .filter(([, users]) => users.length > 0),
  );
}

function dayLabel(iso: string) {
  const d = new Date(iso);
  const today = localToday();
  const day = localToday(d);
  if (day === today) return "Today";
  if (day === localToday(new Date(Date.now() - 86400000))) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
}

/**
 * A chat row's cell. Each sits above the one over it, so a reaction bar can float over the line above.
 * Defined once out here: a new function each render would make the list rebuild every row on every update.
 */
function ChatCell({ index, style, ...cell }: React.ComponentProps<typeof View> & { index: number }) {
  return <View {...cell} style={[style, { zIndex: 100_000 - index }]} />;
}

/**
 * Whether a line pops in: it's being sent, or it arrived while the chat was open (not in the set taken when
 * it opened) and is recent. The age check covers lines that were still loading when that set was taken.
 */
function isNew(m: Message, seen: ReadonlySet<string> | null, pending: ReadonlySet<string>): boolean {
  if (pending.has(m.id)) return true;
  if (seen?.has(m.id)) return false;
  return Date.now() - Date.parse(m.createdAt) < 30_000;
}

function Chat(props: {
  view: SpaceState;
  pendingIds: ReadonlySet<string>;
  userId: string;
  nameOf: (uid: string) => string;
  spaceName: string;
  header?: React.ReactElement;
  /** People this person blocked: their messages and reactions don't show. */
  blocked: ReadonlySet<string>;
  /** Whether the space's socket is open (lines that come in just after it opens are catch-up, not news). */
  connected: boolean;
  /** Whether the space has loaded: until then sending is off. */
  loaded: boolean;
  /** Other people typing now. */
  typing: readonly string[];
  onReport: (message: Message) => void;
  onReact: (messageId: string, emoji: string) => void;
  onNudge: (userId: string) => void;
  /** Returns false when the message didn't go through, so the draft stays. */
  onSend: (body: string) => boolean;
  onTyping: () => void;
}) {
  const colors = useColors();
  const [draft, setDraft] = useState("");
  const [picker, setPicker] = useState<string | null>(null);
  const nudge = useMemo(() => nudgeFor(props.view, props.userId), [props.view, props.userId]);
  const [nudgeHidden, setNudgeHidden] = useState(false);
  const lastTyping = useRef(0);
  // Never yourself, never someone you blocked, and only people still in the space.
  const typers = props.typing
    .filter((u) => u !== props.userId && !props.blocked.has(u) && props.view.members[u])
    .map((u) => props.nameOf(u));
  const rows = useMemo(() => {
    const out: Row[] = [];
    let lastDay = "";
    const shown = props.view.messages.filter((m) => !props.blocked.has(m.authorId));
    shown.forEach((m, i) => {
      const day = localToday(new Date(m.createdAt));
      if (day !== lastDay) {
        out.push({ kind: "day", label: dayLabel(m.createdAt), key: `day-${day}` });
        lastDay = day;
      }
      out.push({ kind: "message", message: m, first: !runs(shown[i - 1], m), last: !runs(m, shown[i + 1]) });
    });
    return out.reverse();
  }, [props.view.messages, props.blocked]);
  // Messages already here when the chat opened stay still; ones that arrive or are sent pop in.
  const seen = useRef<Set<string> | null>(null);
  if (seen.current === null) seen.current = new Set(props.view.messages.map((m) => m.id));
  // Celebrations: emoji falling for a line with the right words, confetti for a finished goal. One at a
  // time, once per line, and only for lines that arrive live. Every line already here when the chat opened,
  // or that comes in while offline or just after reconnecting (catch-up), is marked handled without playing.
  const [fx, setFx] = useState<{ key: string; emoji: string | null } | null>(null);
  const [area, setArea] = useState(0);
  const handled = useRef<Set<string> | null>(null);
  if (handled.current === null) handled.current = new Set(props.view.messages.map((m) => m.id));
  const openedAt = useRef(Date.now());
  const liveSince = useRef<number | null>(props.connected ? Date.now() : null);
  useEffect(() => {
    liveSince.current = props.connected ? Date.now() : null;
  }, [props.connected]);
  useEffect(() => {
    const done = handled.current as Set<string>;
    for (const m of props.view.messages) {
      if (done.has(m.id)) continue;
      done.add(m.id);
      const mine = m.authorId === props.userId;
      // Your own line counts when you sent it since opening this chat (its time is the moment of the tap), so
      // a reload right after doesn't play it again. Someone else's counts when it's recent and the
      // connection has been open a few seconds, so catch-up doesn't count.
      const at = Date.parse(m.createdAt);
      const age = Date.now() - at;
      const live = mine
        ? at >= openedAt.current && age < 5000
        : liveSince.current !== null && Date.now() - liveSince.current > 3000 && age < 30_000;
      if (!live) continue;
      if (props.blocked.has(m.authorId) || stillMotion() || AppState.currentState !== "active") continue;
      if (Platform.OS === "web" && typeof document !== "undefined" && document.hidden) continue;
      // Only what a person wrote has words; the room's own lines never do.
      let emoji: string | null | undefined;
      if (m.kind === "text" || m.kind === "update") emoji = effectFor(m.body);
      else if (m.kind === "completion" && m.itemId && props.view.items[m.itemId]?.kind === "goal")
        emoji = null;
      if (emoji === undefined || (emoji === null && m.kind !== "completion")) continue;
      // Already one going: skip this one rather than stack.
      setFx((cur) => cur ?? { key: m.id, emoji });
    }
  }, [props.view.messages, props.view.items, props.userId, props.blocked]);
  // Names over other people's runs only matter when there's more than one other person.
  const showNames = Object.keys(props.view.members).length > 2;
  const box = chatBox({ loaded: props.loaded, draft, spaceName: props.spaceName });
  const send = () => {
    const { body } = box;
    if (!body) return;
    if (props.onSend(body)) {
      setDraft("");
      // The next message's first keystroke tells people again.
      lastTyping.current = 0;
    }
  };
  return (
    <View style={{ flex: 1, minWidth: 0 }} onLayout={(e) => setArea(e.nativeEvent.layout.height)}>
      <FlatList
        inverted
        data={rows}
        extraData={[picker, props.pendingIds, props.view.reactions, props.view.items, props.userId]}
        keyExtractor={(r) => (r.kind === "day" ? r.key : r.message.id)}
        // Each row sits above the one over it, so a reaction bar can float over the line above.
        CellRendererComponent={ChatCell}
        ListFooterComponent={props.header}
        // Inverted, so the bottom padding shows at the top: room for a reaction bar over the oldest line.
        contentContainerStyle={{ paddingTop: space.md, paddingBottom: 44 }}
        ListFooterComponentStyle={{ zIndex: 0 }}
        ListEmptyComponent={
          <Text style={{ fontSize: 13, color: colors.faint, textAlign: "center", padding: space.xl }}>
            No messages yet. Say hello, or tick something off to post it here.
          </Text>
        }
        renderItem={({ item: r }) =>
          r.kind === "day" ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.md,
                paddingHorizontal: space.lg,
                paddingVertical: space.md,
              }}
            >
              <View style={{ flex: 1, height: 1, backgroundColor: colors.line }} />
              <Text style={{ fontSize: 12, color: colors.sub }}>{r.label}</Text>
              <View style={{ flex: 1, height: 1, backgroundColor: colors.line }} />
            </View>
          ) : (
            <MessageRow
              message={r.message}
              first={r.first}
              last={r.last}
              animate={isNew(r.message, seen.current, props.pendingIds)}
              showNames={showNames}
              itemTitle={r.message.itemId ? props.view.items[r.message.itemId]?.title : undefined}
              author={props.nameOf(r.message.authorId)}
              nameOf={props.nameOf}
              authorName={personName(props.view, r.message.authorId)}
              pending={props.pendingIds.has(r.message.id)}
              nudge={
                r.message.kind === "nudge" && r.message.targetId
                  ? nudgeLine({
                      // Real names on every screen, so the ending ("and owes them a coffee") reads right.
                      author: personName(props.view, r.message.authorId),
                      target: props.view.members[r.message.targetId]?.name ?? "someone",
                      ending: props.view.endings[r.message.targetId],
                      targetBlocked: props.blocked.has(r.message.targetId),
                    })
                  : undefined
              }
              onNudge={props.onNudge}
              reactions={withoutBlocked(props.view.reactions[r.message.id] ?? {}, props.blocked)}
              userId={props.userId}
              picking={picker === r.message.id}
              onPick={() => setPicker((p) => (p === r.message.id ? null : r.message.id))}
              onReact={(emoji) => {
                setPicker(null);
                props.onReact(r.message.id, emoji);
              }}
              onReport={
                r.message.authorId === props.userId
                  ? undefined
                  : () => {
                      setPicker(null);
                      props.onReport(r.message);
                    }
              }
            />
          )
        }
      />
      {typers.length ? <TypingDots names={typers} /> : null}
      {fx ? <Rain key={fx.key} emoji={fx.emoji} height={area} onDone={() => setFx(null)} /> : null}
      {nudge && !nudgeHidden && !draft ? (
        <View style={{ gap: space.sm, paddingHorizontal: space.md, paddingTop: space.md }}>
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <Text style={{ flex: 1, fontSize: 13, color: colors.sub }}>
              {nudge.ownerName} has been quiet for {nudge.quietDays} days. Send a nudge?
            </Text>
            <Pressable
              onPress={() => setNudgeHidden(true)}
              accessibilityRole="button"
              accessibilityLabel="Hide suggestions"
              hitSlop={8}
            >
              <Icon name="x" size={14} color={colors.faint} />
            </Pressable>
          </View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: space.sm }}
          >
            {nudge.suggestions.map((text) => (
              <Pressable
                key={text}
                onPress={() => setDraft(text)}
                accessibilityRole="button"
                accessibilityLabel={`Start a message: ${text}`}
                style={{
                  borderWidth: 1,
                  borderColor: colors.line,
                  borderRadius: 999,
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  maxWidth: 320,
                  backgroundColor: colors.card,
                }}
              >
                <Text numberOfLines={1} style={{ fontSize: 13, color: colors.ink }}>
                  {text}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      ) : null}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          padding: space.md,
          borderTopWidth: 1,
          borderColor: colors.line,
        }}
      >
        <TextInput
          value={draft}
          onChangeText={(t) => {
            setDraft(t);
            if (t.trim() && Date.now() - lastTyping.current > 3000) {
              lastTyping.current = Date.now();
              props.onTyping();
            }
          }}
          placeholder={box.placeholder}
          placeholderTextColor={colors.faint}
          onSubmitEditing={send}
          submitBehavior="submit"
          // The web only reads this one; without it the box loses focus after each add.
          blurOnSubmit={false}
          style={{
            flex: 1,
            borderWidth: 1,
            borderColor: colors.control,
            borderRadius: 999,
            paddingHorizontal: space.lg,
            paddingVertical: 11,
            fontSize: 16,
            color: colors.ink,
            backgroundColor: colors.card,
            outlineColor: colors.outline,
          }}
        />
        <Pressable
          onPress={send}
          disabled={!box.body}
          accessibilityRole="button"
          accessibilityLabel="Send"
          style={{
            width: 42,
            height: 42,
            borderRadius: 21,
            backgroundColor: box.body ? colors.solid : colors.line,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name="arrow-up" size={20} color="#fff" />
        </Pressable>
      </View>
    </View>
  );
}

function MessageRow(props: {
  message: Message;
  /** Starts or ends a run of lines from one person. */
  first: boolean;
  last: boolean;
  /** Pop in (it arrived or was sent while the chat is open). */
  animate: boolean;
  /** Show names above other people's runs (more than two people in the space). */
  showNames: boolean;
  itemTitle?: string;
  author: string;
  /** The author's real name, for their avatar (author says "You" for your own). */
  authorName: string;
  pending: boolean;
  /** For a nudge: the whole line, ending included. */
  nudge?: string;
  onNudge: (userId: string) => void;
  reactions: Record<string, string[]>;
  userId: string;
  picking: boolean;
  onPick: () => void;
  onReact: (emoji: string) => void;
  /** Missing for your own messages. */
  onReport?: () => void;
  /** "You" or a person's name, for who reacted. */
  nameOf: (userId: string) => string;
}) {
  const colors = useColors();
  const { message: m } = props;
  const [hovered, setHovered] = useState(false);
  // The bar lingers a moment after the pointer leaves, so moving onto it (or across a gap) doesn't lose it.
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverIn = () => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = null;
    setHovered(true);
  };
  const hoverOut = () => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setHovered(false), 250);
  };
  useEffect(
    () => () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
    },
    [],
  );
  const hasReactions = Object.keys(props.reactions).length > 0;
  // Double-tap sends a ❤️ (never takes one back): two taps within 300 ms, a burst over the bubble.
  const lastTap = useRef(0);
  const heartSent = useRef(0);
  const [bursts, setBursts] = useState<number[]>([]);
  const tap = () => {
    if (props.picking) return props.onPick();
    const now = Date.now();
    if (now - lastTap.current > 300) {
      lastTap.current = now;
      return;
    }
    lastTap.current = 0;
    // A browser's double-click selects a word; the double-tap is a heart, so drop that accidental selection.
    if (Platform.OS === "web") window.getSelection?.()?.removeAllRanges();
    // Toggling would take it off: only send when it isn't there, and not again while a send is settling.
    if (!props.reactions["❤️"]?.includes(props.userId) && now - heartSent.current > 2000) {
      heartSent.current = now;
      props.onReact("❤️");
    }
    if (!stillMotion()) setBursts((b) => [...b, now + b.length]);
  };
  const mine = m.authorId === props.userId;
  // Teams style: the quick bar floats on the message's top edge on hover (or press and hold on a phone),
  // and the reactions hang off its bottom edge as pills.
  const bar = (
    <ReactionBar
      visible={hovered || props.picking}
      // Anchored on the bubble's outer edge, so it grows into the empty side of the chat.
      side={mine ? "right" : "left"}
      onHoverIn={hoverIn}
      onHoverOut={hoverOut}
      onReact={props.onReact}
      onReport={props.onReport}
      text={m.kind === "text" || m.kind === "update" ? m.body : undefined}
    />
  );
  // While its bar shows, the message sits above its own pills and time, so the More menu covers them.
  const lifted = hovered || props.picking ? 20 : 0;
  const reactions = (
    <ReactionSummary
      reactions={props.reactions}
      userId={props.userId}
      nameOf={props.nameOf}
      align={mine ? "flex-end" : "flex-start"}
      onReact={props.onReact}
    />
  );
  const time = props.pending ? "Sending…" : ago(m.createdAt);
  const big = m.kind === "text" && isBigEmoji(m.body);

  // A nudge is a small line of its own, centered, with nothing to react to.
  if (m.kind === "nudge") {
    return (
      <PopIn animate={props.animate} from="center">
        <View
          accessible
          accessibilityLabel={props.nudge}
          style={{
            alignItems: "center",
            paddingHorizontal: space.lg,
            paddingVertical: 6,
            opacity: props.pending ? 0.6 : 1,
          }}
        >
          <Text style={{ fontSize: 13, color: colors.sub, textAlign: "center" }}>{props.nudge}</Text>
        </View>
      </PopIn>
    );
  }

  const reflection = readReflection(m);
  if (reflection) {
    const parts = [
      ["Went well", reflection.wins],
      ["Got in the way", reflection.blockers],
      ["Next week", reflection.next],
    ].filter(([, text]) => text);
    return (
      <Pressable
        onLongPress={props.onPick}
        onPress={props.picking ? props.onPick : undefined}
        style={{
          flexDirection: "row",
          gap: space.md,
          paddingHorizontal: space.lg,
          paddingVertical: 6,
          opacity: props.pending ? 0.6 : 1,
        }}
      >
        {mine ? (
          <Avatar id={m.authorId} name={props.authorName} size={28} />
        ) : (
          <NudgeAvatar
            id={m.authorId}
            name={props.authorName}
            onNudge={() => props.onNudge(m.authorId)}
            onTap={props.picking ? props.onPick : undefined}
          />
        )}
        <View style={{ flex: 1, minWidth: 0, gap: 6, alignItems: "flex-start" }}>
          <View
            onPointerEnter={hoverIn}
            onPointerLeave={hoverOut}
            style={{
              zIndex: lifted,
              borderWidth: 1,
              borderColor: colors.line,
              borderRadius: radius.card,
              padding: 14,
              gap: 10,
              maxWidth: 560,
              backgroundColor: colors.card,
            }}
          >
            {bar}
            <Text style={{ fontSize: 13, color: colors.sub }}>
              {props.author} wrote a weekly reflection · {time}
            </Text>
            {parts.map(([label, text]) => (
              <View key={label} style={{ gap: 2 }}>
                <Text style={{ fontSize: 12, fontWeight: "700", color: colors.ink }}>{label}</Text>
                <Text style={{ fontSize: 15, color: colors.ink, lineHeight: 21 }}>{text}</Text>
              </View>
            ))}
          </View>
          {reactions}
        </View>
      </Pressable>
    );
  }

  // A finished item: a bright, compact card with a one-tap high five (a 🙌 reaction; tapping again takes it back).
  // Your own finished items have no button: a high five takes someone else.
  if (m.kind === "completion") {
    const fived = Boolean(props.reactions["🙌"]?.includes(props.userId));
    return (
      <Pressable
        onLongPress={props.onPick}
        onPress={props.picking ? props.onPick : undefined}
        style={{
          paddingHorizontal: space.lg,
          paddingVertical: 4,
          opacity: props.pending ? 0.6 : 1,
        }}
      >
        <View
          onPointerEnter={hoverIn}
          onPointerLeave={hoverOut}
          style={{ alignSelf: "flex-start", maxWidth: 560, zIndex: lifted }}
        >
          {bar}
          <PopIn animate={props.animate} from="left">
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: space.sm,
                backgroundColor: colors.tint,
                borderWidth: 1.5,
                borderColor: colors.outline,
                borderRadius: radius.card,
                paddingVertical: 6,
                paddingLeft: 8,
                paddingRight: 8,
              }}
            >
              <View
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: 12,
                  backgroundColor: colors.solid,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Icon name="check" size={14} color={colors.bg} />
              </View>
              <Text style={{ flexShrink: 1, fontSize: 14, color: colors.noteInk, lineHeight: 20 }}>
                {props.author} completed{" "}
                <Text style={{ fontWeight: "700" }}>{props.itemTitle ?? m.body}</Text>
                <Text style={{ fontSize: 12, color: colors.sub }}> {time}</Text>
              </Text>
              {mine ? null : (
                <Pressable
                  onPress={() => props.onReact("🙌")}
                  accessibilityRole="button"
                  {...pressedState(fived)}
                  accessibilityLabel={fived ? "Take back your high five" : "High five"}
                  style={{
                    borderRadius: 999,
                    borderWidth: 1.5,
                    borderColor: colors.outline,
                    backgroundColor: fived ? colors.solid : colors.card,
                    paddingHorizontal: 10,
                    paddingVertical: 3,
                  }}
                >
                  <Text style={{ fontSize: 13, fontWeight: "600", color: fived ? colors.bg : colors.ink }}>
                    {fived ? "🙌 High fived" : "🙌 High five"}
                  </Text>
                </Pressable>
              )}
            </View>
          </PopIn>
        </View>
        <View style={{ marginTop: 6 }}>
          <ReactionSummary
            reactions={props.reactions}
            userId={props.userId}
            nameOf={props.nameOf}
            align="flex-start"
            onReact={props.onReact}
          />
        </View>
      </Pressable>
    );
  }

  if (m.kind !== "text") {
    const verb = m.kind === "skip" ? "skipped" : "posted an update on";
    const icon = m.kind === "skip" ? "minus" : "edit-2";
    return (
      <Pressable
        onLongPress={props.onPick}
        onPress={props.picking ? props.onPick : undefined}
        style={{
          flexDirection: "row",
          gap: space.md,
          paddingHorizontal: space.lg,
          paddingVertical: 6,
          opacity: props.pending ? 0.6 : 1,
        }}
      >
        <View
          style={{
            width: 28,
            height: 28,
            borderRadius: 14,
            backgroundColor: colors.card,
            borderWidth: 1.5,
            borderColor: colors.faint,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name={icon} size={14} color={colors.sub} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
          <View
            onPointerEnter={hoverIn}
            onPointerLeave={hoverOut}
            style={{ alignSelf: "flex-start", maxWidth: 560, zIndex: lifted }}
          >
            {bar}
            <Text style={{ fontSize: 14, color: colors.ink, lineHeight: 28 }}>
              {props.author} {verb} <Text style={{ fontWeight: "700" }}>{props.itemTitle ?? m.body}</Text>
              <Text style={{ fontSize: 12, color: colors.faint }}> {time}</Text>
            </Text>
          </View>
          {m.body ? (
            <View
              style={{
                backgroundColor: colors.surface,
                borderRadius: radius.card,
                paddingHorizontal: 14,
                paddingVertical: 10,
                alignSelf: "flex-start",
                maxWidth: 560,
              }}
            >
              <Text style={{ fontSize: 15, color: colors.ink }}>{m.body}</Text>
            </View>
          ) : null}
          {m.body ? reactions : <View style={{ marginTop: 6 }}>{reactions}</View>}
        </View>
      </Pressable>
    );
  }
  return (
    <PopIn animate={props.animate} from={mine ? "right" : "left"}>
      <Pressable
        onLongPress={props.onPick}
        onPress={props.picking ? props.onPick : undefined}
        style={{
          flexDirection: mine ? "row-reverse" : "row",
          gap: space.sm,
          paddingHorizontal: space.lg,
          paddingTop: props.first ? 6 : 1,
          paddingBottom: props.last ? 6 : 1,
          opacity: props.pending ? 0.6 : 1,
        }}
      >
        {/* Your lines sit on the right. Other people's runs carry one avatar, at the bottom, like iMessage. */}
        {mine ? null : props.last ? (
          <View style={{ alignSelf: "flex-end", marginBottom: hasReactions ? 32 : 18 }}>
            <NudgeAvatar
              id={m.authorId}
              name={props.authorName}
              onNudge={() => props.onNudge(m.authorId)}
              onTap={props.picking ? props.onPick : undefined}
            />
          </View>
        ) : (
          <View style={{ width: 28 }} />
        )}
        <View style={{ flex: 1, minWidth: 0, gap: 3, alignItems: mine ? "flex-end" : "flex-start" }}>
          {!mine && props.first && props.showNames ? (
            <Text style={{ fontSize: 12, color: colors.sub, marginLeft: 4 }}>{props.authorName}</Text>
          ) : null}
          {/* Only the message itself (not the whole row) brings up the bar. */}
          <View onPointerEnter={hoverIn} onPointerLeave={hoverOut} style={{ maxWidth: 520, zIndex: lifted }}>
            {bar}
            {/* The row is already the keyboard and screen reader stop, so the bubble isn't a second one. */}
            <Pressable onPress={tap} onLongPress={props.onPick} accessible={false} tabIndex={-1}>
              {big ? (
                <Text style={{ fontSize: 44, lineHeight: 54, paddingHorizontal: 4 }}>{m.body}</Text>
              ) : (
                <View
                  style={{
                    // Yours is solid, theirs is outlined on the page color.
                    backgroundColor: mine ? colors.solid : colors.bg,
                    borderWidth: 1.5,
                    borderColor: mine ? colors.solid : colors.outline,
                    borderRadius: 18,
                    // The tail sits on the last line of a run, toward the sender.
                    borderBottomRightRadius: mine && props.last ? 5 : 18,
                    borderBottomLeftRadius: !mine && props.last ? 5 : 18,
                    paddingHorizontal: 14,
                    paddingVertical: 9,
                    maxWidth: 520,
                  }}
                >
                  <Text style={{ fontSize: 15, color: mine ? "#fff" : colors.ink, lineHeight: 21 }}>
                    {m.body}
                  </Text>
                </View>
              )}
            </Pressable>
            {bursts.map((k) => (
              <HeartBurst key={k} onDone={() => setBursts((b) => b.filter((x) => x !== k))} />
            ))}
          </View>
          {reactions}
          {props.last ? (
            <Text style={{ fontSize: 11, color: colors.faint, marginHorizontal: 4 }}>
              {mine || props.showNames ? time : `${props.author} · ${time}`}
            </Text>
          ) : null}
        </View>
      </Pressable>
    </PopIn>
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
