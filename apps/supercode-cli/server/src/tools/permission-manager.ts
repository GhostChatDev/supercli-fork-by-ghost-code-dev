import chalk from "chalk"
import * as readline from "readline"
import boxen from "boxen"
import { theme } from "src/cli/utils/tui.ts"
import type { Ruleset, RulesetArray } from "src/permission"
import { roughCommands, splitCommand, writesOrRuns } from "./command-safety.ts"
import { agentService } from "src/agents/service.ts"

// ---- Types ----
//
// We use the unified `RulesetArray` shape from src/permission/index.ts
// ({ permission, pattern, action, reason? }) — same shape as the
// AgentInfo.permission rulesets, so agent rules can be merged directly.

export type Effect = "allow" | "deny" | "ask"

type Reply = "once" | "always" | "reject"

interface PendingRequest {
  id: string
  action: string
  resource: string
  agent?: string
  resolve: (value: boolean) => void
  reject: () => void
}

/**
 * A strategy for asking the user whether a tool call should be allowed.
 *
 * The chat loop registers its own prompt function that uses the existing
 * keypress handler (so the user's keystrokes are captured reliably while
 * the permission prompt is on-screen). When no function is registered,
 * the manager falls back to the default `readline`-based prompt — which
 * works for non-TTY callers (tests, server-side invocations).
 */
export type PermissionPromptRequest = {
  toolName: string
  resource: string
  args: Record<string, unknown>
  isDangerous: boolean
}

export type PermissionPromptReply = "once" | "always" | "reject"

export type PermissionPromptFunction = (
  req: PermissionPromptRequest,
) => Promise<PermissionPromptReply>

// ---- Wildcard matching (from opencode) ----

function wildcardMatch(input: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")

  return new RegExp("^" + escaped + "$", "s").test(input)
}

// ---- Evaluate: find last matching rule (opencode pattern) ----

/** The last rule that matches, or "ask" when none does. */
function evaluate(
  action: string,
  resource: string,
  ...rulesets: RulesetArray[]
): Ruleset {
  let match: Ruleset = { permission: action, pattern: "*", action: "ask" }
  for (const rule of rulesets.flat()) {
    if (
      wildcardMatch(action, rule.permission) &&
      wildcardMatch(resource, rule.pattern)
    ) {
      match = rule
    }
  }
  return match
}

// ---- Dangerous patterns ----

const DANGEROUS_PATTERNS: RegExp[] = [
  /rm\s+-rf/,
  /\bDROP\s+TABLE\b/i,
  /\bDROP\s+DATABASE\b/i,
  /git\s+push\s+.*--force/,
  /git\s+push\s+.*-f\b/,
  /chmod\s+-R\s*777/,
  /\bsudo\b/,
  /\bdd\s+if=/,
  />\s*\/dev\/sd/,
  /mkfs\.\w+/,
  /:()\s*\{.*:\s*\}.*:/,
  /curl\s+.*\|\s*bash/,
  /wget\s+.*\|\s*bash/,
  /\\x[0-9a-fA-F]{2}.*;.*;.*;/,
  /pkill\s+-9/,
  /killall\s+/,
  /shutdown\s+now/,
  /reboot\b/,
  /init\s+0/,
  /init\s+6/,
]

// ---- Default rulesets ----
//
// Uses the unified RulesetArray shape so agent rulesets merge seamlessly.
// Read-only tools are allow; write/exec are ask; orchestration tools
// (task, delegate, switch_to_agent_mode) are allow because they gate
// their own actions.

