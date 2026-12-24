<script setup lang="ts">
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { IconSparkles } from "@tabler/icons-vue";
import { computed, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { isMacPlatform } from "@/lib/shortcut-display";
import { useGitStore } from "@/stores/git";

const git = useGitStore();
const { t } = useI18n();
const gp = (key: string) => t(`git-panel.gitPanel.${key}`);
const inputRef = ref<InstanceType<typeof Input>>();
const generating = ref(false);
const submitting = ref(false);
const candidate = ref("");
const error = ref("");

const ready = computed(
  () =>
    !!git.cwd() &&
    !!git.stagedFiles.length &&
    !git.conflictFiles.length &&
    !git.mutationBusy &&
    !submitting.value &&
    !git.repositoryError,
);

const canCommit = computed(() => ready.value && !!git.draft.trim() && !generating.value);
const action = computed(() => gp(git.draft.trim() ? "polish" : "generateMessage"));

let revision = 0;
function invalidate() {
  revision++;
  candidate.value = "";
  error.value = "";
}

watch(
  [() => git.contextKey, () => git.branch, () => git.draft, () => JSON.stringify(git.stagedFiles)],
  invalidate,
  { flush: "sync" },
);
onUnmounted(invalidate);

async function generate() {
  if (!ready.value || generating.value) return;
  invalidate();
  const request = revision;
  generating.value = true;
  try {
    const message = await git.generateMessage(git.draft.trim() || undefined);
    if (request !== revision) return;
    candidate.value = message.trim();
    if (!candidate.value) error.value = gp("aiFailed");
  } finally {
    generating.value = false;
  }
}

async function submit(event?: KeyboardEvent) {
  if (!canCommit.value || event?.isComposing || event?.repeat) return;
  invalidate();
  submitting.value = true;
  try {
    const result = await git.commitStaged(git.draft.trim());
    if (!result.ok) error.value = result.error || t("app.git.commitFailed");
  } catch (cause) {
    error.value = String(cause);
  } finally {
    submitting.value = false;
  }
}

defineExpose({ focus: () => inputRef.value?.focus() });
</script>

<template>
  <div class="commit-box" :aria-label="gp('quickCommit')">
    <Input variant="bare"
      ref="inputRef"
      v-model="git.draft"
      type="text"
      class="commit-input"
      :placeholder="t('git-panel.gitPanel.commitPlaceholder', { shortcut: isMacPlatform() ? '⌘Enter' : 'Ctrl+Enter' })"
      :aria-label="gp('commit')"
      :disabled="submitting"
      @keydown.meta.enter.prevent="submit"
      @keydown.ctrl.enter.prevent="submit"
    />

    <p v-if="candidate" role="status" class="candidate-text mono">
      {{ candidate }}
      <Button variant="bare" type="button" class="adopt-link" @click="git.draft = candidate; invalidate(); inputRef?.focus()">{{ gp('adopt') }}</Button>
      <Button variant="bare" type="button" class="adopt-link" @click="invalidate(); inputRef?.focus()">{{ gp('dismissCandidate') }}</Button>
    </p>

    <p v-if="error" role="alert" class="error-text">{{ error }}</p>

    <div class="commit-box-actions">
      <span class="commit-hint">
        {{ git.conflictFiles.length ? gp('conflictsGroup') + ' · ' + git.conflictFiles.length : !git.stagedFiles.length ? gp('nothingStagedHint') : t('git-panel.gitPanel.commitScope', { count: git.stagedFiles.length }) }}
      </span>

      <div class="flex flex-wrap items-center gap-1.5">
        <Button variant="bare"
          type="button"
          class="ai-btn"
          :title="gp('aiNotice')"
          :aria-busy="generating"
          :disabled="!ready || generating"
          @click="generate"
        >
          <IconSparkles class="size-3" />
          <span>{{ generating ? gp('generatingMessage') : action }}</span>
        </Button>

        <Button variant="bare"
          type="button"
          class="commit-submit-btn"
          :disabled="!canCommit"
          @click="submit()"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="8" cy="8" r="2.75"/><path d="M2 8h3.25M10.75 8H14"/>
          </svg>
          <span>{{ gp('commit') }}</span>
        </Button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.commit-box {
  max-height: 60%;
  overflow-y: auto;
  overflow-wrap: anywhere;
  padding: 10px;
  border-top: 1px solid var(--color-line);
  background: var(--color-panel);
  display: flex;
  flex-direction: column;
  gap: 7px;
  flex-shrink: 0;
  font-family: var(--font-sans);
}

.commit-input {
  width: 100%;
  height: 32px;
  padding: 0 9px;
  border-radius: var(--radius-sm);
  background: var(--color-input-bg);
  border: 1px solid var(--color-line);
  font-size: 12px;
  color: var(--color-txt);
  outline: none;
  transition: border-color 0.12s ease;
}
.commit-input:focus {
  border-color: var(--color-accent);
}
.commit-input::placeholder {
  color: var(--color-dim);
}

.candidate-text {
  margin: 0;
  padding: 4px 6px;
  border-radius: 4px;
  background: var(--color-raise);
  font-size: 11px;
  color: var(--color-accent);
  word-break: break-all;
}

.adopt-link {
  margin-left: 6px;
  color: var(--color-ok);
  cursor: pointer;
  font-weight: 500;
}
.adopt-link:hover {
  text-decoration: underline;
}

.error-text {
  margin: 0;
  font-size: 11px;
  color: var(--color-err);
}

.commit-box-actions {
  flex-wrap: wrap;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.commit-hint {
  font-size: 11px;
  color: var(--color-dim);
}

.ai-btn {
  height: var(--control-h-sm);
  padding: 0 8px;
  border-radius: var(--radius-sm);
  background: var(--color-raise);
  border: 1px solid var(--color-line);
  color: var(--color-mut);
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  transition: background 0.12s ease, color 0.12s ease;
}
.ai-btn:hover:not(:disabled) {
  background: var(--color-menu-hover);
  color: var(--color-txt);
}
.ai-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.commit-submit-btn {
  height: var(--control-h-sm);
  padding: 0 11px;
  border-radius: var(--radius-sm);
  background: var(--color-send);
  color: var(--color-send-fg);
  font-size: 12px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: none;
  cursor: pointer;
}
.commit-submit-btn:hover:not(:disabled) {
  opacity: .86;
}
.commit-submit-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
