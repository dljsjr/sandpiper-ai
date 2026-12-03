import type { Outcome, Reporter } from '../../extensions/system/reporter.js';

export function createTestReporter() {
  const outcomes: Outcome[] = [];
  const reporter: Reporter = {
    report(_ctx, outcome) {
      outcomes.push(outcome);
    },
  };
  return { reporter, outcomes };
}