// Commands that only read, written as their first words. Anything that can write a
// file, change a repository or a service, or run code from the project is left out:
// it asks. Options that would do so are checked in command-safety.ts.
const READONLY_COMMANDS: string[] = [
  // Git
  "git status", "git log", "git diff", "git show", "git shortlog", "git describe",
  "git grep", "git blame", "git whatchanged", "git ls-files", "git ls-tree",
  "git ls-remote", "git rev-parse", "git rev-list", "git name-rev", "git cherry",
  "git bisect visualize", "git worktree list", "git submodule status",
  "git check-ignore", "git hash-object", "git cat-file", "git count-objects",
  "git var", "git version", "git verify-commit", "git verify-tag", "git verify-pack",
  "git help", "git clean -n", "git clean -nd", "git clean -ndx",
  "git branch -a", "git branch -r", "git branch -v", "git branch -vv",
  "git branch --list", "git branch --show-current",
  "git tag -l", "git tag --list",
  "git stash list", "git stash show",
  "git reflog show",
  "git remote -v", "git remote show", "git remote get-url",
  "git config --get", "git config --get-all", "git config --get-regexp",
  "git config --list", "git config -l",

  // Shell
  "ls", "cat", "pwd", "which", "head", "tail", "wc", "echo", "find", "grep", "rg",
  "ack", "ag", "type", "file", "stat", "du", "df", "printenv", "uname", "sysctl",
  "tree", "dirname", "basename", "realpath", "readlink", "sort", "uniq", "cut", "tr",
  "od", "hexdump", "xxd", "nl", "pr", "fold", "expand", "unexpand", "yes", "seq",
  "tsort", "comm", "diff", "sdiff", "cmp",
  "patch --dry-run", "patch -C", "patch --check",

  // Package and tool information
  "pipenv --venv", "poetry env info", "bun pm ls", "npm ls", "pnpm ls",
  "pip list", "pip show", "pip freeze", "pipdeptree",
  "gem list", "gem contents", "gem specification",
  "go list", "go doc", "go version",

  // GitHub CLI
  "gh pr view", "gh issue view", "gh repo list", "gh search", "gh release list",
  "gh run list", "gh status",

  // Containers
  "docker ps", "docker images", "docker inspect", "docker logs", "docker info",
  "docker version", "docker network ls", "docker volume ls", "docker stats",
  "podman ps", "podman images", "podman inspect", "podman logs", "podman info",
  "podman version",
  "kubectl get", "kubectl describe", "kubectl logs", "kubectl top",
  "kubectl api-resources", "kubectl api-versions", "kubectl explain", "kubectl version",

  // Processes and packages
  "ps", "lsof", "netstat", "ss", "top -l", "vm_stat", "iostat", "sar",
  "man", "apropos", "whatis", "brew list", "brew search", "brew info", "brew deps",
  "apt list", "apt-cache", "dnf list", "dnf info", "dpkg -l", "dpkg --list",
  "nix-env -q", "system_profiler",

  // Network lookups
  "dig", "nslookup", "host", "ping -c", "traceroute", "whois",
]

// Allowed only exactly as written: with more words they could change something.
const READONLY_EXACT: string[] = [
  "git branch", "git tag", "git remote", "git reflog",
  "env", "export", "date", "cal", "uptime", "whoami", "id", "hostname", "arch",
  "brew outdated", "sw_vers",
  "node --version", "npm --version", "npx --version", "tsc --version", "tsc --noEmit",
  "stylelint --version",
]

const READONLY_RULES: RulesetArray = [
  ...READONLY_COMMANDS.flatMap((words) => [words, `${words} *`]),
  ...READONLY_EXACT,
].map((pattern) => ({ permission: "run_command", pattern, action: "allow" as const }))

const readOnlyRules = new Set<Ruleset>(READONLY_RULES)

const DEFAULT_RULES: RulesetArray = [
  // Read-only tools: always allowed
  { permission: "read_file", pattern: "*", action: "allow" },
  { permission: "search_files", pattern: "*", action: "allow" },
  { permission: "url_fetch", pattern: "*", action: "allow" },
  { permission: "web_search", pattern: "*", action: "allow" },
  { permission: "read_instructions", pattern: "*", action: "allow" },
  { permission: "todo_read", pattern: "*", action: "allow" },
  { permission: "todo_write", pattern: "*", action: "allow" },
  { permission: "question", pattern: "*", action: "allow" },
  { permission: "task", pattern: "*", action: "allow" },
  { permission: "delegate", pattern: "*", action: "allow" },
  { permission: "switch_to_agent_mode", pattern: "*", action: "allow" },

  // Write/execute tools: ask by default (catch-alls come FIRST so specific
  // read-only patterns below override them: the last matching rule wins).
  { permission: "write_file", pattern: "*", action: "ask" },
  { permission: "edit_file", pattern: "*", action: "ask" },
  { permission: "run_command", pattern: "*", action: "ask" },
  { permission: "code_exec", pattern: "*", action: "ask" },

  // Read-only git and shell commands: auto-allowed (override the catch-all
  // above — later rules win).
  ...READONLY_RULES,
]

