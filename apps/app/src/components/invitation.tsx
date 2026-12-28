import { router } from "expo-router";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { invitationNote } from "../lib/add-people";
import { acceptInvitation, declineInvitation, type Invitation } from "../lib/api";
import { block, unblock } from "../lib/blocks";
import { dropInvitation, refreshInvitations } from "../lib/invitations";
import { refreshSpaces } from "../lib/spaces";
import { space, useColors } from "../lib/theme";
import { notify } from "../lib/ticks";
import { Avatar } from "./kit";
import { Text } from "./text";
import { Button } from "./ui";

/** What happened to an answer, said above the list, since the invitation itself may be gone by then. */
export type Said = { text: string; failed?: boolean };

/** An invitation waiting for you, in Activity: join, say no, or block who sent it. */
export function InvitationRow(props: {
  invitation: Invitation;
  /** Came since you last looked. */
  label?: React.ReactNode;
  onSaid: (said: Said | null) => void;
}) {
  const colors = useColors();
  const { invitation: i } = props;
  const [busy, setBusy] = useState<"join" | "no" | "block" | "">("");
  const [blocking, setBlocking] = useState(false);
  const run = async (what: "join" | "no" | "block", act: () => Promise<void>) => {
    setBusy(what);
    props.onSaid(null);
    try {
      await act();
    } catch (e) {
      props.onSaid({ text: (e as Error).message, failed: true });
      // It may have ended meanwhile.
      void refreshInvitations();
    } finally {
      setBusy("");
    }
  };
  const join = () =>
    run("join", async () => {
      const done = await acceptInvitation(i.spaceId);
      void refreshSpaces();
      dropInvitation(i.spaceId);
      if (done.status === "member") router.push({ pathname: "/spaces/[id]", params: { id: done.spaceId } });
      else
        props.onSaid({
          text: `You've asked to join ${i.name}. The owner decides, and you're in when they say yes.`,
        });
    });
  const no = () =>
    run("no", async () => {
      await declineInvitation(i.spaceId);
      dropInvitation(i.spaceId);
    });
  const stop = (who: string) =>
    run("block", async () => {
      await block(who);
      dropInvitation(i.spaceId);
      notify(`${i.from} is blocked.`, () => {
        void unblock(who)
          .then(() => notify(`${i.from} is unblocked. Their invitation stays gone.`))
          .catch((e: Error) => notify(e.message));
      });
    });
  const who = i.fromUserId;
  return (
    <View
      style={{
        flexDirection: "row",
        gap: 12,
        paddingVertical: 14,
        borderTopWidth: 1,
        borderTopColor: colors.line,
      }}
    >
      <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Avatar id={who ?? ""} name={i.from} size={40} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ fontSize: 16, lineHeight: 22, color: colors.ink }}>
          <Text style={{ fontWeight: "700" }}>{i.from}</Text> invited you to support{" "}
          <Text style={{ fontWeight: "700" }}>{i.name}</Text>
        </Text>
        <Text style={{ fontSize: 14, color: colors.sub }}>{i.purpose}</Text>
        <View style={{ flexDirection: "row", gap: 10, marginTop: 12 }}>
          <Button
            label="Join"
            accessibilityLabel={`Join ${i.name}, invited by ${i.from}`}
            busy={busy === "join"}
            disabled={Boolean(busy)}
            onPress={join}
          />
          <Button
            label="No thanks"
            kind="secondary"
            accessibilityLabel={`No thanks to ${i.from}'s invitation to ${i.name}`}
            busy={busy === "no"}
            disabled={Boolean(busy)}
            onPress={no}
          />
        </View>
        <Text style={{ fontSize: 14, color: colors.sub, marginTop: 8 }}>
          {invitationNote(i.from, i.fromOwner)}
        </Text>
        {!who ? null : blocking ? (
          <View style={{ gap: space.sm, marginTop: space.sm }}>
            <Text style={{ fontSize: 14, color: colors.ink, lineHeight: 20 }}>
              Block {i.from}? You won't see their messages or reactions, and they can't invite you or ask to
              join your spaces. They are not told.
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
              <Button
                label="Cancel"
                kind="secondary"
                disabled={Boolean(busy)}
                onPress={() => setBlocking(false)}
              />
              <Button
                label={`Block ${i.from}`}
                busy={busy === "block"}
                disabled={Boolean(busy)}
                onPress={() => stop(who)}
              />
            </View>
          </View>
        ) : (
          <Pressable
            onPress={() => setBlocking(true)}
            accessibilityRole="button"
            style={{ minHeight: 44, justifyContent: "center", alignSelf: "flex-start" }}
          >
            <Text style={{ fontSize: 13, color: colors.sub }}>Block {i.from}</Text>
          </Pressable>
        )}
      </View>
      {props.label}
    </View>
  );
}
