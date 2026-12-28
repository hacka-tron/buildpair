import { router, useIsFocused } from "expo-router";
import { type ReactNode, useEffect, useMemo } from "react";
import { AccessibilityInfo, Platform, Pressable, ScrollView, useWindowDimensions, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { currentPageState } from "../lib/accessibility";
import { newestInvitation, openInvitations } from "../lib/add-people";
import { authClient } from "../lib/auth";
import { useBlockedState } from "../lib/blocks";
import { useInvitations } from "../lib/invitations";
import { useNewActivity } from "../lib/seen";
import { signOut } from "../lib/sign-out";
import { useConfirmedSeqs, useSpaces } from "../lib/spaces";
import { space, useColors, WIDE } from "../lib/theme";
import { dismiss, useNotice } from "../lib/ticks";
import { useUnread } from "../lib/unread";
import { useVisibleViews } from "../lib/visible-spaces";
import { CommandPalette } from "./command-palette";
import type { HoverState } from "./kit";
import { Avatar, Icon, type IconName, SpaceTile, UnreadDot, Wordmark } from "./kit";
import { Text } from "./text";

export type Section =
  "today" | "upcoming" | "spaces" | "supporting" | "activity" | "discover" | "profile" | { spaceId: string };
type Href = "/" | "/upcoming" | "/spaces" | "/supporting" | "/discover" | "/activity";

export const TAB_BAR_HEIGHT = 70;
const SIDEBAR_WIDTH = 248;

export function useWide() {
  return useWindowDimensions().width >= WIDE;
}

/** What the + in the middle of the phone's tab bar does on a screen. */
export interface AddAction {
  /** What a screen reader says: "Add", "New space". */
  label: string;
  onPress: () => void;
}

/**
 * The frame around every signed-in screen. Wide screens get the sidebar (navigation, then your
 * spaces); phones get the bottom tab bar with the + in the middle, and nothing extra inside a space.
 * `add` is what the + does on this screen. Without it the + adds a to-do, by going to Today with its Add sheet open.
 */
export function Shell({
  active,
  children,
  tabs = true,
  add,
}: {
  active: Section;
  children: ReactNode;
  tabs?: boolean;
  add?: AddAction;
}) {
  const colors = useColors();
  const wide = useWide();
  if (wide) {
    return (
      <SafeAreaView
        style={{ flex: 1, flexDirection: "row", backgroundColor: colors.bg }}
        edges={["top", "bottom"]}
      >
        <Sidebar active={active} />
        <View style={{ flex: 1, minWidth: 0 }}>{children}</View>
        <CommandPalette />
        <UndoNotice wide bottom={space.lg} />
      </SafeAreaView>
    );
  }
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }} edges={["top"]}>
      <View style={{ flex: 1 }}>{children}</View>
      {tabs ? <TabBar active={active} add={add} /> : <BottomInset />}
      {/* Above the tab bar and clear of the selection bar. */}
      <UndoNotice wide={false} bottom={(tabs ? TAB_BAR_HEIGHT : 0) + 84} />
    </SafeAreaView>
  );
}

/**
 * "Done · Undo": shows for a few seconds after a tick or delete (bottom left of the page on wide screens). A due
 * reminder shows here too, and pressing it opens the item.
 */
function UndoNotice({ wide, bottom }: { wide: boolean; bottom: number }) {
  const notice = useNotice();
  const focused = useIsFocused();
  // iPhones have no live regions, so a reminder is said out loud there. Once, by the screen in front.
  const say = Platform.OS === "ios" && focused && notice?.open ? notice.text : "";
  useEffect(() => {
    if (say) AccessibilityInfo.announceForAccessibility(say);
  }, [say]);
  return (
    <View
      pointerEvents="box-none"
      // Always here, so a screen reader is already listening when a notice appears in it.
      accessibilityLiveRegion="polite"
      style={{
        position: "absolute",
        bottom,
        left: wide ? SIDEBAR_WIDTH + space.xxl : space.lg,
        right: wide ? undefined : space.lg,
        alignItems: wide ? "flex-start" : "center",
      }}
    >
      {notice ? <NoticeBar notice={notice} /> : null}
    </View>
  );
}

