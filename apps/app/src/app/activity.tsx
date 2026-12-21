import { router } from "expo-router";
import { useMemo } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { BackLink, BlockedNotice, Faces, SpaceTile } from "../components/kit";
import { Panel } from "../components/people";
import { PageHeader, pageStyle, Shell, useWide } from "../components/shell";
import { Text } from "../components/text";
import { ErrorText } from "../components/ui";
import { authClient } from "../lib/auth";
import { useBlockedState } from "../lib/blocks";
import { ago } from "../lib/format";
import { useSpaces } from "../lib/spaces";
import { activity, namesLine } from "../lib/supporting";
import { space, useColors } from "../lib/theme";
import { useVisibleViews } from "../lib/visible-spaces";

/** What's aimed at you: people asking to join your spaces, and reactions to what you said. */
export default function Activity() {
  const colors = useColors();
  const wide = useWide();
  const { data: session } = authClient.useSession();
  const userId = session?.user.id ?? "";
  const { spaces, error } = useSpaces();
  const { blocked, loaded: blocksKnown } = useBlockedState();
  const ids = useMemo(() => (spaces ?? []).map((s) => s.id), [spaces]);
  const views = useVisibleViews(ids, userId);
  const entries = activity(spaces ?? [], views, userId, blocked);
  const open = (id: string) => router.push({ pathname: "/spaces/[id]", params: { id } });

  return (
    <Shell active="activity" tabs={false}>
      <ScrollView contentContainerStyle={{ ...pageStyle(wide), gap: space.sm }}>
        <View>
          {!wide ? <BackLink /> : null}
          <PageHeader title="Activity" sub="Requests and reactions aimed at you" />
        </View>
        <ErrorText>{error}</ErrorText>
        {blocksKnown ? null : <BlockedNotice />}
        {spaces && blocksKnown && entries.length === 0 ? (
          <Text style={{ fontSize: 15, color: colors.sub, lineHeight: 21 }}>
            Nothing new. Reactions to what you say show up here.
          </Text>
        ) : null}
        {entries.map((e) => (
          <Pressable
            key={e.kind === "requests" ? `req-${e.spaceId}` : e.message.id}
            accessibilityRole="link"
            onPress={() => open(e.spaceId)}
            style={({ pressed }) => ({ opacity: pressed ? 0.85 : 1 })}
          >
            <Panel row tone="page">
              {e.kind === "requests" ? (
                <SpaceTile id={e.spaceId} symbol={e.symbol} size={36} />
              ) : (
                <Faces people={e.people} size={36} max={3} />
              )}
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                {e.kind === "requests" ? (
                  <Text style={{ fontSize: 16, color: colors.ink, lineHeight: 22 }}>
                    <Text style={{ fontWeight: "700" }}>
                      {e.count} {e.count === 1 ? "person" : "people"}
                    </Text>{" "}
                    asking to join {e.spaceName}
                  </Text>
                ) : (
                  <>
                    <Text style={{ fontSize: 16, fontWeight: "700", color: colors.ink, lineHeight: 22 }}>
                      {e.byEmoji.map(([emoji, names]) => `${namesLine(names)} reacted ${emoji}`).join(" · ")}
                    </Text>
                    <Text numberOfLines={1} style={{ fontSize: 14, color: colors.sub }}>
                      {e.message.kind === "reflection" ? "Your weekly reflection" : `"${e.message.body}"`} ·{" "}
                      {e.spaceName} · {ago(e.message.createdAt)}
                    </Text>
                  </>
                )}
              </View>
            </Panel>
          </Pressable>
        ))}
      </ScrollView>
    </Shell>
  );
}
