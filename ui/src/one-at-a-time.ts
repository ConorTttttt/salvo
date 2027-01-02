/**
 * Runs `task` at most once at a time. A call while it is running runs it once more
 * afterwards, however many calls there were: a flood of signals must not become a
 * flood of reads. Returns the run in progress.
 */
export function oneAtATime(task: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let again = false;
  return function run(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = task().finally(() => {
      running = null;
      if (again) {
        again = false;
        void run();
      }
    });
    return running;
  };
}
