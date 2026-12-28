import { useFocusEffect } from "expo-router";
import { type ComponentRef, useCallback, useEffect, useRef, useState } from "react";
import { AppState, Platform, View } from "react-native";
import { ApiError, drawnPerson } from "../lib/api";
import { blockedPeople, refreshBlocks, unblock, useBlockedState } from "../lib/blocks";
import { space, useColors } from "../lib/theme";
import { notify } from "../lib/ticks";
import { Avatar, Block } from "./kit";
import { Text } from "./text";
import { Button, ErrorText } from "./ui";

/** What a ref to a section's title holds. */
export type Title = ComponentRef<typeof View>;

/** Puts the keyboard on a title when the button it was on has gone (web only, phones have no such focus). */
export function focusTitle(title: Title | null) {
  if (Platform.OS !== "web" || (document.activeElement && document.activeElement !== document.body)) return;
  (title as unknown as HTMLElement | null)?.focus();
}

/** Who you blocked, on your own profile only, each with Unblock. Not there at all when you blocked nobody. */
export function BlockedPeople(props: {
  /** The last one is unblocked and this section is gone: put the keyboard on what follows it. */
  onGone: () => void;
}) {
  const colors = useColors();
  const state = useBlockedState();
  const people = blockedPeople(state);
  const title = useRef<Title>(null);
  /** On their way to the server. A second tap does nothing, and the button stays on so it keeps the keyboard. */
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  /** Pressed here, and their row has not gone yet. */
  const pressed = useRef(new Set<string>());

  // Read again whenever this page comes to the front: another device may have changed the list.
  useFocusEffect(
    useCallback(() => {
      void refreshBlocks();
      const app = AppState.addEventListener("change", (s) => s === "active" && void refreshBlocks());
      return () => app.remove();
    }, []),
  );
  // Someone blocked just now, elsewhere in the app, has no name here yet.
  const unnamed = people.length < state.blocked.size;
  useEffect(() => {
    if (unnamed) void refreshBlocks();
  }, [unnamed]);

  useEffect(() => {
    let gone = false;
    for (const id of pressed.current)
      if (!state.blocked.has(id)) {
        pressed.current.delete(id);
        gone = true;
      }
    if (!gone) return;
    if (state.blocked.size) focusTitle(title.current);
    else props.onGone();
  }, [state.blocked, props.onGone]);

  const working = useRef(new Set<string>());
  const press = async (id: string, name: string) => {
    if (working.current.has(id)) return;
    working.current.add(id);
    pressed.current.add(id);
    setBusy(new Set(working.current));
    setErrors(({ [id]: _, ...rest }) => rest);
    const who = drawnPerson();
    try {
      await unblock(id);
      // Not to someone else who signed in meanwhile.
      if (drawnPerson() === who) notify(`${name} is unblocked.`);
    } catch (e) {
      const why =
        e instanceof ApiError && e.code === "offline"
          ? "Check your connection and try again."
          : (e as Error).message;
      setErrors((all) => ({ ...all, [id]: `Couldn't unblock ${name}. ${why}` }));
      // It may have gone through with only the answer lost.
      void refreshBlocks();
    } finally {
      working.current.delete(id);
      setBusy(new Set(working.current));
    }
  };

  // The names, or nobody known, can't be vouched for while the server doesn't answer.
  const error =
    state.failed && (unnamed || !people.length)
      ? "Couldn't load the people you blocked. Check your connection. This page keeps trying."
      : "";
  if (!people.length && !error) return null;
  return (
    <Block style={{ gap: space.md }}>
      <View ref={title} tabIndex={-1}>
        <Text style={{ fontSize: 17, fontWeight: "700", color: colors.ink }}>Blocked people</Text>
      </View>
      {people.length ? (
        <Text style={{ fontSize: 13, color: colors.sub }}>
          You don't see their messages or reactions, and they can't invite you or ask to join your spaces.
          They are not told.
        </Text>
      ) : null}
      {people.map((p) => (
        <View key={p.id} style={{ gap: space.xs }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              <Avatar id={p.id} name={p.name} size={32} />
            </View>
            <Text style={{ flex: 1, minWidth: 0, fontSize: 15, color: colors.ink }}>{p.name}</Text>
            <Button
              label={busy.has(p.id) ? "Unblocking…" : "Unblock"}
              kind="secondary"
              onBlock
              accessibilityLabel={busy.has(p.id) ? `Unblocking ${p.name}` : `Unblock ${p.name}`}
              onPress={() => void press(p.id, p.name)}
            />
          </View>
          <ErrorText>{errors[p.id]}</ErrorText>
        </View>
      ))}
      <ErrorText>{error}</ErrorText>
    </Block>
  );
}
