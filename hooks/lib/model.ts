// From GitHub's issues and pull requests and the local branches to the
// board's cards: the column rules (spec section 2) and the order (section 3).
// Pure: no `$`, so the tests run it directly.

import type { Board, Card, CiState, ColumnId, Container, PrBadge, Priority, SessionState } from '../../types'
import { launchOf, type Launch, type LaunchRule } from './launch'
import { oneLine } from './text'

/** Titles are cut so the board stays well under a `Client`'s 100,000 characters of props. */
const TITLE_LIMIT = 200

/** What a column asks of an issue's labels, beside its own rule; `any` null asks nothing. */
export type ColumnRule = { any: string[] | null; all: string[]; none: string[] }

export type Config = {
  columns: Record<ColumnId, ColumnRule>
  containers: string[]
  /** The labels that take an issue off the board. */
  exclude: string[]
  /** Spec section 7: the prompt a started card gets, the first matching rule's. */
  launch: LaunchRule[]
  branchPatterns: { issue: string; fallback: string; sandcastle: string }
  doneDays: number
  refreshSeconds: number
}

const anyOf = (...any: string[]): ColumnRule => ({ any, all: [], none: [] })
const NO_LABELS: ColumnRule = { any: null, all: [], none: [] }

export const DEFAULT_CONFIG: Config = {
  columns: {
    blocked: NO_LABELS,
    triage: anyOf('needs-triage'),
    needsInfo: anyOf('needs-info'),
    readyForAgent: anyOf('ready-for-agent'),
    readyForHuman: anyOf('ready-for-human'),
    inProgress: NO_LABELS,
    review: NO_LABELS,
    done: NO_LABELS,
  },
  containers: ['prd', 'ideas', 'wayfinder:map'],
  exclude: [],
  launch: [
    { label: 'needs-triage', prompt: '/triage #{n}' },
    { labelPrefix: 'wayfinder:', parentLabel: 'wayfinder:map', prompt: '/wayfinder #{n}' },
    { label: 'ready-for-human', prompt: '/implement #{n} ({title})' },
  ],
  branchPatterns: {
    issue: 'issue-(\\d+)',
    fallback: '-(\\d+)$',
    sandcastle: '^sandcastle/issue-(\\d+)$',
  },
  doneDays: 7,
  refreshSeconds: 60,
}

/** The columns left to right. */
export const COLUMNS: readonly { id: ColumnId; title: string }[] = [
  { id: 'blocked', title: 'Blocked' },
  { id: 'triage', title: 'Triage' },
  { id: 'needsInfo', title: 'Needs info' },
  { id: 'readyForAgent', title: 'Ready for agent' },
  { id: 'readyForHuman', title: 'Ready for human' },
  { id: 'inProgress', title: 'In progress' },
  { id: 'review', title: 'Review' },
  { id: 'done', title: 'Done' },
]

/** The label columns in their order of precedence. */
const LABEL_COLUMNS = ['triage', 'needsInfo', 'readyForAgent', 'readyForHuman'] as const

export const PRIORITIES: readonly Priority[] = ['Urgent', 'High', 'Medium', 'Low']

export type RawIssue = {
  /** The node id, which the Priority writes take. */
  id: string
  number: number
  title: string
  labels: { nodes: { name: string }[] }
  comments: { totalCount: number }
  parent: { number: number } | null
  blockedBy?: { nodes: { number: number; state: string }[] }
  issueFieldValues?: { nodes: RawFieldValue[] }
  closedByPullRequestsReferences?: { nodes: { number: number; state: string; isDraft: boolean }[] }
}

/** The owner's `Priority` issue field: its id and the id of each option it has. */
export type PriorityField = { fieldId: string; options: Partial<Record<Priority, string>> }

export type RawIssueField = { __typename?: string; id?: string; name?: string; options?: { id: string; name: string }[] }

