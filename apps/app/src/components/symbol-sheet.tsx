import { addSelectors, isOneEmoji, SPACE_ICONS, type SpaceSymbol } from "@buildpair/protocol";
import { Image as ExpoImage } from "expo-image";
import { useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { pressedState } from "../lib/accessibility";
import { ICON_LABELS, iconUri, symbolFor } from "../lib/symbols";
import { radius, space, useColors } from "../lib/theme";
import { useHoldReminders } from "../lib/ticks";
import { Icon, SpaceTile } from "./kit";
import { Text, TextInput } from "./text";
import { ErrorText } from "./ui";

/**
 * "Make it yours": the owner picks one of the twenty symbols or a single emoji for a space. What is picked
 * shows large at the top before it is saved. Saving sends `space.edit` (the rules are in `decide`), so
 * everyone in the space gets the same symbol.
 */
export function SymbolSheet(props: {
  spaceId: string;
  /** The space's name, for "Everyone in <name> sees the same one." */
  name: string;
  /** What the owner picked before; null means the automatic one. */
  symbol: SpaceSymbol | null;
  wide: boolean;
  onClose: () => void;
  /** Saves the pick; returns why it didn't happen, or null. */
  onSave: (symbol: SpaceSymbol) => string | null;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const current = symbolFor(props.spaceId, props.symbol);
  const [tab, setTab] = useState<"symbol" | "emoji">(current.kind === "emoji" ? "emoji" : "symbol");
  const [icon, setIcon] = useState(current.kind === "icon" ? current.name : null);
  const [emoji, setEmoji] = useState(current.kind === "emoji" ? current.value : "");
  const [error, setError] = useState("");
  // Five squares to a row with 9 between them, worked out from the width the grid is given.
  const [gridWidth, setGridWidth] = useState(0);
  const cell = gridWidth > 0 ? (gridWidth - 4 * 9) / 5 : 0;

  // A pasted heart or sun often lacks the selector that makes it an emoji, so it is added before the check.
  const fixed = addSelectors(emoji);
  const emojiOk = isOneEmoji(fixed);
  // What would be saved from the tab that is open.
  const chosen: SpaceSymbol | null =
    tab === "symbol"
      ? icon
        ? { kind: "icon", name: icon }
        : null
      : emojiOk
        ? { kind: "emoji", value: fixed }
        : null;
  // The large tile follows the pick; with nothing valid yet it keeps showing the saved one.
  const preview = chosen ?? current;
  const unchanged =
    chosen !== null &&
    chosen.kind === current.kind &&
    (chosen.kind === "icon"
      ? chosen.name === (current as typeof chosen).name
      : chosen.value === (current as typeof chosen).value);

  const save = () => {
    if (!chosen)
      return setError(tab === "emoji" ? "Type a single emoji, or pick a symbol." : "Pick a symbol.");
    if (unchanged) return props.onClose();
    const problem = props.onSave(chosen);
    if (problem) return setError(problem);
    props.onClose();
  };

  const pill = (on: boolean) => ({
    flex: 1,
    minHeight: 44,
    borderRadius: 12,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    backgroundColor: on ? colors.card : "transparent",
  });

  useHoldReminders(true);
  return (
    <Modal visible transparent animationType={props.wide ? "fade" : "slide"} onRequestClose={props.onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
        <View
          style={{
            flex: 1,
            justifyContent: props.wide ? "center" : "flex-end",
            alignItems: props.wide ? "center" : "stretch",
          }}
        >
          <Pressable
            onPress={props.onClose}
            accessibilityRole="button"
            accessibilityLabel="Close"
            style={[StyleSheet.absoluteFill, { backgroundColor: "rgba(15, 20, 35, 0.35)" }]}
          />
          <View
            style={{
              backgroundColor: colors.card,
              borderRadius: radius.sheet,
              borderBottomLeftRadius: props.wide ? radius.sheet : 0,
              borderBottomRightRadius: props.wide ? radius.sheet : 0,
              width: props.wide ? 460 : "100%",
              ...(props.wide ? { maxHeight: "92%" } : { flex: 1, marginTop: insets.top + 8 }),
              paddingTop: 16,
              paddingHorizontal: 20,
              paddingBottom: 28 + (props.wide ? 0 : insets.bottom),
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text
                accessibilityRole="header"
                style={{ fontSize: 26, fontWeight: "800", letterSpacing: -0.8, color: colors.ink }}
              >
                Make it yours
              </Text>
              <Pressable
                onPress={props.onClose}
                accessibilityRole="button"
                accessibilityLabel="Close"
                style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
              >
                <Icon name="x" size={23} color={colors.ink} />
              </Pressable>
            </View>
            <ScrollView
              style={{ flex: props.wide ? undefined : 1 }}
              contentContainerStyle={{ flexGrow: 1 }}
              keyboardShouldPersistTaps="handled"
            >
              <View style={{ marginTop: 26, marginBottom: 24, alignItems: "center", gap: 12 }}>
                <SpaceTile id={props.spaceId} symbol={preview} size={92} />
                <Text
                  numberOfLines={1}
                  style={{ fontSize: 24, fontWeight: "800", letterSpacing: -0.7, color: colors.ink }}
                >
                  {props.name}
                </Text>
              </View>
              <View
                // The switch is as wide as the grid and is always on screen, so it is what is measured.
                onLayout={(e) => setGridWidth(e.nativeEvent.layout.width)}
                style={{
                  flexDirection: "row",
                  gap: 4,
                  backgroundColor: colors.surface,
                  borderRadius: 15,
                  padding: 4,
                }}
              >
                {(
                  [
                    ["symbol", "Symbol"],
                    ["emoji", "Emoji"],
                  ] as const
                ).map(([key, label]) => (
                  <Pressable
                    key={key}
                    onPress={() => {
                      setTab(key);
                      setError("");
                    }}
                    accessibilityRole="button"
                    {...pressedState(tab === key)}
                    style={pill(tab === key)}
                  >
                    <Text
                      style={{
                        fontWeight: tab === key ? "700" : "500",
                        color: tab === key ? colors.ink : colors.sub,
                      }}
                    >
                      {label}
                    </Text>
                  </Pressable>
                ))}
              </View>
              {tab === "symbol" ? (
                <View style={{ marginTop: 18, flexDirection: "row", flexWrap: "wrap", gap: 9 }}>
                  {(cell > 0 ? SPACE_ICONS : []).map((name) => {
                    const on = icon === name;
                    return (
                      <Pressable
                        key={name}
                        onPress={() => {
                          setIcon(name);
                          setError("");
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={ICON_LABELS[name]}
                        {...pressedState(on)}
                        style={{
                          width: cell,
                          height: 54,
                          borderRadius: 15,
                          alignItems: "center",
                          justifyContent: "center",
                          backgroundColor: on ? colors.solid : colors.surface,
                        }}
                      >
                        <ExpoImage
                          source={{ uri: iconUri(name, on ? "#FFFFFF" : colors.ink) }}
                          contentFit="contain"
                          transition={0}
                          accessible={false}
                          style={{ width: 25, height: 25 }}
                        />
                      </Pressable>
                    );
                  })}
                </View>
              ) : (
                <View style={{ marginTop: 18, gap: space.sm }}>
                  <TextInput
                    value={emoji}
                    onChangeText={(t) => {
                      setEmoji(t);
                      setError("");
                    }}
                    accessibilityLabel="Emoji"
                    placeholder="Type or paste one emoji"
                    placeholderTextColor={colors.faint}
                    maxLength={32}
                    autoCorrect={false}
                    autoCapitalize="none"
                    style={{
                      minHeight: 54,
                      borderRadius: 15,
                      paddingHorizontal: 16,
                      fontSize: 22,
                      color: colors.ink,
                      backgroundColor: colors.surface,
                    }}
                  />
                  {emoji && !emojiOk ? <ErrorText>One emoji only. Remove anything else.</ErrorText> : null}
                </View>
              )}
              <Text style={{ marginTop: 18, fontSize: 15, color: colors.sub }}>
                Everyone in {props.name} sees the same one.
              </Text>
              <ErrorText>{error}</ErrorText>
            </ScrollView>
            <Pressable
              onPress={save}
              accessibilityRole="button"
              style={({ pressed }) => ({
                marginTop: 18,
                minHeight: 54,
                borderRadius: 16,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: colors.solid,
                opacity: pressed ? 0.8 : 1,
              })}
            >
              <Text style={{ fontSize: 18, fontWeight: "700", color: "#FFFFFF" }}>Save</Text>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
