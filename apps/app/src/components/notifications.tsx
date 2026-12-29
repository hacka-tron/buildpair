import { parseTime } from "@buildpair/domain";
import { useIsFocused } from "expo-router";
import { useEffect, useId, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { describedBy, spacePresses } from "../lib/accessibility";
import { authClient } from "../lib/auth";
import { timeLabel } from "../lib/format";
import { changeMute, changeNotices, useNotices } from "../lib/notices";
import { disablePush, enablePush, refreshPush, usePush } from "../lib/push";
import { type Palette, space, useColors } from "../lib/theme";
import { Block } from "./kit";
import { Text, TextInput } from "./text";
import { ErrorText, useStyles } from "./ui";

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
  const { settings } = useNotices(userId, push.kind === "on", useIsFocused());
  const line = (text: string) => <Text style={{ fontSize: 12, color: colors.sub }}>{text}</Text>;
  const offer = useRef<unknown>(null);
  const offered = reminder && push.kind === "ask";
  // The sheet scrolls, and the offer comes in under the choices, which may be at its edge: bring it into view.
  useEffect(() => {
    const el = offer.current as { scrollIntoView?: (o: object) => void } | null;
    if (offered) el?.scrollIntoView?.({ block: "nearest" });
  }, [offered]);
  // With reminders switched off on the profile they show in the open app only, as where notifications are off.
  if (push.kind === "on" && settings?.reminders !== false)
    return passed ? line("That time has already passed.") : null;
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

/** The line between two parts, as the frames draw it. */
const partLine = (colors: Palette) => ({ borderTopWidth: 1, borderColor: colors.line });

/** A switch with its name and a line about it. The whole row presses it. */
function SwitchRow(props: {
  label: string;
  about: string;
  on: boolean;
  onPress: () => void;
  /** Can't be changed here. The line about it still reads as usual. */
  off?: boolean;
  busy?: boolean;
}) {
  const colors = useColors();
  const { on } = props;
  const off = Boolean(props.off || props.busy);
  const about = useId();
  const dim = { opacity: props.off ? 0.5 : 1 };
  return (
    <Pressable
      onPress={props.onPress}
      disabled={off}
      accessibilityRole="switch"
      aria-checked={on}
      aria-label={props.label}
      {...describedBy(about)}
      {...spacePresses(props.onPress, off)}
      style={{ flexDirection: "row", alignItems: "center", gap: space.lg, minHeight: 52 }}
    >
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ fontSize: 15, lineHeight: 21, fontWeight: "600", color: colors.ink, ...dim }}>
          {props.label}
        </Text>
        <Text nativeID={about} style={{ fontSize: 13, lineHeight: 18, color: colors.sub }}>
          {props.about}
        </Text>
      </View>
      <View
        style={{
          width: 46,
          height: 28,
          borderRadius: 14,
          padding: 3,
          justifyContent: "center",
          alignItems: on ? "flex-end" : "flex-start",
          backgroundColor: on ? colors.solid : colors.control,
          ...dim,
        }}
      >
        <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: "#fff" }} />
      </View>
    </Pressable>
  );
}

/** What you can hear about, in the order of the frame. */
const KINDS = [
  ["reminders", "Reminders", "The ones you set on your to-dos"],
  ["messages", "Messages", "From people in your spaces"],
  ["requests", "Requests and invitations", "Someone asks to join, or invites you"],
  ["highFives", "High fives and reactions", "You see them in Activity either way"],
] as const;

/** One end of quiet hours, typed like any time ("10pm", "22:00"). It is saved on Enter or on leaving the field. */
function TimeField(props: { label: string; value: string; onChange: (time: string) => void }) {
  const colors = useColors();
  const styles = useStyles();
  /** What is being typed, or null while the field shows the saved time. */
  const [typed, setTyped] = useState<string | null>(null);
  const time = typed === null ? props.value : parseTime(typed);
  const [wrong, setWrong] = useState(false);
  const done = () => {
    setWrong(!time);
    if (!time) return;
    setTyped(null);
    if (time !== props.value) props.onChange(time);
  };
  return (
    <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
      <Text style={styles.label}>{props.label}</Text>
      <TextInput
        value={typed ?? timeLabel(props.value)}
        onChangeText={(t) => {
          setTyped(t);
          setWrong(false);
        }}
        onBlur={done}
        onSubmitEditing={done}
        accessibilityLabel={`Quiet hours ${props.label.toLowerCase()}`}
        aria-invalid={wrong}
        autoCorrect={false}
        maxLength={12}
        style={[
          styles.field,
          { height: 46, paddingVertical: 0, borderWidth: 1.5 },
          wrong ? { borderColor: colors.danger } : null,
        ]}
      />
      <ErrorText>{wrong ? "Type a time like 10:00 PM." : ""}</ErrorText>
    </View>
  );
}

