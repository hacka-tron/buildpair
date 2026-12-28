import { readReflection, type SpaceState } from "@buildpair/domain";
import type { Message, StickerId } from "@buildpair/protocol";
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState, FlatList, Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { pressedState } from "../lib/accessibility";
import { isBigEmoji } from "../lib/big-emoji";
import { effectFor } from "../lib/celebrate";
import { chatRows, raisedCell, sharesCard } from "../lib/chat";
import { chatBox } from "../lib/chat-box";
import { HIGH_FIVE } from "../lib/cheers";
import { clockTime, localToday, personName } from "../lib/format";
import { nudgeLine } from "../lib/nudge";
import { STICKERS, stickerOf } from "../lib/stickers";
import { nudgeFor } from "../lib/supporting";
import { radius, space, useColors } from "../lib/theme";
import { HeartBurst, PopIn, Rain, stillMotion, TypingDots } from "./chat-fx";
import { useCompliment } from "./compliment";
import { Avatar, CheerSquares, type HoverState, Icon } from "./kit";
import { NudgeAvatar } from "./nudge";
import { ReactionBar, ReactionSummary } from "./reactions";
import { Text, TextInput } from "./text";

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
function ChatCell({
  index,
  style,
  cellKey,
  ...cell
}: React.ComponentProps<typeof View> & { index: number; cellKey: string }) {
  // The row whose reaction bar or menu is open sits above all the others, so its menu isn't cut off by the
  // rows under it. Only the cells whose answer changes re-render.
  const raised = useSyncExternalStore(
    subscribeRaised,
    () => raisedKey === cellKey,
    () => false,
  );
  return <View {...cell} style={[style, { zIndex: raised ? 1_000_000 : 100_000 - index }]} />;
}

