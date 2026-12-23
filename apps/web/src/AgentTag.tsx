import type { KaishaClient } from "@kaisha/client";
import type { User } from "@kaisha/protocol";
import { useSelector } from "./useSelector";

/** Marks an agent, so nobody mistakes it for a person. */
export function AgentTag({ client, user }: { client: KaishaClient; user: User | undefined }) {
  const owner = useSelector(client, (s) => (user?.agentOf ? s.users[user.agentOf]?.name : undefined));
  if (!user?.agentOf) return null;
  return (
    <span className="agent-tag" title={`${owner ?? "Someone"}'s agent`}>
      agent
    </span>
  );
}