function NoticeBar({ notice }: { notice: NonNullable<ReturnType<typeof useNotice>> }) {
  const colors = useColors();
  const { open, undo } = notice;
  const action = (label: string) => (
    <Text style={{ fontSize: 14, fontWeight: "700", color: colors.onBar }}>{label}</Text>
  );
  const bar = {
    flexDirection: "row",
    alignItems: "center",
    gap: space.lg,
    maxWidth: 560,
    paddingVertical: 10,
    paddingLeft: space.lg,
    paddingRight: undo || open ? space.md : space.lg,
    borderRadius: 12,
    backgroundColor: colors.bar,
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  } as const;
  const text = <Text style={{ flexShrink: 1, fontSize: 14, color: "#fff" }}>{notice.text}</Text>;
  if (open)
    return (
      <Pressable
        onPress={() => {
          dismiss(notice.id);
          router.push({ pathname: "/spaces/[id]", params: { id: open.spaceId, item: open.itemId } });
        }}
        accessibilityRole="button"
        style={{ ...bar, minHeight: 44 }}
      >
        {text}
        <View style={{ paddingHorizontal: space.sm }}>{action("Open")}</View>
      </Pressable>
    );
  return (
    <View style={bar}>
      {text}
      {undo ? (
        <Pressable
          onPress={() => {
            undo();
            dismiss(notice.id);
          }}
          accessibilityRole="button"
          accessibilityLabel="Undo"
          hitSlop={10}
          style={{ paddingHorizontal: space.sm, paddingVertical: 2 }}
        >
          {action("Undo")}
        </Pressable>
      ) : null}
    </View>
  );
}

function BottomInset() {
  const insets = useSafeAreaInsets();
  return <View style={{ height: insets.bottom }} />;
}

type TabKey = "today" | "spaces" | "supporting" | "discover";
const TABS: { key: TabKey; label: string; icon: IconName; href: Href }[] = [
  { key: "today", label: "Today", icon: "check", href: "/" },
  { key: "spaces", label: "Spaces", icon: "grid", href: "/spaces" },
  { key: "supporting", label: "Supporting", icon: "users", href: "/supporting" },
  { key: "discover", label: "Discover", icon: "compass", href: "/discover" },
];

/** Where the + goes when a screen has no add of its own: Today, with its Add sheet open. */
const addToDo = () => router.replace({ pathname: "/", params: { add: "1" } });

/**
 * The phone's bottom bar: two places, the + (a solid block in the middle, so it covers nothing), two places.
 * The + does what the screen's `add` says. On Supporting and Discover, which have nothing to add to
 * themselves, it adds a to-do, the thing most people reach for.
 */
function TabBar({ active, add }: { active: Section; add?: AddAction }) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const action = add ?? { label: "Add", onPress: addToDo };
  const tab = (t: (typeof TABS)[number]) => {
    const on = active === t.key;
    return (
      <Pressable
        key={t.key}
        accessibilityRole="link"
        {...currentPageState(on)}
        onPress={() => router.replace(t.href)}
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          minHeight: 48,
          gap: 3,
        }}
      >
        <Icon name={t.icon} size={22} color={on ? colors.blueText : colors.faint} />
        <Text
          style={{ fontSize: 12, fontWeight: on ? "700" : "500", color: on ? colors.deep : colors.faint }}
        >
          {t.label}
        </Text>
      </Pressable>
    );
  };
  return (
    <View
      role="navigation"
      aria-label="Main"
      style={{
        flexDirection: "row",
        alignItems: "center",
        borderTopWidth: 1,
        borderColor: colors.line,
        backgroundColor: colors.card,
        paddingTop: 8,
        paddingHorizontal: 8,
        paddingBottom: Math.max(insets.bottom, 12),
      }}
    >
      {TABS.slice(0, 2).map(tab)}
      <View style={{ flex: 1, alignItems: "center" }}>
        <Pressable
          onPress={action.onPress}
          accessibilityRole="button"
          accessibilityLabel={action.label}
          style={({ pressed }) => ({
            width: 54,
            height: 50,
            borderRadius: 17,
            backgroundColor: colors.solid,
            alignItems: "center",
            justifyContent: "center",
            opacity: pressed ? 0.85 : 1,
          })}
        >
          <Icon name="plus" size={26} color="#fff" />
        </Pressable>
      </View>
      {TABS.slice(2).map(tab)}
    </View>
  );
}

