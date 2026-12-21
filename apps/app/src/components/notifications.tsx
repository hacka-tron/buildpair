import { useEffect, useRef } from "react";
import { Pressable, View } from "react-native";
import { authClient } from "../lib/auth";
import { disablePush, enablePush, refreshPush, usePush } from "../lib/push";
import { space, useColors } from "../lib/theme";
import { Block } from "./kit";
import { Text } from "./text";
import { ErrorText } from "./ui";

/** The state of notifications in this browser, kept fresh while a screen that shows it is on. */
function usePushFor() {
  const { data: session } = authClient.useSession();
  const userId = session?.user.id ?? "";
  const push = usePush();
  useEffect(() => {
    if (userId) void refreshPush(userId);
  }, [userId]);
  return { userId, push };
}

/**
 * Under a reminder that has just been set. Where notifications are off it keeps the plain line that says reminders
 * show while Buildpair is open, and where this browser has never been asked it adds the offer. The browser's own
 * question comes only from pressing the button here.
 */
export function ReminderNotifications({ reminder, passed }: { reminder: boolean; passed: boolean }) {
  const colors = useColors();
  const { userId, push } = usePushFor();
  const line = (text: string) => <Text style={{ fontSize: 12, color: colors.sub }}>{text}</Text>;
  const offer = useRef<unknown>(null);
  const offered = reminder && push.kind === "ask";
  // The sheet scrolls, and the offer comes in under the choices, which may be at its edge: bring it into view.
  useEffect(() => {
    const el = offer.current as { scrollIntoView?: (o: object) => void } | null;
    if (offered) el?.scrollIntoView?.({ block: "nearest" });
  }, [offered]);
  if (push.kind === "on") return passed ? line("That time has already passed.") : null;
  return (
    <View style={{ gap: space.xs }}>
      {line(passed ? "That time has already passed." : "Reminders show while Buildpair is open.")}
      {offered ? (
        <View ref={offer as never} style={{ gap: space.xs }}>
          {line("Notifications arrive when Buildpair is closed.")}
          <Pressable
            onPress={() => void enablePush(userId)}
            disabled={push.busy}
            accessibilityRole="button"
            style={{
              alignSelf: "flex-start",
              minHeight: 44,
              justifyContent: "center",
              opacity: push.busy ? 0.5 : 1,
            }}
          >
            <Text style={{ fontSize: 14, fontWeight: "700", color: colors.blueText }}>
              {push.busy ? "Turning on…" : "Turn on notifications"}
            </Text>
          </Pressable>
          <ErrorText>{push.error}</ErrorText>
        </View>
      ) : null}
    </View>
  );
}

/** The switch on the profile: this browser gets notifications or it doesn't, and why it can't when it can't. */
export function NotificationsSetting() {
  const colors = useColors();
  const { userId, push } = usePushFor();
  if (push.kind === "hidden") return null;
  const on = push.kind === "on";
  const usable = push.kind === "on" || push.kind === "off" || push.kind === "ask";
  const about =
    push.kind === "on"
      ? "On in this browser. Reminders and join requests show up even when Buildpair is closed."
      : push.kind === "blocked"
        ? "This browser is blocking notifications from Buildpair. Allow them for this site in the browser's settings, then come back here."
        : push.kind === "unsupported"
          ? "This browser can't show notifications from Buildpair."
          : "Off in this browser. Reminders and join requests show only while Buildpair is open.";
  return (
    <Block style={{ gap: space.md }}>
      <Text style={{ fontSize: 17, fontWeight: "700", color: colors.ink }}>Notifications</Text>
      <Pressable
        onPress={() => void (on ? disablePush(userId) : enablePush(userId))}
        disabled={!usable || push.busy}
        accessibilityRole="switch"
        aria-checked={on}
        aria-label="Notifications in this browser"
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.lg,
          minHeight: 44,
          opacity: usable ? 1 : 0.5,
        }}
      >
        <Text style={{ flex: 1, fontSize: 15, color: colors.ink }}>Notify me in this browser</Text>
        <View
          style={{
            width: 46,
            height: 28,
            borderRadius: 14,
            padding: 3,
            justifyContent: "center",
            alignItems: on ? "flex-end" : "flex-start",
            backgroundColor: on ? colors.solid : colors.control,
          }}
        >
          <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: "#fff" }} />
        </View>
      </Pressable>
      <Text style={{ fontSize: 13, color: colors.sub }}>{push.busy ? "One moment…" : about}</Text>
      <ErrorText>{push.error}</ErrorText>
    </Block>
  );
}
