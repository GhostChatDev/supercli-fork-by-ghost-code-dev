import { posix } from "node:path"

// Which shell commands may run without asking. The command goes to /bin/sh (runtime/command.ts), so a text pattern
// such as "git status*" is not enough: it also matches "git status; anything". Here the command is split into words
// the way sh reads it, and only listed programs with harmless arguments pass. Anything in doubt is asked.

type Word = { text: string; glob: boolean }

/**
 * The commands of a pipeline, or null when the line is more than a plain command or pipeline: a second command
 * (; & && || newline), a redirect, $ or backtick expansion, a subshell, a backslash, a comment, or an unclosed quote.
 */
export function splitCommand(line: string, platform: string = process.platform): Word[][] | null {
  // cmd.exe does not treat single quotes as quotes, so there these signs are refused wherever they stand.
  if (platform === "win32" && /[&|<>^%()\r\n]/.test(line)) return null

  const pipeline: Word[][] = [[]]
  let word: Word | null = null
  let quote: "'" | '"' | null = null

  const end = () => {
    if (word) pipeline[pipeline.length - 1]!.push(word)
    word = null
  }

  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (quote) {
      if (c === quote) quote = null
      else if (quote === '"' && (c === "$" || c === "`" || (c === "\\" && /[$`"\\\n]/.test(line[i + 1] ?? "")))) return null
      else word!.text += c
      continue
    }
    if (c === " " || c === "\t") end()
    else if (c === "|") {
      end()
      pipeline.push([])
    } else if (/[;&<>`$()\\\r\n]/.test(c)) return null
    // A comment would hide words from sh that the checks below still read.
    else if (c === "#" && !word) return null
    else {
      word ??= { text: "", glob: false }
      if (c === "'" || c === '"') quote = c
      else {
        if (/[*?[{]/.test(c)) word.glob = true
        word.text += c
      }
    }
  }
  end()

  if (quote || pipeline.some((words) => words.length === 0)) return null
  return pipeline
}

type Check = (args: Word[]) => boolean

// Each program below says which options it may have. An option that is not listed is asked: a list of bad options
// always misses one (git config, sdiff --diff-program, apt -o and others each ran a program or wrote a file).
const any: Check = () => true
// An unquoted * could expand to a file named like an option, so programs with harmful options get no globs.
const noGlob = (check: (args: string[]) => boolean): Check => (args) =>
  args.every((a) => !a.glob) && check(args.map((a) => a.text))
/** Every argument that starts with "-" must match; other arguments are free. */
const flags = (allowed: RegExp): Check => noGlob((args) => args.every((a) => !a.startsWith("-") || allowed.test(a)))
const noFlags = flags(/(?!)/)
// A path could name a package file in the project, and reading one can run it.
const namesOnly = noGlob((args) => args.every((a) => !/^-|[\/\\]|\.(rb|gem|gemspec)$/.test(a)))
const exactly = (...allowed: string[]): Check => noGlob((args) => args.every(Boolean) && allowed.includes(args.join(" ")))
const sub = (table: Record<string, Check>): Check => (args) => {
  const [first, ...rest] = args
  if (!first || first.glob || !Object.hasOwn(table, first.text)) return false
  return table[first.text]!(rest)
}

// git takes shortened long options (--outp for --output), so long names are matched whole.
const GIT_FLAGS =
  /^(-\d+|-[pswbuzraqt]|-vv?|-n\d*|-U\d+|-[MC]\d*|-[SGL].+|--|--(oneline|stat|numstat|shortstat|name-only|name-status|graph|all|decorate|abbrev-commit|cached|staged|no-index|porcelain|short|branch|follow|reverse|merges|no-merges|first-parent|show-toplevel|abbrev-ref|is-inside-work-tree|verify|patch|summary|word-diff|ignore-space-change|ignore-all-space|check|count|others|exclude-standard|modified|tags|heads|recursive|untracked-files=\w+|unified=\d+|max-count=\d+|format=.*|pretty(=.*)?|author=.*|since=.*|until=.*|grep=.*|date=.*))$/
const gitRead = flags(GIT_FLAGS)
const gitListOrShow: Check = (args) => (args[0]?.text === "list" || args[0]?.text === "show") && gitRead(args.slice(1))

const git = sub({
  ...Object.fromEntries(
    [
      "status", "log", "diff", "show", "shortlog", "describe", "blame", "whatchanged", "cherry", "name-rev",
      "rev-parse", "rev-list", "ls-files", "ls-tree", "cat-file", "count-objects", "check-ignore", "verify-commit",
      "verify-tag", "verify-pack", "var", "version",
    ].map((name) => [name, gitRead]),
  ),
  grep: flags(/^(-[nilEFcwvhHIPq]+|-e|-[ABC]\d*|--|--(cached|untracked|line-number|ignore-case|files-with-matches|count))$/),
  "hash-object": noFlags,
  branch: noGlob((args) => args.every((a) => /^(-a|-r|-v|-vv|--all|--remotes|--list|--show-current)$/.test(a))),
  tag: noGlob((args) => args.length === 0 || ((args[0] === "-l" || args[0] === "--list") && args.slice(1).every((a) => !a.startsWith("-")))),
  remote: noGlob((args) => args.length === 0 || args.join(" ") === "-v" || (args[0] === "get-url" && args.length === 2 && !args[1]!.startsWith("-"))),
  stash: gitListOrShow,
  reflog: (args) => args.length === 0 || (args[0]!.text === "show" && gitRead(args.slice(1))),
  // The reading flag must come first: after a name, git takes "--get" as a value and writes.
  config: noGlob((args) => {
    const rest = args.slice(args.findIndex((a) => !/^--(global|local|system)$/.test(a)))
    return /^(--get|--get-all|--get-regexp|--list|-l)$/.test(rest[0] ?? "") && rest.slice(1).every((a) => !a.startsWith("-"))
  }),
  worktree: sub({ list: noFlags }),
  submodule: sub({ status: gitRead }),
  clean: noGlob((args) => args.includes("-n") && args.every((a) => /^-[ndxX]+$/.test(a))),
})

const container = { ps: any, images: any, logs: any, info: any, stats: any, version: any }

const kube = noGlob(
  (args) =>
    !args.some((a) => /secret/i.test(a)) &&
    args.every((a) => !a.startsWith("-") || /^(-n|-o|-l|-A|--all-namespaces|--namespace=.+|--output=(wide|yaml|json|name)|--tail=\d+)$/.test(a)),
)

const npmList = flags(/^(-g|--global|--all|--json|--long|--depth=\d+)$/)
const pipList = flags(/^(-v|--verbose|--outdated|--format=\w+)$/)

// Not listed, so always asked: env, printenv, node -e, gh api, network tools (they can send file contents out),
// and programs that run code or write (cargo check and metadata, go list, eslint, prettier, apt, sdiff and others).
const READ_ONLY: Record<string, Check> = {
  ...Object.fromEntries(
    [
      "ls", "cat", "pwd", "which", "head", "tail", "wc", "echo", "grep", "type", "stat", "du", "df", "cal",
      "uptime", "uname", "whoami", "id", "dirname", "basename", "realpath", "readlink", "cut", "tr", "od",
      "hexdump", "nl", "pr", "fold", "expand", "unexpand", "seq", "tsort", "comm", "diff", "cmp", "sw_vers",
    ].map((name) => [name, any]),
  ),
  find: flags(/^-(\d+|name|iname|path|ipath|regex|type|maxdepth|mindepth|size|mtime|mmin|newer|print|print0|not|o|a|empty|prune)$/),
  rg: flags(/^(-[inlvwcFoSuLNHsx.]+|-[ABCm]\d*|-[gte]|--(files|hidden|no-ignore|json|count|ignore-case|fixed-strings|files-with-matches|line-number|glob=.*|type=.*|max-count=\d+))$/),
  sort: flags(/^(-[bdfghiMnRruVcCsmz]+|-[kt].*)$/),
  // A second file name is where uniq writes.
  uniq: noGlob((args) => args.every((a) => a !== "-" && (!a.startsWith("-") || /^(-[cdui]+|-[fsw]\d+)$/.test(a))) && args.filter((a) => !a.startsWith("-")).length <= 1),
  tree: flags(/^(-[adfhsCFnIiL]+|--noreport|--dirsfirst)$/),
  file: flags(/^(-[bihkLNrs]+|--mime|--mime-type|--brief)$/),
  // "e" and "-E" print the environment of other processes, keys included.
  ps: noGlob((args) => args.every((a) => /^(aux|-aux|-ef|-e|-A|-f)$/.test(a))),
  date: noGlob((args) => args.every((a) => a === "-u" || a.startsWith("+"))),
  hostname: exactly("", "-s", "-f"),
  arch: exactly(""),
  git,
  gh: sub({
    pr: sub({ view: any }),
    issue: sub({ view: any }),
    repo: sub({ list: any }),
    release: sub({ list: any }),
    run: sub({ list: any }),
    search: any,
    status: any,
  }),
  docker: sub({ ...container, network: sub({ ls: any }), volume: sub({ ls: any }) }),
  podman: sub(container),
  kubectl: sub(
    Object.fromEntries(["get", "describe", "logs", "top", "api-resources", "api-versions", "explain", "version"].map((name) => [name, kube])),
  ),
  npm: sub({ ls: npmList, "--version": exactly("") }),
  pnpm: sub({ ls: npmList }),
  npx: sub({ "--version": exactly("") }),
  node: sub({ "--version": exactly("") }),
  pip: sub({ list: pipList, show: pipList, freeze: pipList }),
  pipenv: sub({ "--venv": exactly("") }),
  poetry: sub({ env: sub({ info: noFlags }) }),
  cargo: sub({ fmt: exactly("--check") }),
  go: sub({ doc: flags(/^-(all|src|short)$/), version: exactly("") }),
  rustup: sub({ show: exactly(""), toolchain: sub({ list: exactly("") }) }),
  rustc: sub({ "--version": exactly("") }),
  tsc: noGlob((args) => args.join(" ") === "--version" || /^--noEmit( (-p|--project) [^- ]\S*)?( --pretty)?$/.test(args.join(" "))),
  stylelint: exactly("--version"),
  gem: sub({ list: noFlags, contents: namesOnly, specification: namesOnly }),
  brew: sub({ list: noFlags, search: noFlags, info: namesOnly, deps: namesOnly, outdated: noFlags }),
  dpkg: sub({ "-l": noFlags, "--list": noFlags }),
}

// /proc/<pid>/environ holds API keys. Ask for any argument that could lead there: a "proc" folder, /dev links
// into it (/dev/fd/..), the whole disk (grep -r), or a glob that sh could widen into one of these.
function mayReachSecrets({ text, glob }: Word): boolean {
  const path = text.replace(/\/(\.?\/)+/g, "/")
  const parts = path.split("/")
  if (parts.includes("proc")) return true
  if (parts.includes("dev") && (parts.includes("..") || /(^|\/)dev\/(fd|std)/.test(path))) return true
  if (path === "/" || /^(\.\.\/?)+$/.test(path) || (parts.includes("..") && posix.normalize(path) === "/")) return true
  // Only the last part of a relative path may hold a glob, and it may not start with a dot (".?" matches "..").
  return glob && (path.startsWith("/") || path.includes("{") || parts.some((p) => p.startsWith(".")) || /[*?[].*\//.test(path))
}

/** True when every command of the line only reads. */
export function isReadOnlyCommand(line: string, platform: string = process.platform): boolean {
  const pipeline = splitCommand(line, platform)
  if (!pipeline) return false
  return pipeline.every(([program, ...args]) => {
    const name = program!.text
    return !program!.glob && !args.some(mayReachSecrets) && Object.hasOwn(READ_ONLY, name) && READ_ONLY[name]!(args)
  })
}

/** One command, no chain and no pipe: what a saved "always allow" pattern may cover. */
export function isSingleCommand(line: string, platform: string = process.platform): boolean {
  return splitCommand(line, platform)?.length === 1
}

/** A rough split that only finds more commands to refuse, never to allow. */
export function roughCommands(line: string): string[] {
  return line.split(/\$\(|[;&|()`{}\n]+/).map((part) => part.trim()).filter(Boolean)
}
