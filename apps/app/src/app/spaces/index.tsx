import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import type { HoverState } from "../../components/kit";
import { Avatar, BlockedNotice, Faces, Icon, Sheet, SpaceTile, Tag, UnreadDot } from "../../components/kit";
import { PageHeader, pageStyle, Shell, useWide } from "../../components/shell";
import { Text } from "../../components/text";
import { Button, ErrorText, Field } from "../../components/ui";
import type { SpaceSummary } from "../../lib/api";
import { archivedSpaces, noSpaces } from "../../lib/archived";
import { authClient } from "../../lib/auth";
import { useBlockedState } from "../../lib/blocks";
import { ago } from "../../lib/format";
import { lastLine, openSummary, shownMembers } from "../../lib/hold-back";
import { addSpace, refreshSpaces, useSpaces } from "../../lib/spaces";
import { space, useColors } from "../../lib/theme";
import { useUnread } from "../../lib/unread";
import { useVisibleViews } from "../../lib/visible-spaces";

export default function Spaces() {
  const colors = useColors();
  const wide = useWide();
  const params = useLocalSearchParams<{ new?: string }>();
  const { data: session } = authClient.useSession();
  const userId = session?.user.id ?? "";
  const { spaces, all, error } = useSpaces();
  const ids = useMemo(() => (spaces ?? []).map((s) => s.id), [spaces]);
  const views = useVisibleViews(ids, userId);
  const { blocked, loaded: blocksKnown } = useBlockedState();
  const unread = useUnread(ids, views, userId, blocked, blocksKnown);
  const empty = noSpaces(all);
  const archived = archivedSpaces(all ?? []);
  const [creating, setCreating] = useState(params.new === "1");
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (params.new === "1") setCreating(true);
  }, [params.new]);

  // Most recent activity first, like a chat list.
  // Spaces others share with you live on the Supporting tab.
  const rows = (spaces ?? [])
    .filter((s) => s.role === "owner")
    .map((s) => {
      const view = views[s.id];
      const items = Object.values(view?.items ?? {}).filter((i) => !i.parentId);
      const open = items.filter((i) => i.status === "open");
      // The time of the newest line from you or someone you haven't blocked, and no face of a blocked person.
      const last = lastLine(view, blocked);
      const people = shownMembers(Object.values(view?.members ?? {}), userId, blocked).map((m) => ({
        id: m.userId,
        name: m.name,
      }));
      return { s, open, last, people };
    })
    .sort((a, b) => (b.last?.createdAt ?? "").localeCompare(a.last?.createdAt ?? ""));

  return (
    <Shell active="spaces" add={{ label: "New space", onPress: () => setCreating(true) }}>
      <ScrollView
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={async () => {
              setRefreshing(true);
              await refreshSpaces();
              setRefreshing(false);
            }}
          />
        }
        contentContainerStyle={pageStyle(wide, 32)}
      >
        <PageHeader
          title="Spaces"
          right={
            wide ? (
              <Button label="New space" onPress={() => setCreating(true)} />
            ) : (
              // Your profile, where Sign out lives (on a phone it is not offered anywhere else).
              <Pressable
                onPress={() => router.push("/profile")}
                accessibilityRole="link"
                accessibilityLabel="Your profile"
                hitSlop={8}
              >
                <Avatar id={userId || "me"} name={session?.user.name || "?"} size={34} />
              </Pressable>
            )
          }
        />
        <ErrorText>{error}</ErrorText>
        {blocksKnown ? null : <BlockedNotice />}
        {empty ? (
          <Text style={{ fontSize: 14, color: colors.sub, lineHeight: 20, marginTop: space.md }}>
            {empty === "none"
              ? "No spaces yet. Make one for something you're working on, then invite someone to keep you honest."
              : "All your spaces are archived. They're listed below."}
          </Text>
        ) : null}
        {rows.map(({ s, open, last, people }) => (
          <Pressable
            key={s.id}
            onPress={() => router.push({ pathname: "/spaces/[id]", params: { id: s.id } })}
            accessibilityRole="link"
            style={({ hovered }: HoverState) => ({
              flexDirection: "row",
              gap: space.md,
              paddingVertical: 14,
              paddingHorizontal: wide ? space.md : 0,
              borderBottomWidth: 1,
              borderColor: colors.line,
              borderRadius: wide ? 10 : 0,
              backgroundColor: hovered ? colors.surface : "transparent",
            })}
          >
            <SpaceTile id={s.id} symbol={s.symbol} size={48} />
            <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <Text style={{ flexShrink: 1, fontSize: 16, fontWeight: "700", color: colors.ink }}>
                  {s.name}
                </Text>
                {s.listed ? <Tag>On Discover</Tag> : null}
                {s.requests ? (
                  <Tag tone="blue">{`${s.requests} ${s.requests === 1 ? "request" : "requests"}`}</Tag>
                ) : null}
                <View style={{ flex: 1 }} />
                {last ? (
                  <Text style={{ fontSize: 12, color: unread.has(s.id) ? colors.deep : colors.faint }}>
                    {ago(last.createdAt)}
                  </Text>
                ) : null}
                {unread.has(s.id) ? <UnreadDot /> : null}
              </View>
              <Text numberOfLines={1} style={{ fontSize: 13, color: colors.sub }}>
                {openSummary(open.length, s.purpose, blocksKnown)}
              </Text>
              {people.length > 1 ? <Faces people={people} size={20} max={5} /> : null}
            </View>
          </Pressable>
        ))}
        {archived.length ? <Archived spaces={archived} wide={wide} /> : null}
      </ScrollView>
      <NewSpace
        visible={creating}
        wide={wide}
        onClose={() => {
          setCreating(false);
          if (params.new) router.setParams({ new: undefined });
        }}
      />
    </Shell>
  );
}

