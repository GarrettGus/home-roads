import { paintNoise } from './noise';
import { LandRequest, LandStep, landBuffers, shapeLand } from './land';

export type PrepJob = { noise: true } | { land: LandRequest };
export type PrepReply = { ready: true } | { step: LandStep } | { done: unknown };

const send = (m: PrepReply, move: Transferable[] = []): void => (self as unknown as Worker).postMessage(m, move);

self.onmessage = (e: MessageEvent<PrepJob>) => {
  if ('noise' in e.data) {
    const done = paintNoise();
    send({ done }, Object.values(done).map((a) => a.buffer));
    return;
  }
  const job = shapeLand(e.data.land);
  let step = job.next(), pct = -1;
  for (; !step.done; step = job.next()) {
    if (step.value.pct !== pct) send({ step: step.value });
    pct = step.value.pct;
  }
  send({ done: step.value }, landBuffers(step.value));
};
send({ ready: true });
