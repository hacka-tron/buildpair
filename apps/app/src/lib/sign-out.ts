import { authClient } from "./auth";
import { resetBlocks } from "./blocks";
import { resetSpaces } from "./spaces";
import { clearCopies, forgetPerson } from "./storage";
import { flushDeletes } from "./ticks";
import { stopAllSyncs } from "./use-space";

/** Sign out and clear this device. Offline the request throws, and the device is cleared all the same. */
export async function signOut() {
  flushDeletes();
  const saved = stopAllSyncs();
  resetSpaces();
  resetBlocks();
  try {
    await authClient.signOut();
  } finally {
    await saved;
    await clearCopies();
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
