import {
  applyEvents,
  decide,
  emptySpace,
  newId,
  normalizeSpace,
  type SpaceState,
  sequence,
  viewFor,
} from "@buildpair/domain";
import { Command, type CommandInput, PROTOCOL_VERSION, type ServerMessage } from "@buildpair/protocol";
import type { Connection, PersistedSpace, SpaceStorage, Transport } from "./types";

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A change as the UI describes it; the engine adds the ID and timestamp. */
export type Change = DistributiveOmit<CommandInput, "id" | "at">;

export interface SyncSnapshot {
  /** What the screen should show: confirmed state plus this device's pending changes. */
  view: SpaceState;
  /**
   * What is not confirmed yet (show these as "sending"): a chat line someone writes by the line's own ID,
   * every other change by its command ID, which is also the ID of any line that change posts.
   */
  pendingIds: ReadonlySet<string>;
  /** The last event number this device has confirmed from the room. Never counts changes still waiting to be sent. */
  confirmedSeq: number;
  /**
   * This connection has brought the copy up to what the room had when it answered, and nothing has been announced
   * since that it hasn't fetched. False before the first answer (a saved copy may be old) and during a long catch-up.
   */
  caughtUp: boolean;
  connected: boolean;
  online: readonly string[];
  /** Other people typing right now (each shows for a few seconds after their last notice). */
  typing: readonly string[];
  /** The last change the server turned down, with its reason. Cleared by `dismissError`. */
  error: { commandId: string; reason: string } | null;
}

/** Written lines bring an ID of their own; a reaction or an undo only points at a line that exists. */
function waitingId(c: Command): string {
  const writes = c.type === "message.send" || c.type === "reflection.post" || c.type === "nudge.send";
  return writes ? c.payload.messageId : c.id;
}

/**
 * Keeps one space in sync on a device. Every change updates the screen at once (using the same
 * domain rules as the server), waits in a persisted queue, and is sent whenever a connection is
 * open. Confirmed events arrive in sequence order; a gap triggers a catch-up.
 */
export class SpaceSync {
  private confirmed: SpaceState = emptySpace();
  private pending: Command[] = [];
  private view: SpaceState = emptySpace();
  private connection: Connection | null = null;
  private generation = 0;
  private connected = false;
  private caughtUp = false;
  private online: string[] = [];
  private typingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** How long someone shows as typing after their last notice. Apps send one every 3 seconds while typing. */
  static typingMs = 5000;
  private error: SyncSnapshot["error"] = null;
  private listeners = new Set<() => void>();
  private snapshot: SyncSnapshot;
  private saving: Promise<void> = Promise.resolve();
  private retry: ReturnType<typeof setTimeout> | null = null;
  /** The change the server was last too busy for. Its notice goes once it lands. */
  private busyId: string | null = null;
  /** How long to wait before resending changes the server was too busy to take. */
  static retryMs = 20_000;

  constructor(
    readonly spaceId: string,
    private readonly userId: string,
    private readonly storage: SpaceStorage,
    private readonly transport: Transport,
  ) {
    this.snapshot = this.makeSnapshot();
  }

  /** Load the local copy (instant screens), then connect. */
  async start(): Promise<void> {
    const generation = ++this.generation;
    const saved = await this.storage.load(this.userId, this.spaceId);
    if (generation !== this.generation) return;
    if (saved) {
      this.pending = saved.pending;
      if (saved.v === PROTOCOL_VERSION) this.confirmed = normalizeSpace(saved.confirmed);
      else {
        // Saved by another version: start from nothing so the whole log is read again, keep what waits to be
        // sent (the room ignores a command it already has, so sending it again costs nothing).
        this.confirmed = emptySpace();
        this.persist();
      }
      this.recompute();
    }
    this.connection = this.transport.connect(
      this.spaceId,
      {
        onOpen: () => {
          if (generation === this.generation) this.onOpen();
        },
        onMessage: (m) => {
          if (generation === this.generation) this.onMessage(m);
        },
        onClose: () => {
          if (generation !== this.generation) return;
          this.connected = false;
          this.online = [];
          this.emit();
        },
      },
      this.userId,
    );
  }

  private stopTyping(userId: string, notify = true) {
    const t = this.typingTimers.get(userId);
    if (!t) return;
    clearTimeout(t);
    this.typingTimers.delete(userId);
    if (notify) this.emit();
  }

  stop(): void {
    this.generation++;
    for (const t of this.typingTimers.values()) clearTimeout(t);
    this.typingTimers.clear();
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.connection?.close();
    this.connection = null;
    this.connected = false;
    this.caughtUp = false;
  }

  /** Apply a change now and queue it for the server. Returns the reason if the rules forbid it. */
  dispatch(change: Change): { ok: true; id: string } | { ok: false; reason: string } {
    const command = Command.parse({ ...change, id: newId(), at: new Date().toISOString() });
    const decision = decide(this.view, command, this.userId);
    if (!decision.ok) return decision;
    this.pending.push(command);
    this.recompute();
    this.persist();
    // While a busy retry waits, new changes wait with it, so they reach the server in order.
    if (this.connected && !this.retry) this.connection?.send({ t: "cmd", cmd: command });
    return { ok: true, id: command.id };
  }

