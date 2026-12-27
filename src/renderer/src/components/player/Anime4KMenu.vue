<script setup lang="ts">
// Anime4K shader preset dropdown. Only rendered when WebGPU is available or mpv
// plays (#829); otherwise PlayerView shows a "No GPU" hint. Phase 5 slice
// 5e (#118).

import { SHADER_QUALITIES, type RunningLevel, type ShaderQuality } from '@shared/anime4k';
import type { Anime4KPreset } from '../../composables/use-anime4k';
import { SHADER_LEVEL_LABEL, SHADER_QUALITY_LABEL } from '../../lib/shader-labels';

const props = defineProps<{
  open: boolean;
  preset: Anime4KPreset;
  presetLabel: string;
  gpuName: string;
  /** Null in Built-in, which has only one (#853). */
  quality?: ShaderQuality | null;
  /** What mpv runs now. */
  level?: RunningLevel;
}>();

const emit = defineEmits<{
  'toggle-menu': [];
  select: [preset: Anime4KPreset];
  'select-quality': [quality: ShaderQuality];
}>();

const qualityLabel = (quality: ShaderQuality): string =>
  quality === 'auto' && props.quality === 'auto' && props.preset !== 'off' && props.level
    ? `Auto: ${SHADER_LEVEL_LABEL[props.level]}`
    : SHADER_QUALITY_LABEL[quality];

const presets: { key: Anime4KPreset; label: string }[] = [
  { key: 'off', label: 'Off' },
  { key: 'mode-a', label: 'Mode A (1080p source)' },
  { key: 'mode-b', label: 'Mode B (720p source)' },
  { key: 'mode-c', label: 'Mode C (480p source)' }
];
</script>

<template>
  <div class="preset-wrapper">
    <button
      class="ctrl-btn preset-btn"
      :class="{ active: preset !== 'off' }"
      @click="emit('toggle-menu')"
      title="Anime4K shaders"
    >
      {{ presetLabel }}
    </button>
    <div v-if="open" class="preset-menu">
      <button
        v-for="p in presets"
        :key="p.key"
        class="preset-option"
        :class="{ selected: preset === p.key }"
        @click="emit('select', p.key)"
      >
        {{ p.label }}
      </button>
      <div v-if="quality" class="preset-quality" data-testid="a4k-quality">
        <button
          v-for="q in SHADER_QUALITIES"
          :key="q"
          class="preset-option"
          :class="{ selected: quality === q }"
          @click="emit('select-quality', q)"
        >
          {{ qualityLabel(q) }}
        </button>
      </div>
      <div class="preset-gpu-info">GPU: {{ gpuName }}</div>
    </div>
  </div>
</template>

<style scoped src="@renderer/assets/player-menus.css"></style>
<style scoped>
.preset-quality {
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--border-soft);
  margin-top: 4px;
  padding-top: 4px;
}
.preset-gpu-info {
  padding: 6px 12px;
  color: var(--text-3);
  font-size: 0.7rem;
  border-top: 1px solid var(--border-soft);
  margin-top: 4px;
}
</style>