let raisedKey: string | null = null;
const updateRaised = raisedCell();
const raisedListeners = new Set<() => void>();
const subscribeRaised = (l: () => void) => {
  raisedListeners.add(l);
  return () => {
    raisedListeners.delete(l);
  };
};
/** Put a row above the others while its bar is open, and put it back after. */
function setRaised(key: string, by: string, on: boolean) {
  const next = updateRaised(key, by, on);
  if (raisedKey === next) return;
  raisedKey = next;
  for (const l of raisedListeners) l();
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

/** The width of the chat column on a wide screen (the canvas's 760). */
const COLUMN = 760;

export function Chat(props: {
  view: SpaceState;
  pendingIds: ReadonlySet<string>;
  userId: string;
  nameOf: (uid: string) => string;
  /** A person's own name (never "You"), for their square's letter. */
  nameFor: (uid: string) => string;
  spaceName: string;
  wide: boolean;
  /** The to-do list above the chat on a phone. */
  header?: React.ReactElement;
  /** Put the cursor in the message box when the chat opens (from "Say hi"). */
  focusOnOpen?: boolean;
  /** An archived space: the lines read as before, with no box, reactions, high fives or nudges. */
  readOnly?: boolean;
  /** Shown in place of the chat while it has no lines (just you in the space). */
  empty?: ReactNode;
  /** The last line read when the space was opened, for the "new messages" line (undefined: none). */
  readUpTo: number | undefined;
  /** When the space was opened: lines written later are not "new", you were here. */
  openedAt: number;
  /** People this person blocked: their messages and reactions don't show. */
  blocked: ReadonlySet<string>;
  /** Whether the space's socket is open (lines that come in just after it opens are catch-up, not news). */
  connected: boolean;
  /** Whether the space has loaded: until then sending is off. */
  loaded: boolean;
  /** False while others' lines are held back: "No messages yet" would be untrue. */
  blocksKnown: boolean;
  /** Other people typing now. */
  typing: readonly string[];
  onReport: (message: Message) => void;
  onReact: (messageId: string, emoji: string) => void;
  onNudge: (userId: string) => void;
  /** Returns false when the message didn't go through, so the draft stays. */
  onSend: (body: string) => boolean;
  /** Sends a cheer sticker. Returns false when it didn't go through. */
  onSticker: (sticker: StickerId) => boolean;
  onTyping: () => void;
}) {
  const colors = useColors();
  const [draft, setDraft] = useState("");
  const [focused, setFocused] = useState(false);
  const [picker, setPicker] = useState<string | null>(null);
  const [trayOpen, setTrayOpen] = useState(false);
  const nudge = useMemo(
    () => nudgeFor(props.view, props.userId, Date.now(), props.blocked),
    [props.view, props.userId, props.blocked],
  );
  const [nudgeHidden, setNudgeHidden] = useState(false);
  const lastTyping = useRef(0);
  // Never yourself, never someone you blocked, and only people still in the space.
  const typers = props.typing
    .filter((u) => u !== props.userId && !props.blocked.has(u) && props.view.members[u])
    .map((u) => ({ id: u, name: props.nameOf(u) }));
  const rows = useMemo(
    () =>
      chatRows(props.view.messages, {
        blocked: props.blocked,
        userId: props.userId,
        readUpTo: props.readUpTo,
        openedAt: props.openedAt,
        dayLabel,
        sharesCard: (m) => sharesCard(props.view.items, m),
      }),
    [props.view.messages, props.view.items, props.blocked, props.userId, props.readUpTo, props.openedAt],
  );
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
  const sendSticker = (id: StickerId) => {
    if (!props.loaded) return;
    if (props.onSticker(id)) setTrayOpen(false);
  };
  const titleOf = (m: Message) => (m.itemId ? props.view.items[m.itemId]?.title : undefined);
  const reactionsOf = (m: Message) => withoutBlocked(props.view.reactions[m.id] ?? {}, props.blocked);
  const renderMessage = (m: Message, first: boolean, last: boolean, groupKey?: string) => (
    <MessageRow
      key={m.id}
      groupKey={groupKey}
      message={m}
      first={first}
      last={last}
      wide={props.wide}
      animate={isNew(m, seen.current, props.pendingIds)}
      itemTitle={titleOf(m)}
      author={props.nameOf(m.authorId)}
      nameOf={props.nameOf}
      nameFor={props.nameFor}
      authorName={personName(props.view, m.authorId)}
      pending={props.pendingIds.has(m.id)}
      nudge={
        m.kind === "nudge" && m.targetId
          ? nudgeLine({
              // Real names on every screen, so the ending ("and owes them a coffee") reads right.
              author: personName(props.view, m.authorId),
              target: props.view.members[m.targetId]?.name ?? "someone",
              ending: props.view.endings[m.targetId],
              targetBlocked: props.blocked.has(m.targetId),
            })
          : undefined
      }
      onNudge={props.readOnly ? () => undefined : props.onNudge}
      reactions={reactionsOf(m)}
      userId={props.userId}
      picking={picker === m.id}
      onPick={() => setPicker((p) => (p === m.id ? null : m.id))}
      onReact={
        props.readOnly
          ? undefined
          : (emoji) => {
              setPicker(null);
              props.onReact(m.id, emoji);
            }
      }
      onReport={
        m.authorId === props.userId
          ? undefined
          : () => {
              setPicker(null);
              props.onReport(m);
            }
      }
    />
  );
  const gutter = props.wide ? 32 : 0;
  const compliment = useCompliment(props);
  const emptyChat = props.empty && rows.length === 0;
  return (
    <View style={{ flex: 1, minWidth: 0 }} onLayout={(e) => setArea(e.nativeEvent.layout.height)}>
      {emptyChat ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ flexGrow: 1, paddingHorizontal: props.wide ? gutter : space.lg }}
        >
          {props.header}
          <View
            style={{
              flex: 1,
              justifyContent: "center",
              width: "100%",
              maxWidth: 440,
              alignSelf: "center",
              paddingVertical: space.xl,
            }}
          >
            {props.empty}
          </View>
        </ScrollView>
      ) : (
        <FlatList
          inverted
          onViewableItemsChanged={compliment.onViewableItemsChanged}
          onScroll={(e) => compliment.setBottom(e.nativeEvent.contentOffset.y <= 0)}
          data={rows}
          extraData={[
            picker,
            props.pendingIds,
            props.view.reactions,
            props.view.items,
            props.userId,
            props.wide,
            props.readOnly,
          ]}
          keyExtractor={(r) => (r.kind === "message" ? r.message.id : r.key)}
          // Each row sits above the one over it, so a reaction bar can float over the line above.
          CellRendererComponent={ChatCell}
          ListFooterComponent={props.header}
          // Inverted, so the bottom padding shows at the top: room for a reaction bar over the oldest line.
          contentContainerStyle={{
            paddingTop: space.md,
            paddingBottom: 44,
            paddingHorizontal: gutter,
            width: "100%",
            maxWidth: COLUMN + gutter * 2,
            alignSelf: "center",
          }}
          ListFooterComponentStyle={{ zIndex: 0 }}
          ListEmptyComponent={
            // Only when the space has loaded and has no lines at all: lines from people you blocked are there,
            // just not shown, and a space that hasn't loaded has no lines yet.
            props.loaded && props.blocksKnown && props.view.messages.length === 0 ? (
              <Text style={{ fontSize: 14, color: colors.sub, textAlign: "center", padding: space.xl }}>
                {props.readOnly
                  ? "No messages."
                  : "No messages yet. Say hello, or tick something off to post it here."}
              </Text>
            ) : undefined
          }
          renderItem={({ item: r }) =>
            r.kind === "day" ? (
              <Text
                style={{
                  alignSelf: "center",
                  fontSize: 13,
                  fontWeight: "600",
                  color: colors.sub,
                  paddingVertical: space.sm,
                }}
              >
                {r.label}
              </Text>
            ) : r.kind === "new" ? (
              <View
                accessible
                accessibilityRole="text"
                accessibilityLabel={`${r.count} new ${r.count === 1 ? "message" : "messages"}`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.md,
                  paddingHorizontal: props.wide ? 0 : space.md,
                  paddingVertical: props.wide ? 9 : 7,
                }}
              >
                <View style={{ flex: 1, height: 1.5, backgroundColor: colors.tile }} />
                <Text style={{ fontSize: 13, fontWeight: "700", color: colors.deep }}>
                  {r.count} new {r.count === 1 ? "message" : "messages"}
                </Text>
                <View style={{ flex: 1, height: 1.5, backgroundColor: colors.tile }} />
              </View>
            ) : r.kind === "finished" ? (
              <FinishedCard
                messages={r.messages}
                wide={props.wide}
                mine={r.messages[0].authorId === props.userId}
                author={personName(props.view, r.messages[0].authorId)}
                titleOf={titleOf}
                cheered={[...new Set(r.messages.flatMap((m) => reactionsOf(m)[HIGH_FIVE] ?? []))]}
                nameFor={props.nameFor}
                onToggle={() => setPicker(null)}
              >
                {(m) => renderMessage(m, true, true, r.key)}
              </FinishedCard>
            ) : (
              // One child, as the upside-down list would draw two in the wrong order.
              <View>
                {renderMessage(r.message, r.first, r.last)}
                {r.message.id === compliment.id ? compliment.card : null}
              </View>
            )
          }
        />
      )}
      {fx ? <Rain key={fx.key} emoji={fx.emoji} height={area} onDone={() => setFx(null)} /> : null}
      {props.readOnly ? null : (
        <>
          {typers.length ? <TypingDots people={typers} wide={props.wide} /> : null}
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
              width: "100%",
              maxWidth: COLUMN + gutter * 2,
              alignSelf: "center",
              paddingHorizontal: props.wide ? gutter : space.md,
              paddingTop: space.sm,
              paddingBottom: props.wide ? 20 : trayOpen ? space.sm : space.md,
              zIndex: 10,
            }}
          >
            {trayOpen && props.wide ? (
              <View style={{ position: "absolute", left: gutter, bottom: "100%", marginBottom: -12 }}>
                <StickerTray wide onPick={sendSticker} onClose={() => setTrayOpen(false)} />
              </View>
            ) : null}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                borderWidth: 1.5,
                // The ring is the box's own edge: the focus ring goes around the whole box, not the field in it.
                borderColor: focused ? colors.outline : colors.control,
                borderRadius: 16,
                backgroundColor: colors.card,
                paddingVertical: 4,
                paddingRight: 4,
                paddingLeft: 6,
                ...(focused && Platform.OS === "web"
                  ? ({ boxShadow: `0 0 0 2px ${colors.outline}` } as object)
                  : {}),
              }}
            >
              <Pressable
                onPress={() => setTrayOpen((o) => !o)}
                accessibilityRole="button"
                accessibilityLabel={trayOpen ? "Close stickers" : "Stickers"}
                aria-expanded={trayOpen}
                style={(st) => ({
                  width: 44,
                  height: 44,
                  borderRadius: 12,
                  backgroundColor: trayOpen
                    ? colors.tile
                    : (st as HoverState).hovered
                      ? colors.hover
                      : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                })}
              >
                <Icon name="smile" size={24} color={colors.blueText} />
              </Pressable>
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
                accessibilityLabel="Message"
                autoFocus={props.focusOnOpen}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onSubmitEditing={send}
                submitBehavior="submit"
                // The web only reads this one; without it the box loses focus after each add.
                blurOnSubmit={false}
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: 44,
                  borderRadius: 22,
                  paddingHorizontal: 12,
                  fontSize: 17,
                  color: colors.ink,
                  // No second ring inside the box (the box draws it).
                  ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as object) : {}),
                }}
              />
              <Pressable
                onPress={send}
                disabled={!box.body}
                accessibilityRole="button"
                accessibilityLabel="Send"
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 12,
                  backgroundColor: box.body ? colors.solid : colors.line,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Icon name="arrow-up" size={20} color={box.body ? "#fff" : colors.sub} />
              </Pressable>
            </View>
          </View>
          {trayOpen && !props.wide ? (
            <StickerTray onPick={sendSticker} onClose={() => setTrayOpen(false)} />
          ) : null}
        </>
      )}
    </View>
  );
}

