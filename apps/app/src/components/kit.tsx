import type { Item, SpaceSymbol } from "@buildpair/protocol";
import Feather from "@expo/vector-icons/Feather";
import { Image as ExpoImage } from "expo-image";
import { router, useIsFocused } from "expo-router";
import { type ComponentRef, type ReactNode, useEffect, useRef } from "react";
import {
  Animated,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { pressedState } from "../lib/accessibility";
import { authClient } from "../lib/auth";
import { dueLabel, repeatLabel, timeLabel } from "../lib/format";
import { fingerMoved, swipeActions } from "../lib/swipe";
import { iconUri, symbolFor } from "../lib/symbols";
import { radius, space, useColors } from "../lib/theme";
import { useHoldReminders } from "../lib/ticks";
import { SwipeRow } from "./swipe-row";
import { Text } from "./text";

/** react-native-web adds `hovered` to Pressable's style callback; the native types leave it out. */
export type HoverState = { pressed: boolean; hovered?: boolean };

export type IconName = React.ComponentProps<typeof Feather>["name"];

export function Icon({ name, size = 18, color }: { name: IconName; size?: number; color?: string }) {
  const colors = useColors();
  return <Feather name={name} size={size} color={color ?? colors.sub} />;
}

/** The Buildpair mark: two rounded shapes side by side, you and the person in your corner. */
export function Mark({ size = 28, light = false }: { size?: number; light?: boolean }) {
  const colors = useColors();
  const w = size * 0.5;
  const h = size * 0.58;
  const r = size * 0.15;
  return (
    <View style={{ width: size, height: size, justifyContent: "center" }}>
      <View
        style={{
          position: "absolute",
          left: size * 0.08,
          width: w,
          height: h,
          borderRadius: r,
          backgroundColor: light ? "#fff" : colors.outline,
        }}
      />
      <View
        style={{
          position: "absolute",
          left: size * 0.42,
          width: w,
          height: h,
          borderRadius: r,
          borderWidth: size * 0.1,
          borderColor: light ? "#fff" : colors.ink,
        }}
      />
    </View>
  );
}

export function Wordmark({ size = 20 }: { size?: number }) {
  const colors = useColors();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: size * 0.35 }}>
      <Mark size={size * 1.25} />
      <Text style={{ fontSize: size, fontWeight: "800", letterSpacing: -0.6, color: colors.ink }}>
        Buildpair
      </Text>
    </View>
  );
}

/** The border of a face or tile: a little thinner when it is small. */
const edge = (size: number) => (size >= 28 ? 2 : 1.5);

/**
 * A person: a soft square with their initial. You are solid blue, everyone else is outlined. That is the mark
 * (you and the person in your corner), so a face says who is who without a color for each person.
 */
export function Avatar({
  id,
  name,
  size = 28,
  online,
}: {
  id: string;
  name: string;
  size?: number;
  online?: boolean;
}) {
  const colors = useColors();
  const { data: session } = authClient.useSession();
  const mine = Boolean(session) && session?.user.id === id;
  return (
    <View>
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size * radius.square,
          borderWidth: edge(size),
          borderColor: mine ? colors.solid : colors.outline,
          backgroundColor: mine ? colors.solid : colors.card,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ color: mine ? "#fff" : colors.blueText, fontWeight: "800", fontSize: size * 0.42 }}>
          {(name.trim()[0] ?? "?").toUpperCase()}
        </Text>
      </View>
      {online ? (
        // A solid dot with a ring in the page color, so it shows on a solid face too. It is a shape at the
        // corner, so it does not depend on a color of its own. The dot has a label for screen readers.
        <View
          accessible
          accessibilityLabel="Online now"
          style={{
            position: "absolute",
            right: -3,
            bottom: -3,
            width: Math.max(10, size * 0.38),
            height: Math.max(10, size * 0.38),
            borderRadius: size,
            backgroundColor: colors.solid,
            borderWidth: 2,
            borderColor: colors.bg,
          }}
        />
      ) : null}
    </View>
  );
}

