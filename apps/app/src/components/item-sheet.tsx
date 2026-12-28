import { newId, type SpaceState } from "@buildpair/domain";
import type { Item, ReminderChoice } from "@buildpair/protocol";
import type { Change } from "@buildpair/sync";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { ApiError, moveItem, type SpaceSummary } from "../lib/api";
import { canChange, visibilityOffer } from "../lib/archived";
import { useBlocked } from "../lib/blocks";
import { dueLabel, personName } from "../lib/format";
import { addedByLine } from "../lib/hold-back";
import {
  leaveStep,
  NOTES_MAX,
  type NotesState,
  settleNotes,
  startNotes,
  startSave,
  trackNotesSave,
} from "../lib/notes";
import { deviceZone, reminderLabel, setReminder, useReminder } from "../lib/reminders";
import { dispatchChange, useSpaces } from "../lib/spaces";
import { radius, space, useColors } from "../lib/theme";
import { deleteItem, skipItem, toggle } from "../lib/ticks";
import { usePendingIds } from "../lib/use-space";
import { HabitDetails } from "./habit-details";
import { ItemRow, Sheet, Tag } from "./kit";
import { type Schedule, SchedulePanel } from "./schedule";
import { Text, TextInput } from "./text";
import { Button, ErrorText } from "./ui";

const CHOOSE_NOTES =
  "The notes were changed somewhere else while you were typing. Choose which to keep first.";
export const WAIT_NOTES = "Your latest notes are still being saved. Try again in a moment.";
const NOT_SAVED_NOTES =
  "These notes couldn't be saved. What you typed is still here, and it saves again when you tap away.";

type Mode = null | "skip" | "wont" | "update" | "edit" | "move";

type Prompt = Exclude<Mode, null | "edit" | "move">;

// `max` is what the command takes, so a long paste is cut in the box instead of failing when sent.
const PROMPTS: Record<Prompt, { placeholder: string; confirm: string; optional: boolean; max: number }> = {
  skip: { placeholder: "Add a reason (optional)", confirm: "Skip today", optional: true, max: 500 },
  wont: { placeholder: "Add a reason (optional)", confirm: "Won't do it", optional: true, max: 500 },
  update: { placeholder: "How's it going?", confirm: "Post to the chat", optional: false, max: 4000 },
};

