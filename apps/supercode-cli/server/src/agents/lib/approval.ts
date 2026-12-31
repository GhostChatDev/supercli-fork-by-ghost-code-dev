/**
 * Thin bridge from the agents harness to the existing permission manager.
 * Do not fork permission UX — keep a single source of truth.
 */
import {
  permissionManager,
  setCurrentAgent,
  getCurrentAgent,
  setParentAgent,
  getParentAgent,
  runAsAgent,
} from "src/tools/permission-manager.ts"

export {
  permissionManager,
  setCurrentAgent,
  getCurrentAgent,
  setParentAgent,
  getParentAgent,
  runAsAgent,
}

export async function checkToolPermission(
  toolName: string,
  args: Record<string, unknown>,
  opts?: { agentName?: string; parentAgent?: string },
): Promise<boolean> {
  return runAsAgent(opts?.agentName ?? getCurrentAgent(), opts?.parentAgent ?? getParentAgent(), () =>
    permissionManager.check(toolName, args, { agentName: opts?.agentName }),
  )
}
