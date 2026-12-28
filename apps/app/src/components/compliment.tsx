import type { SpaceState } from "@buildpair/domain";
import { useIsFocused } from "expo-router";
import { useCallback, useEffect, useEffectEvent, useMemo, useState } from "react";
import { AppState, Pressable, View } from "react-native";
import { pressedState } from "../lib/accessibility";
import { type ComplimentTag, drawnPerson, getProfile, setCompliment } from "../lib/api";
import type { Row } from "../lib/chat";
import { availableTags, canAsk, type Prompt, promptKey, reachedGoal, supporter } from "../lib/compliment";
import { kvStorage } from "../lib/storage";
import { useColors } from "../lib/theme";
import { Avatar } from "./kit";
import { COMPLIMENT_LABELS } from "./profile-summary";
import { Text } from "./text";

type Offer = { prompt: Prompt; tags: ComplimentTag[]; account: string };

async function offer(account: string, line: string, person: string, cancelled: () => boolean) {
  const key = promptKey(account);
  const read = async (): Promise<Prompt | null> => JSON.parse((await kvStorage.get(key)) ?? "null");
  if (!canAsk(await read(), line, Date.now()) || cancelled()) return;
  const profile = await getProfile(person);
  const tags = availableTags(COMPLIMENT_LABELS, profile.mine);
  if (!tags.length || cancelled()) return;
  // Another space may have shown a question while the profile was on its way.
  const last = await read();
  if (cancelled() || drawnPerson() !== account || !canAsk(last, line, Date.now())) return;
  if (last?.line === line && last.person !== person) return;
  const prompt = last?.line === line ? last : { line, person, shown: Date.now(), closed: false };
  if (prompt !== last) {
    const value = JSON.stringify(prompt);
    await kvStorage.set(key, value);
    // A private window can silently refuse a write.
    if ((await kvStorage.get(key)) !== value) return;
  }
  return { prompt, tags, account };
}