/** What an item is, what's under it, and what you can do with it. Key it by item ID so it starts fresh. */
export function ItemSheet(props: {
  item: Item | null;
  /** The space the item is in. */
  spaceId: string;
  view: SpaceState | undefined;
  userId: string;
  today: string;
  wide: boolean;
  onClose: () => void;
  /** Open straight on the Edit form (a swipe's Reschedule). Only for your own open items. */
  startInEdit?: boolean;
  /** Applies a change; returns why it didn't happen, or null. */
  apply: (change: Change) => string | null;
}) {
  const colors = useColors();
  const { item, view } = props;
  const [chosenMode, setMode] = useState<Mode>(props.startInEdit ? "edit" : null);
  // An archived space has no forms, also one that was open when it was archived.
  const archived = Boolean(view?.archived);
  const mode = archived ? null : chosenMode;
  const edit = useEdit(item, props.userId);
  const [text, setText] = useState("");
  const [step, setStep] = useState("");
  const [notes, setNotes] = useState(item?.notes ?? "");
  // What we know about the saved notes: the confirmed text the field started from, and a save on its way.
  const [ns, setNs] = useState<NotesState>(() => startNotes(item?.notes ?? ""));
  const pendingIds = usePendingIds(props.spaceId, props.userId);
  const [error, setError] = useState("");
  const [moving, setMoving] = useState(false);
  // One ID per destination, so tapping it again after a failure finishes the same move.
  const moveIds = useRef<Record<string, string>>({});
  const { spaces } = useSpaces();
  const blocked = useBlocked();

  // Read the live copy so the sheet updates as steps are ticked.
  const live = view?.items[item?.id ?? ""] ?? item;
  const savedNotes = live?.notes ?? "";
  const settled = settleNotes(ns, {
    typed: notes,
    saved: savedNotes,
    pending: pendingIds,
  });
  const choice = settled.choice;
  useEffect(() => {
    // Notes changed elsewhere show up if nothing was typed here; a save the server took or refused is settled.
    const n = settled.state;
    if (n.base !== ns.base || n.saving !== ns.saving || n.notSaved !== ns.notSaved) setNs(n);
    if (settled.typed !== notes) setNotes(settled.typed);
  });

  if (!item || !live) return null;
  const mine = live.ownerId === props.userId;
  const changeable = canChange(live, props.userId, archived);
  const offer = visibilityOffer(live, props.userId, archived);
  const shared = live.visibility === "space";
  const doneToday = (live.kind === "habit" || Boolean(live.repeat)) && live.doneOn.includes(props.today);
  const skippedToday = live.skippedOn.includes(props.today);
  const steps = Object.values(view?.items ?? {}).filter((i) => i.parentId === live.id);
  const owner = addedByLine(view ? personName(view, live.ownerId) : "Someone", blocked.has(live.ownerId));

  const run = (change: Change, after?: () => void) => {
    const problem = props.apply(change);
    if (problem) return setError(problem);
    setError("");
    after?.();
  };

  // Sends the typed notes and remembers which change it was, so the server's answer can be told apart
  // from this device's own guess. Says whether it could be sent; if not, the words stay in the field.
  const sendNotes = (): boolean => {
    const { problem, id } = dispatchChange(props.spaceId, props.userId, {
      type: "item.edit",
      payload: { itemId: live.id, notes: notes.trim() },
    });
    if (problem || !id) {
      setError(problem ?? "Couldn't save the notes. Try again.");
      return false;
    }
    setError("");
    setNs(startSave(settled.state, id, notes));
    trackNotesSave(live.id, id);
    return true;
  };
  // Saved when you leave the field, like Things and Reminders.
  const saveNotes = () => {
    if (changeable && choice === "save") sendNotes();
  };
  const takeSavedNotes = () => {
    setNotes(live.notes);
    setNs(startNotes(live.notes));
  };

  // Before anything that leaves the sheet or acts on the item: save the typed notes, or say why they
  // can't be left yet. Stays where it is, so a form being filled in is not thrown away.
  const readyToLeave = (): boolean => {
    if (!changeable) return true;
    const step = leaveStep(choice);
    if (step === "go") return true;
    if (step === "save") return sendNotes();
    setError(CHOOSE_NOTES);
    return false;
  };
  const close = () => {
    if (readyToLeave()) props.onClose();
  };

  // The two versions of the notes, to choose between. Shown in every view of the sheet.
  const conflictBox =
    changeable && choice === "conflict" ? (
      <View
        style={{
          gap: space.sm,
          padding: space.md,
          borderRadius: radius.card,
          borderWidth: 1,
          borderColor: colors.line,
        }}
      >
        <Text style={{ fontSize: 14, color: colors.ink }}>
          These notes were changed somewhere else while you were typing. What you typed is kept. The saved
          notes now say:
        </Text>
        <Text selectable style={{ fontSize: 14, lineHeight: 20, color: colors.sub }}>
          {live.notes || "(empty)"}
        </Text>
        <Text style={{ fontSize: 14, color: colors.ink }}>What you typed:</Text>
        <Text selectable style={{ fontSize: 14, lineHeight: 20, color: colors.sub }}>
          {notes.trim() || "(empty)"}
        </Text>
        <Button label="Keep what I typed" onPress={sendNotes} />
        <Button label="Use the saved notes" kind="secondary" onPress={takeSavedNotes} />
      </View>
    ) : null;

  // Deleted after the Undo notice, so a slip costs nothing. A goal takes its steps.
  const remove = () => {
    deleteItem(live, view?.items, props.userId, props.apply);
    props.onClose();
  };

  const confirm = () => {
    if (!readyToLeave()) return;
    const reason = text.trim() || null;
    if (mode === "skip") {
      const problem = skipItem(live, props.today, reason, props.apply);
      if (problem) return setError(problem);
      setError("");
      props.onClose();
    }
    if (mode === "wont") run({ type: "item.wont", payload: { itemId: live.id, reason } }, props.onClose);
    if (mode === "update" && reason)
      run({ type: "item.update", payload: { itemId: live.id, body: reason } }, props.onClose);
  };

  if (mode === "move") {
    const others = (spaces ?? []).filter((sp) => sp.id !== props.spaceId);
    const moveTo = async (toSpaceId: string) => {
      // The server moves what it has, so notes still on their way would be lost.
      const notesOnTheWay = changeable && (choice === "save" || choice === "wait");
      if (!readyToLeave()) return;
      if (notesOnTheWay) return setError(WAIT_NOTES);
      setMoving(true);
      setError("");
      try {
        moveIds.current[toSpaceId] ??= newId();
        await moveItem(props.spaceId, live.id, toSpaceId, moveIds.current[toSpaceId]);
        props.onClose();
      } catch (e) {
        // Refused for good: a new try needs a new move ID. Anything else retries with the same one.
        if (e instanceof ApiError && e.status === 409) delete moveIds.current[toSpaceId];
        setError(e instanceof Error ? e.message : "Couldn't move it. Try again.");
        setMoving(false);
      }
    };
    return (
      <Sheet visible onClose={close} title="Move to" wide={props.wide}>
        <MoveList
          note={`${live.kind === "goal" ? "Its steps go with it. " : ""}${
            shared ? "Its chat lines stay here." : "It stays private there too."
          }`}
          spaces={others}
          moving={moving}
          onPick={moveTo}
          onBack={() => setMode(null)}
          error={error}
        >
          {conflictBox}
        </MoveList>
      </Sheet>
    );
  }

  if (mode === "edit") {
    const save = () => {
      const { change, remind } = edit.result(live);
      if (change)
        run(change, () => {
          if (remind !== undefined) setReminder(props.userId, props.spaceId, live.id, remind);
          setMode(null);
        });
    };
    return (
      <Sheet
        visible
        onClose={close}
        title="Edit"
        wide={props.wide}
        footer={
          <>
            {conflictBox}
            <ErrorText>{error}</ErrorText>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <View style={{ flex: 1 }}>
                <Button label="Cancel" kind="secondary" onPress={() => setMode(null)} />
              </View>
              <View style={{ flex: 1 }}>
                <Button label="Save" onPress={save} disabled={!edit.title.trim()} />
              </View>
            </View>
          </>
        }
      >
        <EditFields item={live} edit={edit} onSubmit={save} />
      </Sheet>
    );
  }

  const habit = live.kind === "habit" && mine;
  const startEdit = () => {
    setError("");
    edit.start(live);
    setMode("edit");
  };
  const tick = () => {
    if (!readyToLeave()) return;
    const problem = toggle(live, props.today, props.apply);
    if (problem) setError(problem);
    else props.onClose();
  };

  return (
    <Sheet visible onClose={close} title={live.title} wide={props.wide} habit={habit}>
      {habit ? (
        <HabitDetails
          onClose={close}
          item={live}
          today={props.today}
          view={view}
          actions={
            changeable && !mode ? { done: tick, skip: () => setMode("skip"), edit: startEdit } : undefined
          }
        />
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <View
            style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}
          >
            <Tag tone="blue">{live.kind === "todo" ? "To-do" : live.kind === "habit" ? "Habit" : "Goal"}</Tag>
            <Text style={{ fontSize: 14, color: colors.sub }}>
              {describe(live, steps, props.today, mine ? edit.saved : null)}
            </Text>
            {!shared && live.parentId ? (
              <Text style={{ fontSize: 14, color: colors.sub }}>· Only you can see this</Text>
            ) : null}
            {!mine ? <Text style={{ fontSize: 14, color: colors.sub }}>· {owner}</Text> : null}
          </View>
          {changeable ? (
            <Pressable onPress={startEdit} accessibilityRole="button" hitSlop={8}>
              <Text style={{ fontSize: 14, fontWeight: "600", color: colors.deep }}>Edit</Text>
            </Pressable>
          ) : null}
        </View>
      )}
      {habit && edit.saved ? (
        <Text style={{ fontSize: 14, color: colors.sub }}>{reminderLabel(edit.saved, live.dueTime)}</Text>
      ) : null}
      {mine && !live.parentId ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Text style={{ flex: 1, fontSize: 13, color: colors.sub }}>
            {shared
              ? "Everyone in this space can see this."
              : "Only you can see this. Its check-offs don't post to the chat."}
          </Text>
          {offer ? (
            <Pressable
              onPress={() =>
                run({ type: "item.visibility", payload: { itemId: live.id, visibility: offer } })
              }
              accessibilityRole="button"
              hitSlop={8}
            >
              <Text style={{ fontSize: 14, fontWeight: "600", color: colors.deep }}>
                {offer === "owner" ? "Make private" : "Share with the space"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {changeable ? (
        <>
          <TextInput
            value={notes}
            onChangeText={setNotes}
            onBlur={saveNotes}
            maxLength={NOTES_MAX}
            placeholder="Notes"
            placeholderTextColor={colors.faint}
            accessibilityLabel="Notes"
            multiline
            style={{
              fontSize: 14,
              lineHeight: 20,
              color: colors.ink,
              minHeight: 44,
              paddingVertical: space.sm,
              textAlignVertical: "top",
              outlineColor: colors.outline,
            }}
          />
          {settled.state.notSaved && choice === "save" ? <ErrorText>{NOT_SAVED_NOTES}</ErrorText> : null}
          {conflictBox}
        </>
      ) : (
        <>
          {live.notes ? (
            <Text selectable style={{ fontSize: 14, lineHeight: 20, color: colors.ink }}>
              {live.notes}
            </Text>
          ) : null}
          {/* Finished or closed elsewhere while typing: keep the words in sight so they can be copied. */}
          {mine && notes.trim() && notes.trim() !== live.notes.trim() ? (
            <View
              style={{
                gap: space.sm,
                padding: space.md,
                borderRadius: radius.card,
                borderWidth: 1,
                borderColor: colors.line,
              }}
            >
              <Text style={{ fontSize: 14, color: colors.ink }}>
                {archived
                  ? "This space was archived while you were typing, so these notes could not be saved."
                  : "This was closed while you were typing, so these notes could not be saved."}{" "}
                What you typed:
              </Text>
              <Text selectable style={{ fontSize: 14, lineHeight: 20, color: colors.sub }}>
                {notes.trim()}
              </Text>
            </View>
          ) : null}
        </>
      )}

      {live.kind === "goal" ? (
        <View>
          <Text style={{ fontSize: 13, fontWeight: "700", color: colors.ink, marginBottom: 4 }}>Steps</Text>
          {steps.length === 0 ? (
            <Text style={{ fontSize: 13, color: colors.faint, paddingVertical: space.sm }}>
              {archived ? "No steps." : "No steps yet. Break the goal into a few things you can tick off."}
            </Text>
          ) : null}
          {steps.map((s) => (
            <ItemRow
              key={s.id}
              item={s}
              today={props.today}
              readOnly={!changeable}
              onToggle={() => setError(toggle(s, props.today, props.apply) ?? "")}
            />
          ))}
          {changeable ? (
            <TextInput
              value={step}
              onChangeText={setStep}
              onSubmitEditing={() => {
                const title = step.trim();
                if (!title) return;
                run(
                  {
                    type: "item.create",
                    payload: {
                      itemId: newId(),
                      kind: "todo",
                      title,
                      parentId: live.id,
                      visibility: live.visibility,
                    },
                  },
                  () => setStep(""),
                );
              }}
              submitBehavior="submit"
              // The web only reads this one; without it the box loses focus after each add.
              blurOnSubmit={false}
              placeholder="+ Add a step"
              placeholderTextColor={colors.deep}
              accessibilityLabel="Add a step"
              style={{ paddingVertical: 12, fontSize: 16, color: colors.ink, outlineColor: colors.outline }}
            />
          ) : null}
        </View>
      ) : null}

      {mode ? (
        <PromptBox
          mode={mode}
          value={text}
          onChange={setText}
          shared={shared}
          error={error}
          onBack={() => setMode(null)}
          onConfirm={confirm}
        />
      ) : changeable ? (
        <View style={{ gap: space.sm }}>
          <ErrorText>{error}</ErrorText>
          {!habit || doneToday ? (
            <Button
              label={doneToday ? "Not done today" : live.kind === "goal" ? "Finish goal" : "Mark done"}
              kind={doneToday ? "secondary" : "primary"}
              onPress={tick}
            />
          ) : null}
          {habit && skippedToday ? (
            <Button
              label="Undo skip"
              kind="secondary"
              onPress={() => {
                if (readyToLeave())
                  run({
                    type: "item.unskip",
                    payload: { itemId: live.id, on: props.today, zone: deviceZone() },
                  });
              }}
            />
          ) : null}
          <View style={{ flexDirection: "row", gap: space.sm }}>
            {live.repeat && live.dueOn && live.dueOn <= props.today && !doneToday && !skippedToday ? (
              <View style={{ flex: 1 }}>
                <Button label="Skip" kind="secondary" onPress={() => setMode("skip")} />
              </View>
            ) : null}
            <View style={{ flex: 1 }}>
              <Button label="Won't do" kind="secondary" onPress={() => setMode("wont")} />
            </View>
            {shared ? (
              <View style={{ flex: 1 }}>
                <Button label="Update" kind="secondary" onPress={() => setMode("update")} />
              </View>
            ) : null}
          </View>
          <View style={{ flexDirection: "row", justifyContent: "center", gap: space.xl }}>
            {!live.parentId ? (
              <LinkButton
                label="Move to another space"
                onPress={() => {
                  setError("");
                  setMode("move");
                }}
              />
            ) : null}
            <LinkButton label="Delete" danger onPress={remove} />
          </View>
        </View>
      ) : archived ? (
        <View style={{ gap: space.sm }}>
          <ErrorText>{error}</ErrorText>
          <Text style={{ fontSize: 13, color: colors.faint }}>
            This space is archived, so it can't be changed.
          </Text>
          {mine ? <LinkButton label="Delete" danger onPress={remove} /> : null}
        </View>
      ) : mine ? (
        <View style={{ gap: space.sm }}>
          <ErrorText>{error}</ErrorText>
          <Text style={{ fontSize: 13, color: colors.faint }}>
            {live.status === "wont" ? "Marked won't do." : "Finished."}
          </Text>
          <Button
            label={live.kind === "goal" ? "Reopen goal" : "Reopen"}
            kind="secondary"
            onPress={() => {
              const problem = toggle(live, props.today, props.apply);
              if (problem) setError(problem);
            }}
          />
          <LinkButton label="Delete" danger onPress={remove} />
        </View>
      ) : (
        <Text style={{ fontSize: 13, color: colors.faint }}>
          Only the person who added it can change it. You can react and reply in the chat.
        </Text>
      )}
    </Sheet>
  );
}

/** The "Move to" list: every space to move to. `children` sits above Back. */
export function MoveList(props: {
  note: string;
  spaces: SpaceSummary[];
  moving: boolean;
  onPick: (spaceId: string) => void;
  onBack: () => void;
  error: string;
  children?: ReactNode;
}) {
  const colors = useColors();
  return (
    <>
      <Text style={{ fontSize: 13, color: colors.sub }}>{props.note}</Text>
      {props.spaces.length === 0 ? (
        <Text style={{ fontSize: 14, color: colors.faint }}>
          Make another space first, then move it there.
        </Text>
      ) : (
        props.spaces.map((sp) => (
          <Button
            key={sp.id}
            label={sp.name}
            kind="secondary"
            disabled={props.moving}
            onPress={() => props.onPick(sp.id)}
          />
        ))
      )}
      <ErrorText>{props.error}</ErrorText>
      {props.children}
      <Button label="Back" kind="secondary" disabled={props.moving} onPress={props.onBack} />
    </>
  );
}

/** The box for a reason or an update, with Back and the button that sends it. */
export function PromptBox(props: {
  mode: Prompt;
  value: string;
  onChange: (value: string) => void;
  /** The item is shared, so a reason posts to the chat. */
  shared: boolean;
  error: string;
  onBack: () => void;
  onConfirm: () => void;
}) {
  const colors = useColors();
  const { mode } = props;
  return (
    <View style={{ gap: space.md }}>
      <TextInput
        autoFocus
        value={props.value}
        onChangeText={props.onChange}
        maxLength={PROMPTS[mode].max}
        placeholder={PROMPTS[mode].placeholder}
        placeholderTextColor={colors.faint}
        multiline={mode === "update"}
        style={{
          borderWidth: 1,
          borderColor: colors.control,
          borderRadius: radius.control,
          paddingHorizontal: space.md,
          paddingVertical: 12,
          fontSize: 16,
          minHeight: mode === "update" ? 90 : undefined,
          textAlignVertical: "top",
          color: colors.ink,
          outlineColor: colors.outline,
        }}
      />
      {mode !== "update" && props.shared ? (
        <Text style={{ fontSize: 13, color: colors.sub }}>This posts a line to the space's chat.</Text>
      ) : null}
      <ErrorText>{props.error}</ErrorText>
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <View style={{ flex: 1 }}>
          <Button label="Back" kind="secondary" onPress={props.onBack} />
        </View>
        <View style={{ flex: 1 }}>
          <Button
            label={PROMPTS[mode].confirm}
            onPress={props.onConfirm}
            disabled={!PROMPTS[mode].optional && !props.value.trim()}
          />
        </View>
      </View>
    </View>
  );
}

function LinkButton(props: { label: string; onPress: () => void; danger?: boolean }) {
  const colors = useColors();
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityRole="button"
      hitSlop={8}
      style={{ alignSelf: "center", paddingVertical: space.sm }}
    >
      <Text style={{ fontSize: 14, fontWeight: "600", color: props.danger ? colors.danger : colors.deep }}>
        {props.label}
      </Text>
    </Pressable>
  );
}

/** `remind`: the reminder on it, for its owner only. */
function describe(item: Item, steps: Item[], today: string, remind: ReminderChoice | null): string {
  if (item.kind === "habit") {
    return item.doneOn.includes(today)
      ? "Done today"
      : item.skippedOn.includes(today)
        ? "Skipped today"
        : "Not done today";
  }
  const parts: string[] = [];
  if (item.kind === "goal") {
    const done = steps.filter((s) => s.status === "done").length;
    parts.push(`${done} of ${steps.length} steps`);
  }
  if (item.dueOn)
    parts.push(
      `${item.kind === "goal" ? "by" : "due"} ${dueLabel(item.dueOn, today, item.kind === "goal" ? null : item.dueTime).text}`,
    );
  if (item.dueOn && remind && item.status === "open") parts.push(reminderLabel(remind, item.dueTime));
  if (item.status === "done") parts.push("done");
  if (item.status === "wont") parts.push("won't do");
  return parts.join(" · ") || "No date";
}

const scheduleOf = (item: Item | null): Schedule => ({
  dueOn: item?.dueOn ?? null,
  dueTime: item?.dueTime ?? null,
  timesPerWeek: item?.timesPerWeek ?? null,
  deadline: item?.kind === "goal",
  repeat: item?.repeat ?? null,
});

/** What is being changed in the Edit form. Kept here, so the form's buttons can sit under what scrolls. */
function useEdit(item: Item | null, userId: string) {
  const [title, setTitle] = useState(item?.title ?? "");
  const [schedule, setSchedule] = useState(() => scheduleOf(item));
  const saved = useReminder(userId, item?.id ?? "");
  // Undefined until it is touched, so a reminder that loads (or changes elsewhere) meanwhile still shows.
  const [picked, setPicked] = useState<ReminderChoice | null>();
  const remind = picked === undefined ? saved : picked;
  return {
    title,
    setTitle,
    schedule,
    setSchedule,
    saved,
    remind,
    setPicked,
    /** Begin again from the item as it is now. */
    start(live: Item) {
      setTitle(live.title);
      setSchedule(scheduleOf(live));
      setPicked(undefined);
    },
    /** The change to make, none without a title. `remind` only when the reminder has to be set again. */
    result(live: Item): { change?: Change; remind?: ReminderChoice | null } {
      const trimmed = title.trim();
      if (!trimmed) return {};
      const next = schedule.dueOn ? remind : null;
      // Sent again with a new date too, so the reminder counts from this moment even when it is sent much later.
      const moved = schedule.dueOn !== live.dueOn || schedule.dueTime !== live.dueTime;
      const change: Change = {
        type: "item.edit",
        payload:
          live.kind === "habit"
            ? {
                itemId: live.id,
                title: trimmed,
                timesPerWeek: schedule.timesPerWeek ?? live.timesPerWeek ?? 1,
              }
            : {
                itemId: live.id,
                title: trimmed,
                dueOn: schedule.dueOn,
                dueTime: live.kind === "goal" || !schedule.dueOn ? null : schedule.dueTime,
                ...(live.kind === "todo" ? { repeat: schedule.dueOn ? schedule.repeat : null } : {}),
              },
      };
      return { change, remind: next !== saved || (next && moved) ? next : undefined };
    },
  };
}

/** Change the title and schedule. Habits change how often; to-dos and goals change their day. */
function EditFields(props: { item: Item; edit: ReturnType<typeof useEdit>; onSubmit: () => void }) {
  const colors = useColors();
  const { item, edit } = props;
  return (
    <>
      <TextInput
        value={edit.title}
        onChangeText={edit.setTitle}
        onSubmitEditing={props.onSubmit}
        accessibilityLabel="Title"
        style={{
          fontSize: 17,
          color: colors.ink,
          borderWidth: 1,
          borderColor: colors.control,
          borderRadius: radius.control,
          paddingHorizontal: space.md,
          paddingVertical: 12,
          outlineColor: colors.outline,
        }}
      />
      <SchedulePanel
        mode={item.kind === "habit" ? "repeat" : "date"}
        deadlineOnly={item.kind === "goal"}
        value={edit.schedule}
        onChange={edit.setSchedule}
        remind={edit.remind}
        onRemind={edit.setPicked}
      />
    </>
  );
}
