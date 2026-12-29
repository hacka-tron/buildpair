/** The device's time zone ("Europe/Berlin"), or undefined when it doesn't say. */
export function knownZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}
