<script setup lang="ts">
import { computed, ref, watch, onMounted } from 'vue';
import { useSettingsAutosave } from '../../composables/use-settings-autosave';
import SettingsGroup from './SettingsGroup.vue';
import SettingsRow from './SettingsRow.vue';
import { usePlayerEngineStore } from '../../stores/player-engine';
import { hasMpv, mpvProblem } from '../../lib/player-engine';
import { SHADER_QUALITY_LABEL } from '../../lib/shader-labels';
import {
  isOneOf,
  SHADER_QUALITIES,
  UPSCALE_TARGETS,
  type LearnedLevel,
  type ShaderPreset,
  type ShaderQuality,
  type UpscaleTo
} from '@shared/anime4k';

const { autoSave } = useSettingsAutosave();
const engine = usePlayerEngineStore();

const loaded = ref(false);

const playerMode = ref<PlayerMode>('system');
// A stored 'mpv' that can't run here plays in Built-in.
const effectiveMode = computed(() =>
  playerMode.value === 'mpv' && !engine.usesMpv ? 'builtin' : playerMode.value
);
const mpvBlocked = computed(() => mpvProblem(engine.mpvStatus));
const anime4kPreset = ref<ShaderPreset>('off');
const anime4kQuality = ref<ShaderQuality>('auto');
const anime4kUpscaleTo = ref<UpscaleTo>('screen');
/** Cases in which `auto` starts below High quality. */
const learnedCount = ref(0);
const hevcTranscodeOnPlay = ref<'ask' | 'always' | 'never'>('ask');
const prefetchNextEpisode = ref<'off' | 'open' | 'time-5min' | 'progress-50'>('progress-50');

const webgpuStatus = ref<{ available: boolean; gpuName: string }>({
  available: false,
  gpuName: ''
});

// `hevcTranscodeOnPlay` gates the MKV-via-MSE path, which negotiates codecs
// through `MediaSource.isTypeSupported`. That surface can reject HEVC even when
// `canPlayType` accepts it (Chromium's platform HEVC path is reachable through
// <video src> but not always through MSE). Probe MSE separately so we only
// disable the dropdown when the fallback truly can't fire.
const hevcMseSupported = (() => {
  if (typeof window === 'undefined' || typeof MediaSource === 'undefined') return false;
  const probes = [
    'video/mp4; codecs="hvc1.1.6.L120.B0"',
    'video/mp4; codecs="hvc1.2.4.L120.B0"',
    'video/mp4; codecs="hev1.1.6.L120.B0"',
    'video/mp4; codecs="hev1.2.4.L120.B0"'
  ];
  return probes.some((p) => MediaSource.isTypeSupported(p));
})();

onMounted(async () => {
  await engine.load();
  playerMode.value = engine.mode;
  anime4kPreset.value =
    ((await window.api.getSetting('anime4kPreset')) as string as typeof anime4kPreset.value) ||
    'off';
  const quality = await window.api.getSetting('anime4kQuality');
  if (isOneOf(SHADER_QUALITIES, quality)) anime4kQuality.value = quality;
  const upscaleTo = await window.api.getSetting('anime4kUpscaleTo');
  if (isOneOf(UPSCALE_TARGETS, upscaleTo)) anime4kUpscaleTo.value = upscaleTo;
  const learned = (await window.api.getSetting('anime4kLearned')) as Record<
    string,
    LearnedLevel
  > | null;
  learnedCount.value = Object.values(learned ?? {}).filter((entry) => entry.start).length;
  hevcTranscodeOnPlay.value =
    ((await window.api.getSetting(
      'hevcTranscodeOnPlay'
    )) as string as typeof hevcTranscodeOnPlay.value) || 'ask';
  prefetchNextEpisode.value =
    ((await window.api.getSetting(
      'prefetchNextEpisode'
    )) as string as typeof prefetchNextEpisode.value) || 'progress-50';

  // Probe WebGPU
  try {
    if (navigator.gpu) {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        const info = adapter.info;
        webgpuStatus.value = {
          available: true,
          gpuName: info.device || info.description || info.vendor || 'Unknown GPU'
        };
      }
    }
  } catch {
    /* WebGPU not available */
  }

  loaded.value = true;
});

watch(playerMode, (val) => {
  if (!loaded.value) return;
  autoSave('playerMode', val);
  engine.mode = val;
});
watch(anime4kPreset, (val) => {
  if (loaded.value) autoSave('anime4kPreset', val);
});
watch(anime4kQuality, (val) => {
  if (loaded.value) autoSave('anime4kQuality', val);
});
watch(anime4kUpscaleTo, (val) => {
  if (loaded.value) autoSave('anime4kUpscaleTo', val);
});
async function forgetLearned(): Promise<void> {
  await window.api.mpvForgetShaderLevels();
  learnedCount.value = 0;
}
watch(hevcTranscodeOnPlay, (val) => {
  if (loaded.value) autoSave('hevcTranscodeOnPlay', val);
});
watch(prefetchNextEpisode, (val) => {
  if (!loaded.value) return;
  autoSave('prefetchNextEpisode', val);
  window.dispatchEvent(new CustomEvent('prefetch-setting-changed', { detail: val }));
});
</script>

