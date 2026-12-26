import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { openUrl } from '@tauri-apps/plugin-opener'
import type {
  AppRuntimeState,
  AppSettings,
  AppVersionInfo,
  ConnectionMode,
  InteractionActivityInput,
  InteractionActivityView,
  InteractionSnapshot,
  InteractionStatePayload,
  RendererWavingItemAsset,
  SettingsPatch,
  ShortUrlState,
  ThemeMode,
} from './types'

export async function getState(): Promise<AppRuntimeState> {
  return invoke<AppRuntimeState>('get_state')
}

export async function getSettings(): Promise<AppSettings> {
  return invoke<AppSettings>('get_settings')
}

export async function saveSettings(patch: SettingsPatch): Promise<AppSettings> {
  return invoke<AppSettings>('save_settings', { patch })
}

export async function getVersion(): Promise<AppVersionInfo> {
  return invoke<AppVersionInfo>('get_version')
}

export async function getQrCode(): Promise<string | null> {
  return invoke<string | null>('get_qr_code')
}

export async function getInteractionQrCode(): Promise<string | null> {
  return invoke<string | null>('get_interaction_qr_code')
}

export async function getJoinUrl(): Promise<string | null> {
  return invoke<string | null>('get_join_url')
}

export async function getShortUrl(): Promise<ShortUrlState> {
  return invoke<ShortUrlState>('get_short_url')
}

export async function interactionGetState(): Promise<InteractionStatePayload> {
  return invoke<InteractionStatePayload>('interaction_get_state')
}

export async function interactionCreateActivity(
  input: InteractionActivityInput,
): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_create_activity', { input })
}

export async function interactionStartActivity(
  activityId: string | null,
): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_start_activity', { activityId })
}

export async function interactionUpdateActivity(
  title: string | null,
  prompt: string | null,
): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_update_activity', { title, prompt })
}

export async function interactionEndActivity(): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_end_activity')
}

export async function interactionReplaceDraftActivity(
  input: InteractionActivityInput,
): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_replace_draft_activity', { input })
}

export async function interactionAdvanceActivity(): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_advance_activity')
}

export async function interactionEndAllActivities(): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_end_all_activities')
}

export async function interactionRemoveQueuedActivity(
  activityId: string,
): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_remove_queued_activity', { activityId })
}

export async function interactionSetGoal(
  title: string | null,
  description: string | null,
  target: number,
): Promise<InteractionSnapshot> {
  return invoke<InteractionSnapshot>('interaction_set_goal', { title, description, target })
}

export async function interactionLockActivity(): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_lock_activity')
}

export async function interactionRevealActivity(
  correctOptionId: string | null,
): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_reveal_activity', { correctOptionId })
}

export async function interactionNextQuestion(): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_next_question')
}

export async function interactionCorrectPrediction(
  correctOptionId: string,
): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_correct_prediction', { correctOptionId })
}

export async function interactionModerateWordCloud(
  submissionId: string,
  moderation: string,
): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_moderate_word_cloud', { submissionId, moderation })
}

export async function interactionModerateQa(
  questionId: string,
  moderation: string,
): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_moderate_qa', { questionId, moderation })
}

export async function interactionSetQaPinned(
  questionId: string,
  pinned: boolean,
): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_set_qa_pinned', { questionId, pinned })
}

export async function interactionSetQaAnswered(
  questionId: string,
  answered: boolean,
): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_set_qa_answered', { questionId, answered })
}

export async function interactionSetParticipantBlocked(
  participantId: string,
  blocked: boolean,
): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_set_participant_blocked', { participantId, blocked })
}

export async function interactionSetRaffleExcluded(
  participantId: string,
  excluded: boolean,
): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_set_raffle_excluded', { participantId, excluded })
}

export async function interactionDrawRaffle(): Promise<InteractionActivityView> {
  return invoke<InteractionActivityView>('interaction_draw_raffle')
}

export async function generateShortUrl(force = false): Promise<ShortUrlState> {
  return invoke<ShortUrlState>('generate_short_url', { force })
}

export async function serviceStart(): Promise<AppRuntimeState> {
  return invoke<AppRuntimeState>('service_start')
}

export async function serviceStop(): Promise<AppRuntimeState> {
  return invoke<AppRuntimeState>('service_stop')
}

export async function tunnelStart(): Promise<AppRuntimeState> {
  return invoke<AppRuntimeState>('tunnel_start')
}

export async function tunnelRestart(): Promise<AppRuntimeState> {
  return invoke<AppRuntimeState>('tunnel_restart')
}

export async function tunnelSetMode(mode: ConnectionMode): Promise<AppRuntimeState> {
  return invoke<AppRuntimeState>('tunnel_set_mode', { mode })
}

export async function devicesClear(): Promise<AppRuntimeState> {
  return invoke<AppRuntimeState>('devices_clear')
}

export async function wavingItemGetAsset(): Promise<RendererWavingItemAsset | null> {
  return invoke<RendererWavingItemAsset | null>('waving_item_get_asset')
}

export async function wavingItemImportImage(): Promise<AppSettings | null> {
  return invoke<AppSettings | null>('waving_item_import_image')
}

export async function dataResetSettings(confirm: boolean): Promise<AppSettings> {
  return invoke<AppSettings>('data_reset_settings', { confirm })
}

export async function dataClearLegacy(confirm: boolean): Promise<number> {
  return invoke<number>('data_clear_legacy', { confirm })
}

export function windowMinimize(): void {
  void getCurrentWindow().minimize()
}

export async function windowToggleMaximize(): Promise<boolean> {
  const win = getCurrentWindow()
  if (await win.isMaximized()) {
    await win.unmaximize()
    return false
  }
  await win.maximize()
  return true
}

export function windowClose(): void {
  void getCurrentWindow().hide()
}

export async function windowIsMaximized(): Promise<boolean> {
  return getCurrentWindow().isMaximized()
}

export async function openExternal(url: string): Promise<boolean> {
  if (!url.startsWith('https://')) {
    return false
  }
  await openUrl(url)
  return true
}

export function onState(listener: (payload: AppRuntimeState) => void): Promise<UnlistenFn> {
  return listen<AppRuntimeState>('event:state', e => listener(e.payload))
}

export function onThemeChange(listener: (payload: ThemeMode) => void): Promise<UnlistenFn> {
  return listen<ThemeMode>('event:theme', e => listener(e.payload))
}

export function onLiveSnapshot(
  listener: (payload: { updatedAt: number, devices: unknown[] }) => void,
): Promise<UnlistenFn> {
  return listen('event:live', e => listener(e.payload as { updatedAt: number, devices: unknown[] }))
}

export function onInteractionSnapshot(
  listener: (payload: InteractionSnapshot) => void,
): Promise<UnlistenFn> {
  return listen<InteractionSnapshot>('event:interaction', e => listener(e.payload))
}

export function onMaximizedChange(listener: (payload: boolean) => void): UnlistenFn {
  const win = getCurrentWindow()
  let disposed = false
  let unlisten: UnlistenFn | undefined
  void win.onResized(async () => {
    if (!disposed) {
      listener(await win.isMaximized())
    }
  }).then(fn => {
    unlisten = fn
  })
  return () => {
    disposed = true
    unlisten?.()
  }
}
