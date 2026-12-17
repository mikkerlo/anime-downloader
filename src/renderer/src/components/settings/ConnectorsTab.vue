<script setup lang="ts">
import { nextTick, ref, watch, onMounted } from 'vue';
import { useSettingsAutosave } from '../../composables/use-settings-autosave';
import { ipcErrorText } from '../../lib/ipc-error';
import {
  DEFAULT_SMOTRET_DOMAIN,
  SMOTRET_DOMAINS,
  normalizeSmotretDomain,
  smotretHostOf
} from '@shared/smotret-domains';
import SettingsGroup from './SettingsGroup.vue';
import SettingsRow from './SettingsRow.vue';

const { autoSave } = useSettingsAutosave();

const loaded = ref(false);

const token = ref('');
const tokenStatus = ref<'idle' | 'checking' | 'valid' | 'invalid'>('idle');
const tokenError = ref('');

// The smotret address (#801): `selected` is the checked radio, `applied` the
// domain main uses. A failed switch puts `selected` back.
const applied = ref<SmotretDomain>(DEFAULT_SMOTRET_DOMAIN);
const selected = ref<SmotretDomain>(DEFAULT_SMOTRET_DOMAIN);
const applying = ref(false);
const domainError = ref('');

const probing = ref(false);
const probeError = ref('');
const probes = ref<Partial<Record<SmotretDomain, SmotretDomainProbe>>>({});

async function chooseDomain(domain: SmotretDomain): Promise<void> {
  if (!loaded.value || applying.value || domain === applied.value) return;
  selected.value = domain;
  applying.value = true;
  domainError.value = '';
  try {
    applied.value = await window.api.smotretSetDomain(domain);
    selected.value = applied.value;
  } catch (err) {
    selected.value = applied.value;
    domainError.value = `Couldn't switch to ${smotretHostOf(domain)}: ${ipcErrorText(err)}`;
  } finally {
    applying.value = false;
  }
}

async function testConnection(): Promise<void> {
  probing.value = true;
  probeError.value = '';
  try {
    const rows = await window.api.smotretProbeDomains();
    probes.value = Object.fromEntries(rows.map((row) => [row.domain, row]));
  } catch (err) {
    probes.value = {};
    probeError.value = `Couldn't test the addresses: ${ipcErrorText(err)}`;
  } finally {
    probing.value = false;
  }
}

function probeText(probe: SmotretDomainProbe | undefined): string {
  if (!probe) return '';
  switch (probe.state) {
    case 'ok':
      return `Reachable · ${probe.ms} ms`;
    case 'http-error':
      // A 2xx that isn't the API (a captive portal or a challenge page) must
      // not read like success (review of #802).
      return probe.status !== undefined && probe.status >= 200 && probe.status < 300
        ? `Answered HTTP ${probe.status}, but not as the API`
        : `Answered HTTP ${probe.status}`;
    case 'unreachable':
      return probe.timedOut ? 'No answer (timed out)' : `Couldn't connect: ${probe.error}`;
    case 'offline':
      return probe.offlineMode === 'offline-manual'
        ? 'Offline (Work offline is on)'
        : 'Offline — pick an address to retry';
  }
}

async function testToken(): Promise<void> {
  tokenStatus.value = 'checking';
  tokenError.value = '';
  try {
    const result = await window.api.validateToken();
    if (result.valid) {
      tokenStatus.value = 'valid';
    } else {
      tokenStatus.value = 'invalid';
      tokenError.value = result.error || 'Invalid token';
    }
  } catch (err) {
    tokenStatus.value = 'invalid';
    tokenError.value = String(err);
  }
}

onMounted(async () => {
  token.value = ((await window.api.getSetting('token')) as string) || '';
  // Normalized the way main applies it at startup, so a bad stored value
  // shows `.app` checked. Hydration never writes the domain back.
  applied.value = normalizeSmotretDomain(await window.api.getSetting('smotretDomain'));
  selected.value = applied.value;
  // The watcher below runs on the next flush: let it see the hydration write
  // while `loaded` is still false, so the value just read isn't saved back.
  await nextTick();
  loaded.value = true;
});