/** Overlapping faces of the people in a space, like the two shapes of the mark. */
export function Faces({
  people,
  size = 22,
  max = 4,
}: {
  people: { id: string; name: string }[];
  size?: number;
  max?: number;
}) {
  return (
    <View style={{ flexDirection: "row" }}>
      {people.slice(0, max).map((p, i) => (
        <View key={p.id} style={{ marginLeft: i === 0 ? 0 : -size * 0.24 }}>
          <Avatar id={p.id} name={p.name} size={size} />
        </View>
      ))}
    </View>
  );
}

/** The squares of people who cheered a finished item, overlapping each other. Several show, then "+N". */
export function CheerSquares(props: {
  people: { id: string; name: string }[];
  size: number;
  /** How far each square tucks under the one before it. */
  overlap: number;
  max?: number;
}) {
  const colors = useColors();
  const max = props.max ?? 3;
  const shown = props.people.slice(0, max);
  const more = props.people.length - shown.length;
  return (
    <View
      accessible
      accessibilityLabel={`Cheered by ${props.people.map((p) => p.name).join(", ")}`}
      style={{ flexDirection: "row", alignItems: "center" }}
    >
      {shown.map((p, i) => (
        <View key={p.id} style={{ marginLeft: i === 0 ? 0 : -props.overlap }}>
          <Avatar id={p.id} name={p.name} size={props.size} />
        </View>
      ))}
      {more > 0 ? (
        <Text style={{ marginLeft: 4, fontSize: 12, fontWeight: "700", color: colors.sub }}>+{more}</Text>
      ) : null}
    </View>
  );
}

/**
 * A space: a pale soft square with its symbol in deep blue, one of the twenty icons or an emoji. A space whose
 * owner picked nothing wears an icon worked out from its ID, so it looks the same to everyone. The tile is
 * decoration (the space's name is always beside it), so screen readers skip it.
 */
export function SpaceTile({
  id,
  symbol,
  size = 40,
}: {
  id: string;
  symbol?: SpaceSymbol | null;
  size?: number;
}) {
  const colors = useColors();
  const shown = symbolFor(id, symbol);
  return (
    <View
      aria-hidden
      importantForAccessibility="no-hide-descendants"
      style={{
        width: size,
        height: size,
        borderRadius: size * radius.square,
        backgroundColor: colors.tile,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {shown.kind === "icon" ? (
        <ExpoImage
          source={{ uri: iconUri(shown.name, colors.deep) }}
          contentFit="contain"
          transition={0}
          accessible={false}
          style={{ width: size * 0.62, height: size * 0.62 }}
        />
      ) : (
        <Text
          numberOfLines={1}
          style={{
            fontSize: size * 0.54,
            lineHeight: size * 0.7,
            textAlign: "center",
            // The emoji keeps its own colors in both themes.
            color: colors.deep,
          }}
        >
          {shown.value}
        </Text>
      )}
    </View>
  );
}

/** A collapsible section header with an arrow, like "In this space" or a space's group on Today. */
export function SectionHeader({
  open,
  onToggle,
  children,
  right,
  arrow = true,
}: {
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
  right?: ReactNode;
  /** Draw the arrow. A space's group on Today has none (the canvas); tapping its name still folds it. */
  arrow?: boolean;
}) {
  const colors = useColors();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <Pressable
        onPress={onToggle}
        accessibilityRole="button"
        aria-expanded={open}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          flex: 1,
          minWidth: 0,
          minHeight: 44,
        }}
      >
        {arrow ? (
          <Icon name={open ? "chevron-down" : "chevron-right"} size={14} color={colors.faint} />
        ) : null}
        {children}
      </Pressable>
      {right}
    </View>
  );
}

/**
 * The tick box: a soft square. Tapping a ticked one takes the tick back, so a mis-tap is one tap to fix. A faint check
 * shows on hover (web), and a tick gives a small pop. "Won't do" shows a dash instead of a check.
 */
