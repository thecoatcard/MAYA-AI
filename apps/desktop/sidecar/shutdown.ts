/** A bounded one-shot exit, even if independent cleanup rejects or stalls. */
export function createShutdown({
  cleanup, exit, schedule = setTimeout, cancel = clearTimeout,
}: {
  cleanup(): Promise<unknown>; exit(code: number): void;
  schedule?: typeof setTimeout; cancel?: typeof clearTimeout;
}) {
  let started = false, failed = false, exited = false;
  let timer: ReturnType<typeof setTimeout>;
  const finish = (code: number) => {
    if (exited) return;
    exited = true;
    cancel(timer);
    exit(code);
  };
  return (fatal = false) => {
    failed ||= fatal;
    if (started) return;
    started = true;
    timer = schedule(() => finish(1), 1500);
    void Promise.resolve().then(cleanup).then(() => finish(failed ? 1 : 0), () => finish(1));
  };
}