/** The `Priority` single select among the owner's issue fields, found by name; null when there is none. */
export function priorityFieldOf(fields: RawIssueField[]): PriorityField | null {
  const field = fields.find(one => one.__typename === 'IssueFieldSingleSelect' && one.name === 'Priority')
  if (field?.id === undefined) return null
  const options: Partial<Record<Priority, string>> = {}
  for (const option of field.options ?? []) {
    const name = PRIORITIES.find(one => one === option.name)
    if (name !== undefined) options[name] = option.id
  }
  return { fieldId: field.id, options }
}

/** What `p` (cycle) or `P` (clear) makes of `current`, among the options the field has. */
export function nextPriority(
  current: Priority | null,
  action: 'cycle' | 'clear',
  field: PriorityField,
): Priority | null {
  if (action === 'clear') return null
  const steps: (Priority | null)[] = [null, ...PRIORITIES.filter(one => field.options[one] !== undefined)]
  return steps[(steps.indexOf(current) + 1) % steps.length] ?? null
}

export type RawFieldValue = {
  __typename?: string
  name?: string
  field?: { name?: string } | null
}

export type RawPr = {
  number: number
  headRefName: string
  body: string
  isDraft: boolean
  statusCheckRollup: { state: string } | null
}

export type Snapshot = {
  repo: string
  open: RawIssue[]
  done: RawIssue[]
  prs: RawPr[]
}

const labelsOf = (issue: RawIssue) => issue.labels.nodes.map(label => label.name)

export function priorityOf(issue: Pick<RawIssue, 'issueFieldValues'>): Priority | null {
  for (const value of issue.issueFieldValues?.nodes ?? []) {
    if (value.field?.name !== 'Priority') continue
    const name = PRIORITIES.find(one => one === value.name)
    if (name !== undefined) return name
  }
  return null
}

const rank = (priority: Priority | null) =>
  priority === null ? PRIORITIES.length : PRIORITIES.indexOf(priority)

/** Priority (Urgent first, none last), then number ascending. */
export function compareCards(a: Card, b: Card): number {
  return rank(a.priority) - rank(b.priority) || a.number - b.number
}

export function ciOf(rollup: RawPr['statusCheckRollup']): CiState | null {
  switch (rollup?.state) {
    case 'SUCCESS':
      return 'success'
    case 'FAILURE':
    case 'ERROR':
      return 'failure'
    case 'PENDING':
    case 'EXPECTED':
      return 'pending'
    default:
      return null
  }
}

const numberIn = (pattern: RegExp, text: string): number | null => {
  const match = pattern.exec(text)
  return match?.[1] === undefined ? null : Number(match[1])
}

/**
 * The open PRs by the issue they are for: `issue-<N>` in the head branch, else
 * `-<N>` at its end, else every `#N` in the body. The newest PR wins.
 */