function Circle(props: {
  done: boolean;
  wont: boolean;
  disabled?: boolean;
  label: string;
  onPress: () => void;
}) {
  const colors = useColors();
  const scale = useRef(new Animated.Value(1)).current;
  const press = () => {
    if (!props.done)
      Animated.sequence([
        Animated.timing(scale, { toValue: 1.25, duration: 90, useNativeDriver: true }),
        Animated.spring(scale, { toValue: 1, friction: 4, useNativeDriver: true }),
      ]).start();
    props.onPress();
  };
  return (
    <Pressable
      onPress={press}
      disabled={props.disabled}
      accessibilityRole="checkbox"
      aria-checked={props.done}
      aria-disabled={props.disabled}
      accessibilityLabel={props.label}
      hitSlop={10}
    >
      {({ hovered }: HoverState) => (
        <Animated.View
          style={{
            width: 24,
            height: 24,
            borderRadius: radius.box,
            borderWidth: 2,
            borderColor: props.done
              ? props.wont
                ? colors.control
                : colors.solid
              : hovered && !props.disabled
                ? colors.outline
                : colors.control,
            backgroundColor: props.done ? (props.wont ? colors.control : colors.solid) : "transparent",
            alignItems: "center",
            justifyContent: "center",
            opacity: props.disabled && !props.done ? 0.5 : 1,
            transform: [{ scale }],
          }}
        >
          {props.done ? (
            <Icon name={props.wont ? "minus" : "check"} size={14} color="#fff" />
          ) : hovered && !props.disabled ? (
            <Icon name="check" size={13} color={colors.outline} />
          ) : null}
        </Animated.View>
      )}
    </Pressable>
  );
}

