<script setup lang="ts">
import { ref } from "vue";
import Dialog from "./Dialog.vue";

// Tauri hides its child webviews before calling showModal(). Let the OS
// top layer own focus, Escape and form[method=dialog], while providing
// the same shadcn title and description context as portalled dialogs.
const element = ref<HTMLDialogElement>();
const visible = ref(false);
defineExpose({
  get open() {
    return !!element.value?.open;
  },
  showModal() {
    element.value?.showModal?.();
    visible.value = !!element.value?.open;
  },
  close() {
    element.value?.close?.();
    visible.value = false;
  },
});
</script>
<template>
  <dialog ref="element" data-slot="native-dialog" @close="visible = false">
    <Dialog :open="visible" :modal="false"><slot /></Dialog>
  </dialog>
</template>
