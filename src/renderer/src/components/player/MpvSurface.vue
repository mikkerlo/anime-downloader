<script setup lang="ts">
// mpv's picture (#825). mpv draws at the canvas's size in physical pixels, black
// bars and subtitles included, so nothing is scaled a second time here.
import { onBeforeUnmount, onMounted, ref } from 'vue';

const RESIZE_EVERY_MS = 100;

const canvas = ref<HTMLCanvasElement | null>(null);
let waiting: { frame: VideoFrame; width: number; height: number } | null = null;
let request = 0;
let resizeTimer: ReturnType<typeof setTimeout> | null = null;
let size: { width: number; height: number } | null = null;
let observer: ResizeObserver | null = null;
let unsubscribe: (() => void) | null = null;

function draw(): void {
  request = 0;
  if (!waiting) return;
  const { frame, width, height } = waiting;
  waiting = null;
  const target = canvas.value;
  const context = target?.getContext('2d', { alpha: false });
  if (target && context) {
    // Only with a frame of the new size at hand: setting it clears the canvas,
    // and until then the last picture stays, stretched.
    if (target.width !== width || target.height !== height) {
      target.width = width;
      target.height = height;
    }
    context.drawImage(frame, 0, 0);
  }
  frame.close();
}

function onFrame(frame: VideoFrame, width: number, height: number): void {
  waiting?.frame.close();
  waiting = { frame, width, height };
  request ||= requestAnimationFrame(draw);
}

function sendSize(): void {
  resizeTimer = null;
  if (size) window.api.mpvSetSize(size.width, size.height);
}

function onResize([entry]: ResizeObserverEntry[]): void {
  const box = entry.devicePixelContentBoxSize[0];
  if (box.inlineSize < 1 || box.blockSize < 1) return;
  const first = !size;
  size = { width: box.inlineSize, height: box.blockSize };
  // Every size is a new set of textures.
  if (first) sendSize();
  else resizeTimer ??= setTimeout(sendSize, RESIZE_EVERY_MS);
}

const onVisibility = (): void => window.api.mpvSetVisible(!document.hidden);

// A reload doesn't unmount anything, and a frame that is never closed keeps its
// texture's handles in this process (#835).
function dropFrame(): void {
  cancelAnimationFrame(request);
  request = 0;
  waiting?.frame.close();
  waiting = null;
}

onMounted(() => {
  window.addEventListener('pagehide', dropFrame);
  unsubscribe = window.api.onMpvFrame(onFrame);
  observer = new ResizeObserver(onResize);
  observer.observe(canvas.value!, { box: 'device-pixel-content-box' });
  document.addEventListener('visibilitychange', onVisibility);
  onVisibility();
});

onBeforeUnmount(() => {
  unsubscribe?.();
  observer?.disconnect();
  document.removeEventListener('visibilitychange', onVisibility);
  if (resizeTimer) clearTimeout(resizeTimer);
  window.removeEventListener('pagehide', dropFrame);
  dropFrame();
});
</script>

<template>
  <canvas ref="canvas" class="mpv-surface" data-testid="mpv-surface" />
</template>

<style scoped>
.mpv-surface {
  position: absolute;
  inset: 0;
  z-index: 1;
  width: 100%;
  height: 100%;
}
</style>
