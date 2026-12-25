/**
 * Playwright appends a "Call log" to a failed call that can repeat a request's headers, the `cookie`
 * header among them, so its message would print a session cookie.
 */
const callLogMarker = /^\s*Call log:/m;

/** The message up to Playwright's call log; a message without one is returned unchanged. */
export function withoutCallLog(message: string): string {
  const marker = callLogMarker.exec(message);
  return marker === null ? message : message.slice(0, marker.index).trimEnd();
}
