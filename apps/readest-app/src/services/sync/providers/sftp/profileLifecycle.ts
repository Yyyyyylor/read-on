// Only controlled native windows subscribe. There is no IPC when the
// transport is disabled. Close before copying or replacing a library root.
const listeners = new Set<() => Promise<void>>();
export function onLibraryDeparture(close: () => Promise<void>) {
  listeners.add(close);
  return () => {
    listeners.delete(close);
  };
}
export async function leaveSFTPProfile() {
  await Promise.all(Array.from(listeners, (close) => close()));
}
