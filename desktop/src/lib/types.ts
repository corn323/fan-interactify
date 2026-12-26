// Wire shapes shared with the Rust crates (subset used by the UI).
export type ConnectionMode = 'quick' | 'vps-p2p' | 'vps-relay'
export type ThemeMode = 'light' | 'dark' | 'system'
export type WavingItemPreset = 'classic' | 'custom'

export interface WavingItemSettings {
  preset: WavingItemPreset
  color: string
  size: number
  swingAmplitude: number
  customAssetId: string | null
}

export interface AppSettings {
  theme: ThemeMode
  wavingItem: WavingItemSettings
  tunnelMode: ConnectionMode
}

export interface SettingsPatch {
  theme?: ThemeMode
  wavingItem?: WavingItemSettings
  tunnelMode?: ConnectionMode
}

export type VpsLinkStatus =
  | 'disabled'
  | 'connecting'
  | 'online'
  | 'reconnecting'
  | 'offline'
  | 'error'

export interface TransportState {
  vps: VpsLinkStatus
  p2pCount: number
  relayCount: number
  fallbackCount: number
  error: string | null
}

export interface ServiceState {
  status: 'stopped' | 'starting' | 'running' | 'stopping' | 'error'
  publicPort: number
  localPort: number
  startedAt: number | null
  error: string | null
}

export interface TunnelState {
  status: 'disabled' | 'starting' | 'online' | 'reconnecting' | 'error'
  publicUrl: string | null
  startedAt: number | null
  error: string | null
}

export interface ShortUrlState {
  status: 'idle' | 'generating' | 'ready' | 'error'
  url: string | null
  target: string | null
  error: string | null
}

export interface AppRuntimeState {
  service: ServiceState
  tunnel: TunnelState
  transport: TransportState
  shortUrl: ShortUrlState
  deviceCount: number
  relayAvailable: boolean
  interactionJoinUrl: string | null
  updatedAt: number
}

export type InteractionActivityKind =
  | 'quiz'
  | 'vote'
  | 'prediction'
  | 'word-cloud'
  | 'qa'
  | 'raffle'
  | 'test'
export type InteractionActivityStatus = 'draft' | 'open' | 'locked' | 'revealed' | 'ended'
export type InteractionReactionKind = 'heart' | 'clap' | 'fire' | 'laugh'
export type QuizQuestionType = 'single' | 'true-false' | 'short-answer' | 'song'
export type InteractionSelectionMode = 'single' | 'multiple'

export interface InteractionOption {
  id: string
  label: string
}

export interface QuizQuestionInput {
  questionType: QuizQuestionType
  prompt: string
  options?: InteractionOption[]
  correctOptionId?: string | null
  acceptedAnswers?: string[]
  durationSecs?: number
  singer?: string | null
  songTitle?: string | null
}

export interface InteractionActivityInput {
  kind: InteractionActivityKind
  title: string
  prompt?: string | null
  options?: InteractionOption[]
  allowChange?: boolean
  correctOptionId?: string | null
  questions?: QuizQuestionInput[]
  selectionMode?: InteractionSelectionMode
  showLiveResults?: boolean
  durationSecs?: number
  winnerCount?: number
  excludedParticipantIds?: string[]
}

export type WordCloudSubmissionStatus = 'pending' | 'approved' | 'hidden'
export type QaQuestionStatus = 'pending' | 'approved' | 'hidden'
export type ModerationAction = 'approve' | 'hide' | 'remove'

export interface WordCloudEntryView {
  text: string
  count: number
}

export interface WordCloudSubmissionView {
  id: string
  text: string
  participantId: string
  nickname?: string
  status: WordCloudSubmissionStatus
  createdAt: number
}

export interface QaReportView {
  participantId: string
  createdAt: number
}

export interface QaQuestionView {
  id: string
  text: string
  participantId?: string
  nickname?: string
  status: QaQuestionStatus
  pinned: boolean
  answered: boolean
  likeCount: number
  reportCount?: number
  reports: QaReportView[]
  createdAt: number
}

export interface RaffleEntrantView {
  participantId: string
  nickname?: string
  excluded: boolean
}

export interface RaffleWinnerView {
  participantId?: string
  displayName: string
}

export interface InteractionTally {
  optionId: string
  count: number
}

