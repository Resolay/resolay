export function balanceShards<T>(
  items: readonly T[],
  seconds: (item: T) => number,
  initialLoad: readonly number[],
): T[][] {
  const lanes = initialLoad.map((load) => ({ load, items: [] as T[] }));
  const longestFirst = items
    .map((item) => ({ item, seconds: seconds(item) }))
    .sort((a, b) => b.seconds - a.seconds);
  let empty = lanes.length;
  for (const [index, entry] of longestFirst.entries()) {
    const candidates =
      longestFirst.length - index <= empty
        ? lanes.filter((lane) => lane.items.length === 0)
        : lanes;
    const lane = candidates.reduce((a, b) => (a.load <= b.load ? a : b));
    if (lane.items.length === 0) empty--;
    lane.items.push(entry.item);
    lane.load += entry.seconds;
  }
  return lanes.map((lane) => lane.items);
}
