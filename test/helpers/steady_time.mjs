// Speed checks that a slow or busy machine should not fail. Two pieces of work of about the same length are timed
// in turn, so a slow spell hits both alike. Each check sees one kind of slow code:
//   assertEvenGrowth  time that grows faster than the input
//   assertCostNear    one kind of input that is slow from the start
//   assertUnder       everything slow alike. Only this one has a limit in seconds, with much room
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const TRIES = 8;

/** Ordinary code, to compare hard inputs with. */
export const CODE_LINE = "const total = items.reduce((sum, item) => sum + item.price, 0); // add up\n";
export const codeText = (size) => CODE_LINE.repeat(Math.ceil(size / CODE_LINE.length));

// Below this nothing is slow, and the clock and the memory clean-up decide the result.
const TOO_SHORT_MS = 20;

async function time(run) {
  const started = performance.now();
  await run();
  return performance.now() - started;
}

/**
 * The time of `work` divided by the time of `yardstick`, each the best of up to 8 tries in turn. Stops at
 * the first try under `limit`. Other work on the machine can only add time, so the best try is the true one.
 */
async function ratioUnder(limit, work, yardstick) {
  let slow = Infinity;
  let usual = Infinity;
  for (let i = 0; i < TRIES; i += 1) {
    slow = Math.min(slow, await time(work));
    if (slow < TOO_SHORT_MS) return 0;
    usual = Math.min(usual, await time(yardstick));
    if (slow / usual < limit) return slow / usual;
    // Seconds for one input, three times in a row: more tries would only make the failure wait.
    if (i >= 2 && slow > 2000) break;
  }
  return slow / usual;
}

/**
 * Fails when the time of `run(build(size))` grows much faster than the size. One long input is compared with
 * 16 inputs of a sixteenth: even growth gives 1, and growth with the square of the size gives 16.
 * Starts small, so that very slow code fails soon and does not hang.
 */
export async function assertEvenGrowth(run, build, size, label) {
  for (const large of [size / 64, size / 16, size / 4, size].map(Math.ceil)) {
    const long = build(large);
    const short = build(Math.ceil(large / 16));
    const ratio = await ratioUnder(4, () => run(long), async () => {
      for (let i = 0; i < 16; i += 1) await run(short);
    });
    assert.ok(ratio < 4, `${label}: one input of size ${large} took ${ratio.toFixed(1)} times as long as 16 of a sixteenth`);
  }
}

/** Fails when `work` takes `limit` times as long as `yardstick`, a similar input without the hard part. */
export async function assertCostNear(work, yardstick, limit, label) {
  const ratio = await ratioUnder(limit, work, yardstick);
  assert.ok(ratio < limit, `${label}: took ${ratio.toFixed(1)} times as long as a similar plain input (limit ${limit})`);
}

/** Fails when `work` takes longer than `ms` in each of 3 tries. */
export async function assertUnder(ms, work, label) {
  let best = Infinity;
  for (let i = 0; i < 3 && best >= ms; i += 1) best = Math.min(best, await time(work));
  assert.ok(best < ms, `${label}: took ${Math.round(best)} ms (limit ${ms})`);
}

/** The shortest of 5 tries. For work of a few microseconds, where only a pause of the machine takes longer. */
export function fastestOfFive(run) {
  let best = Infinity;
  for (let i = 0; i < 5; i += 1) {
    const started = performance.now();
    run();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}
