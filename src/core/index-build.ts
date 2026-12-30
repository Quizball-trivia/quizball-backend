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