/** Archived spaces, folded away at the end of the list, closed at first. */
function Archived({ spaces, wide }: { spaces: SpaceSummary[]; wide: boolean }) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  return (
    <View style={{ marginTop: space.md }}>
      <Pressable
        onPress={() => setOpen((v) => !v)}
        accessibilityRole="button"
        aria-expanded={open}
        style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 }}
      >
        <Icon name={open ? "chevron-down" : "chevron-right"} size={14} color={colors.faint} />
        <Text style={{ fontSize: 15, color: colors.sub }}>Archived · {spaces.length}</Text>
      </Pressable>
      {open
        ? spaces.map((s) => (
            <Pressable
              key={s.id}
              onPress={() => router.push({ pathname: "/spaces/[id]", params: { id: s.id } })}
              accessibilityRole="link"
              style={({ hovered }: HoverState) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: space.md,
                minHeight: 52,
                paddingHorizontal: wide ? space.md : 0,
                borderRadius: wide ? 10 : 0,
                backgroundColor: hovered ? colors.surface : "transparent",
              })}
            >
              <SpaceTile id={s.id} symbol={s.symbol} size={32} />
              <Text numberOfLines={1} style={{ flex: 1, fontSize: 16, color: colors.ink }}>
                {s.name}
              </Text>
            </Pressable>
          ))
        : null}
    </View>
  );
}

function NewSpace({ visible, wide, onClose }: { visible: boolean; wide: boolean; onClose: () => void }) {
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const create = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const created = await addSpace(name.trim(), purpose.trim());
      setName("");
      setPurpose("");
      onClose();
      router.push({ pathname: "/spaces/[id]", params: { id: created.id } });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet visible={visible} onClose={onClose} title="New space" wide={wide}>
      <Field label="Name" value={name} onChangeText={setName} placeholder="Life" maxLength={60} autoFocus />
      <Field
        label="What it's for"
        value={purpose}
        onChangeText={setPurpose}
        placeholder="Family, health and the house"
        maxLength={280}
        onSubmitEditing={create}
      />
      <ErrorText>{error}</ErrorText>
      <Button label="Create space" onPress={create} busy={busy} disabled={!name.trim() || !purpose.trim()} />
    </Sheet>
  );
}