export function useCompliment(props: {
  view: SpaceState;
  userId: string;
  blocked: ReadonlySet<string>;
  blocksKnown: boolean;
  loaded: boolean;
  readOnly?: boolean;
  wide: boolean;
}) {
  const { view, userId, blocked } = props;
  const focused = useIsFocused();
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => setForeground(state === "active"));
    return () => subscription.remove();
  }, []);
  const [bottom, setBottom] = useState(true);
  const [visible, setVisible] = useState<string[]>([]);
  const [active, setActive] = useState<Offer>();
  // The inverted list mounts rows well beyond the screen. Don't insert anything while reading back.
  const onViewableItemsChanged = useCallback(({ viewableItems }: { viewableItems: { item: Row }[] }) => {
    const ids = viewableItems.flatMap(({ item }) =>
      item.kind === "message" && item.message.kind === "completion" ? [item.message.id] : [],
    );
    setVisible((previous) =>
      previous.length === ids.length && ids.every((id, i) => id === previous[i]) ? previous : ids,
    );
  }, []);
  const ready = props.loaded && props.blocksKnown && !props.readOnly && focused;
  const current = active?.account === userId ? active : undefined;
  const line = useMemo(
    () =>
      ready && (current || (bottom && foreground && visible.length))
        ? view.messages.findLast(
            (m) =>
              (current ? current.prompt.line === m.id : visible.includes(m.id)) &&
              reachedGoal(view, m, userId, Date.now()),
          )
        : undefined,
    [ready, current, bottom, foreground, visible, view, userId],
  );
  const goal = line?.itemId && view.items[line.itemId];
  const since = goal ? goal.createdAt : undefined;
  const person = useMemo(
    () => current?.prompt.person ?? (since ? supporter(view, userId, blocked, since) : undefined),
    [current, since, view, userId, blocked],
  );
  const member = person && !blocked.has(person) ? view.members[person] : undefined;
  const id = line?.id;
  useEffect(() => {
    if (!id || !person || !member) {
      setActive(undefined);
      return;
    }
    if (current) return;
    let cancelled = false;
    offer(userId, id, person, () => cancelled)
      .then((result) => {
        if (!cancelled) setActive(result);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [current, id, member, person, userId]);

  return {
    onViewableItemsChanged,
    setBottom,
    id,
    card:
      current && !current.prompt.closed && member && id ? (
        <Compliment
          key={id}
          onClose={() => setActive({ ...current, prompt: { ...current.prompt, closed: true } })}
          offer={current}
          name={member.name}
          wide={props.wide}
        />
      ) : null,
  };
}

function Compliment({
  offer,
  name,
  wide,
  onClose,
}: {
  onClose: () => void;
  offer: Offer;
  name: string;
  wide: boolean;
}) {
  const colors = useColors();
  const { prompt, tags, account } = offer;
  const [choice, choose] = useState<ComplimentTag>();
  const [state, setState] = useState<"open" | "sending" | "sent" | "failed">("open");
  const busy = state === "sending";
  const dismiss = useEffectEvent(onClose);
  useEffect(() => {
    if (state !== "sent") return;
    const timer = setTimeout(() => dismiss(), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  function close(sent: boolean) {
    if (sent) setState("sent");
    else onClose();
    if (drawnPerson() === account)
      kvStorage.set(promptKey(account), JSON.stringify({ ...prompt, closed: true })).catch(() => undefined);
  }
  async function give() {
    if (!choice || busy || drawnPerson() !== account) return;
    setState("sending");
    try {
      await setCompliment(prompt.person, choice, true);
      close(true);
    } catch {
      setState("failed");
    }
  }
  const title = `${name} was here for this one`;
  return (
    <View
      role="group"
      accessibilityLabel={title}
      style={{
        marginTop: 16,
        ...(wide ? { width: "100%", maxWidth: 740, alignSelf: "center" } : { marginHorizontal: 14 }),
        padding: 16,
        gap: 12,
        backgroundColor: colors.surface,
        borderRadius: 18,
      }}
    >
      {state === "sent" ? (
        <Text accessibilityLiveRegion="polite" style={{ color: colors.noteInk, fontSize: 14 }}>
          Compliment sent to {name}.
        </Text>
      ) : (
        <>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <Avatar id={prompt.person} name={name} size={40} />
            <View style={{ flex: 1 }}>
              <Text style={{ color: colors.ink, fontSize: 17, lineHeight: 17 * 1.4, fontWeight: "700" }}>
                {title}
              </Text>
              <Text style={{ color: colors.noteInk, fontSize: 14, lineHeight: 14 * 1.4 }}>
                What did {name} do well? Only you see this question.
              </Text>
            </View>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {tags.map((tag) => {
              const on = choice === tag;
              return (
                <Pressable
                  key={tag}
                  accessibilityRole="button"
                  {...pressedState(on)}
                  disabled={busy}
                  onPress={() => {
                    choose(on ? undefined : tag);
                    setState("open");
                  }}
                  style={{
                    minHeight: 44,
                    justifyContent: "center",
                    paddingHorizontal: 14,
                    borderRadius: 12,
                    borderWidth: 1.5,
                    borderColor: on ? colors.outline : colors.control,
                    backgroundColor: on ? colors.tile : colors.card,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 15,
                      lineHeight: 21,
                      fontWeight: "600",
                      color: on ? colors.deep : colors.ink,
                    }}
                  >
                    {COMPLIMENT_LABELS[tag]}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {state === "failed" ? (
            <Text role="alert" style={{ color: colors.danger }}>
              Couldn't send the compliment. Check your connection and try again.
            </Text>
          ) : null}
          <View style={{ flexDirection: "row", gap: 10 }}>
            <Pressable
              accessibilityRole="button"
              disabled={!choice || busy}
              onPress={give}
              style={{
                flexShrink: 1,
                minHeight: 44,
                justifyContent: "center",
                paddingHorizontal: 16,
                borderRadius: 12,
                backgroundColor: colors.solid,
                opacity: !choice || busy ? 0.5 : 1,
              }}
            >
              <Text style={{ fontSize: 15, lineHeight: 21, fontWeight: "700", color: colors.onSolid }}>
                Give to {name}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => close(false)}
              style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 10 }}
            >
              <Text style={{ fontSize: 15, lineHeight: 21, fontWeight: "700", color: colors.blueText }}>
                Not now
              </Text>
            </Pressable>
          </View>
        </>
      )}
    </View>
  );
}