// ---- In-memory saved rules (persisted for the session) ----

let sessionSavedRules: RulesetArray = []

// ---- Judging a command line ----

/**
 * The rule that decides a shell line. Every command on it is judged, and the
 * strictest answer wins. A rule that allows everything ("*") is the only one that
 * can allow a line that cannot be split.
 */
function judgeCommand(line: string, rules: RulesetArray): Ruleset {
  const ask: Ruleset = { permission: "run_command", pattern: "*", action: "ask" }
  const judge = (command: string, words?: string[]): Ruleset => {
    const rule = evaluate("run_command", command, rules)
    if (rule.action !== "allow" || rule.pattern === "*") return rule
    // An "always" answer never covers a destructive command: the prompt does not offer it.
    if (sessionSavedRules.includes(rule) && DANGEROUS_PATTERNS.some((p) => p.test(command))) return ask
    if (words && readOnlyRules.has(rule) && writesOrRuns(words)) return ask
    return rule
  }

  const whole = evaluate("run_command", line, rules)
  if (whole.action === "deny") return whole

  const commands = splitCommand(line)
  if (!commands) {
    const refusal = roughCommands(line)
      .map((part) => evaluate("run_command", part, rules))
      .find((rule) => rule.action !== "allow" && rule.pattern !== "*")
    if (refusal) return refusal
    return whole.action === "allow" && whole.pattern !== "*" ? ask : whole
  }

  const decisions = commands.map((words) => judge(words.join(" "), words))
  return (
    decisions.find((rule) => rule.action === "deny") ??
    decisions.find((rule) => rule.action === "ask") ??
    decisions[0]!
  )
}

function decide(toolName: string, resource: string, rules: RulesetArray): Ruleset {
  return toolName === "run_command" ? judgeCommand(resource, rules) : evaluate(toolName, resource, rules)
}

// ---- Current-agent and parent-agent thread-local ----
//
// Wrapped tools set these so permissionManager.check() can scope its
// ruleset to the calling agent chain (agent + its parent) without
// having to thread agentName through every call site.
let currentAgent: string | undefined = undefined
let parentAgent: string | undefined = undefined

export function setCurrentAgent(name: string | undefined): void {
  currentAgent = name
}

export function getCurrentAgent(): string | undefined {
  return currentAgent
}

export function setParentAgent(name: string | undefined): void {
  parentAgent = name
}

export function getParentAgent(): string | undefined {
  return parentAgent
}

// ---- Resource extraction ----

function getResource(toolName: string, args: Record<string, unknown>): string {
  switch (toolName) {
    case "write_file":
      return String(args.path || "")
    case "edit_file":
      return String(args.path || "")
    case "run_command":
      return String(args.command || "")
    case "code_exec":
      return String(args.code || "").slice(0, 80)
    case "general_agent":
      return "general" // so "always" covers later general agents too
    default:
      return String(args.path || args.command || args.pattern || "*")
  }
}

export interface PermissionCheckOptions {
  agentName?: string
}

// ---- PermissionManager ----

export class PermissionManager {
  private pendingRequests: Map<string, PendingRequest> = new Map()
  private requestCounter = 0
  private sessionLevel: "allow" | "deny" | "ask" | null = null
  private promptFn: PermissionPromptFunction | null = null

  setSessionLevel(level: "allow" | "deny" | "ask" | null): void {
    this.sessionLevel = level
  }

  getSessionLevel(): "allow" | "deny" | "ask" | null {
    return this.sessionLevel
  }

  /**
   * Register a prompt strategy. The chat loop registers its own (which
   * uses the keypress handler); tests can register a stub; the default
   * is a `readline`-based prompt for non-TTY environments.
   */
  setPromptFunction(fn: PermissionPromptFunction | null): void {
    this.promptFn = fn
  }