function Sidebar({ active }: { active: Section }) {
  const colors = useColors();
  const { spaces } = useSpaces();
  const { data: session } = authClient.useSession();
  const ids = useMemo(() => (spaces ?? []).map((s) => s.id), [spaces]);
  const views = useVisibleViews(ids, session?.user.id ?? "");
  const confirmed = useConfirmedSeqs(ids, session?.user.id ?? "");
  const { blocked, loaded: blocksKnown } = useBlockedState();
  const unread = useUnread(ids, views, session?.user.id ?? "", blocked, blocksKnown);
  const invitations = useInvitations(session?.user.id ?? "");
  const newActivity = useNewActivity(
    spaces,
    views,
    confirmed,
    session?.user.id ?? "",
    blocked,
    blocksKnown,
    newestInvitation(openInvitations(invitations.list, blocked)),
  );
  const activeSpace = typeof active === "object" ? active.spaceId : null;
  const name = session?.user.name || session?.user.email || "";
  return (
    <View
      style={{
        width: SIDEBAR_WIDTH,
        backgroundColor: colors.sidebar,
      }}
    >
      <ScrollView
        contentContainerStyle={{ paddingHorizontal: 14, paddingTop: 24, paddingBottom: 18, gap: 2 }}
      >
        <View style={{ paddingHorizontal: 10, paddingBottom: 18 }}>
          <Wordmark size={20} />
        </View>
        <NavRow icon="check" label="Today" href="/" on={active === "today"} />
        <NavRow icon="calendar" label="Upcoming" href="/upcoming" on={active === "upcoming"} />
        <NavRow icon="grid" label="Spaces" href="/spaces" on={active === "spaces"} />
        <NavRow icon="users" label="Supporting" href="/supporting" on={active === "supporting"} />
        <NavRow icon="compass" label="Discover" href="/discover" on={active === "discover"} />
        <NavRow icon="bell" label="Activity" href="/activity" on={active === "activity"} dot={newActivity} />
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 12,
            marginTop: 22,
            marginBottom: 6,
          }}
        >
          <Text style={{ fontSize: 14, fontWeight: "600", color: colors.sub }}>Your spaces</Text>
          <Pressable
            onPress={() => router.push({ pathname: "/spaces", params: { new: "1" } })}
            accessibilityRole="button"
            accessibilityLabel="New space"
            hitSlop={10}
          >
            <Icon name="plus" size={15} color={colors.faint} />
          </Pressable>
        </View>
        {(spaces ?? []).map((s) => (
          <Pressable
            key={s.id}
            accessibilityRole="link"
            {...currentPageState(activeSpace === s.id)}
            onPress={() => router.push({ pathname: "/spaces/[id]", params: { id: s.id } })}
            style={({ hovered }: HoverState) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              minHeight: 40,
              paddingHorizontal: 12,
              borderRadius: 10,
              backgroundColor: activeSpace === s.id ? colors.navOn : hovered ? colors.hover : "transparent",
            })}
          >
            <SpaceTile id={s.id} symbol={s.symbol} size={24} />
            <Text
              style={{
                flex: 1,
                fontSize: 16,
                fontWeight: activeSpace === s.id ? "700" : "500",
                color: activeSpace === s.id ? colors.ink : colors.sub,
              }}
            >
              {s.name}
            </Text>
            {unread.has(s.id) && activeSpace !== s.id ? <UnreadDot /> : null}
            {s.role === "supporter" ? <Icon name="users" size={13} color={colors.faint} /> : null}
          </Pressable>
        ))}
      </ScrollView>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingHorizontal: 24,
          paddingVertical: space.md,
          minHeight: 64,
        }}
      >
        <Pressable
          onPress={() => router.push("/profile")}
          accessibilityRole="link"
          {...currentPageState(active === "profile")}
          accessibilityLabel="Your profile"
          style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 10 }}
        >
          <Avatar id={session?.user.id ?? "me"} name={name} size={34} />
          <Text
            style={{
              flex: 1,
              fontSize: 16,
              fontWeight: active === "profile" ? "800" : "600",
              color: colors.ink,
            }}
          >
            {session?.user.name || "You"}
          </Text>
        </Pressable>
        <Pressable onPress={signOut} accessibilityRole="button" hitSlop={8}>
          <Text style={{ fontSize: 13, color: colors.sub }}>Sign out</Text>
        </Pressable>
      </View>
    </View>
  );
}

