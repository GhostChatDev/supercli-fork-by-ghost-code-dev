import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { delegateTool, taskTool, setDelegateRuntime } from "./delegate.ts"
import { permissionManager, setCurrentAgent } from "src/tools/permission-manager.ts"

let prompts: string[] = []
const run = (tool: unknown, args: unknown) => (tool as { execute: (a: unknown) => Promise<string> }).execute(args)

// Helpers write their notes into the workspace: give them a throwaway one.
let workspace: string
const previousWorkspace = process.env.SUPERCODE_WORKSPACE_ROOT
beforeAll(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "delegate-permission-"))
  process.env.SUPERCODE_WORKSPACE_ROOT = workspace
})

beforeEach(() => {
  prompts = []
  setCurrentAgent(undefined) // chat mode
  permissionManager.setSessionLevel(null)
  permissionManager.setPromptFunction(async (req) => { prompts.push(`${req.toolName}: ${req.args.description}`); return "reject" })
  // A model that cannot answer: these tests are about what happens before it is asked.
  setDelegateRuntime({ model: {} as never, allTools: {} })
})

afterAll(async () => {
  if (previousWorkspace === undefined) delete process.env.SUPERCODE_WORKSPACE_ROOT
  else process.env.SUPERCODE_WORKSPACE_ROOT = previousWorkspace
  await rm(workspace, { recursive: true, force: true })
  // Leave the shared state as other test files expect it.
  setDelegateRuntime({ model: null, allTools: {} })
  setCurrentAgent(undefined)
  permissionManager.setSessionLevel(null)
  permissionManager.setPromptFunction(null)
})

describe("starting a helper agent in chat mode", () => {
  test("a general agent needs a yes, from delegate and from task", async () => {
    const one = await run(delegateTool, { task: "tidy the repo", agent: "general" })
    expect(one).toContain("did not allow the general agent")
    const many = await run(taskTool, { items: [{ task: "look", agent: "explore" }, { task: "change it", agent: "general" }] })
    expect(many).toContain("did not allow the general agent")
    expect(prompts).toEqual(["general_agent: tidy the repo", "general_agent: change it"])
  })

  test("the read-only explore agent still starts without asking", async () => {
    const result = await run(delegateTool, { task: "find the config", agent: "explore" })
    expect(result).not.toContain("did not allow")
    expect(prompts).toEqual([])
  })

  test("agent mode does not ask", async () => {
    permissionManager.setSessionLevel("allow")
    setCurrentAgent("build")
    const result = await run(delegateTool, { task: "tidy the repo", agent: "general" })
    expect(result).not.toContain("did not allow")
    expect(prompts).toEqual([])
  })
})
