import { setImmediate as yieldToIO } from 'node:timers/promises';

// Offline validation needs a synchronous result. Production loads the same
// deterministic index in slices and only publishes the finished result.
export function finishIndex<T>(steps: Generator<void, T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

export async function loadIndex<T>(steps: Generator<void, T>): Promise<T> {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    // A resolved promise only drains microtasks. Let timers and sockets run too.
    await yieldToIO();
  }
}

/** Does `work` for every item in order, letting timers and sockets run each time it has held the thread for `sliceMs`. */
export async function inSlices<T>(items: Iterable<T>, work: (item: T) => void, sliceMs = 15): Promise<void> {
  let since = performance.now();
  for (const item of items) {
    if (performance.now() - since >= sliceMs) {
      await yieldToIO();
      since = performance.now();
    }
    work(item);
  }
}

// Native sort cannot yield. Sort small runs, then merge them stably, pausing
// within large merges too. The input belongs to the builder and may be reused.
export function* sortedRuns<T>(items: T[], compare: (a: T, b: T) => number): Generator<void, T[]> {
  const chunk = 4096;
  if (items.length <= chunk) return items.sort(compare);
  let source = new Array<T>(items.length);
  let dest = items;
  for (let i = 0; i < items.length; i += chunk) {
    const run = items.slice(i, i + chunk).sort(compare);
    for (let j = 0; j < run.length; j++) source[i + j] = run[j];
    yield;
  }
  for (let width = chunk; width < items.length; width *= 2) {
    for (let start = 0; start < items.length; start += 2 * width) {
      const middle = Math.min(start + width, items.length);
      const end = Math.min(middle + width, items.length);
      let left = start, right = middle;
      for (let i = start; i < end; i++) {
        if (i % chunk === 0) yield;
        const takeLeft = right === end || (left < middle && compare(source[left], source[right]) <= 0);
        dest[i] = takeLeft ? source[left++] : source[right++];
      }
    }
    [source, dest] = [dest, source];
  }
  return source;
}

/** The same order as sorting by the text (stable), quicker for very many: first in groups by their first three letters. */
export function* sortedByText<T>(items: readonly T[], textOf: (item: T) => string): Generator<void, T[]> {
  const compare = (a: T, b: T) => { const x = textOf(a), y = textOf(b); return x < y ? -1 : x > y ? 1 : 0; };
  const groups = new Map<string, T[]>();
  let count = 0;
  for (const item of items) {
    if (++count % 4096 === 0) yield;
    const start = textOf(item).slice(0, 3);
    const group = groups.get(start);
    if (group) group.push(item);
    else groups.set(start, [item]);
  }
  const sorted: T[] = [];
  for (const start of yield* sortedRuns([...groups.keys()], (a, b) => (a < b ? -1 : 1))) {
    const group = yield* sortedRuns(groups.get(start)!, compare);
    for (const item of group) {
      sorted.push(item);
      if (sorted.length % 4096 === 0) yield;
    }
  }
  return sorted;
}
