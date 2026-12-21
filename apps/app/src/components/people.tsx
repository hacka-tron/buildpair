import type { ReactNode } from "react";
import { Pressable, useWindowDimensions, View } from "react-native";
import { noteStyle } from "../lib/fonts";
import { firstName, type Note, peopleWidthFor, type QuietPerson, quietFor } from "../lib/people";
import { radius, space, useColors } from "../lib/theme";
import { Avatar, BlockedNotice } from "./kit";
import { Text } from "./text";
import { Button } from "./ui";

export const usePeopleWidth = () => peopleWidthFor(useWindowDimensions().width);

/** What the "Your people" column (or its place on a narrower screen) has to show. */
export interface PeopleView {
  notes: Note[];
  quiet: QuietPerson[];
  /** Everything has loaded and nobody besides you is in your spaces. */
  alone: boolean;
  /** You have no space at all, so the way to people starts with making one. */
  noSpaces: boolean;
  /** Not enough has loaded (the blocked list, or the spaces): show nothing rather than a wrong "nobody". */
  loading: boolean;
  /** Everything has loaded, so "nothing new" is true rather than a guess. */
  settled: boolean;
  /** Alone only because everyone else is blocked: they are still in your spaces, so it never says nobody is. */
  onlyBlocked?: boolean;
  /** We don't know who is blocked, so other people are left out: the column says why. */
  held?: boolean;
}

/**
 * The column beside Today: what your people said lately (their own words, in the note typeface, in a card
 * with their square), who has gone quiet in spaces you support (with Say hi), and a way into Activity. With
 * nobody else in your spaces it says how to invite someone and shows nothing else. It never invents
 * anything: with no words and nobody quiet it says so.
 */
export function PeopleColumn(props: {
  people: PeopleView;
  /** Narrower screens show the quiet notice on top of the page, so the block below leaves it out. */
  withQuiet?: boolean;
  onOpenSpace: (spaceId: string) => void;
  onSayHi: (spaceId: string) => void;
  onInvite: () => void;
  onActivity: () => void;
}) {
  const colors = useColors();
  const { notes, quiet, alone, noSpaces, loading, settled, held, onlyBlocked } = props.people;
  const showQuiet = props.withQuiet !== false;
  const empty = notes.length === 0 && (!showQuiet || quiet.length === 0);
  return (
    <View accessibilityLabel="Your people" role="complementary" style={{ gap: space.md }}>
      <Text
        accessibilityRole="header"
        style={{ fontSize: 24, fontWeight: "800", letterSpacing: -0.72, color: colors.ink, marginBottom: 8 }}
      >
        Your people
      </Text>
      {loading ? (
        held ? (
          <BlockedNotice />
        ) : null
      ) : alone ? (
        <Panel>
          {onlyBlocked ? null : (
            <Text style={{ fontSize: 17, fontWeight: "700", color: colors.ink }}>Nobody here yet</Text>
          )}
          <Text style={{ fontSize: 15, lineHeight: 21, color: colors.sub }}>
            {noSpaces
              ? "Make a space, then invite someone to it. What your people say will show up here."
              : "Invite someone to a space. What they say, and when they go quiet, will show up here."}
          </Text>
          <View style={{ alignSelf: "flex-start" }}>
            <Button label={noSpaces ? "Make a space" : "Invite someone"} onPress={props.onInvite} />
          </View>
        </Panel>
      ) : (
        <>
          {notes.map((n) => (
            <Pressable
              key={n.key}
              onPress={() => props.onOpenSpace(n.spaceId)}
              accessibilityRole="link"
              accessibilityLabel={`${firstName(n.authorName)} in ${n.spaceName}: ${n.body}`}
              accessibilityHint="Opens the space"
              style={({ pressed }) => ({ opacity: pressed ? 0.85 : 1 })}
            >
              <Panel row>
                <Avatar id={n.authorId} name={n.authorName} size={36} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <NoteText text={n.body} />
                  <Text style={{ marginTop: 5, fontSize: 14, color: colors.sub }}>
                    {firstName(n.authorName)}, in {n.spaceName}
                  </Text>
                </View>
              </Panel>
            </Pressable>
          ))}
          {showQuiet
            ? quiet.map((q) => <QuietCard key={q.spaceId} person={q} onSayHi={props.onSayHi} />)
            : null}
          {empty && settled ? (
            <Text style={{ fontSize: 15, lineHeight: 21, color: colors.sub }}>
              Nothing new from your people this week.
            </Text>
          ) : null}
          <Pressable
            onPress={props.onActivity}
            accessibilityRole="link"
            style={{ minHeight: 44, justifyContent: "center", alignSelf: "flex-start" }}
          >
            <Text
              style={{
                fontSize: 16,
                fontWeight: "700",
                color: colors.blueText,
                textDecorationLine: "underline",
              }}
            >
              See all activity
            </Text>
          </Pressable>
        </>
      )}
    </View>
  );
}