export interface InteractionActivityView {
  id: string
  kind: InteractionActivityKind
  status: InteractionActivityStatus
  title: string
  prompt?: string
  options: InteractionOption[]
  allowChange: boolean
  createdAt: number
  updatedAt: number
  endedAt?: number
  testCount: number
  tallies: InteractionTally[]
  questionType?: QuizQuestionType
  selectionMode?: InteractionSelectionMode
  showLiveResults?: boolean
  durationSecs?: number
  startedAt?: number
  endsAt?: number
  lockedAt?: number
  revealedAt?: number
  submittedCount: number
  correctCount?: number
  correctOptionId?: string
  correctText?: string
  acceptedAnswers: string[]
  questionIndex?: number
  totalQuestions?: number
  singer?: string
  songTitle?: string
  // Host view only (audience snapshots always carry an empty list).
  questions: QuizQuestionInput[]
  wordCloudEntries: WordCloudEntryView[]
  wordCloudSubmissions: WordCloudSubmissionView[]
  qaQuestions: QaQuestionView[]
  winnerCount?: number
  entrantCount: number
  raffleEntrants: RaffleEntrantView[]
  excludedParticipantIds: string[]
  winners: RaffleWinnerView[]
}

export interface InteractionViewerState {
  participantId: string
  submitted: boolean
  optionId?: string
  optionIds: string[]
  textSubmitted: boolean
  correct?: boolean
  pointsEarned: number
  textSubmissionCount: number
  askedQuestionIds: string[]
  likedQuestionIds: string[]
  reportedQuestionIds: string[]
  raffleEntered: boolean
  raffleWon: boolean
  blocked: boolean
}

export interface InteractionReactionCounts {
  heart: number
  clap: number
  fire: number
  laugh: number
}

export interface InteractionGoal {
  current: number
  target: number
  title?: string
  description?: string
}

export interface InteractionLeaderboardEntry {
  participantId: string
  nickname?: string
  score: number
}

export interface InteractionSnapshot {
  protocolVersion: number
  revision: number
  updatedAt: number
  primaryActivity: InteractionActivityView | null
  reactions: InteractionReactionCounts
  goal: InteractionGoal
  leaderboard: InteractionLeaderboardEntry[]
  participantCount: number
  // Host view only; audience snapshots always carry an empty list.
  blockedParticipantIds: string[]
  // Host/desktop snapshots never carry a viewer block (audience-only).
  viewer?: InteractionViewerState | null
  // Host-only pre-built next activities; audience snapshots are empty.
  queuedActivities: InteractionActivityView[]
}

export interface InteractionStatePayload {
  snapshot: InteractionSnapshot
  joinUrl: string | null
}

export const DEFAULT_INTERACTION_SNAPSHOT: InteractionSnapshot = {
  protocolVersion: 1,
  revision: 0,
  updatedAt: 0,
  primaryActivity: null,
  reactions: { heart: 0, clap: 0, fire: 0, laugh: 0 },
  goal: { current: 0, target: 100 },
  leaderboard: [],
  participantCount: 0,
  blockedParticipantIds: [],
  queuedActivities: [],
}

export interface AppVersionInfo {
  app: string
  tauri: string
  webview: string
  rust: string
}

export interface RendererWavingItemAsset {
  kind: 'image'
  dataUrl: string
}

export const IDLE_TRANSPORT_STATE: TransportState = {
  vps: 'disabled',
  p2pCount: 0,
  relayCount: 0,
  fallbackCount: 0,
  error: null,
}

export const IDLE_SHORT_URL: ShortUrlState = {
  status: 'idle',
  url: null,
  target: null,
  error: null,
}

export const DEFAULT_WAVING_ITEM: WavingItemSettings = {
  preset: 'classic',
  color: '#7dd3fc',
  size: 1,
  swingAmplitude: 1,
  customAssetId: null,
}

export function isConnectionMode(value: unknown): value is ConnectionMode {
  return value === 'quick' || value === 'vps-p2p' || value === 'vps-relay'
}

export const VIEWER_COUNT_NOTICE = 120
export const VIEWER_COUNT_RECOMMEND = 150
export const VIEWER_COUNT_WARNING = 180

export function viewerCountNotice(count: number): 'none' | 'notice' | 'recommend' | 'warning' {
  if (!Number.isFinite(count) || count < VIEWER_COUNT_NOTICE) {
    return 'none'
  }
  if (count >= VIEWER_COUNT_WARNING) {
    return 'warning'
  }
  if (count >= VIEWER_COUNT_RECOMMEND) {
    return 'recommend'
  }
  return 'notice'
}
