import { newId } from "@buildpair/domain";
import type { Item } from "@buildpair/protocol";
import type { Change } from "@buildpair/sync";
import { useIsFocused } from "expo-router";
import { useRef, useState } from "react";
import { Platform, Pressable, useWindowDimensions, View } from "react-native";
import { moveItem } from "../lib/api";
import { notesOnTheWay } from "../lib/notes";
import {
  allowed,
  duplicate,
  movable,
  moveAll,
  type Outcome,
  type Picked,
  updateBlock,
} from "../lib/selection-actions";
import { useShortcuts } from "../lib/shortcuts";
import { useSpaces } from "../lib/spaces";
import { touching } from "../lib/swipe";
import { radius, space, useColors } from "../lib/theme";
import { deleteLater, isTicked, notify, useHidden } from "../lib/ticks";
import { getSync } from "../lib/use-space";
import { ContextMenu } from "./context-menu";
import { MoveList, PromptBox, WAIT_NOTES } from "./item-sheet";
import { Icon, Sheet } from "./kit";
import { NO_SCHEDULE, type Schedule, SchedulePanel } from "./schedule";
import { useWide } from "./shell";
import { Text } from "./text";
import { Button } from "./ui";

/** A right-click, as much of it as is used. */
type MenuClick = { clientX: number; clientY: number; preventDefault: () => void };

/**
 * Which items are selected. Selecting starts with a press and hold, or on wide screens the Select button,
 * X or a right-click, which also opens the menu (`menu` is where).
 */
export function useSelection() {
  const [active, setActive] = useState(false);
  const [picked, setPicked] = useState<Record<string, Picked>>({});
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const wide = useWide();
  const openMenu = (p: Picked, e: MenuClick) => {
    // A long press on a touch screen sends the same event. It keeps what it did before.
    if (touching()) return;
    e.preventDefault();
    setActive(true);
    // A selected row keeps the whole selection; any other becomes the selection by itself.
    setPicked((current) => (current[p.item.id] ? current : { [p.item.id]: p }));
    setMenu({ x: e.clientX, y: e.clientY });
  };
  const toggle = (p: Picked) => {
    setActive(true);
    setPicked((current) => {
      const next = { ...current };
      if (next[p.item.id]) delete next[p.item.id];
      else next[p.item.id] = p;
      return next;
    });
  };
  const clear = () => {
    setActive(false);
    setPicked({});
    setMenu(null);
  };
  /** Take these out of the selection, keeping the rest. */
  const drop = (ids: string[]) =>
    setPicked((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !ids.includes(id))));
  /** Row props for one item. Only your own open items can be selected. */
  const rowProps = (item: Item, spaceId: string, userId: string) => {
    const mine = item.ownerId === userId && item.status === "open";
    return {
      active,
      selected: Boolean(picked[item.id]),
      onSelect: mine ? () => toggle({ item, spaceId }) : undefined,
      onMenu:
        mine && wide && Platform.OS === "web" ? (e: MenuClick) => openMenu({ item, spaceId }, e) : undefined,
    };
  };
  const closeMenu = () => setMenu(null);
  const start = () => setActive(true);
  return { active, start, picked: Object.values(picked), rowProps, clear, drop, menu, closeMenu };
}

/**
 * The bar shown while selecting. Every action applies to each selected item that allows it, except Update,
 * which takes exactly one. Phones show four and the rest behind •••. `apply` returns why a change didn't
 * happen, or null.
 */
