import type { SpaceState } from "@buildpair/domain";
import { useEffect, useMemo, useState } from "react";
import { AppState, Platform, Pressable, Share, View } from "react-native";
import {
  knownFrom,
  matchesName,
  readBuildpairId,
  sendsOnEnter,
  startsAsId,
  suggestions,
} from "../lib/add-people";
import {
  ApiError,
  answerRequest,
  createInvite,
  invitePerson,
  type JoinRequest,
  listRequests,
  listSentInvitations,
  resetInvites,
  type SentInvitation,
  takeBackInvitation,
} from "../lib/api";
import { authClient } from "../lib/auth";
import { useBlockedState } from "../lib/blocks";
import { onRequestsChanged } from "../lib/request-notices";
import { refreshSpaces, useSpaces } from "../lib/spaces";
import { radius, space, useColors } from "../lib/theme";
import { useVisibleViews } from "../lib/visible-spaces";
import { Avatar, BlockedNotice, Icon, Sheet } from "./kit";
import { Text, TextInput } from "./text";
import { Button, ErrorText } from "./ui";

const NO_IDS: string[] = [];

/**
 * Adding people to a space: someone from your other spaces by name, anyone by their exact Buildpair ID, or a
 * link for someone new. Owners also answer the people asking to join here.
 */
