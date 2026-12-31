/**
 * Reading a shell line before the permission rules judge it.
 *
 * The rules match text such as "cat *", which also matches "cat a; rm b". So a line
 * is first split into the commands the shell would really run, and each is judged.
 */

// Redirects that cannot create or change a file: 2>&1, >/dev/null and the like.
const HARMLESS_REDIRECT = /^(?:>&[12](?![^\s;&|])|>>?[ \t]*\/dev\/null(?![^\s;&|]))/

/**
 * The commands on a line, as lists of words with the quotes removed.
 * `null` when the line writes to a file, substitutes, groups or cannot be read:
 * its parts cannot be judged, so the user has to.
 */
export function splitCommand(line: string, windows = process.platform === "win32"): string[][] | null {
  // cmd.exe quotes differently, so there no special character is safe, quoted or not.
  if (windows) {
    if (/[;&|<>^%!()`\r\n]/.test(line)) return null
    const words = line.replace(/"/g, "").split(/\s+/).filter(Boolean)
    return words.length ? [words] : null
  }

  const commands: string[][] = []
  let words: string[] = []
  let word: string | null = null
  let quote = ""
  const add = (c: string) => { word = (word ?? "") + c }
  const endWord = () => { if (word !== null) words.push(word); word = null }
  const endCommand = () => { endWord(); if (words.length) commands.push(words); words = [] }

  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    const next = line[i + 1] ?? ""
    if (quote === "'") {
      if (c === "'") quote = ""
      else add(c)
    } else if (quote === '"') {
      if (c === '"') quote = ""
      else if (c === "`" || (c === "$" && (next === "(" || next === "{"))) return null
      else if (c === "\\" && next === "\n") return null
      else if (c === "\\" && '"\\$`'.includes(next)) { add(next); i++ }
      else add(c)
    } else if (c === "'" || c === '"') {
      quote = c
      add("")
    } else if (c === "\\") {
      if (next === "" || next === "\n") return null
      add(next)
      i++
    } else if (c === " " || c === "\t") {
      endWord()
    } else if (c === "#" && word === null) {
      while (i + 1 < line.length && line[i + 1] !== "\n") i++
    } else if (c === ">") {
      const redirect = HARMLESS_REDIRECT.exec(line.slice(i))
      if (!redirect) return null
      if (word === "1" || word === "2") word = null // the number belongs to the redirect
      i += redirect[0].length - 1
    } else if (c === ";" || c === "\n" || c === "|" || c === "&") {
      if (c === "&" && next === ">") return null
      endCommand()
      if ((c === "&" && next === "&") || (c === "|" && (next === "|" || next === "&"))) i++
    } else if ("<(){}`$\r".includes(c)) {
      return null // "$" outside quotes can add words or options nobody has seen
    } else {
      add(c)
    }
  }
  if (quote) return null
  endCommand()
  return commands.length ? commands : null
}

/** A rough split that only finds more commands to refuse, never to allow. */
export function roughCommands(line: string): string[] {
  return line.split(/\$\(|[;&|()`{}\n]+/).map((part) => part.trim()).filter(Boolean)
}

// Options that make a program that usually only reads write a file or start another program.
type Unsafe = { long?: string[]; short?: string; exact?: string[] }
const UNSAFE: Record<string, Unsafe> = {
  find: { exact: ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"] },
  git: { long: ["--output", "--ext-diff", "--textconv", "--filters", "--open-files-in-pager", "--upload-pack", "--exec", "--no-dry-run"], short: "O" },
  sort: { long: ["--output", "--compress-program"], short: "o" },
  sdiff: { long: ["--output", "--diff-program"], short: "o" },
  patch: { long: ["--output", "--reject-file"], short: "or" },
  tree: { short: "oR" },
  rg: { long: ["--pre", "--hostname-bin"] },
  ag: { long: ["--pager"] },
  ack: { long: ["--pager", "--ackrc"] },
  man: { long: ["--pager", "--html"], short: "PH" },
  file: { long: ["--compile"], short: "C" },
  xxd: { short: "r" },
  sar: { short: "o" },
  ss: { long: ["--kill"], short: "K" },
  sysctl: { long: ["--write", "--load", "--system"], short: "wpf" },
  "apt-cache": { long: ["--option", "--config-file"], short: "oc" },
  go: { exact: ["-toolexec", "-mod", "-modfile"] },
  kubectl: { long: ["--kubeconfig"] },
}

/** Could this command, from the read-only list, write or run something after all? */
export function writesOrRuns(words: string[]): boolean {
  const [program = "", ...args] = words
  const options = args.filter((a) => a.startsWith("-"))
  const values = args.filter((a) => !a.startsWith("-"))
  // A pattern in an option could expand to any option.
  if (options.some((a) => /[*?[]/.test(a.split("=")[0]!))) return true
  // These two write their second file name.
  if ((program === "uniq" || program === "xxd") && values.length > 1) return true
  if (program === "sysctl" && args.some((a) => a.includes("="))) return true
  if (program === "git" && args[0] === "hash-object" && options.some((a) => /^-[a-z]*w/.test(a))) return true
  if (program === "git" && args[0] === "branch" && options.some((a) => /^-[a-z]*[dDmMcCfu]|^--(del|mov|cop|for|set|uns|edit)/.test(a))) return true
  if (program === "git" && args[0] === "tag" && options.some((a) => /^-[a-z]*[dfasmF]|^--(del|for|ann|sig|mes|fil)/.test(a))) return true

  const unsafe = UNSAFE[program]
  if (!unsafe) return false
  return options.some((option) => {
    const name = option.split("=")[0]!
    if (unsafe.exact?.includes(name)) return true
    // Long options may be shortened ("--outp" means "--output").
    if (name.startsWith("--")) return name.length > 2 && !!unsafe.long?.some((long) => long.startsWith(name) || name === long)
    return !!unsafe.short && [...name.slice(1)].some((letter) => unsafe.short!.includes(letter))
  })
}
