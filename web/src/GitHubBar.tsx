import type { Snapshot } from "../../core/types.ts";
import { OptionsMenu } from "./OptionsMenu.tsx";
import { PollStatus } from "./PollStatus.tsx";

/** Header for the GitHub pages (PRs, Notifications): repo, polling switch and timer, account, and whose PRs to show. */
export function GitHubBar({ snapshot, connected }: { snapshot: Snapshot; connected: boolean }) {
  return (
    <div className="gh-bar">
      <span className="gh-bar-repo">{snapshot.repo}</span>
      {snapshot.login && <span className="login">@{snapshot.login}</span>}
      <div className="gh-bar-right">
        <PollStatus snapshot={snapshot} connected={connected} />
        <OptionsMenu prefs={snapshot.prefs} login={snapshot.login} />
      </div>
    </div>
  );
}
