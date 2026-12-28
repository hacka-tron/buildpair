import { beforeEach, describe, expect, it, vi } from "vitest";

const listInvitations = vi.fn();
class ApiError extends Error {
  constructor(readonly status: number) {
    super("failed");
  }
}
vi.mock("./api", () => ({ ApiError, listInvitations }));
vi.mock("react", () => ({ useEffect: vi.fn(), useSyncExternalStore: vi.fn() }));
vi.mock("react-native", () => ({ AppState: { addEventListener: vi.fn() } }));

const { dropInvitation, invitationsSnapshot, refreshInvitations, resetInvitations } = await import(
  "./invitations"
);

const one = (spaceId: string) => ({ spaceId, sentAt: 1 });
const answer = (...ids: string[]) => ({ invitations: ids.map(one) });
/** An answer that arrives when the test says so. */
function later() {
  let send!: (value: unknown) => void;
  const promise = new Promise((resolve) => {
    send = resolve;
  });
  listInvitations.mockReturnValueOnce(promise);
  return send;
}
const settle = () => new Promise((r) => setTimeout(r, 0));
const shown = () => invitationsSnapshot().list.map((i) => i.spaceId);

beforeEach(() => {
  listInvitations.mockReset();
  resetInvitations();
});

describe("the invitations kept on screen", () => {
  it("is forgotten on reset, and an answer still on its way is dropped", async () => {
    listInvitations.mockResolvedValueOnce(answer("life"));
    await refreshInvitations("maya");
    expect(shown()).toEqual(["life"]);
    const send = later();
    const asked = refreshInvitations("maya");
    resetInvitations();
    send(answer("life"));
    await asked;
    expect(invitationsSnapshot()).toEqual({ list: [], loaded: false, real: false });
    // A notice afterwards asks for nobody.
    await refreshInvitations();
    expect(listInvitations).toHaveBeenCalledTimes(2);
  });

  it("isn't brought back by an answer asked for before it was taken off", async () => {
    listInvitations.mockResolvedValueOnce(answer("life", "run"));
    await refreshInvitations("maya");
    const old = later();
    void refreshInvitations("maya");
    const fresh = later();
    dropInvitation("life");
    old(answer("life", "run"));
    await settle();
    expect(shown()).toEqual(["run"]);
    // And it asks again.
    fresh(answer("run", "ship"));
    await settle();
    expect(shown()).toEqual(["run", "ship"]);
  });

  it("knows a failed answer from a real one, an older server's included", async () => {
    listInvitations.mockRejectedValueOnce(new ApiError(0));
    await refreshInvitations("maya");
    expect(invitationsSnapshot()).toEqual({ list: [], loaded: true, real: false });
    listInvitations.mockResolvedValueOnce(answer("life"));
    await refreshInvitations("maya");
    expect(invitationsSnapshot().real).toBe(true);
    listInvitations.mockRejectedValueOnce(new ApiError(500));
    await refreshInvitations("maya");
    expect(shown()).toEqual(["life"]);
    expect(invitationsSnapshot().real).toBe(false);
    listInvitations.mockRejectedValueOnce(new ApiError(404));
    await refreshInvitations("maya");
    expect(invitationsSnapshot()).toEqual({ list: [], loaded: true, real: true });
  });
});