export function SelectionBar(props: {
  picked: Picked[];
  today: string;
  wide: boolean;
  onClear: () => void;
  apply: (spaceId: string, change: Change) => string | null;
  userId: string;
  /** A space's items as they are now. */
  itemsOf: (spaceId: string) => Record<string, Item> | undefined;
  /** Unpick the items that went through when others didn't, so trying again doesn't repeat them. */
  onDrop: (ids: string[]) => void;
  /** Where the right-click menu is open, if it is. */
  menu: { x: number; y: number } | null;
  onCloseMenu: () => void;
}) {
  const colors = useColors();
  const { picked, today } = props;
  const [open, setOpen] = useState<null | "more" | "reschedule" | "move" | "update">(null);
  const [update, setUpdate] = useState("");
  // The open sheet's own problem; the bar's is `problem`.
  const [sheetProblem, setSheetProblem] = useState("");
  const [moving, setMoving] = useState(false);
  const moveIds = useRef<Record<string, string>>({});
  const { spaces } = useSpaces();
  const hidden = useHidden();
  const [problem, setProblem] = useState("");
  const n = picked.length;
  // The narrowest wide screens have no room for the letter hints beside seven actions. The keys still work.
  const hints = useWindowDimensions().width >= 960;
  const dated = picked.filter((p) => p.item.kind !== "habit");
  const skippable = picked.filter((p) => p.item.kind !== "goal");
  const noUpdate = updateBlock(picked);
  const can = allowed(picked);
  // An earlier screen stays mounted under this one, and its selection must not answer keys from there.
  const focused = useIsFocused();
  const show = (next: typeof open) => {
    setSheetProblem("");
    // A draft left behind must not end up on whichever item is picked next.
    setUpdate("");
    setOpen(next);
  };

  /** After Duplicate or Move: stop selecting, or keep what didn't go through and say why. */
  const settle = ({ done, failed, problem }: Outcome, did: string, couldNot: string) => {
    if (!problem) {
      setProblem("");
      return props.onClear();
    }
    props.onDrop(done);
    // Nothing failed outright when only a goal's step did, so the reason stands alone.
    setProblem(
      failed && done.length
        ? `${done.length} ${did}. ${failed} couldn't be ${couldNot}. ${problem}`
        : problem,
    );
  };
  const copy = () => {
    const result = duplicate(picked, {
      userId: props.userId,
      itemsOf: props.itemsOf,
      hidden,
      apply: props.apply,
      newId,
    });
    setOpen(null);
    settle(result, "duplicated", "duplicated");
    const { copies, done } = result;
    if (!copies.length) return;
    notify(done.length === 1 ? "Duplicated" : `${done.length} duplicated`, () => {
      // A goal's copy takes its new steps with it.
      const refused = copies
        .map((c) => props.apply(c.spaceId, { type: "item.delete", payload: { itemId: c.itemId } }))
        .find(Boolean);
      if (refused) notify(refused);
    });
  };
  const moveTo = async (toSpaceId: string) => {
    const waiting = movable(picked, toSpaceId).some(({ item, spaceId }) => {
      const pending = getSync(spaceId, props.userId).getSnapshot().pendingIds;
      const steps = Object.values(props.itemsOf(spaceId) ?? {}).filter((i) => i.parentId === item.id);
      return [item, ...steps].some((i) => notesOnTheWay(i.id, pending));
    });
    if (waiting) return setSheetProblem(WAIT_NOTES);
    setSheetProblem("");
    setMoving(true);
    const result = await moveAll(picked, toSpaceId, { moveIds: moveIds.current, move: moveItem, newId });
    setMoving(false);
    setOpen(null);
    settle(result, "moved", "moved");
  };
  const postUpdate = () => {
    const [only] = picked;
    const body = update.trim();
    if (!only || !body) return;
    const refused = props.apply(only.spaceId, {
      type: "item.update",
      payload: { itemId: only.item.id, body },
    });
    if (refused) return setSheetProblem(refused);
    setUpdate("");
    setOpen(null);
    setProblem("");
    props.onClear();
  };

  const run = (targets: Picked[], change: (item: Item) => Change): boolean => {
    const failed = targets
      .map((p) => props.apply(p.spaceId, change(p.item)))
      .filter((reason): reason is string => Boolean(reason));
    if (failed.length) {
      setProblem(
        failed.length === targets.length
          ? (failed[0] ?? "That didn't work.")
          : `${targets.length - failed.length} done. ${failed.length} couldn't be changed. ${failed[0]}`,
      );
      return false;
    }
    setProblem("");
    props.onClear();
    return true;
  };

  const done = () => {
    const unticked = picked.filter((p) => !isTicked(p.item, today));
    if (unticked.length === 0) return props.onClear();
    if (!run(unticked, (item) => ({ type: "item.complete", payload: { itemId: item.id, on: today } })))
      return;
    notify(unticked.length === 1 ? "Done" : `${unticked.length} done`, () => {
      for (const p of unticked)
        props.apply(p.spaceId, { type: "item.reopen", payload: { itemId: p.item.id, on: today } });
    });
  };
  // Sent after the Undo notice, like a single delete.
  const remove = () => {
    // A goal takes its steps with it, so a step whose goal is also picked needs no delete of its own.
    const goals = new Set(picked.map((p) => p.item.id));
    const targets = picked.filter((p) => !p.item.parentId || !goals.has(p.item.parentId));
    deleteLater(
      picked.map((p) => p.item.id),
      picked.length === 1 ? "Deleted" : `${picked.length} deleted`,
      () =>
        targets
          .map((p) => props.apply(p.spaceId, { type: "item.delete", payload: { itemId: p.item.id } }))
          .find(Boolean) ?? null,
    );
    setProblem("");
    props.onClear();
  };
  const skip = () =>
    run(skippable, (item) => ({ type: "item.skip", payload: { itemId: item.id, on: today, reason: null } }));
  const wont = () =>
    run(picked, (item) => ({ type: "item.wont", payload: { itemId: item.id, reason: null } }));
  // Every way to an action closes the right-click menu first.
  const closing = (act: () => void) => () => {
    props.onCloseMenu();
    act();
  };
  // In the menu's order. The bar and the keys use the same entries, so they can't come to differ.
  const actions = {
    done: { label: "Done", hint: "D", enabled: can.done, run: closing(done) },
    skip: { label: "Skip today", hint: "S", enabled: can.skip, run: closing(skip) },
    wont: { label: "Won't do", hint: "W", enabled: can.wont, run: closing(wont) },
    update: { label: "Update", hint: "U", enabled: can.update, run: closing(() => show("update")) },
    move: { label: "Move", hint: "M", enabled: can.move, run: closing(() => show("move")) },
    reschedule: {
      label: "Reschedule",
      hint: "R",
      enabled: can.reschedule,
      run: closing(() => show("reschedule")),
    },
    duplicate: { label: "Duplicate", enabled: can.duplicate, run: closing(copy) },
    delete: { label: "Delete", hint: "⌫", enabled: can.delete, danger: true, run: closing(remove) },
  };
  const key = (a: { enabled: boolean; run: () => void }) => (a.enabled ? a.run : undefined);
  useShortcuts(
    {
      d: key(actions.done),
      s: key(actions.skip),
      w: key(actions.wont),
      u: key(actions.update),
      m: key(actions.move),
      r: key(actions.reschedule),
      Backspace: key(actions.delete),
      Delete: key(actions.delete),
      x: props.onClear,
      // With the menu open, Escape closes it and leaves the selection.
      Escape: props.menu ? props.onCloseMenu : props.onClear,
    },
    // A sheet takes the keys over: Escape closes it and leaves the selection.
    !open && focused,
    Boolean(props.menu),
  );

  const action = (label: string, enabled: boolean, onPress: () => void, key?: string, name?: string) => (
    <Pressable
      key={label}
      onPress={onPress}
      disabled={!enabled}
      accessibilityRole="button"
      accessibilityLabel={name}
      style={({ pressed }) => ({
        paddingHorizontal: props.wide ? space.sm : space.md,
        paddingVertical: 10,
        borderRadius: radius.control,
        backgroundColor: pressed ? "rgba(255,255,255,0.12)" : "transparent",
        opacity: enabled ? 1 : 0.4,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 5 }}>
        <Text style={{ color: "#fff", fontSize: 14, fontWeight: "600" }}>{label}</Text>
        {key && props.wide && hints ? (
          <Text accessibilityElementsHidden style={{ color: "rgba(255,255,255,0.55)", fontSize: 12 }}>
            {key}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
  const move = action("Move", can.move, actions.move.run, "M");
  const more = action("•••", n > 0, () => show("more"), undefined, "More actions");
  const reschedule = actions.reschedule.run;

  return (
    <>
      <View
        style={{
          position: "absolute",
          left: props.wide ? space.xxl : space.md,
          right: props.wide ? undefined : space.md,
          bottom: space.lg,
          maxWidth: 720,
          backgroundColor: colors.bar,
          borderRadius: radius.card,
          paddingVertical: space.sm,
          paddingHorizontal: space.sm,
          gap: 4,
          shadowColor: "#000",
          shadowOpacity: 0.2,
          shadowRadius: 12,
          shadowOffset: { width: 0, height: 4 },
          elevation: 8,
        }}
      >
        {problem ? (
          <Text style={{ color: "#FFC9C4", fontSize: 13, paddingHorizontal: space.sm }}>{problem}</Text>
        ) : null}
        {/* Wide: one row. Phones: the count on top, the actions spread evenly below. */}
        <View
          style={{
            flexDirection: props.wide ? "row" : "column",
            alignItems: props.wide ? "center" : "stretch",
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", flexGrow: props.wide ? 1 : 0 }}>
            <Pressable
              onPress={props.onClear}
              accessibilityRole="button"
              accessibilityLabel="Stop selecting"
              hitSlop={8}
              style={{ padding: space.sm }}
            >
              <Icon name="x" size={18} color="#fff" />
            </Pressable>
            <Text style={{ color: "#fff", fontSize: 14, marginRight: "auto", paddingRight: space.sm }}>
              {n === 0 ? "Select items" : `${n} selected`}
            </Text>
          </View>
          <View style={{ flexDirection: "row", justifyContent: props.wide ? "flex-end" : "space-between" }}>
            {action("Done", can.done, actions.done.run, "D")}
            {action(props.wide ? "Skip today" : "Skip", can.skip, actions.skip.run, "S")}
            {action("Won't do", can.wont, actions.wont.run, "W")}
            {props.wide ? (
              <>
                {action("Update", can.update, actions.update.run, "U", noUpdate ?? undefined)}
                {move}
                {action("Reschedule", can.reschedule, reschedule, "R")}
              </>
            ) : (
              move
            )}
            {more}
          </View>
        </View>
      </View>
      {props.menu && focused ? (
        <ContextMenu
          label={`Actions for ${n} ${n === 1 ? "item" : "items"}`}
          at={props.menu}
          actions={Object.values(actions)}
          onClose={props.onCloseMenu}
        />
      ) : null}
      {open === "reschedule" ? (
        <Reschedule
          count={dated.length}
          skipped={n - dated.length}
          first={dated[0]?.item}
          wide={props.wide}
          onClose={() => setOpen(null)}
          onApply={(s) => {
            setOpen(null);
            run(dated, (item) => ({
              type: "item.edit",
              payload: {
                itemId: item.id,
                dueOn: s.dueOn,
                dueTime: item.kind === "goal" || !s.dueOn ? null : s.dueTime,
              },
            }));
          }}
        />
      ) : null}
      {open === "more" ? (
        <Sheet visible onClose={() => setOpen(null)} title={`${n} selected`} wide={props.wide}>
          {props.wide ? null : (
            <>
              <Button
                label="Update"
                kind="secondary"
                disabled={Boolean(noUpdate)}
                onPress={() => show("update")}
              />
              {noUpdate ? <Text style={{ fontSize: 13, color: colors.sub }}>{noUpdate}</Text> : null}
              <Button label="Reschedule" kind="secondary" disabled={!dated.length} onPress={reschedule} />
            </>
          )}
          <Button label="Duplicate" kind="secondary" onPress={copy} />
          <Button
            label="Delete"
            kind="danger"
            onPress={() => {
              setOpen(null);
              remove();
            }}
          />
        </Sheet>
      ) : null}
      {open === "move" ? (
        // Not closable while items are on their way, so the result has somewhere to be said.
        <Sheet visible onClose={() => (moving ? undefined : setOpen(null))} title="Move to" wide={props.wide}>
          <MoveList
            note="Goals take their steps. Chat lines about shared items stay where they are; private items stay private."
            spaces={(spaces ?? []).filter((sp) => movable(picked, sp.id).length > 0)}
            moving={moving}
            onPick={moveTo}
            onBack={() => setOpen(null)}
            error={sheetProblem}
          />
        </Sheet>
      ) : null}
      {open === "update" && picked[0] ? (
        <Sheet visible onClose={() => setOpen(null)} title="Update" wide={props.wide}>
          <Text style={{ fontSize: 14, color: colors.sub }}>{picked[0].item.title}</Text>
          <PromptBox
            mode="update"
            value={update}
            onChange={setUpdate}
            shared
            error={sheetProblem}
            onBack={() => setOpen(null)}
            onConfirm={postUpdate}
          />
        </Sheet>
      ) : null}
    </>
  );
}

function Reschedule(props: {
  count: number;
  skipped: number;
  first: Item | undefined;
  wide: boolean;
  onClose: () => void;
  onApply: (s: Schedule) => void;
}) {
  const colors = useColors();
  const [value, setValue] = useState<Schedule>(
    props.first ? { ...NO_SCHEDULE, dueOn: props.first.dueOn, dueTime: props.first.dueTime } : NO_SCHEDULE,
  );
  return (
    <Sheet visible onClose={props.onClose} title={`Reschedule ${props.count}`} wide={props.wide}>
      {props.skipped ? (
        <Text style={{ fontSize: 13, color: colors.sub }}>
          {props.skipped === 1 ? "1 habit" : `${props.skipped} habits`} selected too. Habits repeat, so they
          keep their schedule.
        </Text>
      ) : null}
      <SchedulePanel mode="date" value={value} onChange={setValue} noRepeat />
      <Button label="Apply" onPress={() => props.onApply(value)} />
    </Sheet>
  );
}
