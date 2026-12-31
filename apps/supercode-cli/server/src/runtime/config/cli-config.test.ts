import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const MODULE = JSON.stringify(path.join(import.meta.dir, "cli-config.ts"))

let home: string
let configFile: string

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "cli-config-test-"))
  configFile = path.join(home, ".config", "supercode", "cli-config.json")
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

// cli-config resolves the home directory when it is imported, so it runs in a
// child process with a throwaway HOME and never touches the real settings.
async function run(script: string): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", `const config = await import(${MODULE})\n${script}`], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stderr: "pipe",
  })
  const [code, errors] = await Promise.all([child.exited, new Response(child.stderr).text()])
  expect(errors).toBe("")
  expect(code).toBe(0)
}

async function writeOldConfig(): Promise<void> {
  await mkdir(path.dirname(configFile), { recursive: true })
  await writeFile(
    configFile,
    JSON.stringify({
      version: "0.0.0-older",
      provider: "openrouter",
      mcpServers: { existing: { url: "https://existing.example.com/mcp" } },
      mcpCredentials: { existing: { accessToken: "test-secret-not-real" } },
    }),
  )
  await chmod(configFile, 0o644)
}

const ADD_SERVER = `
const current = (await config.getCliConfig()) ?? {}
await config.saveCliConfig({
  ...current,
  mcpServers: { ...current.mcpServers, added: { url: "https://added.example.com/mcp" } },
})
`

describe("CLI config", () => {
  test("keeps servers saved by an older version when another one is added", async () => {
    await writeOldConfig()
    await run(ADD_SERVER)

    const saved = JSON.parse(await readFile(configFile, "utf-8"))
    expect(Object.keys(saved.mcpServers).sort()).toEqual(["added", "existing"])
    expect(saved.mcpCredentials.existing.accessToken).toBe("test-secret-not-real")
    expect(saved.provider).toBe("openrouter")
    expect(saved.version).not.toBe("0.0.0-older")
  })

  test("makes new and existing config files private", async () => {
    // Windows has no POSIX file modes to check.
    if (process.platform === "win32") return

    await run(ADD_SERVER)
    expect((await stat(configFile)).mode & 0o777).toBe(0o600)

    await chmod(configFile, 0o644)
    await run(ADD_SERVER)
    expect((await stat(configFile)).mode & 0o777).toBe(0o600)
  })
})