<template>
  <div>
    <SettingsGroup title="Playback defaults">
      <SettingsRow
        label="Default player"
        desc="What happens when you click “Open” on a downloaded episode."
      >
        <div class="set-seg">
          <button :class="{ on: effectiveMode === 'system' }" @click="playerMode = 'system'">
            System
          </button>
          <button :class="{ on: effectiveMode === 'builtin' }" @click="playerMode = 'builtin'">
            Built-in
          </button>
          <button
            v-if="hasMpv(engine.mpvStatus)"
            data-testid="player-mpv"
            :class="{ on: effectiveMode === 'mpv' }"
            :disabled="!!mpvBlocked"
            :title="mpvBlocked || undefined"
            @click="playerMode = 'mpv'"
          >
            mpv (beta)
          </button>
        </div>
      </SettingsRow>
      <SettingsRow v-if="hasMpv(engine.mpvStatus)" stack>
        <p v-if="mpvBlocked" class="status-line warn" data-testid="mpv-note">
          mpv can't be used: {{ mpvBlocked }}
        </p>
        <p v-else class="sr-desc" data-testid="mpv-note">
          mpv plays downloaded MKV files directly, with subtitles from the first frame. Streams and
          unfinished downloads play in Built-in.
        </p>
      </SettingsRow>
      <SettingsRow
        label="Pre-fetch next episode"
        desc="Starts downloading the next episode in the background while you're watching the current one. Uses your active translation and quality. Subscribed shows are skipped — the auto-downloader handles them."
      >
        <div class="select-wrap">
          <select v-model="prefetchNextEpisode">
            <option value="off">Off</option>
            <option value="open">On player open</option>
            <option value="time-5min">After 5 minutes of playback</option>
            <option value="progress-50">At 50% playback</option>
          </select>
          <svg class="caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
          </svg>
        </div>
      </SettingsRow>
    </SettingsGroup>

    <SettingsGroup title="Enhancements">
      <SettingsRow
        label="Anime4K upscaling preset"
        desc="Real-time anime upscaling on the graphics card. Choose a preset based on your source video resolution."
      >
        <div class="select-wrap">
          <select v-model="anime4kPreset" :disabled="!webgpuStatus.available && !engine.usesMpv">
            <option value="off">Off</option>
            <option value="mode-a">Mode A (1080p source)</option>
            <option value="mode-b">Mode B (720p source)</option>
            <option value="mode-c">Mode C (480p source)</option>
          </select>
          <svg class="caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
          </svg>
        </div>
      </SettingsRow>
      <template v-if="hasMpv(engine.mpvStatus)">
        <SettingsRow
          label="Anime4K quality"
          :desc="
            engine.usesMpv
              ? 'Auto starts with High quality and moves to a lighter one when this PC drops frames.'
              : 'Only for mpv (beta). Built-in always uses High quality.'
          "
        >
          <button
            v-if="learnedCount"
            class="btn btn-sm"
            data-testid="a4k-forget"
            title="Auto starts with High quality again, from the next episode you open"
            @click="forgetLearned"
          >
            Forget what Auto learned ({{ learnedCount }})
          </button>
          <div class="select-wrap">
            <select v-model="anime4kQuality" data-testid="a4k-quality" :disabled="!engine.usesMpv">
              <option v-for="q in SHADER_QUALITIES" :key="q" :value="q">
                {{ SHADER_QUALITY_LABEL[q] }}
              </option>
            </select>
            <svg
              class="caret"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M19.5 8.25l-7.5 7.5-7.5-7.5"
              />
            </svg>
          </div>
        </SettingsRow>
        <SettingsRow
          label="Anime4K enlarges to"
          :desc="
            engine.usesMpv
              ? '2× is less work for 480p and 720p videos on a large screen.'
              : 'Only for mpv (beta). Built-in enlarges to 2× at most.'
          "
        >
          <div class="select-wrap">
            <select
              v-model="anime4kUpscaleTo"
              data-testid="a4k-upscale"
              :disabled="!engine.usesMpv"
            >
              <option value="screen">Screen size</option>
              <option value="2x">2× the video</option>
            </select>
            <svg
              class="caret"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M19.5 8.25l-7.5 7.5-7.5-7.5"
              />
            </svg>
          </div>
        </SettingsRow>
      </template>
      <SettingsRow stack>
        <div v-if="webgpuStatus.available" class="status-line ok">
          WebGPU available — {{ webgpuStatus.gpuName }}
        </div>
        <div v-else class="status-line warn">
          WebGPU not available — Anime4K shaders are disabled. Plain video playback still works.
        </div>
      </SettingsRow>
      <SettingsRow
        label="HEVC transcoding on play"
        desc="Built-in only; mpv plays HEVC as it is. For local HEVC (H.265) MKVs: when the built-in player can't decode HEVC, transcode to H.264 instead of a black screen. Set to Always to force the transcode even when HEVC decodes natively — useful if direct HEVC playback has seek/sync issues."
      >
        <div class="select-wrap">
          <select v-model="hevcTranscodeOnPlay">
            <option value="ask">Ask each time</option>
            <option value="always">Always transcode</option>
            <option value="never">Never — open in external player</option>
          </select>
          <svg class="caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
          </svg>
        </div>
      </SettingsRow>
      <SettingsRow stack>
        <div v-if="hevcMseSupported" class="status-line ok">
          HEVC MSE decoder: available — HEVC plays directly. Set to Always to force transcoding
          anyway (e.g. if direct HEVC seeking is out of sync).
        </div>
        <div v-else class="status-line warn">
          HEVC MSE decoder: not available — this setting controls the fallback for local MKV
          playback.
        </div>
      </SettingsRow>
    </SettingsGroup>

    <SettingsGroup>
      <SettingsRow stack>
        <p class="sr-desc">
          Note: the built-in player supports local MKV playback via the MSE remux pipeline. For
          non-downloaded episodes, MKV files are streamed from the server — a Play button will
          appear on those rows when the default player isn't “System”. If a local HEVC MKV can't be
          decoded by your platform, the fallback above decides what happens.
        </p>
      </SettingsRow>
    </SettingsGroup>
  </div>
</template>

<style scoped src="@renderer/assets/settings-tabs.css"></style>
