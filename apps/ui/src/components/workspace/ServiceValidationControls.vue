<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import type { ManagedServiceInstance } from "@vela/shared";

import { Button } from "@/components/ui/button";
import { useManagedServicesStore } from "@/stores/managed-services";

const props = defineProps<{ instance: ManagedServiceInstance; sessionId: string; sessions?: { id: string; title: string }[] }>();
const store = useManagedServicesStore();
const { t } = useI18n();
const validation = computed(() => store.validationFor(props.instance));
const owner = computed(() => props.sessions?.find((item) => item.id === validation.value?.ownerSessionId)?.title || validation.value?.ownerSessionId);
const own = computed(() => !!props.sessionId && validation.value?.ownerSessionId === props.sessionId);
</script>

<template>
  <div class="validation-controls">
    <p v-if="validation" class="validation-note" role="status">{{ t('workspaceManagement.validationActive', { name: owner, time: new Date(validation.expiresAt).toLocaleTimeString() }) }}<span v-if="validation.reason"> · {{ validation.reason }}</span></p>
    <p v-else-if="instance.validation" class="validation-note" role="status">{{ t('workspaceManagement.validationExpired') }}</p>
    <div v-if="instance.ownership !== 'external' || instance.controllable" class="flex flex-wrap gap-1">
      <template v-if="own && validation">
        <Button variant="ghost" size="xs" :disabled="store.instancePending(instance)" @click="store.renewValidation(instance.id, validation.id, sessionId)">{{ t('workspaceManagement.extendValidation') }}</Button>
        <Button variant="ghost" size="xs" :disabled="store.instancePending(instance)" @click="store.releaseValidation(instance.id, validation.id, sessionId)">{{ t('workspaceManagement.endValidation') }}</Button>
      </template>
      <Button v-else-if="!validation" variant="ghost" size="xs" :disabled="store.instancePending(instance) || !sessionId || !['ready', 'unhealthy'].includes(instance.status)" @click="store.protect(instance.id, sessionId)">{{ t('workspaceManagement.protectValidation') }}</Button>
    </div>
    <p v-if="store.actionErrors[instance.id]" class="validation-note" role="status">{{ store.actionErrors[instance.id] }}</p>
  </div>
</template>

<style scoped>
.validation-controls { margin-top:6px; }
.validation-note { margin:0; color:var(--color-mut); font-size:12px; line-height:1.7; overflow-wrap:anywhere; }
</style>
