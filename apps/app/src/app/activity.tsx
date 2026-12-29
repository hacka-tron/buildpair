import { router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { InvitationRow, type Said } from "../components/invitation";
import { BackLink, BlockedNotice, Faces, SpaceTile } from "../components/kit";
import { Panel } from "../components/people";
import { PageHeader, pageStyle, Shell, useWide } from "../components/shell";
import { Text } from "../components/text";
import { ErrorText } from "../components/ui";
import { isNewInvitation, newestInvitation, openInvitations, seenUpTo } from "../lib/add-people";
import { authClient } from "../lib/auth";
import { useBlockedState } from "../lib/blocks";
import { ago } from "../lib/format";
import { useLooking } from "../lib/in-view";
import { refreshInvitations, useInvitations } from "../lib/invitations";
import { isNewEntry, markSeen, positionsNow, type Seen, useSeen } from "../lib/seen";
import { useConfirmedSeqs, useSpaces } from "../lib/spaces";
import { previewText } from "../lib/stickers";
import { activity, namesLine } from "../lib/supporting";
import { space, useColors } from "../lib/theme";
import { useVisibleViews } from "../lib/visible-spaces";

/** What's aimed at you: invitations, people asking to join your spaces, and reactions to what you said. */
export default function Activity() {
  const colors = useColors();
  const wide = useWide();
  const { data: session } = authClient.useSession();
  const userId = session?.user.id ?? "";
  const { spaces, error } = useSpaces();
  const { blocked, loaded: blocksKnown } = useBlockedState();
  const ids = useMemo(() => (spaces ?? []).map((s) => s.id), [spaces]);
  const views = useVisibleViews(ids, userId);
  const confirmed = useConfirmedSeqs(ids, userId);
  const entries = activity(spaces ?? [], views, userId, blocked);
  const invitations = useInvitations(userId);
  // Held back with everything else about other people until we know who is blocked.
  const invited = blocksKnown ? openInvitations(invitations.list, blocked) : [];
  const invitedAt = newestInvitation(invited);
  const [said, setSaid] = useState<Said | null>(null);
  useFocusEffect(
    useCallback(() => {
      void refreshInvitations(userId);
      return () => setSaid(null);
    }, [userId]),
  );
  // What was seen when this screen opened. "New" stays on until the person leaves, while what is seen moves on
  // with every change, so the dot clears everywhere at once.
  const seen = useSeen(userId);
  const opened = useRef<Seen | undefined>(undefined);
  // Waits for the invitations too, so none is marked seen before it is on screen.
  const lookable = !!spaces && blocksKnown && invitations.loaded && seen.ready && seen.synced;
  if (!lookable) opened.current = undefined;
  else opened.current ??= { spaces: seen.spaces, requests: seen.requests };
  // Only while the person can see it and it is not under another screen, so reactions that came meanwhile can still
  // be told as notifications.
  const inView = useLooking();
  useEffect(() => {
    if (!lookable || !inView) return;
    const { positions, requestsAt } = positionsNow(spaces ?? [], confirmed);
    markSeen(positions, seenUpTo(invitations.real, requestsAt, invitedAt));
  }, [lookable, inView, spaces, confirmed, invitedAt, invitations.real]);
  const open = (id: string) => router.push({ pathname: "/spaces/[id]", params: { id } });

  return (
    <Shell active="activity" tabs={false}>
      <ScrollView contentContainerStyle={{ ...pageStyle(wide), gap: space.sm }}>
        <View>
          {!wide ? <BackLink /> : null}
          <PageHeader title="Activity" sub="Invitations, requests and reactions aimed at you" />
        </View>
        <ErrorText>{error}</ErrorText>
        <View accessibilityLiveRegion="polite" aria-live="polite">
          {said?.failed ? (
            <ErrorText>{said.text}</ErrorText>
          ) : said ? (
            <Text style={{ fontSize: 15, color: colors.blueText, lineHeight: 21 }}>{said.text}</Text>
          ) : null}
        </View>
        {blocksKnown ? null : <BlockedNotice />}
        {invited.map((i) => (
          <InvitationRow
            key={i.spaceId}
            invitation={i}
            label={opened.current && isNewInvitation(i.sentAt, opened.current.requests) ? <NewLabel /> : null}
            onSaid={setSaid}
          />
        ))}
        {spaces && blocksKnown && invitations.loaded && entries.length === 0 && invited.length === 0 ? (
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
                      {e.message.kind === "reflection"
                        ? "Your weekly reflection"
                        : `"${previewText(e.message)}"`}{" "}
                      · {e.spaceName} · {ago(e.message.createdAt)}
                    </Text>
                  </>
                )}
              </View>
              {opened.current && isNewEntry(e, opened.current) ? <NewLabel /> : null}
            </Panel>
          </Pressable>
        ))}
      </ScrollView>
    </Shell>
  );
}

/** Marks an entry that came since the last visit. */
function NewLabel() {
  const colors = useColors();
  return (
    <View
      style={{
        alignSelf: "center",
        backgroundColor: colors.solid,
        borderRadius: 999,
        paddingHorizontal: 9,
        paddingVertical: 3,
      }}
    >
      <Text style={{ fontSize: 12, fontWeight: "700", color: "#fff" }}>New</Text>
    </View>
  );
}
