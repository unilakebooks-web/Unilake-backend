/**
 * Lets only `max` callers run at once; the rest wait their turn in the order they asked.
 *
 * Used to keep the CPU heavy picture work of many page jobs from running side by side in the one
 * process that also answers visitors: the waiting parts of a job (the image service, the storage
 * uploads) stay fully concurrent, only the stretches that burn CPU queue up.
 */
export function createConcurrencyLimit(max: number) {
  let running = 0;
  const waiting: Array<() => void> = [];

  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else running--;
  };

  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (running >= max) {
      // The slot is handed straight to this caller by release(), so `running` stays as it is.
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      running++;
    }
    try {
      return await task();
    } finally {
      release();
    }
  };
}
