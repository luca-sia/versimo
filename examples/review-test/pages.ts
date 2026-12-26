/** The items on one page. Pages are counted from 1. */
export function pageOf<T>(items: T[], page: number, size: number): T[] {
  const start = page * size;
  return items.slice(start, start + size);
}

/** The share of healthy checks, from 0 to 1. No checks at all counts as healthy. */
export function healthyShare(checks: { healthy: boolean }[]): number {
  return checks.filter((check) => check.healthy).length / checks.length;
}