/** The switch on the profile: this browser gets notifications or it doesn't, and why it can't when it can't. */
export function NotificationsSetting() {
  const colors = useColors();
  const { userId, push } = usePushFor();
  const on = push.kind === "on";
  const { settings, error } = useNotices(userId, on, useIsFocused());
  if (push.kind === "hidden") return null;
  const usable = push.kind === "on" || push.kind === "off" || push.kind === "ask";
  const about =
    push.kind === "on"
      ? "Shows up even when Buildpair is closed."
      : push.kind === "blocked"
        ? "This browser is blocking notifications from Buildpair. Allow them for this site in the browser's settings, then come back here."
        : push.kind === "unsupported"
          ? "This browser can't show notifications from Buildpair."
          : "Off in this browser. Reminders and join requests show only while Buildpair is open.";
  return (
    <Block style={{ gap: 10, paddingBottom: 18 }}>
      <Text accessibilityRole="header" style={{ fontSize: 17, fontWeight: "700", color: colors.ink }}>
        Notifications
      </Text>
      <SwitchRow
        label="Notify me in this browser"
        about={push.busy ? "One moment…" : about}
        on={on}
        off={!usable}
        busy={push.busy}
        onPress={() => void (on ? disablePush(userId) : enablePush(userId))}
      />
      <ErrorText>{push.error}</ErrorText>
      {settings ? (
        <>
          <View style={{ ...partLine(colors), paddingTop: space.md }}>
            <Text
              accessibilityRole="header"
              aria-level={3}
              style={{ fontSize: 15, fontWeight: "700", color: colors.ink, marginBottom: 2 }}
            >
              What you hear about
            </Text>
            {KINDS.map(([kind, label, line]) => (
              <SwitchRow
                key={kind}
                label={label}
                about={line}
                on={settings[kind]}
                onPress={() => void changeNotices({ [kind]: !settings[kind] })}
              />
            ))}
          </View>
          <View style={{ ...partLine(colors), paddingTop: space.sm }}>
            <SwitchRow
              label="Quiet hours"
              about="Messages wait and come as one in the morning."
              on={settings.quiet}
              onPress={() => void changeNotices({ quiet: !settings.quiet })}
            />
            {settings.quiet ? (
              <>
                <View style={{ flexDirection: "row", gap: space.md, paddingTop: 6 }}>
                  <TimeField
                    label="From"
                    value={settings.from}
                    onChange={(from) => void changeNotices({ from })}
                  />
                  <TimeField
                    label="Until"
                    value={settings.until}
                    onChange={(until) => void changeNotices({ until })}
                  />
                </View>
                <Text style={{ fontSize: 13, lineHeight: 18, color: colors.sub, paddingTop: 10 }}>
                  Reminders still come, since you picked their time.
                </Text>
              </>
            ) : null}
          </View>
        </>
      ) : null}
      <ErrorText>{on && error?.at === "settings" ? error.text : ""}</ErrorText>
    </Block>
  );
}

/** Under a space's people, while this browser gets notifications: mute this one space, for yourself. */
export function MuteSpace({ spaceId }: { spaceId: string }) {
  const colors = useColors();
  const { userId, push } = usePushFor();
  const { settings, muted, error } = useNotices(userId, push.kind === "on", useIsFocused());
  if (!settings) return null;
  const on = muted.has(spaceId);
  return (
    <View style={{ ...partLine(colors), paddingTop: space.sm, paddingBottom: space.sm }}>
      <SwitchRow
        label="Mute this space"
        about="No notifications for its messages. Unread counts stay. Nobody is told."
        on={on}
        onPress={() => void changeMute(spaceId, !on)}
      />
      <ErrorText>{error?.at === spaceId ? error.text : ""}</ErrorText>
    </View>
  );
}
