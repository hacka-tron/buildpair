import type { SpaceColor } from "@buildpair/protocol";
import type { Change } from "@buildpair/sync";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { setListing } from "../lib/api";
import { refreshSpaces } from "../lib/spaces";
import { space, useColors } from "../lib/theme";
import { Sheet } from "./kit";
import { Text } from "./text";
import { Button, ErrorText, Field } from "./ui";

/** The owner's settings for a space: its name and what it's for. */
export function SpaceSettings(props: {
  spaceId: string;
  name: string;
  purpose: string;
  color: SpaceColor | null;
  /** Shown on Discover right now. */
  listed: boolean;
  wide: boolean;
  onClose: () => void;
  /** Applies a change; returns why it didn't happen, or null. */
  apply: (change: Change) => string | null;
  onSaved: (patch: { name: string; purpose: string; color: SpaceColor | null }) => void;
}) {
  const colors = useColors();
  const [name, setName] = useState(props.name);
  const [purpose, setPurpose] = useState(props.purpose);
  const [error, setError] = useState("");
  const [listed, setListed] = useState(props.listed);
  const [listing, setListingBusy] = useState(false);
  const toggleListing = async () => {
    setListingBusy(true);
    setError("");
    try {
      await setListing(props.spaceId, !listed);
      setListed(!listed);
      void refreshSpaces();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setListingBusy(false);
    }
  };
  const save = () => {
    if (!name.trim() || !purpose.trim()) return;
    const problem = props.apply({
      type: "space.edit",
      payload: { name: name.trim(), purpose: purpose.trim() },
    });
    if (problem) return setError(problem);
    props.onSaved({ name: name.trim(), purpose: purpose.trim(), color: props.color });
    props.onClose();
  };
  return (
    <Sheet visible onClose={props.onClose} title="Space settings" wide={props.wide}>
      <Field label="Name" value={name} onChangeText={setName} maxLength={60} />
      <Field label="What it's for" value={purpose} onChangeText={setPurpose} maxLength={280} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ fontSize: 14, fontWeight: "600", color: colors.ink }}>Show on Discover</Text>
          <Text style={{ fontSize: 12, color: colors.sub, lineHeight: 17 }}>
            People you don't know can find this space and offer to support you. They see its name, what it's
            for, your first name, your shared goals and habits, and how many people are in it. Never private
            items or the chat. You approve everyone.
          </Text>
        </View>
        <Pressable
          onPress={toggleListing}
          disabled={listing}
          accessibilityRole="switch"
          aria-checked={listed}
          accessibilityLabel="Show on Discover"
          style={{
            width: 46,
            height: 28,
            borderRadius: 14,
            padding: 3,
            backgroundColor: listed ? colors.solid : colors.line,
            alignItems: listed ? "flex-end" : "flex-start",
          }}
        >
          <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: "#fff" }} />
        </Pressable>
      </View>
      {/* The color picker is hidden: spaces have no colors in the new look, so it would change nothing you can
          see. Card #261 replaces it with a symbol. A color already picked stays as it is. */}
      <ErrorText>{error}</ErrorText>
      <Button label="Save" onPress={save} disabled={!name.trim() || !purpose.trim()} />
    </Sheet>
  );
}