function NavRow({
  icon,
  label,
  href,
  on,
  dot = false,
}: {
  icon: IconName;
  label: string;
  href: Href;
  on: boolean;
  /** Something new here: the same dot as an unread space. */
  dot?: boolean;
}) {
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="link"
      {...currentPageState(on)}
      accessibilityLabel={dot ? `${label}, something new` : undefined}
      onPress={() => router.replace(href)}
      style={({ hovered }: HoverState) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 40,
        paddingHorizontal: 12,
        borderRadius: 10,
        backgroundColor: on ? colors.navOn : hovered ? colors.hover : "transparent",
      })}
    >
      <Icon name={icon} size={19} color={on ? colors.ink : colors.sub} />
      <Text style={{ fontSize: 16, fontWeight: on ? "700" : "500", color: on ? colors.ink : colors.sub }}>
        {label}
      </Text>
      {dot ? (
        <View style={{ flex: 1, alignItems: "flex-end" }}>
          <UnreadDot label="Something new" />
        </View>
      ) : null}
    </Pressable>
  );
}

/**
 * The page around a screen's content, the same on every screen that has no side column: Today's padding
 * (56 and 36 on a wide screen, 18 and 22 on a phone) and a 760 wide column. Spread it into a ScrollView's
 * `contentContainerStyle`.
 */
export const pageStyle = (wide: boolean, bottom = 48) =>
  ({
    paddingHorizontal: wide ? 56 : 18,
    paddingTop: wide ? 36 : 22,
    paddingBottom: bottom,
    maxWidth: wide ? 872 : 760,
    width: "100%",
    alignSelf: wide ? "flex-start" : "center",
  }) as const;

/** A screen's big title row, with optional actions on the right. */
export function PageHeader({
  title,
  sub,
  right,
  alignBottom = false,
}: {
  title: string;
  sub?: string;
  right?: ReactNode;
  /** On a wide screen the actions sit level with the bottom of the title block, as Today's do on the canvas. */
  alignBottom?: boolean;
}) {
  const colors = useColors();
  const wide = useWide();
  // The canvas's sizes: 46 on a wide screen, 40 on a phone, tight and heavy.
  const size = wide ? 46 : 40;
  const subtitle = sub ? <Text style={{ fontSize: 15, color: colors.sub, marginTop: 4 }}>{sub}</Text> : null;
  return (
    <View style={{ paddingBottom: space.md }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: wide ? (alignBottom ? "flex-end" : "flex-start") : "center",
          gap: space.md,
        }}
      >
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text
            style={{
              fontSize: size,
              lineHeight: size * 1.1,
              fontWeight: "800",
              letterSpacing: -size * 0.04,
              color: colors.ink,
            }}
          >
            {title}
          </Text>
          {wide ? subtitle : null}
        </View>
        {right}
      </View>
      {wide ? null : subtitle}
    </View>
  );
}
