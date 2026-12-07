declare module "openclaw/plugin-sdk/agent-harness-session-runtime" {
  import type { AgentHarnessSessionDeletionMutation } from "openclaw/plugin-sdk/agent-harness-runtime";
  export function createNativeSessionCommitFinalizer(
    mutation: AgentHarnessSessionDeletionMutation,
  ): AgentHarnessSessionDeletionMutation;
}