/**
 * On a phone, one line at the top of Today about the person who has been quiet the longest, and nothing
 * when there is nobody. The whole line opens that space ready to write.
 */
export function QuietLine({
  person,
  onSayHi,
}: {
  person: QuietPerson | undefined;
  onSayHi: (spaceId: string) => void;
}) {
  const colors = useColors();
  if (!person) return null;
  const name = firstName(person.ownerName);
  return (
    <Pressable
      onPress={() => onSayHi(person.spaceId)}
      accessibilityRole="link"
      accessibilityLabel={`${name} has been quiet for ${quietFor(person.quietDays)}. Say hi`}
      style={({ pressed }) => ({
        marginTop: 16,
        minHeight: 56,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        backgroundColor: colors.tint,
        borderRadius: 16,
        paddingVertical: 12,
        paddingHorizontal: 14,
        opacity: pressed ? 0.85 : 1,
      })}
    >
      <Avatar id={person.ownerId} name={person.ownerName} size={32} />
      <Text style={{ flex: 1, minWidth: 0, fontSize: 16, fontWeight: "600", color: colors.noteInk }}>
        {name} has been quiet for {quietFor(person.quietDays)}
      </Text>
      <Text style={{ fontSize: 16, fontWeight: "800", color: colors.noteInk }}>Say hi</Text>
    </Pressable>
  );
}

/**
 * Someone you support who has gone quiet: their square, the space's quiet spell in the note typeface, and
 * Say hi. The column beside Today and the Supporting page both show it, so it is one part. With `onOpen`
 * the words also open the space.
 */
export function QuietCard({
  person: q,
  onSayHi,
  onOpen,
  tone = "column",
}: {
  person: QuietPerson;
  onSayHi: (spaceId: string) => void;
  onOpen?: (spaceId: string) => void;
  tone?: "column" | "page";
}) {
  const colors = useColors();
  const words = (
    <>
      <NoteText text={`${q.spaceName} has been quiet for ${quietFor(q.quietDays)}.`} />
      <Text style={{ marginTop: 5, fontSize: 14, color: colors.sub }}>
        You support {firstName(q.ownerName)}
      </Text>
    </>
  );
  return (
    <Panel row tone={tone}>
      <Avatar id={q.ownerId} name={q.ownerName} size={36} />
      <View style={{ flex: 1, minWidth: 0 }}>
        {onOpen ? (
          <Pressable
            onPress={() => onOpen(q.spaceId)}
            accessibilityRole="link"
            accessibilityLabel={`${q.spaceName}, quiet for ${quietFor(q.quietDays)}, supporting ${firstName(q.ownerName)}`}
            accessibilityHint="Opens the space"
          >
            {words}
          </Pressable>
        ) : (
          words
        )}
        <View style={{ marginTop: 12, alignSelf: "flex-start" }}>
          <Pressable
            onPress={() => onSayHi(q.spaceId)}
            accessibilityRole="button"
            accessibilityLabel={`Say hi to ${firstName(q.ownerName)} in ${q.spaceName}`}
            style={({ pressed }) => ({
              minHeight: 44,
              paddingHorizontal: 18,
              borderRadius: radius.control,
              backgroundColor: colors.solid,
              alignItems: "center",
              justifyContent: "center",
              opacity: pressed ? 0.8 : 1,
            })}
          >
            <Text style={{ fontSize: 15, fontWeight: "700", color: "#fff" }}>Say hi</Text>
          </Pressable>
        </View>
      </View>
    </Panel>
  );
}

export function NoteText({ text }: { text: string }) {
  const colors = useColors();
  return <Text style={{ ...noteStyle(), fontSize: 18, lineHeight: 24, color: colors.noteInk }}>{text}</Text>;
}

/** A card. In the column it is white on the tint, and on a page (white) it is the tint. */
export function Panel({
  children,
  row = false,
  tone = "column",
}: {
  children: ReactNode;
  row?: boolean;
  tone?: "column" | "page";
}) {
  const colors = useColors();
  return (
    <View
      style={{
        backgroundColor: tone === "page" ? colors.block : colors.card,
        borderRadius: radius.block,
        paddingVertical: 16,
        paddingHorizontal: 18,
        flexDirection: row ? "row" : "column",
        gap: row ? 12 : space.sm,
      }}
    >
      {children}
    </View>
  );
}
