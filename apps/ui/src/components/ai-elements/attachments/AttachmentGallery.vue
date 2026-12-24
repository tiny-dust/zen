<script setup lang="ts">
import { ref } from "vue";
import { Button } from "@/components/ui/button";
import Attachment from "./Attachment.vue";
import Attachments from "./Attachments.vue";

// Only pass previews already resolved by the host. This component never
// reads a file or tries to turn an arbitrary document path into a URL.
type Picture = { id: string; url: string; name: string };
defineProps<{ pictures: Picture[]; own?: boolean }>();
defineEmits<{ inspect: [picture: Picture]; failed: [picture: Picture] }>();
const loaded = ref(new Set<string>());
const failed = ref(new Set<string>());
</script>
<template>
  <Attachments v-if="pictures.length" variant="grid" class="message-pictures" :class="{ own }">
    <Attachment
      v-for="picture in pictures"
      :key="picture.id"
      :data="{ type: 'file', id: picture.id, filename: picture.name, mediaType: 'image/*', url: picture.url }"
      class="group/th size-auto min-w-0 max-w-full"
    >
      <small v-if="failed.has(picture.url)">图片无法显示</small>
      <template v-else>
        <Button
          variant="bare"
          type="button"
          class="picture-open"
          :class="{ 'picture-pending': !loaded.has(picture.url) }"
          :title="picture.name"
          @click="$emit('inspect', picture)"
        >
          <img
            :src="picture.url"
            :alt="picture.name"
            loading="lazy"
            decoding="async"
            @load="loaded.add(picture.url)"
            @error="
              failed.add(picture.url);
              $emit('failed', picture);
            "
          />
        </Button>
        <slot name="actions" :picture="picture" />
      </template>
    </Attachment>
  </Attachments>
</template>
<style scoped>
.message-pictures.own {
  margin-inline-start: auto;
  justify-content: flex-end;
}
.message-pictures {
  display: flex;
  flex-wrap: wrap;
  margin: 0;
  gap: 6px;
  max-width: 100%;
}
.picture-open {
  height: auto;
  max-width: 100%;
  padding: 0;
  overflow: hidden;
  cursor: zoom-in;
  border: 1px solid var(--color-line-soft, var(--line));
  background: var(--color-code-bg, var(--soft));
  border-radius: var(--radius-lg, 10px);
}
.picture-open.picture-pending {
  width: 156px;
  aspect-ratio: 16 / 10;
}
.message-pictures > :only-child .picture-pending {
  width: 320px;
  max-height: 35vh;
}
.picture-open img {
  max-width: min(100%, 156px);
  max-height: 116px;
  object-fit: contain;
}
.message-pictures > :only-child img {
  max-width: min(100%, 320px);
  max-height: min(35vh, 225px);
}
.picture-open:hover {
  border-color: var(--color-line-strong, var(--muted));
}
.picture-open:focus-visible {
  border-color: var(--ring, var(--accent));
  background: var(--color-menu-hover);
}
</style>
