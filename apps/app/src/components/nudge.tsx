import { endingLength, NUDGE_ENDING_MAX } from "@buildpair/protocol";
import { useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { clipEnding, DOUBLE_TAP_MS, endingToSave } from "../lib/nudge";
import { radius, space, useColors } from "../lib/theme";
import { stillMotion } from "./chat-fx";
import { Avatar } from "./kit";
import { Text, TextInput } from "./text";
import { Button } from "./ui";

/**
 * Someone else's avatar in the chat. Two quick taps nudge them; one tap does nothing of its own (it passes
 * on to `onTap`, which the row uses to close an open reaction bar). A double tap is not something a keyboard
 * or screen reader can do, so this is not a stop for them: the person's sheet has a Nudge button.
 */
export function NudgeAvatar(props: {
  id: string;
  name: string;
  size?: number;
  onNudge: () => void;
  onTap?: () => void;
}) {
  const lastTap = useRef(0);
  const onPress = () => {
    const now = Date.now();
    if (now - lastTap.current > DOUBLE_TAP_MS) {
      lastTap.current = now;
      props.onTap?.();
      return;
    }
    lastTap.current = 0;
    // A browser's double-click selects a word, and this is a nudge.
    if (Platform.OS === "web") window.getSelection?.()?.removeAllRanges();
    props.onNudge();
  };
  return (
    <Pressable
      onPress={onPress}
      accessible={false}
      tabIndex={-1}
      style={({ pressed }) => ({
        opacity: pressed && !stillMotion() ? 0.7 : 1,
        // Stops a double click from selecting the letter on the web.
        ...(Platform.OS === "web" ? ({ userSelect: "none" } as object) : {}),
      })}
    >
      <Avatar id={props.id} name={props.name} size={props.size ?? 28} />
    </Pressable>
  );
}

/** Your own ending for nudges to you in this space. Saving an empty one clears it. */
export function EndingEditor(props: { ending: string; onSave: (text: string) => boolean }) {
  const colors = useColors();
  const [text, setText] = useState(props.ending);
  const ending = endingToSave(text);
  const changed = ending !== props.ending;
  return (
    <View style={{ gap: space.sm }}>
      <Text style={{ fontSize: 13, fontWeight: "700", color: colors.ink }}>Your nudge ending</Text>
      <Text style={{ fontSize: 13, color: colors.sub }}>
        What shows after a nudge to you, in this space only. For example "and owes them a coffee".
      </Text>
      <TextInput
        value={text}
        onChangeText={(t) => setText(clipEnding(t))}
        placeholder="No ending"
        placeholderTextColor={colors.faint}
        accessibilityLabel="Your nudge ending"
        returnKeyType="done"
        onSubmitEditing={() => changed && props.onSave(ending)}
        style={{
          borderWidth: 1,
          borderColor: colors.control,
          borderRadius: radius.control,
          paddingHorizontal: space.md,
          paddingVertical: 10,
          fontSize: 16,
          color: colors.ink,
          outlineColor: colors.outline,
        }}
      />
      <View style={{ flexDirection: "row", gap: space.sm, alignItems: "center" }}>
        <View style={{ flex: 1 }}>
          <Button
            label="Save ending"
            disabled={!changed}
            onPress={() => {
              if (props.onSave(ending) && !ending) setText("");
            }}
          />
        </View>
        {props.ending ? (
          <View style={{ flex: 1 }}>
            <Button
              label="Clear ending"
              kind="secondary"
              onPress={() => {
                if (props.onSave("")) setText("");
              }}
            />
          </View>
        ) : null}
      </View>
      <Text style={{ fontSize: 12, color: colors.faint }}>
        {endingLength(text)} of {NUDGE_ENDING_MAX}
      </Text>
    </View>
  );
}