  isDangerousCommand(command: string): boolean {
    return DANGEROUS_PATTERNS.some((pattern) => pattern.test(command))
  }

  async check(
    toolName: string,
    args: Record<string, unknown>,
    opts: PermissionCheckOptions = {},
  ): Promise<boolean> {
    // 1. Session-level override
    if (this.sessionLevel === "allow") return true
    if (this.sessionLevel === "deny") return false

    // 2. Extract resource
    const resource = getResource(toolName, args)

    // 3. Resolve agent ruleset (if a subagent is the caller).
    //    If a parent agent is set, merge parent + child rules so the
    //    parent's DENY always overrides the child's ALLOW.
    const resolvedAgent = opts.agentName ?? currentAgent
    const resolvedParent = parentAgent
    let agentRuleset: RulesetArray | undefined

    if (resolvedAgent && resolvedParent) {
      // Merge parent + child with parent-deny inheritance
      const childRules = agentService.get(resolvedAgent)?.info.permission
      const parentRules = agentService.get(resolvedParent)?.info.permission
      if (childRules || parentRules) {
        const { mergeParentChildPermissions } = await import("src/agents/lib/subagent-permissions.ts")
        agentRuleset = mergeParentChildPermissions(childRules, parentRules)
      }
    } else if (resolvedAgent) {
      agentRuleset = agentService.get(resolvedAgent)?.info.permission
    }

    // 4. Evaluate rules — order matters (later rules override earlier,
    //    via findLast):
    //    1. DEFAULT_RULES (broad: "write_file → ask", "read_file → allow")
    //    2. agent ruleset (specific overrides — `*` catch-all means
    //       "allow everything the agent has no specific rule for")
    //    3. sessionSavedRules (user's "always" grants win over agent)
    const allRules: RulesetArray = [
      ...DEFAULT_RULES,
      ...(agentRuleset ?? []),
      ...sessionSavedRules,
    ]
    const rule = decide(toolName, resource, allRules)

    // 5. Short-circuit
    if (rule.action === "allow") return true
    if (rule.action === "deny") return false

    // 6. Ask the user (only top-level agent prompts; subagent failures
    //    just deny silently to avoid spamming the user mid-task)
    const isDangerous = toolName === "run_command" && this.isDangerousCommand(resource)
    if (resolvedAgent) {
      return false
    }
    return this.promptUser(toolName, resource, args, isDangerous)
  }

