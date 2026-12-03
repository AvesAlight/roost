// Linear DM grammar: `watch linear <ID>` and `watch linear-team <TEAM>`.
// Built on the public tryClaimWatch, so it ships with the linear plugins.
import { tryClaimWatch, type ParseResult, type Verb } from '../../plugin-api.js'

export interface PerLinearIdCommand {
  verb: Verb
  identifier: string
  channels: string[]
}

// Linear identifier — uppercase team key, dash, positive integer. Strict by
// design: lowercase forms get a fixit so a typo doesn't silently land in a
// different plugin's slice.
const LINEAR_ID_RE = /^[A-Z]+-\d+$/
const LINEAR_ID_CI_RE = /^[A-Za-z]+-\d+$/

// Try to claim a per-Linear-ID line (target=`linear`, spec `^[A-Z]+-\d+$`).
export function tryClaimPerLinearId(line: string): ParseResult<PerLinearIdCommand> | null {
  return tryClaimWatch<{ identifier: string }>('linear', line, {
    missingSpec: verb => `${verb} linear requires an identifier (e.g. C-758)`,
    matchSpec: (rest, verb) => {
      const specTok = rest[0]
      if (LINEAR_ID_RE.test(specTok)) return { spec: { identifier: specTok }, consumed: 1 }
      if (LINEAR_ID_CI_RE.test(specTok)) {
        return { error: `${verb} linear: identifier "${specTok}" must be uppercase team key (try "${specTok.toUpperCase()}")` }
      }
      return { error: `${verb} linear: "${specTok}" is not a Linear identifier matching ${LINEAR_ID_RE.source}` }
    },
  })
}

export interface PerLinearTeamCommand {
  verb: Verb
  team: string
  project: string | null
  channels: string[]
}

// Quoted project filter — `project:"<name>"`. Quotes are required (not
// optional sugar) because Linear project names routinely contain spaces
// (e.g. "SDK 4.3.14"), which a plain whitespace tokenizer can't otherwise
// tell apart from channel/team tokens. Pulled out of the raw line *before*
// tokenizing so the quoted spaces never reach `tokenizeVerbLine`'s split.
const PROJECT_QUOTED_RE = /\bproject:"([^"]*)"/
const PROJECT_STRAY_RE = /^project:/i
const TEAM_RE = /^[A-Z]+$/

// Try to claim a per-Linear-team line for `target`. No shape-based defer —
// `linear-team` is an unambiguous keyword; no other plugin claims it.
//
// Known limitation, accepted as-is: a project name containing `,`/`;`/newline
// can't round-trip through a DM — `splitCommands` splits the message into
// per-line commands before this parser ever sees a line, so those characters
// never survive to reach the quoted-project regex below.
export function tryClaimPerLinearTeam(target: string, line: string): ParseResult<PerLinearTeamCommand> | null {
  // Strip the quoted project filter (if any) before tokenizing — its value may
  // contain spaces that a whitespace split would otherwise fragment.
  const quoted = line.match(PROJECT_QUOTED_RE)
  const strippedLine = quoted ? line.slice(0, quoted.index) + line.slice(quoted.index! + quoted[0].length) : line

  return tryClaimWatch<{ team: string; project: string | null }>(target, strippedLine, {
    missingSpec: verb => `${verb} requires a team key (e.g. C, MAR)`,
    matchSpec: (rest, verb) => {
      const specTok = rest[0]
      if (!TEAM_RE.test(specTok)) {
        return { error: `${verb}: "${specTok}" is not a valid team key — must be uppercase letters only (e.g. C, MAR)` }
      }
      // An unquoted or malformed `project:` token (e.g. `project:SDK`, or a
      // dropped closing quote) survives tokenizing as a stray token — fixit
      // rather than let it fall through to the generic channel-shape error.
      // An unquoted value with spaces only shows up here as its first token,
      // so point at the generic quoted form rather than echo a truncated guess.
      if (rest.slice(1).some(t => PROJECT_STRAY_RE.test(t))) {
        return { error: `${verb}: project filter must be quoted — try project:"<NAME>"` }
      }
      if (quoted && quoted[1] === '') {
        return { error: `${verb}: project filter must not be empty — project:"NAME"` }
      }
      return { spec: { team: specTok, project: quoted ? quoted[1] : null }, consumed: 1 }
    },
  })
}
