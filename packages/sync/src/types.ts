import type { SpaceState } from "@buildpair/domain";
import type { ClientMessage, Command, ServerMessage } from "@buildpair/protocol";

/** What a device keeps for one space between launches. */
export interface PersistedSpace {
  /** State confirmed by the server, up to and including `confirmed.seq`. */
  confirmed: SpaceState;
  /** Changes made on this device that the server hasn't confirmed yet, oldest first. */
  pending: Command[];
  /**
   * The protocol version that saved this copy. A copy from another version may have skipped events it could
   * not read, so it is dropped and loaded again from the log (what waits to be sent is kept). Missing means
   * saved before this was recorded.
   */
  v?: number;
}

/**
 * Where the local copy lives: SQLite on phones, IndexedDB on the web, memory in tests. Every copy belongs
 * to one person, because several people can use the same device and be in the same space.
 */
export interface SpaceStorage {
  load(userId: string, spaceId: string): Promise<PersistedSpace | null>;
  save(userId: string, spaceId: string, data: PersistedSpace): Promise<void>;
}

export interface ConnectionHandlers {
  onOpen(): void;
  onMessage(msg: ServerMessage): void;
  onClose(): void;
}

/** A live connection to one space's room. The app implements this with partysocket and a ticket. */
export interface Connection {
  send(msg: ClientMessage): void;
  close(): void;
}

export interface Transport {
  /** Sync a space as this person, and only as them. */
  connect(spaceId: string, handlers: ConnectionHandlers, userId: string): Connection;
}