let tokenTimer: ReturnType<typeof setTimeout> | null = null;
watch(token, (val) => {
  if (!loaded.value) return;
  tokenStatus.value = 'idle';
  if (tokenTimer) clearTimeout(tokenTimer);
  tokenTimer = setTimeout(() => autoSave('token', val.trim()), 800);
});
</script>

<template>
  <div>
    <SettingsGroup
      title="Anime 365 address"
      desc="The smotret-anime site the app uses for search, details, posters, subtitles and downloads."
    >
      <SettingsRow v-for="d in SMOTRET_DOMAINS" :key="d.id" class="domain-row" :data-domain="d.id">
        <template #text>
          <label class="domain-choice">
            <input
              type="radio"
              name="smotret-domain"
              :value="d.id"
              :checked="selected === d.id"
              :disabled="!loaded || applying"
              :data-testid="`smotret-domain-${d.id}`"
              @change="chooseDomain(d.id)"
            />
            <span class="sr-label">{{ d.host }}</span>
          </label>
          <div class="sr-desc domain-hint">
            {{ d.hint }}<template v-if="d.id === DEFAULT_SMOTRET_DOMAIN"> · default</template>
          </div>
        </template>
        <span
          class="domain-probe"
          :class="probes[d.id]?.state"
          :data-testid="`smotret-probe-${d.id}`"
          >{{ probeText(probes[d.id]) }}</span
        >
      </SettingsRow>
      <SettingsRow stack>
        <div class="domain-actions">
          <button
            class="btn btn-sm"
            data-testid="smotret-test-connection"
            :disabled="probing"
            @click="testConnection"
          >
            {{ probing ? 'Testing…' : 'Test connection' }}
          </button>
          <span v-if="loaded" class="domain-current" data-testid="smotret-domain-current">
            Now using {{ smotretHostOf(applied) }}
          </span>
        </div>
        <div v-if="domainError" class="inline-result bad" data-testid="smotret-domain-error">
          {{ domainError }}
        </div>
        <div v-if="probeError" class="inline-result bad" data-testid="smotret-probe-error">
          {{ probeError }}
          <button class="btn btn-sm probe-retry" :disabled="probing" @click="testConnection">
            Try again
          </button>
        </div>
      </SettingsRow>
    </SettingsGroup>

    <SettingsGroup
      title="Anime 365 API token"
      desc="Required for downloading episodes. The same token works on every address."
    >
      <SettingsRow stack>
        <div class="token-row">
          <input
            id="token-input"
            v-model="token"
            type="password"
            class="field-input token-input"
            placeholder="Enter your API token..."
          />
          <button
            class="btn btn-sm"
            :disabled="!token || tokenStatus === 'checking'"
            @click="testToken"
          >
            {{ tokenStatus === 'checking' ? 'Testing...' : 'Test' }}
          </button>
        </div>
        <div v-if="tokenStatus === 'valid'" class="inline-result ok">Token is valid</div>
        <div v-if="tokenStatus === 'invalid'" class="inline-result bad">{{ tokenError }}</div>
      </SettingsRow>
    </SettingsGroup>
  </div>
</template>

<style scoped src="@renderer/assets/settings-tabs.css"></style>

<style scoped>
.token-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.token-input {
  flex: 1;
}

.domain-choice {
  display: flex;
  align-items: center;
  gap: 10px;
  cursor: pointer;
}

.domain-choice input[type='radio'] {
  accent-color: var(--accent);
}

.domain-hint {
  padding-left: 23px;
}

.domain-probe {
  font-size: 0.78rem;
  color: var(--text-3);
  text-align: right;
}

.domain-probe.ok {
  color: var(--st-green);
}

.domain-probe.unreachable,
.domain-probe.http-error {
  color: var(--st-red);
}

.domain-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.domain-current {
  font-size: 0.8rem;
  color: var(--text-2);
}

.probe-retry {
  margin-left: 10px;
}
</style>