  private promptUser(
    toolName: string,
    resource: string,
    args: Record<string, unknown>,
    isDangerous: boolean,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const id = `req_${++this.requestCounter}`
      this.pendingRequests.set(id, {
        id,
        action: toolName,
        resource,
        resolve,
        reject: () => resolve(false),
      })

      const replyHandler = (reply: PermissionPromptReply) => {
        this.pendingRequests.delete(id)
        if (reply === "once") {
          this.onReplied(toolName, resource, "once")
          resolve(true)
        } else if (reply === "always") {
          sessionSavedRules.push({
            permission: toolName,
            pattern: this.alwaysPattern(toolName, resource),
            action: "allow",
          })
          this.onReplied(toolName, resource, "always")
          resolve(true)
        } else {
          this.onReplied(toolName, resource, "reject")
          resolve(false)
        }
      }

      // If a prompt function is registered (chat loop, tests, ...), delegate
      // to it. Otherwise fall back to the default `readline` prompt that
      // works in non-TTY environments.
      if (this.promptFn) {
        this.promptFn({
          toolName,
          resource,
          args,
          isDangerous,
        }).then(replyHandler)
        return
      }

      // Default path: non-TTY, server-side, or tests without a registered fn.
      this.renderReadlinePrompt(
        toolName,
        resource,
        args,
        isDangerous,
        replyHandler,
      )
    })
  }

  /**
   * Render the permission box via boxen (same UI as the chat-loop
   * registered prompt) and capture a single y/a/n answer via raw readline.
   *
   * This is the fallback for environments where no prompt function has
   * been registered. The chat loop registers its own so this path is
   * mostly hit by tests + non-TTY callers.
   *
   * If stdin is not a TTY (test environments, server-side), we don't
   * block waiting for input — we reject immediately and emit a clear
   * warning. Callers that need to handle non-interactive flows should
   * register a prompt function explicitly.
   */
  private renderReadlinePrompt(
    toolName: string,
    resource: string,
    args: Record<string, unknown>,
    isDangerous: boolean,
    onReply: (reply: PermissionPromptReply) => void,
  ) {
    const stdin = process.stdin

    // Non-interactive fallback: don't hang waiting for stdin. Caller
    // should have registered a prompt function for real interactions.
    if (!stdin.isTTY) {
      console.warn(
        `[permission-manager] No prompt function registered and stdin is not a TTY; denying ${toolName}(${resource})`,
      )
      onReply("reject")
      return
    }

    const wasRaw = stdin.isRaw
    if (stdin.isTTY) {
      stdin.setRawMode(false)
    }

    const borderColor = isDangerous ? theme.red : theme.amber
    const header = isDangerous ? " DANGEROUS OPERATION " : " Permission Request "

    let content = ""
    if (toolName === "write_file") {
      content = `Supercode wants to write:\n  ${chalk.cyan(resource)}`
      if (args.description) {
        content += `\n  ${chalk.dim(String(args.description))}`
      }
    } else if (toolName === "edit_file") {
      content = `Edit:\n  ${chalk.cyan(resource)}`
      if (args.description) {
        content += `\n  ${chalk.dim(String(args.description))}`
      }
      if (args.oldText) {
        const preview = String(args.oldText).slice(0, 60)
        content += `\n  Replacing: ${chalk.dim(preview)}${preview.length >= 60 ? "…" : ""}`
      }
    } else if (toolName === "run_command") {
      content = `Run:\n  $ ${chalk.cyan(resource)}`
      if (args.description) {
        content += `\n  ${chalk.dim(String(args.description))}`
      }
    } else if (toolName === "general_agent") {
      content = `Start a helper agent that changes files and runs\ncommands without asking again, to:\n  ${chalk.cyan(String(args.description || "").slice(0, 300))}`
    } else if (toolName === "code_exec") {
      const preview = resource.length > 80 ? resource.slice(0, 77) + "..." : resource
      content = `Execute code:\n  ${chalk.cyan(preview)}`
    }

    if (isDangerous) {
      content += `\n\n${chalk.red("This operation is potentially destructive.")}`
    }

    const box = boxen(content, {
      title: header,
      borderColor,
      padding: 1,
      margin: 1,
    })
    console.log(box)

    const rl = readline.createInterface({ input: stdin, output: process.stdout })

    const prompt = isDangerous
      ? "Allow this operation? (y/N): "
      : "[y] Once  [a] Always for session  [n] Deny: "

    rl.question(prompt, (answer) => {
      rl.close()

      if (stdin.isTTY && wasRaw) {
        stdin.setRawMode(true)
      }

      const a = answer.trim().toLowerCase()

      if (a === "y" || a === "yes") {
        onReply("once")
      } else if ((a === "a" || a === "always") && !isDangerous) {
        onReply("always")
      } else {
        onReply("reject")
      }
    })
  }

  private alwaysPattern(toolName: string, resource: string): string {
    if (toolName === "run_command") {
      const parts = resource.split(/\s+/)
      return (parts[0] ?? "") + " *"
    }
    if (toolName === "write_file") {
      const lastSlash = resource.lastIndexOf("/")
      return lastSlash >= 0 ? resource.slice(0, lastSlash + 1) + "*" : "*"
    }
    return resource
  }

  private onReplied(action: string, resource: string, reply: Reply): void {
    if (reply === "always") {
      const allRules: RulesetArray = [...DEFAULT_RULES, ...sessionSavedRules]
      for (const [id, pending] of this.pendingRequests) {
        if (pending.action !== action) continue
        const rule = decide(pending.action, pending.resource, allRules)
        if (rule.action === "allow") {
          pending.resolve(true)
          this.pendingRequests.delete(id)
        }
      }
    }
    // (no-op)

    if (reply === "reject") {
      for (const [id, pending] of this.pendingRequests) {
        if (pending.action !== action) continue
        pending.reject()
        this.pendingRequests.delete(id)
      }
    }
  }
}

export const permissionManager = new PermissionManager()