export function AddPeople(props: {
  spaceId: string;
  spaceName: string;
  view: SpaceState;
  isOwner: boolean;
  visible: boolean;
  wide: boolean;
  onClose: () => void;
}) {
  const colors = useColors();
  const { spaceId, isOwner, visible } = props;
  const { data: session } = authClient.useSession();
  const userId = session?.user.id ?? "";
  const { spaces } = useSpaces();
  const ids = useMemo(() => (visible ? (spaces ?? []).map((s) => s.id) : NO_IDS), [visible, spaces]);
  const views = useVisibleViews(ids, userId);
  const { blocked, loaded: blocksKnown } = useBlockedState();
  const [typed, setTyped] = useState("");
  const [sent, setSent] = useState<SentInvitation[]>([]);
  const [busy, setBusy] = useState("");
  const [said, setSaid] = useState("");
  const [error, setError] = useState("");

  // Someone who joins stops waiting, so the list is read again when the members change too.
  const members = Object.keys(props.view.members).length;
  const [reload, setReload] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `members` and `reload` only ask for another read.
  useEffect(() => {
    if (!visible) return;
    let gone = false;
    const load = () =>
      listSentInvitations(spaceId)
        .then((r) => {
          if (!gone) setSent(r.invitations ?? []);
        })
        .catch((e: Error) => {
          // An older server has no list, and the rest of the sheet still works.
          if (!gone && !(e instanceof ApiError && e.status === 404)) setError(e.message);
        });
    load();
    const off = onRequestsChanged((id) => {
      if (!id || id === spaceId) load();
    });
    const app = AppState.addEventListener("change", (s) => s === "active" && void load());
    return () => {
      gone = true;
      off();
      app.remove();
    };
  }, [spaceId, visible, members, reload]);

  // What was said belongs to one visit.
  useEffect(() => {
    if (visible) return;
    setTyped("");
    setSaid("");
    setError("");
  }, [visible]);

  const waiting = new Set(sent.flatMap((s) => (s.person ? [s.person.userId] : [])));
  const all = blocksKnown
    ? suggestions({
        spaceId,
        userId,
        spaces: spaces ?? [],
        views: { ...views, [spaceId]: props.view },
        blocked,
        waiting,
      })
    : [];
  const id = readBuildpairId(typed);
  const found = all.filter((p) => matchesName(p.name, typed));
  const shownSent = sent.filter((s) =>
    s.person
      ? blocksKnown && !blocked.has(s.person.userId) && matchesName(s.person.name, typed)
      : !typed.trim() || s.buildpairId === id || matchesName(s.buildpairId ?? "", typed),
  );
  const idWaiting = Boolean(id) && sent.some((s) => s.buildpairId === id);
  // What an invitation leads to, which depends on who sends it.
  const after = isOwner
    ? "They join as soon as they say yes."
    : "If they say yes, the owner still has to approve them.";

  const invite = async (who: { userId: string } | { buildpairId: string }, name: string) => {
    setBusy("userId" in who ? who.userId : who.buildpairId);
    setError("");
    setSaid("");
    try {
      const { status } = await invitePerson(spaceId, who);
      setSaid(
        status === "member"
          ? `${name} is already in this space.`
          : // Nothing here may say whether an ID is anyone's.
            "buildpairId" in who
            ? "Sent, if someone has that ID. It stays on this list for a week."
            : `Invited ${name}.`,
      );
      setTyped("");
      setReload((n) => n + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };
  const takeBack = async (invitation: SentInvitation, name: string) => {
    setBusy(invitation.id);
    setError("");
    setSaid("");
    try {
      await takeBackInvitation(spaceId, invitation.id);
      setSent((list) => list.filter((s) => s.id !== invitation.id));
      setSaid(`Took back the invitation to ${name}.`);
      setReload((n) => n + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };
  const sendId = () => {
    if (id && !idWaiting && !busy) void invite({ buildpairId: id }, id);
  };
  const submit = () => {
    if (sendsOnEnter(typed, found.length > 0 || shownSent.some((s) => s.person))) sendId();
  };
  const nobody = !found.length && !shownSent.length && !id;

  return (
    <Sheet
      visible={visible}
      onClose={props.onClose}
      title={`Add people to ${props.spaceName}`}
      wide={props.wide}
      drawn
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Text
          accessibilityRole="header"
          style={{
            flex: 1,
            fontSize: 24,
            lineHeight: 29,
            letterSpacing: -0.72,
            fontWeight: "800",
            color: colors.ink,
          }}
        >
          Add people to {props.spaceName}
        </Text>
        <Pressable
          onPress={props.onClose}
          accessibilityRole="button"
          accessibilityLabel="Close"
          style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="x" size={22} color={colors.ink} />
        </Pressable>
      </View>
      {isOwner ? <Requests spaceId={spaceId} visible={visible} /> : null}
      <View>
        <Text style={{ fontSize: 14, fontWeight: "600", color: colors.ink, marginBottom: 6 }}>
          Name, or a Buildpair ID
        </Text>
        <TextInput
          value={typed}
          onChangeText={(t) => {
            setTyped(t);
            setError("");
          }}
          onSubmitEditing={submit}
          accessibilityLabel="Name, or a Buildpair ID"
          placeholder="Priya, or BP-XXXX-XXXX-XXXX"
          placeholderTextColor={colors.faint}
          autoCorrect={false}
          autoCapitalize="none"
          maxLength={40}
          style={{
            height: 48,
            borderWidth: 1.5,
            borderColor: colors.control,
            borderRadius: radius.control,
            paddingHorizontal: 14,
            fontSize: 16,
            color: colors.ink,
            backgroundColor: colors.card,
            outlineColor: colors.outline,
          }}
        />
        <Text style={{ fontSize: 14, color: colors.sub, marginTop: 6, lineHeight: 20 }}>
          Names find people you already share a space with. Anyone else needs their ID. {after}
        </Text>
      </View>
      {/* Always here, so a screen reader hears what gets put in it. */}
      <View
        accessibilityLiveRegion="polite"
        aria-live="polite"
        style={{ marginTop: said || error ? 0 : -space.lg }}
      >
        {said ? <Text style={{ fontSize: 14, color: colors.blueText, lineHeight: 20 }}>{said}</Text> : null}
        <ErrorText>{error}</ErrorText>
      </View>
      {id && !idWaiting ? (
        <PersonRow name={id} initial="?" sub="Buildpair ID">
          <Button
            label="Invite"
            kind="outline"
            accessibilityLabel={`Invite the person with ID ${id}`}
            busy={busy === id}
            disabled={Boolean(busy)}
            onPress={sendId}
          />
        </PersonRow>
      ) : startsAsId(typed) && !id && !shownSent.length ? (
        <Text style={{ fontSize: 14, color: colors.sub, lineHeight: 20 }}>
          A Buildpair ID looks like BP-XXXX-XXXX-XXXX.
        </Text>
      ) : null}
      {blocksKnown ? null : <BlockedNotice />}
      <View>
        <Text accessibilityRole="header" style={{ fontSize: 17, fontWeight: "700", color: colors.ink }}>
          People you know
        </Text>
        {found.map((p) => (
          <PersonRow key={p.userId} id={p.userId} name={p.name} sub={knownFrom(p.spaces)}>
            <Button
              label="Invite"
              kind="outline"
              accessibilityLabel={`Invite ${p.name}`}
              busy={busy === p.userId}
              disabled={Boolean(busy)}
              onPress={() => void invite({ userId: p.userId }, p.name)}
            />
          </PersonRow>
        ))}
        {shownSent.map((s) => {
          const name = s.person?.name ?? s.buildpairId ?? "";
          return (
            <PersonRow
              key={s.id}
              id={s.person?.userId}
              name={name}
              initial={s.person ? undefined : "?"}
              sub="Invited, waiting for an answer"
            >
              <Button
                label="Take back"
                kind="secondary"
                accessibilityLabel={`Take back the invitation to ${name}`}
                busy={busy === s.id}
                disabled={Boolean(busy)}
                onPress={() => void takeBack(s, name)}
              />
            </PersonRow>
          );
        })}
        {nobody && blocksKnown ? (
          <Text style={{ fontSize: 14, color: colors.sub, lineHeight: 20, marginTop: space.sm }}>
            {typed.trim()
              ? "Nobody you know matches. Anyone else needs their Buildpair ID."
              : "Nobody from your other spaces to add yet."}
          </Text>
        ) : null}
      </View>
      <LinkInvite spaceId={spaceId} spaceName={props.spaceName} isOwner={isOwner} />
    </Sheet>
  );
}

function PersonRow(props: {
  id?: string;
  name: string;
  /** For an ID, which has no name to take a letter from. */
  initial?: string;
  sub: string;
  children: React.ReactNode;
}) {
  const colors = useColors();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 60 }}>
      <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Avatar id={props.id ?? ""} name={props.initial ?? props.name} size={40} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ fontSize: 16, fontWeight: "700", color: colors.ink }}>{props.name}</Text>
        <Text style={{ fontSize: 14, color: colors.sub }}>{props.sub}</Text>
      </View>
      {props.children}
    </View>
  );
}

