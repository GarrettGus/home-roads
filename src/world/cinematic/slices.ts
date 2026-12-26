/** Resolves after the browser has had a chance to draw and take input. */
export const nextTask = (): Promise<void> => new Promise((r) => setTimeout(r));

/**
 * Runs a job in short stretches so the page keeps responding. The job pauses at each `yield`;
 * the clock decides whether to carry on or let the browser in first.
 * Resolves to null if `live` turns false before the job is done.
 */
export async function inSlices<S, T>(job: Generator<S, T>, live: () => boolean = () => true, onStep: (s: S) => void = () => {}, budgetMs = 20): Promise<T | null> {
  for (;;) {
    await nextTask();
    if (!live()) {
      job.return(undefined as never); // runs the job's own clean-up
      return null;
    }
    const t0 = performance.now();
    let step = job.next();
    while (!step.done && performance.now() - t0 < budgetMs) step = job.next();
    if (step.done) return step.value;
    onStep(step.value);
  }
}
