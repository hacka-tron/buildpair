import { type ReactNode, useMemo } from "react";
import { ActivityIndicator, Linking, Pressable, StyleSheet, type TextInputProps, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { pressedState } from "../lib/accessibility";
import { SITE_URL } from "../lib/config";
import { type Palette, radius, space, type, useColors } from "../lib/theme";
import { Text, TextInput } from "./text";

export function Screen({ children }: { children: ReactNode }) {
  const styles = useStyles();
  return (
    <SafeAreaView style={styles.screen} edges={["top", "bottom"]}>
      {children}
    </SafeAreaView>
  );
}

export function Button({
  label,
  onPress,
  kind = "primary",
  busy = false,
  disabled = false,
  selected,
  onBlock = false,
  accessibilityLabel,
}: {
  label: string;
  onPress: () => void;
  kind?: "primary" | "secondary" | "outline" | "danger";
  busy?: boolean;
  disabled?: boolean;
  selected?: boolean;
  /** The quiet button sits in a `Block`, so it takes the hover shade to stay visible against it. */
  onBlock?: boolean;
  /** Says which one, for a screen reader, when the words on it repeat down a list. */
  accessibilityLabel?: string;
}) {
  const colors = useColors();
  const styles = useStyles();
  const primary = kind === "primary" || kind === "danger";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      {...pressedState(selected)}
      onPress={onPress}
      disabled={disabled || busy}
      style={({ pressed }) => [
        styles.button,
        primary ? styles.primary : styles.secondary,
        kind === "outline" && styles.outline,
        !primary && onBlock && { backgroundColor: colors.hover },
        kind === "danger" && { backgroundColor: colors.danger },
        (disabled || busy) && { opacity: 0.5 },
        pressed && { opacity: 0.8 },
      ]}
    >
      {busy ? (
        <ActivityIndicator color={kind === "danger" ? colors.onDanger : primary ? "#fff" : colors.deep} />
      ) : (
        <Text
          style={[
            styles.buttonText,
            { color: kind === "danger" ? colors.onDanger : primary ? "#fff" : colors.deep },
            kind === "outline" && { color: colors.blueText },
          ]}
        >
          {label}
        </Text>
      )}
    </Pressable>
  );
}

export function Field(props: TextInputProps & { label?: string }) {
  const colors = useColors();
  const styles = useStyles();
  const { label, style, ...rest } = props;
  return (
    <View style={{ gap: space.xs }}>
      {label ? <Text style={styles.label}>{label}</Text> : null}
      <TextInput placeholderTextColor={colors.faint} style={[styles.field, style]} {...rest} />
    </View>
  );
}

export function ErrorText({ children }: { children: ReactNode }) {
  const styles = useStyles();
  return children ? (
    <Text accessibilityRole="alert" style={styles.error}>
      {children}
    </Text>
  ) : null;
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.bg },
    button: {
      borderRadius: radius.control,
      minHeight: 44,
      paddingVertical: 10,
      paddingHorizontal: 18,
      alignItems: "center",
      justifyContent: "center",
    },
    primary: { backgroundColor: colors.solid },
    // A pale fill with deep blue words, like Select on the canvas.
    secondary: { backgroundColor: colors.tint },
    outline: { backgroundColor: colors.card, borderWidth: 1.5, borderColor: colors.outline },
    buttonText: { fontSize: type.body, fontWeight: "700" },
    label: { fontSize: 13, fontWeight: "600", color: colors.sub },
    field: {
      borderWidth: 1,
      borderColor: colors.control,
      borderRadius: radius.control,
      paddingHorizontal: space.md,
      paddingVertical: 12,
      // 16px keeps iOS from zooming into the field.
      fontSize: 16,
      color: colors.ink,
      backgroundColor: colors.card,
      outlineColor: colors.outline,
    },
    error: { color: colors.danger, fontSize: type.secondary },
    title: { fontSize: type.title, fontWeight: "700", letterSpacing: -0.4, color: colors.ink },
    sub: { fontSize: type.secondary, color: colors.sub },
  });

/** Shared styles, made again only when the palette changes. */
export const useStyles = () => {
  const colors = useColors();
  return useMemo(() => makeStyles(colors), [colors]);
};

/** Links to the privacy and terms pages on the landing site. */
export function LegalLinks() {
  const colors = useColors();
  const open = (path: string) => void Linking.openURL(`${SITE_URL}${path}`);
  return (
    <View style={{ flexDirection: "row", justifyContent: "center", gap: 16, paddingVertical: 8 }}>
      <Pressable onPress={() => open("/privacy")} accessibilityRole="link" hitSlop={8}>
        <Text style={{ fontSize: 13, color: colors.sub }}>Privacy</Text>
      </Pressable>
      <Pressable onPress={() => open("/terms")} accessibilityRole="link" hitSlop={8}>
        <Text style={{ fontSize: 13, color: colors.sub }}>Terms</Text>
      </Pressable>
    </View>
  );
}