/** One to-do, habit or goal: the box ticks it (or takes the tick back), the rest shows what and when. */
export function ItemRow({
  item,
  onToggle,
  meta,
  today,
  onOpen,
  readOnly,
  selection,
  quietToday,
  swipe,
  cheers,
  pastWeekday,
  noHabitTag,
  noRepeatIcon,
}: {
  item: Item;
  onToggle: () => void;
  meta?: string;
  today: string;
  /** Opens the item's details and actions. */
  onOpen?: () => void;
  /** Show the item without letting it be ticked (someone else's, or under a closed goal). */
  readOnly?: boolean;
  /** Leave out "Today" as the due day (the list is Today). */
  quietToday?: boolean;
  /** A late date within the last week reads as its weekday ("Wed"). Only Today's overdue block asks for it. */
  pastWeekday?: boolean;
  /** The line under the title already says "Habit", so leave off the tag. */
  noHabitTag?: boolean;
  /** The line under the title already says how it repeats, so leave off the icon. */
  noRepeatIcon?: boolean;
  /** People who high fived it: their squares tuck in over the tick. */
  cheers?: { id: string; name: string }[];
  /**
   * Selecting several items: press and hold starts it (`onSelect`); while `active`, a tap selects
   * instead of opening. Leave out `onSelect` for items that can't be selected.
   */
  selection?: {
    active: boolean;
    selected: boolean;
    onSelect?: () => void;
    /** A right-click on the row (wide screens on the web). */
    onMenu?: (e: { clientX: number; clientY: number; preventDefault: () => void }) => void;
  };
  /**
   * Lets a touch screen swipe the row: right finishes it (like the circle), left shows Reschedule and
   * Delete. Leave out where the sheet isn't reachable, or for rows that aren't yours to change.
   */
  swipe?: {
    userId: string;
    onReschedule: () => void;
    onDelete: () => void;
    /** What the row sits on, if not the page (it needs an opaque background while it slides). */
    background?: string;
  };
}) {
  const colors = useColors();
  // A habit counts as done for the day once it's checked off today.
  // Habits and repeating to-dos count as done for the day once they're ticked today.
  const done =
    item.status === "done" ||
    ((item.kind === "habit" || Boolean(item.repeat)) && item.doneOn.includes(today));
  const closed = item.status !== "open";
  // On a list that's already "today", a bare "Today" says nothing (a time still shows).
  // Today's rows say "2:00 PM", not "Today 2:00 PM".
  const due = !item.dueOn
    ? null
    : quietToday && item.dueOn === today
      ? item.dueTime
        ? { text: timeLabel(item.dueTime), late: false }
        : null
      : dueLabel(item.dueOn, today, item.dueTime, { pastWeekday });
  const selecting = selection?.active ?? false;
  const picked = selection?.selected ?? false;
  const canPick = Boolean(selection?.onSelect);
  // The same while selecting (SwipeRow is told to keep still then). Taking the row out of SwipeRow would
  // rebuild it under the finger that is holding it, and lifting that finger would unselect it.
  const swipeOffer = swipe
    ? swipeActions({ item, userId: swipe.userId, today, readOnly: Boolean(readOnly) })
    : null;
  const row = (
    <View
      // The web reads this; React Native's types don't list it.
      {...({ onContextMenu: selection?.onMenu } as object)}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        paddingVertical: 4,
        minHeight: 52,
        paddingHorizontal: selecting ? space.sm : 0,
        marginHorizontal: selecting ? -space.sm : 0,
        borderRadius: selecting ? radius.chip : 0,
        backgroundColor: picked ? colors.tint : "transparent",
      }}
    >
      {selecting ? (
        <Pressable
          onPress={selection?.onSelect}
          disabled={!canPick}
          accessibilityRole="checkbox"
          aria-checked={picked}
          aria-disabled={!canPick}
          accessibilityLabel={`Select ${item.title}`}
          hitSlop={8}
          style={{
            width: 24,
            height: 24,
            borderRadius: radius.box,
            borderWidth: 2,
            borderColor: picked ? colors.solid : canPick ? colors.control : colors.line,
            backgroundColor: picked ? colors.solid : "transparent",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {picked ? <Icon name="check" size={14} color="#fff" /> : null}
        </Pressable>
      ) : (
        <Circle
          done={done || closed}
          wont={item.status === "wont"}
          onPress={onToggle}
          disabled={readOnly}
          label={done || closed ? `Mark ${item.title} not done` : `Mark ${item.title} done`}
        />
      )}
      {!selecting && cheers?.length ? (
        // The row's gap would push them off the tick, so they pull back over its edge.
        <View style={{ marginLeft: -17 }}>
          <CheerSquares people={cheers} size={24} overlap={8} max={2} />
        </View>
      ) : null}
      <Pressable
        onPress={selecting ? selection?.onSelect : onOpen}
        onLongPress={!selecting && canPick ? () => !fingerMoved() && selection?.onSelect?.() : undefined}
        delayLongPress={350}
        disabled={selecting ? !canPick : !onOpen && !canPick}
        accessibilityRole="button"
        {...pressedState(selecting ? picked : undefined)}
        accessibilityLabel={selecting ? `Select ${item.title}` : `Open ${item.title}`}
        accessibilityHint={!selecting && canPick ? "Press and hold to select several" : undefined}
        style={{ flex: 1, minWidth: 0, minHeight: 44, justifyContent: "center", gap: 2 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            style={{
              fontSize: 17,
              color: done || closed ? colors.sub : colors.ink,
              textDecorationLine: done || closed ? "line-through" : "none",
              flexShrink: 1,
            }}
          >
            {item.title}
          </Text>
          {/* A habit's line under the title already starts with "Habit", so it needs no tag there. */}
          {item.kind !== "todo" && !(item.kind === "habit" && noHabitTag) ? (
            <Tag>{item.kind === "habit" ? "Habit" : "Goal"}</Tag>
          ) : null}
          {item.visibility === "owner" ? (
            <View accessible accessibilityLabel="Only you can see this">
              <Icon name="lock" size={12} color={colors.faint} />
            </View>
          ) : null}
          {item.repeat && !noRepeatIcon ? (
            <View accessible accessibilityLabel={repeatLabel(item.repeat)}>
              <Icon name="repeat" size={12} color={colors.faint} />
            </View>
          ) : null}
          {item.notes ? (
            <View accessible accessibilityLabel="Has notes">
              <Icon name="file-text" size={12} color={colors.faint} />
            </View>
          ) : null}
        </View>
        {meta || item.status === "wont" ? (
          <Text style={{ fontSize: 14, color: colors.sub }}>
            {item.status === "wont" ? "Won't do" : meta}
          </Text>
        ) : null}
      </Pressable>
      {due && !closed ? (
        // Overdue is bold, not red: red stays for errors and deleting.
        <Text
          style={{
            fontSize: 15,
            flexShrink: 0,
            color: due.late && !done ? colors.ink : colors.sub,
            fontWeight: due.late && !done ? "700" : "400",
          }}
        >
          {done && item.repeat ? (due.text === "Tomorrow" ? "Again tomorrow" : `Next ${due.text}`) : due.text}
        </Text>
      ) : null}
    </View>
  );
  return swipe && swipeOffer ? (
    <SwipeRow
      actions={swipeOffer}
      still={selecting}
      label={item.title}
      onFinish={onToggle}
      onReschedule={swipe.onReschedule}
      onDelete={swipe.onDelete}
      background={swipe.background}
    >
      {row}
    </SwipeRow>
  ) : (
    row
  );
}

export function Tag({ children, tone = "plain" }: { children: ReactNode; tone?: "plain" | "blue" }) {
  const colors = useColors();
  return (
    <View
      style={{
        borderRadius: 5,
        paddingHorizontal: 6,
        paddingVertical: 1,
        backgroundColor: tone === "blue" ? colors.tint : colors.surface,
        borderWidth: 1,
        borderColor: tone === "blue" ? colors.tint : colors.line,
      }}
    >
      <Text style={{ fontSize: 11, fontWeight: "600", color: tone === "blue" ? colors.deep : colors.sub }}>
        {children}
      </Text>
    </View>
  );
}

export function Card({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  const colors = useColors();
  return (
    <View
      style={[
        {
          borderWidth: 1,
          borderColor: colors.line,
          borderRadius: radius.card,
          paddingHorizontal: space.lg,
          paddingVertical: space.lg,
          backgroundColor: colors.card,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

/**
 * A block on a page: Today's overdue block and the notes' cards in the same quiet tint, with no border.
 * Forms, listings and account sections sit in it. (`Card`, with its border, is left for Today's first-run card.)
 */
export function Block({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  const colors = useColors();
  return (
    <View
      style={[
        {
          backgroundColor: colors.block,
          borderRadius: radius.block,
          paddingHorizontal: 18,
          paddingVertical: 16,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

/** A pull-up sheet on phones; a centered dialog on wide screens. What doesn't fit the screen scrolls. */
export function Sheet({
  visible,
  onClose,
  title,
  children,
  footer,
  wide,
  habit = false,
  drawn = false,
}: {
  visible: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  /** Stays in sight under what scrolls (the button that finishes a long form). */
  footer?: ReactNode;
  wide: boolean;
  /** A habit's sheet: `drawn`, and always as tall as its frame. */
  habit?: boolean;
  /** The body draws its own heading, in an approved frame's spacing and width, with no handle. */
  drawn?: boolean;
}) {
  const colors = useColors();
  const own = habit || drawn;
  const side = own ? (wide ? 26 : 18) : space.xl;
  const insets = useSafeAreaInsets();
  // Earlier screens stay mounted under this one, and a sheet left open there covers nothing here.
  useHoldReminders(useIsFocused() && visible);
  // The same sheet can go on to another step (an item, then Edit), which starts at its top.
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new title is a new step.
  useEffect(() => scroll.current?.scrollTo({ y: 0, animated: false }), [title]);
  return (
    <Modal visible={visible} transparent animationType={wide ? "fade" : "slide"} onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
        <View
          style={{
            flex: 1,
            justifyContent: wide ? "center" : "flex-end",
            alignItems: wide ? "center" : "stretch",
          }}
        >
          {/* The backdrop sits behind the sheet, not around it, so clicks inside (on a field, say) never close it. */}
          <Pressable
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Close"
            style={[StyleSheet.absoluteFill, { backgroundColor: "rgba(15, 20, 35, 0.35)" }]}
          />
          <View
            style={{
              backgroundColor: colors.card,
              borderRadius: radius.sheet,
              borderBottomLeftRadius: wide ? radius.sheet : 0,
              borderBottomRightRadius: wide ? radius.sheet : 0,
              paddingHorizontal: side,
              paddingTop: own ? (wide ? 22 : 18) : space.xl,
              paddingBottom: (own ? (wide ? 26 : 30) : space.xl) + (wide ? 0 : insets.bottom),
              gap: space.lg,
              width: wide ? (own ? 520 : 460) : "100%",
              // Keep the extra controls below the approved habit frame, within the same scroll.
              height: habit ? 642 : undefined,
              maxHeight: "94%",
            }}
          >
            {!wide && !own ? (
              <View
                style={{
                  alignSelf: "center",
                  width: 36,
                  height: 4,
                  borderRadius: 2,
                  backgroundColor: colors.line,
                }}
              />
            ) : null}
            {!own ? (
              <Text style={{ fontSize: 20, fontWeight: "800", color: colors.ink, letterSpacing: -0.4 }}>
                {title}
              </Text>
            ) : null}
            <ScrollView
              ref={scroll}
              keyboardShouldPersistTaps="handled"
              // Out to the sheet's edges and back in, so nothing (a focus ring, say) is cut off at the sides.
              style={{ flexGrow: 0, flexShrink: 1, marginHorizontal: -side }}
              contentContainerStyle={{
                gap: space.lg,
                paddingHorizontal: side,
                paddingVertical: own ? 0 : 2,
              }}
            >
              {children}
            </ScrollView>
            {footer}
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

/** The heading of a `drawn` sheet, with its way out. */
export function SheetTitle({ title, onClose }: { title: string; onClose: () => void }) {
  const colors = useColors();
  return (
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
        {title}
      </Text>
      <Pressable
        onPress={onClose}
        accessibilityRole="button"
        accessibilityLabel="Close"
        style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name="x" size={22} color={colors.ink} />
      </Pressable>
    </View>
  );
}

export function ChipRow({ label, children }: { label: string; children: ReactNode }) {
  const colors = useColors();
  return (
    <View style={{ gap: space.sm }}>
      <Text style={{ fontSize: 12, fontWeight: "600", color: colors.sub }}>{label}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>{children}</View>
    </View>
  );
}

export function Chip({
  on,
  onPress,
  children,
  leading,
  multiple = false,
}: {
  on: boolean;
  onPress: () => void;
  children: string;
  leading?: ReactNode;
  multiple?: boolean;
}) {
  const colors = useColors();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole={multiple ? "checkbox" : "radio"}
      aria-checked={on}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: on ? colors.outline : colors.line,
        backgroundColor: on ? colors.tint : colors.card,
      }}
    >
      {leading}
      <Text style={{ fontSize: 13, fontWeight: "600", color: on ? colors.deep : colors.sub }}>
        {children}
      </Text>
    </Pressable>
  );
}

/** "‹ Back" at the top of a screen on a phone. The same on every screen that has one. */
export function BackLink() {
  const colors = useColors();
  return (
    <Pressable
      onPress={() => (router.canGoBack() ? router.back() : router.replace("/"))}
      accessibilityRole="button"
      accessibilityLabel="Back"
      hitSlop={10}
      style={{ flexDirection: "row", alignItems: "center", alignSelf: "flex-start", minHeight: 44 }}
    >
      <Icon name="chevron-left" size={20} color={colors.sub} />
      <Text style={{ fontSize: 15, color: colors.sub }}>Back</Text>
    </Pressable>
  );
}

/** A small blue dot: something new in this space. */
export function UnreadDot({ label = "New messages" }: { label?: string }) {
  const colors = useColors();
  return (
    <View
      accessible
      accessibilityLabel={label}
      style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.solid }}
    />
  );
}

/**
 * Shown while we don't know who the person blocked: other people are left out until we do. It says why, and
 * what to do when the answer doesn't come.
 */
export function BlockedNotice() {
  const colors = useColors();
  return (
    <Text style={{ fontSize: 14, color: colors.sub, lineHeight: 20 }}>
      Other people are hidden while we check who you've blocked. If this stays, check your connection and open
      the app again.
    </Text>
  );
}