/**
 * The six cheer stickers. On a phone it opens under the message box; on a wide screen it floats above it. One
 * tap sends and closes it. Escape closes it on the web.
 */
function StickerTray(props: { wide?: boolean; onPick: (id: StickerId) => void; onClose: () => void }) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [props.onClose]);
  return (
    <View
      accessibilityLabel="Cheer stickers"
      style={{
        backgroundColor: colors.tint,
        borderColor: colors.line,
        gap: 12,
        ...(props.wide
          ? { borderWidth: 1, borderRadius: radius.sheet, padding: 14, width: 372 }
          : { borderTopWidth: 1, padding: 14, paddingBottom: 14 + insets.bottom }),
      }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline" }}>
        <Text style={{ fontSize: 16, fontWeight: "800", color: colors.ink }} accessibilityRole="header">
          Cheer stickers
        </Text>
        <Text style={{ fontSize: 13, color: colors.sub }}>One tap sends</Text>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
        {STICKERS.map((st) => (
          <Pressable
            key={st.id}
            onPress={() => props.onPick(st.id)}
            accessibilityRole="button"
            accessibilityLabel={`Send sticker, ${st.words}`}
            style={(state) => ({
              width: "31.5%",
              flexGrow: 1,
              minHeight: 112,
              borderWidth: 2,
              borderColor: colors.outline,
              backgroundColor: (state as HoverState).hovered ? colors.hover : colors.card,
              borderRadius: 18,
              paddingTop: 12,
              paddingBottom: 10,
              paddingHorizontal: 6,
              alignItems: "center",
              justifyContent: "center",
              gap: 5,
            })}
          >
            <Text style={{ fontSize: 42, lineHeight: 50 }}>{st.picture}</Text>
            <Text
              style={{
                fontSize: 15,
                fontWeight: "800",
                letterSpacing: -0.15,
                lineHeight: 17,
                textAlign: "center",
                color: colors.deep,
              }}
            >
              {st.words}
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

/** "Sending…" under a line that hasn't gone out after a second (at once would flicker on every send). */
function StillSending() {
  const colors = useColors();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 1000);
    return () => clearTimeout(t);
  }, []);
  return slow ? (
    <Text style={{ fontSize: 13, color: colors.sub, paddingHorizontal: 15 }}>Sending…</Text>
  ) : null;
}

/** A face for the chat: yours is solid, everyone else's is outlined. */
export const FACE = { wide: 32, phone: 30 } as const;

function FinishedMark({
  face,
  cheered,
  nameFor,
}: {
  face: number;
  cheered: string[];
  nameFor: (id: string) => string;
}) {
  const colors = useColors();
  return (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      <View
        accessible
        accessibilityLabel="Done"
        style={{
          width: face,
          height: face,
          borderRadius: face * radius.square,
          backgroundColor: colors.solid,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon name="check" size={18} color={colors.onSolid} />
      </View>
      {cheered.length ? (
        <View style={{ marginLeft: -8 }}>
          <CheerSquares people={cheered.map((id) => ({ id, name: nameFor(id) }))} size={face} overlap={8} />
        </View>
      ) : null}
    </View>
  );
}

function FinishedCard(props: {
  messages: Message[];
  wide: boolean;
  mine: boolean;
  author: string;
  titleOf: (m: Message) => string | undefined;
  cheered: string[];
  nameFor: (id: string) => string;
  /** A reaction bar left open on a line goes with it. */
  onToggle: () => void;
  children: (message: Message) => ReactNode;
}) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  const { messages, mine, author } = props;
  const from = clockTime(messages[0]!.createdAt);
  const to = clockTime(messages.at(-1)!.createdAt);
  return (
    <View
      style={{
        ...(props.wide ? { width: "100%" } : { marginHorizontal: 14 }),
        marginTop: 16,
        borderWidth: 1.5,
        borderColor: colors.cardBorder,
        borderRadius: 18,
        padding: 8,
        paddingLeft: 14,
        backgroundColor: colors.card,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 44 }}>
        <FinishedMark face={32} cheered={props.cheered} nameFor={props.nameFor} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ fontSize: 16, fontWeight: "700", color: colors.ink, lineHeight: 21 }}>
            {mine ? "You" : author} finished {messages.length} things
          </Text>
          <Text numberOfLines={2} style={{ fontSize: 13, color: colors.sub, lineHeight: 17 }}>
            {open
              ? [...new Set([from, to])].join(" to ")
              : messages.map((m) => props.titleOf(m) ?? m.body).join(", ")}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          aria-expanded={open}
          accessibilityLabel={`${open ? "Hide" : "Show"} ${mine ? "your" : `${author}'s`} finished items`}
          onPress={() => {
            props.onToggle();
            setOpen((value) => !value);
          }}
          style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name={open ? "chevron-down" : "chevron-right"} size={20} />
        </Pressable>
      </View>
      {open ? <View style={{ marginTop: 8 }}>{messages.map(props.children)}</View> : null}
    </View>
  );
}

function MessageRow(props: {
  groupKey?: string;
  message: Message;
  /** Starts or ends a run of lines from one person. */
  first: boolean;
  last: boolean;
  wide: boolean;
  /** Pop in (it arrived or was sent while the chat is open). */
  animate: boolean;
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
  /** Missing where nothing can be added. */
  onReact?: (emoji: string) => void;
  /** Missing for your own messages. */
  onReport?: () => void;
  /** "You" or a person's name, for who reacted. */
  nameOf: (userId: string) => string;
  /** A person's own name, for their square. */
  nameFor: (userId: string) => string;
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
    if (!props.onReact) return;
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
  const cell = props.groupKey ?? m.id;
  useEffect(() => {
    if (!lifted) return;
    setRaised(cell, m.id, true);
    return () => setRaised(cell, m.id, false);
  }, [cell, m.id, lifted]);
  // On a finished item's card the high fives are the squares beside the tick, so they aren't pills too.
  const pills =
    m.kind === "completion"
      ? Object.fromEntries(Object.entries(props.reactions).filter(([emoji]) => emoji !== HIGH_FIVE))
      : props.reactions;
  const hasPills = Object.keys(pills).length > 0;
  const reactions = (
    <ReactionSummary
      reactions={pills}
      userId={props.userId}
      nameOf={props.nameOf}
      align={mine ? "flex-end" : "flex-start"}
      onReact={props.onReact}
    />
  );
  // The exact time, in the viewer's time zone.
  const time = props.pending ? "Sending…" : clockTime(m.createdAt);
  const big = m.kind === "text" && isBigEmoji(m.body);
  // The space between one thing and the next, and the sides of the column.
  const gap = props.wide ? 18 : 14;
  const side = props.wide ? 0 : 14;
  const face = props.wide ? FACE.wide : FACE.phone;
  const opacity = props.pending ? 0.6 : 1;

  // A nudge is a quiet line of its own, centered, with nothing to react to.
  if (m.kind === "nudge") {
    return (
      <PopIn animate={props.animate} from="center">
        <View
          accessible
          accessibilityLabel={props.nudge}
          style={{ alignItems: "center", paddingHorizontal: side, paddingTop: gap, opacity }}
        >
          <Text style={{ fontSize: 14, color: colors.sub, textAlign: "center" }}>{props.nudge}</Text>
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
          alignItems: "flex-start",
          gap: 9,
          paddingHorizontal: side,
          paddingTop: gap,
          opacity,
        }}
      >
        {mine ? (
          <Avatar id={m.authorId} name={props.authorName} size={face} />
        ) : (
          <NudgeAvatar
            id={m.authorId}
            name={props.authorName}
            size={face}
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
              borderWidth: 1.5,
              borderColor: colors.line,
              borderRadius: 18,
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

  // A finished item: a card with a one-tap high five (a 🙌 reaction; tapping again takes it back). The tick
  // is solid, and the squares of people who cheered tuck in beside it. Your own finished items have no
  // button: a high five takes someone else.
  if (m.kind === "completion") {
    const cheered = props.reactions[HIGH_FIVE] ?? [];
    const fived = cheered.includes(props.userId);
    const title = props.itemTitle ?? m.body;
    const compact = !!props.groupKey;
    const highFive =
      mine || !props.onReact ? null : (
        <Pressable
          onPress={() => props.onReact?.(HIGH_FIVE)}
          accessibilityRole="button"
          {...pressedState(fived)}
          accessibilityLabel={
            compact
              ? `${fived ? "Take back your high five for" : "High five"} ${title}`
              : fived
                ? "Take back your high five"
                : "High five"
          }
          style={{
            minHeight: 44,
            justifyContent: "center",
            ...(compact
              ? { width: 44, alignItems: "center", borderRadius: 12 }
              : { borderRadius: 13, paddingHorizontal: 14 }),
            backgroundColor: fived ? colors.solid : colors.tint,
          }}
        >
          <Text
            style={{
              fontSize: compact ? 17 : 15,
              fontWeight: "700",
              color: fived ? colors.onSolid : colors.noteInk,
            }}
          >
            {compact ? HIGH_FIVE : fived ? "🙌 High fived" : "🙌 High five"}
          </Text>
        </Pressable>
      );
    if (compact) {
      return (
        <Pressable
          onLongPress={props.onPick}
          onPress={props.picking ? props.onPick : undefined}
          style={{ zIndex: lifted, opacity, borderTopWidth: 1, borderColor: colors.line }}
        >
          <View
            style={{
              zIndex: lifted,
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              minHeight: 44,
              paddingLeft: 4,
              paddingRight: 6,
            }}
          >
            {bar}
            {/* Keep the bar out of the way as the pointer moves between high five buttons. */}
            <View
              onPointerEnter={hoverIn}
              onPointerLeave={hoverOut}
              style={{ flex: 1, minHeight: 44, justifyContent: "center" }}
            >
              <Text style={{ fontSize: 15, color: colors.ink, lineHeight: 21 }}>{title}</Text>
            </View>
            {cheered.length ? (
              <CheerSquares
                people={cheered.map((id) => ({ id, name: props.nameFor(id) }))}
                size={24}
                overlap={8}
              />
            ) : null}
            <Text style={{ fontSize: 13, color: colors.sub }}>{time}</Text>
            {highFive}
          </View>
          {hasPills ? <View style={{ marginTop: 6 }}>{reactions}</View> : null}
        </Pressable>
      );
    }
    const who = mine ? "You" : props.authorName;
    return (
      <Pressable
        onLongPress={props.onPick}
        onPress={props.picking ? props.onPick : undefined}
        style={{ paddingHorizontal: side, paddingTop: gap, opacity }}
      >
        <View onPointerEnter={hoverIn} onPointerLeave={hoverOut} style={{ zIndex: lifted }}>
          {bar}
          <PopIn animate={props.animate} from="left">
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                borderWidth: 1.5,
                borderColor: colors.line,
                borderRadius: 18,
                paddingVertical: 8,
                paddingLeft: 14,
                paddingRight: 8,
                minHeight: 60,
                backgroundColor: colors.card,
              }}
            >
              <FinishedMark face={face} cheered={cheered} nameFor={props.nameFor} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={{ fontSize: 16, fontWeight: "700", color: colors.ink, lineHeight: 21 }}>
                  {title}
                </Text>
                <Text style={{ fontSize: 13, color: colors.sub, lineHeight: 17 }}>
                  {props.wide ? `${who} finished this, ${time}` : `${who}, ${time}`}
                </Text>
              </View>
              {highFive}
            </View>
          </PopIn>
        </View>
        {hasPills ? <View style={{ marginTop: 6 }}>{reactions}</View> : null}
      </Pressable>
    );
  }

  // Your update on an item: the pale block of the canvas, full width, with its words big.
  if (m.kind === "update") {
    return (
      <Pressable
        onLongPress={props.onPick}
        onPress={props.picking ? props.onPick : undefined}
        style={{ paddingHorizontal: side, paddingTop: gap, opacity }}
      >
        <View onPointerEnter={hoverIn} onPointerLeave={hoverOut} style={{ zIndex: lifted }}>
          {bar}
          <PopIn animate={props.animate} from={mine ? "right" : "left"}>
            <View
              style={{
                backgroundColor: colors.tint,
                borderRadius: 18,
                paddingTop: 13,
                paddingHorizontal: 17,
                paddingBottom: hasReactions ? 20 : 14,
              }}
            >
              <Text style={{ fontSize: 13, color: colors.noteInk }}>
                <Text style={{ fontWeight: "700" }}>
                  {mine ? "Your update" : `${props.authorName}'s update`}
                </Text>
                {props.itemTitle ? ` on ${props.itemTitle}` : ""}, {time}
              </Text>
              <Text
                style={{
                  marginTop: 4,
                  fontSize: props.wide ? 18 : 17,
                  lineHeight: 25,
                  color: colors.noteInk,
                }}
              >
                {m.body}
              </Text>
            </View>
          </PopIn>
        </View>
        {reactions}
      </Pressable>
    );
  }

  // A skip is a quiet line, like a nudge, that can still be reacted to or reported.
  const sticker = stickerOf(m);
  if (m.kind !== "text" && !sticker) {
    return (
      <Pressable
        onLongPress={props.onPick}
        onPress={props.picking ? props.onPick : undefined}
        style={{ paddingHorizontal: side, paddingTop: gap, opacity, alignItems: "center" }}
      >
        <View onPointerEnter={hoverIn} onPointerLeave={hoverOut} style={{ zIndex: lifted }}>
          {bar}
          <Text style={{ fontSize: 14, color: colors.sub, textAlign: "center" }}>
            {props.author} skipped <Text style={{ fontWeight: "700" }}>{props.itemTitle ?? m.body}</Text>,{" "}
            {time}
          </Text>
        </View>
        {hasReactions ? <View style={{ marginTop: 6 }}>{reactions}</View> : null}
      </Pressable>
    );
  }

  const columnMax = mine ? (props.wide ? "74%" : "86%") : props.wide ? "82%" : "86%";
  return (
    <PopIn animate={props.animate} from={mine ? "right" : "left"}>
      <Pressable
        onLongPress={props.onPick}
        onPress={props.picking ? props.onPick : undefined}
        style={{
          flexDirection: "row",
          justifyContent: mine ? "flex-end" : "flex-start",
          paddingHorizontal: side,
          paddingTop: props.first ? gap : 3,
          opacity,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 9, maxWidth: columnMax }}>
          {/* Other people's runs carry one face, at the bottom of the run. Yours are solid and need none. */}
          {mine ? null : props.last ? (
            <NudgeAvatar
              id={m.authorId}
              name={props.authorName}
              size={face}
              onNudge={() => props.onNudge(m.authorId)}
              onTap={props.picking ? props.onPick : undefined}
            />
          ) : (
            <View style={{ width: face }} />
          )}
          <View style={{ flexShrink: 1, minWidth: 0, gap: 3, alignItems: mine ? "flex-end" : "flex-start" }}>
            {/* A run shows its sender and the exact time once, above its first line. */}
            {props.first ? (
              <Text
                style={{
                  fontSize: 13,
                  color: colors.sub,
                  paddingHorizontal: 15,
                  paddingBottom: 3,
                  textAlign: mine ? "right" : "left",
                }}
              >
                {mine ? null : (
                  <Text style={{ fontWeight: "700", color: colors.ink }}>
                    {props.authorName}
                    {"\u2002"}
                  </Text>
                )}
                {clockTime(m.createdAt)}
              </Text>
            ) : null}
            {/* Only the message itself (not the whole row) brings up the bar. */}
            <View
              onPointerEnter={hoverIn}
              onPointerLeave={hoverOut}
              style={{ maxWidth: "100%", zIndex: lifted }}
            >
              {bar}
              {/* The row is already the keyboard and screen reader stop, so the bubble isn't a second one. */}
              <Pressable onPress={tap} onLongPress={props.onPick} accessible={false} tabIndex={-1}>
                {sticker ? (
                  <View
                    accessible
                    accessibilityRole="image"
                    accessibilityLabel={`Sticker, ${sticker.words}`}
                    style={{
                      width: 168,
                      borderWidth: 2,
                      borderColor: mine ? colors.solid : colors.outline,
                      backgroundColor: mine ? colors.solid : colors.card,
                      borderRadius: 22,
                      paddingTop: 18,
                      paddingHorizontal: 12,
                      paddingBottom: hasReactions ? 26 : 16,
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    <Text style={{ fontSize: 64, lineHeight: 74 }}>{sticker.picture}</Text>
                    <Text
                      style={{
                        fontSize: 22,
                        lineHeight: 25,
                        fontWeight: "800",
                        letterSpacing: -0.44,
                        textAlign: "center",
                        color: mine ? "#fff" : colors.deep,
                      }}
                    >
                      {sticker.words}
                    </Text>
                  </View>
                ) : big ? (
                  <Text style={{ fontSize: 52, lineHeight: 58, paddingHorizontal: 6 }}>{m.body}</Text>
                ) : (
                  <View
                    style={{
                      // Yours is solid, theirs is outlined on the card color.
                      backgroundColor: mine ? colors.solid : colors.card,
                      borderWidth: 1.5,
                      borderColor: mine ? colors.solid : colors.outline,
                      borderRadius: 14,
                      paddingTop: 9,
                      paddingHorizontal: 15,
                      // Room for the reactions that hang off the bottom edge.
                      paddingBottom: hasReactions ? 15 : 10,
                    }}
                  >
                    <Text style={{ fontSize: 17, color: mine ? "#fff" : colors.ink, lineHeight: 24 }}>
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
            {props.pending ? <StillSending /> : null}
          </View>
        </View>
      </Pressable>
    </PopIn>
  );
}
