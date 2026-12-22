import { stickerWords } from "@buildpair/protocol";
import { router } from "expo-router";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import {
  Avatar,
  BlockedNotice,
  type HoverState,
  SectionHeader,
  SpaceTile,
  UnreadDot,
} from "../components/kit";
import { QuietCard } from "../components/people";
import { PageHeader, pageStyle, Shell, useWide } from "../components/shell";
import { Text } from "../components/text";
import { ErrorText } from "../components/ui";
import { authClient } from "../lib/auth";
import { useBlockedState } from "../lib/blocks";
import { ago } from "../lib/format";
import { quietFor } from "../lib/people";
import { useSpaces } from "../lib/spaces";
import { checkIns, supportedRows } from "../lib/supporting";
import { space, useColors } from "../lib/theme";
import { useUnread } from "../lib/unread";
import { useVisibleViews } from "../lib/visible-spaces";

/** Spaces other people share with you, and who could use a check-in. */
export default function Supporting() {
  const colors = useColors();
  const wide = useWide();
  const { data: session } = authClient.useSession();
  const userId = session?.user.id ?? "";
  const { spaces, error } = useSpaces();
  const { blocked, loaded: blocksKnown } = useBlockedState();
  const theirs = useMemo(() => (spaces ?? []).filter((s) => s.role === "supporter"), [spaces]);
  const ids = useMemo(() => theirs.map((s) => s.id), [theirs]);
  const views = useVisibleViews(ids, userId);
  const unread = useUnread(ids, views, userId, blocked, blocksKnown);
  const [collapsed, setCollapsed] = useState(false);
  const quiet = checkIns(theirs, views, Date.now(), blocked);
  const rows = supportedRows(theirs, views, userId, blocked);
  const open = (id: string) => router.push({ pathname: "/spaces/[id]", params: { id } });

  const sayHi = (id: string) => router.push({ pathname: "/spaces/[id]", params: { id, hi: "1" } });
  const quietDays = new Map(quiet.map((q) => [q.spaceId, q.quietDays]));

  return (
    <Shell active="supporting">
      <ScrollView contentContainerStyle={pageStyle(wide)}>
        <PageHeader title="Supporting" sub="Spaces other people share with you" />
        <ErrorText>{error}</ErrorText>
        {blocksKnown ? null : <BlockedNotice />}
        {spaces && rows.length === 0 ? (
          <Text style={{ fontSize: 15, color: colors.sub, lineHeight: 21 }}>
            Nobody has shared a space with you yet. When someone sends you an invite link and lets you in,
            their space shows up here.
          </Text>
        ) : null}
        {quiet.length ? (
          <View style={{ marginTop: space.md, gap: space.sm }}>
            <SectionHeader open={!collapsed} onToggle={() => setCollapsed((c) => !c)}>
              <Text style={{ fontSize: 17, fontWeight: "700", color: colors.ink }}>
                Check in on · {quiet.length}
              </Text>
            </SectionHeader>
            {!collapsed
              ? quiet.map((q) => (
                  <QuietCard key={q.spaceId} person={q} tone="page" onSayHi={sayHi} onOpen={open} />
                ))
              : null}
          </View>
        ) : null}
        {rows.length ? (
          <View style={{ marginTop: 28 }}>
            <Text
              accessibilityRole="header"
              style={{ fontSize: 19, fontWeight: "800", letterSpacing: -0.4, color: colors.ink }}
            >
              The people you support
            </Text>
            {rows.map((r) => {
              const days = quietDays.get(r.spaceId);
              const person = r.ownerName || r.spaceName;
              return (
                <Pressable
                  key={r.spaceId}
                  accessibilityRole="link"
                  onPress={() => open(r.spaceId)}
                  style={({ hovered }: HoverState) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.md,
                    minHeight: 64,
                    paddingVertical: 12,
                    borderBottomWidth: 1,
                    borderColor: colors.line,
                    backgroundColor: hovered ? colors.hover : "transparent",
                  })}
                >
                  {r.ownerName ? (
                    <Avatar id={r.ownerId} name={person} size={44} />
                  ) : (
                    <SpaceTile id={r.spaceId} symbol={r.symbol} size={44} />
                  )}
                  <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                      <Text style={{ flexShrink: 1, fontSize: 17, fontWeight: "700", color: colors.ink }}>
                        {person}
                        {r.ownerName && r.othersCount ? (
                          <Text style={{ fontWeight: "500", color: colors.sub }}> + {r.othersCount}</Text>
                        ) : null}
                      </Text>
                      <View style={{ flex: 1 }} />
                      {r.last ? (
                        <Text
                          style={{ fontSize: 13, color: unread.has(r.spaceId) ? colors.deep : colors.sub }}
                        >
                          {ago(r.last.createdAt)}
                        </Text>
                      ) : null}
                      {unread.has(r.spaceId) ? <UnreadDot /> : null}
                    </View>
                    {days ? (
                      <Text style={{ fontSize: 15, fontWeight: "700", color: colors.ink }}>
                        Quiet for {quietFor(days)}
                        <Text style={{ fontWeight: "500", color: colors.sub }}> · {r.spaceName}</Text>
                      </Text>
                    ) : r.ownerName ? (
                      <Text style={{ fontSize: 15, fontWeight: "600", color: colors.ink }} numberOfLines={1}>
                        {r.spaceName}
                      </Text>
                    ) : null}
                    <Text numberOfLines={1} style={{ fontSize: 14, color: colors.sub }}>
                      {r.last
                        ? lastLine(r.lastBy, r.last.kind, r.last.body)
                        : blocksKnown && r.empty
                          ? "Nothing here yet"
                          : ""}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </ScrollView>
    </Shell>
  );
}

function lastLine(who: string, kind: string, body: string): string {
  if (kind === "completion") return `${who} completed ${body}`;
  if (kind === "skip") return body ? `${who} skipped: ${body}` : `${who} skipped something`;
  if (kind === "update") return `${who} posted an update: ${body}`;
  if (kind === "reflection") return `${who} wrote a weekly reflection`;
  if (kind === "nudge") return `${who} sent a nudge`;
  if (kind === "sticker")
    return stickerWords(body) ? `${who} sent a sticker, ${stickerWords(body)}` : `${who} sent a sticker`;
  return `${who}: ${body}`;
}
