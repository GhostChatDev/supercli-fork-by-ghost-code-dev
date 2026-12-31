import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { tool } from "ai"
import { MockLanguageModelV3 } from "ai/test"
import { z } from "zod"
import { delegateTool, setDelegateRuntime } from "./delegate.ts"
import { checkToolPermission } from "src/agents/lib/approval.ts"
import { getCurrentAgent, permissionManager, setCurrentAgent } from "src/tools/permission-manager.ts"

const usage = { inputTokens: { total: 1 }, outputTokens: { total: 1 } }

// A model that calls two tools in one step, then answers.
function twoToolsAtOnce() {
  let steps = 0
  const next = () => {
    const first = steps++ === 0
    const calls = ["quick", "slow"].map((file) => ({ type: "tool-call", toolCallId: file, toolName: "read_file", input: JSON.stringify({ path: file }) }))
    const finishReason = { unified: first ? "tool-calls" : "stop" }
    return { first, calls, finishReason }
  }
  return new MockLanguageModelV3({
    doGenerate: async () => {
      const { first, calls, finishReason } = next()
      return { content: first ? calls : [{ type: "text", text: "done" }], finishReason, usage, warnings: [] }
    },
    doStream: async () => {
      const { first, calls, finishReason } = next()
      const text = [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "done" }, { type: "text-end", id: "t" }]
      const parts = [...(first ? calls : text), { type: "finish", finishReason, usage }]
      return { stream: new ReadableStream({ start(c) { for (const part of parts) c.enqueue(part); c.close() } }) }
    },
  } as never)
}

let prompts: string[] = []
const ran: string[] = []
let whileRunning: boolean | undefined
const command = { command: "touch marker" }

const readFile = tool({
  inputSchema: z.object({ path: z.string() }),
  execute: async ({ path: file }) => {
    await Bun.sleep(file === "quick" ? 10 : 40)
    // A call from the main chat that arrives while the helper's tools are running.
    if (file === "quick") whileRunning = await outside(() => permissionManager.check("run_command", command))
    ran.push(file)
    return "ok"
  },
})

// Started before the helper, so it carries none of the helper's context.
let outside: <T>(work: () => Promise<T>) => Promise<T>
function mainChat() {
  const jobs: Array<() => void> = []
  let wake = () => {}
  let open = true
  const loop = (async () => {
    while (open) {
      await new Promise<void>((resolve) => { wake = resolve; if (jobs.length) resolve() })
      while (jobs.length) jobs.shift()!()
    }
  })()
  return {
    run: <T>(work: () => Promise<T>) => new Promise<T>((resolve, reject) => { jobs.push(() => void work().then(resolve, reject)); wake() }),
    close: async () => { open = false; wake(); await loop },
  }
}

let chat: ReturnType<typeof mainChat>
let workspace: string
const previousWorkspace = process.env.SUPERCODE_WORKSPACE_ROOT
beforeAll(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "agent-context-"))
  process.env.SUPERCODE_WORKSPACE_ROOT = workspace
})
beforeEach(() => {
  prompts = []
  ran.length = 0
  whileRunning = undefined
  setCurrentAgent(undefined) // chat mode
  permissionManager.setSessionLevel(null)
  permissionManager.setPromptFunction(async (req) => {
    prompts.push(req.toolName)
    return req.toolName === "general_agent" ? "once" : "reject"
  })
  setDelegateRuntime({ model: twoToolsAtOnce() as never, allTools: { read_file: readFile } })
})
afterAll(async () => {
  if (previousWorkspace === undefined) delete process.env.SUPERCODE_WORKSPACE_ROOT
  else process.env.SUPERCODE_WORKSPACE_ROOT = previousWorkspace
  await rm(workspace, { recursive: true, force: true })
  setDelegateRuntime({ model: null, allTools: {} })
  setCurrentAgent(undefined)
  permissionManager.setPromptFunction(null)
})

describe("a helper's rules stay with the helper", () => {
  test("chat mode still asks during and after a helper that ran two tools at once", async () => {
    chat = mainChat()
    outside = chat.run
    const result = await (delegateTool as unknown as { execute: (a: unknown) => Promise<string> }).execute({ task: "read two files", agent: "general" })
    await chat.close()

    expect(result).toContain('"success":true')
    expect(ran).toEqual(["quick", "slow"])
    expect(whileRunning).toBe(false)
    expect(getCurrentAgent()).toBeUndefined()
    expect(await permissionManager.check("run_command", command)).toBe(false)
    expect(prompts).toEqual(["general_agent", "run_command", "run_command"])
  })

  test("overlapping checks for two agents leave the chat as it was", async () => {
    const results = await Promise.all([
      checkToolPermission("write_file", { path: "a" }, { agentName: "general" }),
      checkToolPermission("write_file", { path: "a" }, { agentName: "explore" }),
    ])
    expect(results).toEqual([true, false])
    expect(getCurrentAgent()).toBeUndefined()
  })
})
