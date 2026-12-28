/**
 * A prefetch spends the visitor's data on a page they may never open, so it
 * stands down when they have asked for less of that or the connection cannot
 * spare it. `navigator.connection` only exists in Chromium — everywhere else
 * there is nothing to go on and prefetching proceeds.
 */
export function connectionRefusesPrefetch() {
  const connection = (navigator as any)?.connection;
  if (!connection) {
    return false;
  }
  if (connection.saveData) {
    return true;
  }
  return ["slow-2g", "2g"].includes(connection.effectiveType);
}
