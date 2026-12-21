/**
 * What the chat box may do. Before the space has loaded there is no member list yet, so a send is refused
 * and the draft would just sit there. The box says so and the button is off until it has loaded; nothing is
 * queued, so nothing can go out twice, or to another space or person after leaving or signing out.
 */
export function chatBox(input: { loaded: boolean; draft: string; spaceName: string }): {
  /** The trimmed message to send now, or null when there is nothing to send yet. */
  body: string | null;
  placeholder: string;
} {
  const body = input.draft.trim();
  return {
    body: input.loaded && body ? body : null,
    placeholder: input.loaded
      ? `Message ${input.spaceName || "the space"}…`
      : "Loading… you can send in a moment",
  };
}