export function prsByIssue(prs: RawPr[], config: Config): Map<number, PrBadge> {
  const issuePattern = new RegExp(config.branchPatterns.issue)
  const fallbackPattern = new RegExp(config.branchPatterns.fallback)
  const byIssue = new Map<number, PrBadge>()
  for (const pr of [...prs].sort((a, b) => a.number - b.number)) {
    const badge: PrBadge = { number: pr.number, isDraft: pr.isDraft, ci: ciOf(pr.statusCheckRollup) }
    const fromBranch =
      numberIn(issuePattern, pr.headRefName) ?? numberIn(fallbackPattern, pr.headRefName)
    const issues =
      fromBranch !== null
        ? [fromBranch]
        : [...(pr.body ?? '').matchAll(/(?<![\w/#])#(\d+)\b/g)].map(match => Number(match[1]))
    for (const issue of issues) byIssue.set(issue, badge)
  }
  return byIssue
}

/**
 * Local and remote branch names (no `origin/` prefix) by the issue they work
 * on: `issue-<N>` anywhere, or a Sandcastle branch `sandcastle/issue-<N>`.
 */
export function branchesByIssue(branches: string[], config: Config): Map<number, { isSandcastle: boolean }> {
  const issuePattern = new RegExp(config.branchPatterns.issue)
  const sandcastlePattern = new RegExp(config.branchPatterns.sandcastle)
  const byIssue = new Map<number, { isSandcastle: boolean }>()
  for (const branch of branches) {
    const sandcastle = numberIn(sandcastlePattern, branch)
    if (sandcastle !== null) {
      byIssue.set(sandcastle, { isSandcastle: true })
      continue
    }
    const issue = numberIn(issuePattern, branch)
    if (issue !== null && !byIssue.has(issue)) byIssue.set(issue, { isSandcastle: false })
  }
  return byIssue
}

const isContainer = (issue: RawIssue, config: Config) =>
  labelsOf(issue).some(label => config.containers.includes(label))

const isExcluded = (issue: RawIssue, config: Config) =>
  labelsOf(issue).some(label => config.exclude.includes(label))

/** A column's `all` and `none`. */
const passes = (rule: ColumnRule, labels: string[]) =>
  rule.all.every(label => labels.includes(label)) && !rule.none.some(label => labels.includes(label))

/** A column's `any`, `all` and `none`. */
const takes = (rule: ColumnRule, labels: string[]) =>
  (rule.any === null || rule.any.some(label => labels.includes(label))) && passes(rule, labels)

/**
 * The first column whose rule and labels match: Review, In progress (a branch,
 * or a session of the board that runs), Blocked, the label columns. Triage takes
 * the rest by its `all` and `none`; what it refuses has no column.
 */
function columnOf(
  issue: RawIssue,
  config: Config,
  pr: PrBadge | null,
  isInProgress: boolean,
): ColumnId | null {
  const labels = labelsOf(issue)
  const { columns } = config
  if (pr !== null && takes(columns.review, labels)) return 'review'
  if (isInProgress && takes(columns.inProgress, labels)) return 'inProgress'
  const isBlocked = (issue.blockedBy?.nodes ?? []).some(blocker => blocker.state === 'OPEN')
  if (isBlocked && takes(columns.blocked, labels)) return 'blocked'
  return LABEL_COLUMNS.find(id => takes(columns[id], labels)) ?? (passes(columns.triage, labels) ? 'triage' : null)
}

/** Priorities the board shows ahead of GitHub: the writes it has sent and not yet read back. */
export type PriorityOverrides = ReadonlyMap<number, Priority | null>

/** What the board adds to GitHub's answer beside the branches. */
export type BoardExtras = {
  /** Priorities the board shows ahead of GitHub. */
  overrides?: PriorityOverrides
  /** Why `p`/`P` do nothing; null (the default) while they work. */
  priorityOff?: string | null
  /** The state of each issue's sessions the board started (spec section 8). */
  sessions?: ReadonlyMap<number, SessionState>
  /** The first thing wrong with `.claude/kanban.json`; null (the default) when nothing is. */
  configProblem?: string | null
}

/** A session that runs: it puts its card in In progress. */
const isLive = (state: SessionState | null) => state !== null && state !== 'ended'

function cardOf(
  issue: RawIssue,
  column: ColumnId,
  config: Config,
  extras: Required<BoardExtras>,
  parentLabels: string[],
): Omit<Card, 'pr' | 'isSandcastle'> {
  const hidden = new Set([
    ...config.containers,
    ...Object.values(config.columns).flatMap(rule => [...(rule.any ?? []), ...rule.all]),
  ])
  const { overrides } = extras
  const session = extras.sessions.get(issue.number) ?? null
  const launch = launchOf(issue.number, issue.title, column, labelsOf(issue), parentLabels, config, session)
  return {
    number: issue.number,
    title: oneLine(issue.title).slice(0, TITLE_LIMIT),
    column,
    labels: labelsOf(issue)
      .filter(label => !hidden.has(label))
      .slice(0, 3),
    comments: issue.comments.totalCount,
    priority: overrides.has(issue.number) ? (overrides.get(issue.number) ?? null) : priorityOf(issue),
    parent: issue.parent?.number ?? null,
    session,
    startAs: launch.kind === 'none' ? null : launch.kind,
    noStart: launch.kind === 'none' ? launch.reason : null,
  }
}

/** The labels of an issue's parent while it is open (a closed one is not in the snapshot). */
function parentLabelsIn(snapshot: Snapshot): (issue: RawIssue) => string[] {
  const openLabels = new Map(snapshot.open.map(issue => [issue.number, labelsOf(issue)]))
  return issue => (issue.parent === null ? [] : (openLabels.get(issue.parent.number) ?? []))
}

/** What `s` does for the card of `number` standing in `column`, its sessions in `session`. */
export function launchIn(
  snapshot: Snapshot,
  number: number,
  column: ColumnId,
  config: Config,
  session: SessionState | null,
): Launch {
  const issue = snapshot.open.find(one => one.number === number) ?? snapshot.done.find(one => one.number === number)
  if (issue === undefined) return { kind: 'none', reason: `#${number} is not on the board` }
  return launchOf(number, issue.title, column, labelsOf(issue), parentLabelsIn(snapshot)(issue), config, session)
}

export function buildBoard(
  snapshot: Snapshot,
  branches: string[],
  config: Config,
  updatedAt: number,
  extras: BoardExtras = {},
): Board {
  const all: Required<BoardExtras> = {
    overrides: extras.overrides ?? new Map(),
    priorityOff: extras.priorityOff ?? null,
    configProblem: extras.configProblem ?? null,
    sessions: extras.sessions ?? new Map(),
  }
  const parentLabelsOf = parentLabelsIn(snapshot)
  const prs = prsByIssue(snapshot.prs, config)
  const inProgress = branchesByIssue(branches, config)
  const containers: Container[] = []
  const cards: Card[] = []

  for (const issue of snapshot.done) {
    if (isExcluded(issue, config) || isContainer(issue, config)) continue
    if (!takes(config.columns.done, labelsOf(issue))) continue
    cards.push({ ...cardOf(issue, 'done', config, all, parentLabelsOf(issue)), pr: null, isSandcastle: false })
  }

  for (const issue of snapshot.open) {
    if (isExcluded(issue, config)) continue
    if (isContainer(issue, config)) {
      containers.push({ number: issue.number, title: oneLine(issue.title).slice(0, TITLE_LIMIT) })
      continue
    }
    const linked = (issue.closedByPullRequestsReferences?.nodes ?? []).find(pr => pr.state === 'OPEN')
    const pr =
      prs.get(issue.number) ??
      (linked === undefined ? null : { number: linked.number, isDraft: linked.isDraft, ci: null })
    const branch = inProgress.get(issue.number)
    const column = columnOf(issue, config, pr, branch !== undefined || isLive(all.sessions.get(issue.number) ?? null))
    if (column === null) continue
    cards.push({
      ...cardOf(issue, column, config, all, parentLabelsOf(issue)),
      pr,
      isSandcastle: branch?.isSandcastle === true,
    })
  }

  containers.sort((a, b) => a.number - b.number)
  cards.sort(compareCards)
  return { repo: snapshot.repo, cards, containers, updatedAt, priorityOff: all.priorityOff, configProblem: all.configProblem }
}

export type ViewOptions = { showDone: boolean; filter: number | null }

export type ViewColumn = { id: ColumnId; title: string; cards: Card[] }

/** Whether the board shows the column: Done only when asked. */
const isColumnShown = (column: ColumnId, showDone: boolean) => column !== 'done' || showDone

export type FilterChoice = { container: Container; count: number }

/** The containers the filter offers: each with cards in a column the board shows, and how many. */
export function filterChoices(board: Board, showDone: boolean): FilterChoice[] {
  const shown = board.cards.filter(card => isColumnShown(card.column, showDone))
  return board.containers.flatMap(container => {
    const count = shown.filter(card => card.parent === container.number).length
    return count === 0 ? [] : [{ container, count }]
  })
}

/** The columns the board shows, left to right, each in card order. */
export function viewColumns(board: Board, options: ViewOptions): ViewColumn[] {
  const cards = board.cards.filter(card => options.filter === null || card.parent === options.filter)
  return COLUMNS.filter(column => isColumnShown(column.id, options.showDone)).map(column => ({
    ...column,
    cards: cards.filter(card => card.column === column.id).sort(compareCards),
  }))
}
