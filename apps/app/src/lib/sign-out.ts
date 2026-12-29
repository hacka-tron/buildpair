import { authClient } from "./auth";
import { resetBlocks } from "./blocks";
import { resetInvitations } from "./invitations";
import { resetNotices } from "./notices";
import { leavePush } from "./push";
import { resetReminders } from "./reminders";
import { resetSeen } from "./seen";
import { resetSpaces } from "./spaces";
import { clearCopies, forgetPerson } from "./storage";
import { flushDeletes } from "./ticks";
import { signedInPerson, stopAllSyncs } from "./use-space";

/** Sign out and clear this device. Offline the request throws, and the device is cleared all the same. */
export async function signOut() {
  flushDeletes();
  const leaving = signedInPerson();
  const saved = stopAllSyncs();
  resetSpaces();
  resetBlocks();
  resetReminders();
  resetSeen();
  resetInvitations();
  resetNotices();
  try {
    // This browser stops getting notifications first, on its own side, and then the server is told (if it can be).
    await leavePush(leaving || undefined).catch(() => undefined);
    await authClient.signOut();
  } finally {
    await saved;
    // Someone may have signed in while this waited, and their saves are theirs to keep. If the sign-out didn't
    // go through, the person here is still the one leaving.
    const now = signedInPerson();
    await clearCopies(now === leaving ? "" : now);
  }
}

/** The account is gone on the server: sign out, and drop the changes that were still waiting too. */
export async function signOutDeleted(userId: string) {
  try {
    await signOut();
  } finally {
    await forgetPerson(userId);
  }
}
