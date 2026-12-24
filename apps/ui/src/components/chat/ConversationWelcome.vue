<script setup lang="ts">
import { useId } from "vue";
import { useI18n } from "vue-i18n";

const { t } = useI18n();
const mark = useId();
</script>

<template>
  <div class="chat-welcome">
    <svg viewBox="0 0 42 44" width="40" height="42" aria-hidden="true" class="vela-mark">
      <defs>
        <linearGradient :id="mark + '-fold'" x1="0" y1="0" x2="1" y2="1">
          <stop stop-color="var(--vela-sky)" />
          <stop offset="1" stop-color="var(--vela-ocean)" />
        </linearGradient>
        <linearGradient :id="mark" x1="0" y1="1" x2="1" y2="0">
          <stop stop-color="var(--vela-sky)" />
          <stop offset="1" stop-color="var(--vela-mint)" />
        </linearGradient>
      </defs>
      <path d="M6 6 24 24 16 39 6 29C0 23 0 12 6 6Z" :fill="'url(#' + mark + '-fold)'" />
      <path d="M40 1v17c0 6-2 10-7 15l-6 6q-6 6-12 0c-4-4-3-11 1-15Z" :fill="'url(#' + mark + ')'" />
    </svg>
    <h1>{{ t("chat.startConversation") }}</h1>
    <p>{{ t("chat.startConversationHint") }}</p>
  </div>
</template>

<style scoped>
.chat-welcome { margin-block:auto; text-align:center; color:var(--color-mut); font-size:var(--font-size-sm); text-wrap:balance; }
.vela-mark { margin:0 auto 18px; }
h1 { margin:0; font-size:clamp(22px, 4.4cqi, 28px); letter-spacing:-.025em; font-weight:600; color:var(--color-txt-strong); line-height:1.35; }
p { margin:7px 0 0; line-height:1.6; }
@container conversation (max-height: 480px) {
  .vela-mark, p { display:none; }
  h1 { font-size:var(--font-size-lg); }
}
</style>
