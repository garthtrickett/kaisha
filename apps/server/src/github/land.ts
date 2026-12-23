/** Landing a branch: bring it up to date, wait for its tests, merge it, delete it. */
import type { CodeChange } from "@kaisha/protocol";
import { transaction, type Db } from "../db";
import type { App, GitHub } from "./api";
import { landingMessage, nextStep, resultOf } from "./rules";
import { getChange, saveChange, takeChecks, tellStuck, type Effects } from "./store";

type Deps = Readonly<{ db: Db; github: GitHub; apply: (effects: Effects) => void }>;
/** `problem` is for whoever asked. */
export type Landing = { problem: string } | { change: CodeChange };

/**
 * Takes an open branch as far as it can go now. If it has to wait, the next test result brings us
 * back here. Call these one at a time: two at once could each think they're up to date.
 */
export async function advance(deps: Deps, app: App, id: string): Promise<Landing> {
  const { db, github, apply } = deps;
  const save = (next: CodeChange) => {
    apply({ recorded: [transaction(db, () => saveChange(db, next))], told: [] });
    return getChange(db, id)!;
  };
  const stop = (problem: string): Landing => {
    save({ ...getChange(db, id)!, landing: null });
    return { problem };
  };
  const before = getChange(db, id)!;
  const { repo: name, branch, sha } = before;
  const repo = await github.repo(app, name);
  const main = await repo.mainBranch();
  // The branch is deleted at the end, so nothing may be on it that we haven't seen.
  if ((await repo.head(branch)) !== sha) return stop(`Someone just pushed to ${branch}. Try again in a minute.`);
  const [runs, mainRuns, { ahead_by: ahead, behind_by: behind }] = await Promise.all([
    repo.checkRuns(sha),
    repo.checkRuns(`heads/${main}`),
    repo.compare(main, sha),
  ]);
  const checks = resultOf(runs);
  apply(takeChecks(db, before, checks));
  const change = getChange(db, id)!;
  const hasTests = mainRuns.length > 0;

  switch (nextStep({ checks, hasTests, ahead, behind })) {
    case "nothing-to-land":
      return stop(`${branch} has nothing that isn't on ${main} already.`);
    case "failed":
      return stop(`The tests failed on ${branch}. Fix them and push, then land it.`);
    case "wait":
      return { change };
    case "update": {
      const merged = await repo.merge(branch, main, `Merge ${main} into ${branch}`);
      if (!merged) {
        apply(transaction(db, () => tellStuck(db, change, "conflict")));
        return stop(`${branch} conflicts with ${main}. Merge ${main} into it, push, then land it.`);
      }
      const updated = save({ ...change, sha: merged, checks: "none" });
      return hasTests ? { change: updated } : advance(deps, app, id);
    }
    case "merge": {
      // By commit, so what lands is exactly what was tested.
      const merged = await repo.merge(main, sha, landingMessage(change));
      if (!merged) return stop(`${branch} conflicts with ${main}. Merge ${main} into it, push, then land it.`);
      const at = Math.floor(Date.now() / 1000) * 1000; // like GitHub's own times
      const landed = save({ ...change, state: "landed", sha: merged, checks: "none", at });
      await repo.deleteBranch(branch).catch((err: unknown) => console.error("Could not delete a landed branch:", err));
      return { change: landed };
    }
  }
}