/** The people asking to join, which only the owner sees and answers. */
function Requests({ spaceId, visible }: { spaceId: string; visible: boolean }) {
  const colors = useColors();
  const [requests, setRequests] = useState<JoinRequest[]>([]);
  const [answering, setAnswering] = useState("");
  const [error, setError] = useState("");
  // Read when the sheet opens, and again on every notice for this space (or after a reconnect, which names none).
  useEffect(() => {
    if (!visible) return;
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
  }, [spaceId, visible]);
  const answer = async (who: string, choice: "approve" | "decline", supportBack = false) => {
    setAnswering(who);
    setError("");
    try {
      const done = await answerRequest(spaceId, who, choice, supportBack);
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
  if (!requests.length && !error) return null;
  return (
    <View style={{ gap: space.sm }}>
      {requests.length ? (
        <Text style={{ fontSize: 17, fontWeight: "700", color: colors.ink }}>Asking to join</Text>
      ) : null}
      {requests.map((r) => (
        <View key={r.userId} style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Avatar id={r.userId} name={r.name} size={28} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ fontSize: 14, color: colors.ink }}>{r.name}</Text>
            {r.note ? (
              <Text numberOfLines={3} style={{ fontSize: 12, color: colors.sub }}>
                Wrote on Discover "{r.note}"
              </Text>
            ) : null}
            {r.mutual ? (
              <Text numberOfLines={2} style={{ fontSize: 12, color: colors.sub }}>
                Suggests supporting each other. Theirs is {r.mutual.name}, {r.mutual.purpose}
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
            accessibilityLabel={`Decline ${r.name}`}
            disabled={answering === r.userId}
            onPress={() => answer(r.userId, "decline")}
          />
          <Button
            label="Let in"
            accessibilityLabel={`Let in ${r.name}`}
            disabled={answering === r.userId}
            onPress={() => answer(r.userId, "approve")}
          />
        </View>
      ))}
      <ErrorText>{error}</ErrorText>
    </View>
  );
}

/** A link for someone new. Whoever opens it asks to join. */
function LinkInvite(props: { spaceId: string; spaceName: string; isOwner: boolean }) {
  const colors = useColors();
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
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
    await Share.share({ message: `Join my space "${props.spaceName}" on Buildpair. ${link}` });
  };
  return (
    <View style={{ borderTopWidth: 1, borderTopColor: colors.line, paddingTop: 14, gap: space.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 16, fontWeight: "700", color: colors.ink }}>Someone new</Text>
          <Text style={{ fontSize: 14, color: colors.sub }}>
            {props.isOwner
              ? "Send a link. You approve who joins."
              : "Send a link. The owner approves who joins."}
          </Text>
        </View>
        {link ? null : <Button label="Share a link" onPress={make} busy={busy} />}
      </View>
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
      ) : null}
      {props.isOwner ? (
        <Pressable onPress={reset} accessibilityRole="button" hitSlop={8} style={{ alignSelf: "center" }}>
          <Text style={{ fontSize: 13, fontWeight: "600", color: colors.deep }}>Stop all old links</Text>
        </Pressable>
      ) : null}
      <ErrorText>{error}</ErrorText>
    </View>
  );
}
