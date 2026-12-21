import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import type { HoverState } from "../../components/kit";
import { Avatar, BlockedNotice, Faces, Sheet, SpaceTile, Tag, UnreadDot } from "../../components/kit";
import { PageHeader, pageStyle, Shell, useWide } from "../../components/shell";
import { Text } from "../../components/text";
import { Button, ErrorText, Field } from "../../components/ui";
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
  const { spaces, error } = useSpaces();
  const ids = useMemo(() => (spaces ?? []).map((s) => s.id), [spaces]);
  const views = useVisibleViews(ids, userId);
  const { blocked, loaded: blocksKnown } = useBlockedState();
  const unread = useUnread(ids, views, userId, blocked, blocksKnown);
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
        {spaces && spaces.length === 0 ? (
          <Text style={{ fontSize: 14, color: colors.sub, lineHeight: 20, marginTop: space.md }}>
            No spaces yet. Make one for something you're working on, then invite someone to keep you honest.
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