  /**
   * Fetch what's new, if anything: the inbox said this space reached `seq`, or (with no seq) a
   * connection came back and pokes may have been missed.
   */
  catchUp(seq?: number): void {
    if (!this.connected || (seq !== undefined && seq <= this.confirmed.seq)) return;
    // Told there is more than we have: not caught up until the answer arrives.
    if (this.caughtUp) {
      this.caughtUp = false;
      this.emit();
    }
    this.connection?.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: this.confirmed.seq });
  }

  typing(): void {
    if (this.connected) this.connection?.send({ t: "typing" });
  }

  dismissError(): void {
    this.error = null;
    this.emit();
  }

  getSnapshot = (): SyncSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Resolves once queued writes to local storage have finished (tests, app backgrounding). */
  flush(): Promise<void> {
    return this.saving;
  }

  private onOpen() {
    this.connected = true;
    this.caughtUp = false;
    this.connection?.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: this.confirmed.seq });
    // Resend everything unconfirmed, in order. The server ignores commands it already applied.
    for (const cmd of this.pending) this.connection?.send({ t: "cmd", cmd });
    this.emit();
  }

  private onMessage(msg: ServerMessage) {
    switch (msg.t) {
      case "events": {
        if (msg.after > this.confirmed.seq) {
          // We missed something (for example a dropped batch): ask for everything since our cursor.
          this.connection?.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: this.confirmed.seq });
          return;
        }
        const fresh = msg.events.filter((e) => e.seq > this.confirmed.seq);
        // Someone whose message just arrived has stopped typing.
        for (const e of fresh) if (e.type === "message.posted") this.stopTyping(e.actorId, false);
        // Keep only what this person may see, so an item someone makes private leaves this device.
        const next = viewFor(applyEvents(this.confirmed, fresh), this.userId);
        this.confirmed = { ...next, seq: Math.max(next.seq, msg.upTo) };
        if (!msg.more) this.caughtUp = true;
        const confirmedIds = new Set(fresh.map((e) => e.commandId).filter(Boolean));
        this.pending = this.pending.filter((c) => !confirmedIds.has(c.id));
        if (this.busyId && confirmedIds.has(this.busyId)) this.clearBusy();
        this.recompute();
        this.persist();
        return;
      }
      case "ack": {
        if (msg.seq > this.confirmed.seq) {
          // Confirmed on the server but we haven't seen the events yet: catch up first.
          this.caughtUp = false;
          this.connection?.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: this.confirmed.seq });
          return;
        }
        this.pending = this.pending.filter((c) => c.id !== msg.id);
        if (msg.id === this.busyId) this.clearBusy();
        this.recompute();
        this.persist();
        return;
      }
      case "reject":
        this.pending = this.pending.filter((c) => c.id !== msg.id);
        this.error = { commandId: msg.id, reason: msg.reason };
        this.recompute();
        this.persist();
        return;
      case "busy":
        // Kept, not dropped: send everything still waiting again in a little while.
        this.error = { commandId: msg.id, reason: msg.reason };
        this.busyId = msg.id;
        this.emit();
        if (!this.retry)
          this.retry = setTimeout(() => {
            this.retry = null;
            if (this.connected) for (const cmd of this.pending) this.connection?.send({ t: "cmd", cmd });
          }, SpaceSync.retryMs);
        return;
      case "presence":
        this.online = msg.online;
        this.emit();
        return;
      case "typing": {
        if (msg.userId === this.userId) return;
        const old = this.typingTimers.get(msg.userId);
        if (old) clearTimeout(old);
        this.typingTimers.set(
          msg.userId,
          setTimeout(() => this.stopTyping(msg.userId), SpaceSync.typingMs),
        );
        this.emit();
        return;
      }
      case "error":
        this.error = { commandId: "", reason: msg.reason };
        this.emit();
        return;
    }
  }

  private clearBusy() {
    if (this.error?.commandId === this.busyId) this.error = null;
    this.busyId = null;
  }

  /** Confirmed state with pending changes replayed on top, numbered after the confirmed cursor. */
  private recompute() {
    let view = this.confirmed;
    for (const cmd of this.pending) {
      const d = decide(view, cmd, this.userId);
      if (!d.ok) continue; // No longer possible (someone else changed things); the server will reject it too.
      view = applyEvents(view, sequence(d.events, view.seq));
    }
    this.view = view;
    this.emit();
  }

  private persist() {
    const data: PersistedSpace = {
      confirmed: this.confirmed,
      pending: [...this.pending],
      v: PROTOCOL_VERSION,
    };
    this.saving = this.saving
      .then(() => this.storage.save(this.userId, this.spaceId, data))
      .catch(() => undefined);
  }

  private makeSnapshot(): SyncSnapshot {
    return {
      view: this.view,
      pendingIds: new Set(this.pending.map(waitingId)),
      confirmedSeq: this.confirmed.seq,
      caughtUp: this.caughtUp && this.connected,
      connected: this.connected,
      online: this.online,
      typing: [...this.typingTimers.keys()],
      error: this.error,
    };
  }

  private emit() {
    this.snapshot = this.makeSnapshot();
    for (const l of this.listeners) l();
  }
}
