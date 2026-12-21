import { router } from "expo-router";
import { type ReactNode, useMemo } from "react";
import { Pressable, ScrollView, useWindowDimensions, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { currentPageState } from "../lib/accessibility";
import { authClient } from "../lib/auth";
import { useBlocked } from "../lib/blocks";
import { signOut } from "../lib/sign-out";
import { useSpaces, useSpaceViews } from "../lib/spaces";
import { space, useColors, WIDE } from "../lib/theme";
import { dismiss, useNotice } from "../lib/ticks";
import { useUnread } from "../lib/unread";
import { CommandPalette } from "./command-palette";
import type { HoverState } from "./kit";
import { Avatar, Icon, type IconName, SpaceTile, UnreadDot, Wordmark } from "./kit";
import { Text } from "./text";

export type Section =
  "today" | "upcoming" | "spaces" | "supporting" | "activity" | "discover" | "profile" | { spaceId: string };
type Href = "/" | "/upcoming" | "/spaces" | "/supporting" | "/discover" | "/activity";

export const TAB_BAR_HEIGHT = 58;
const SIDEBAR_WIDTH = 248;

export function useWide() {
  return useWindowDimensions().width >= WIDE;
}

/**
 * The frame around every signed-in screen. Wide screens get the sidebar (navigation, then your
 * spaces); phones get the bottom tab bar on Today, Spaces and Supporting, and nothing extra inside a space.
 */
export function Shell({
  active,
  children,
  tabs = true,
}: {
  active: Section;
  children: ReactNode;
  tabs?: boolean;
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
      {tabs ? <TabBar active={active} /> : <BottomInset />}
      {/* Above the tab bar and clear of the floating + and the selection bar. */}
      <UndoNotice wide={false} bottom={(tabs ? TAB_BAR_HEIGHT : 0) + 84} />
    </SafeAreaView>
  );
}

/** "Done · Undo": shows for a few seconds after a tick or delete (bottom left of the page on wide screens). */
function UndoNotice({ wide, bottom }: { wide: boolean; bottom: number }) {
  const colors = useColors();
  const notice = useNotice();
  if (!notice) return null;
  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        bottom,
        left: wide ? SIDEBAR_WIDTH + space.xxl : space.lg,
        right: wide ? undefined : space.lg,
        alignItems: wide ? "flex-start" : "center",
      }}
    >
      <View
        accessibilityLiveRegion="polite"
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.lg,
          paddingVertical: 10,
          paddingLeft: space.lg,
          paddingRight: notice.undo ? space.md : space.lg,
          borderRadius: 12,
          backgroundColor: colors.bar,
          shadowColor: "#000",
          shadowOpacity: 0.2,
          shadowRadius: 12,
          shadowOffset: { width: 0, height: 4 },
          elevation: 6,
        }}
      >
        <Text style={{ fontSize: 14, color: "#fff" }}>{notice.text}</Text>
        {notice.undo ? (
          <Pressable
            onPress={() => {
              notice.undo?.();
              dismiss(notice.id);
            }}
            accessibilityRole="button"
            accessibilityLabel="Undo"
            hitSlop={10}
            style={{ paddingHorizontal: space.sm, paddingVertical: 2 }}
          >
            <Text style={{ fontSize: 14, fontWeight: "700", color: colors.onBar }}>Undo</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function BottomInset() {
  const insets = useSafeAreaInsets();
  return <View style={{ height: insets.bottom }} />;
}

const TABS: {
  key: "today" | "spaces" | "supporting" | "discover";
  label: string;
  icon: IconName;
  href: Href;
}[] = [
  { key: "today", label: "Today", icon: "check", href: "/" },
  { key: "spaces", label: "Spaces", icon: "grid", href: "/spaces" },
  { key: "supporting", label: "Supporting", icon: "users", href: "/supporting" },
  { key: "discover", label: "Discover", icon: "compass", href: "/discover" },
];

function TabBar({ active }: { active: Section }) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  return (
    <View
      accessibilityRole="tablist"
      style={{
        flexDirection: "row",
        borderTopWidth: 1,
        borderColor: colors.line,
        backgroundColor: colors.card,
        paddingBottom: insets.bottom,
      }}
    >
      {TABS.map((t) => {
        const on = active === t.key;
        return (
          <Pressable
            key={t.key}
            accessibilityRole="tab"
            aria-selected={on}
            onPress={() => router.replace(t.href)}
            style={{
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              height: TAB_BAR_HEIGHT,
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
      })}
    </View>
  );
}

function Sidebar({ active }: { active: Section }) {
  const colors = useColors();
  const { spaces } = useSpaces();
  const { data: session } = authClient.useSession();
  const ids = useMemo(() => (spaces ?? []).map((s) => s.id), [spaces]);
  const views = useSpaceViews(ids, session?.user.id ?? "");
  const unread = useUnread(ids, views, session?.user.id ?? "", useBlocked());
  const activeSpace = typeof active === "object" ? active.spaceId : null;
  const name = session?.user.name || session?.user.email || "";
  return (
    <View
      style={{
        width: SIDEBAR_WIDTH,
        backgroundColor: colors.sidebar,
        borderRightWidth: 1,
        borderColor: colors.line,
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
        <NavRow icon="bell" label="Activity" href="/activity" on={active === "activity"} />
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
            <SpaceTile name={s.name} size={24} />
            <Text
              style={{
                flex: 1,
                fontSize: 16,
                fontWeight: activeSpace === s.id ? "700" : "400",
                color: colors.ink,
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

function NavRow({ icon, label, href, on }: { icon: IconName; label: string; href: Href; on: boolean }) {
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="link"
      {...currentPageState(on)}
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
    </Pressable>
  );
}

/** A screen's big title row, with optional actions on the right. */
export function PageHeader({ title, sub, right }: { title: string; sub?: string; right?: ReactNode }) {
  const colors = useColors();
  const wide = useWide();
  // The canvas's sizes: 46 on a wide screen, 40 on a phone, tight and heavy.
  const size = wide ? 46 : 40;
  const subtitle = sub ? <Text style={{ fontSize: 15, color: colors.sub, marginTop: 4 }}>{sub}</Text> : null;
  return (
    <View style={{ paddingBottom: space.md }}>
      <View style={{ flexDirection: "row", alignItems: wide ? "flex-start" : "center", gap: space.md }}>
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
