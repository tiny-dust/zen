<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { DialogClose } from 'reka-ui'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

const props = withDefaults(defineProps<{
  class?: HTMLAttributes['class']
  showCloseButton?: boolean
}>(), {
  showCloseButton: false,
})
</script>

<template>
  <!-- 默认由 DialogContent 留白；p-0 的分区弹窗在页脚自行提供 px/py。
       不用负边距抵消父容器 padding，避免无 padding / overflow-hidden 弹窗裁切按钮。 -->
  <div
    data-slot="dialog-footer"
    :class="cn('flex shrink-0 flex-col-reverse gap-2 sm:flex-row sm:justify-end', props.class)"
  >
    <slot />
    <DialogClose v-if="showCloseButton" as-child>
      <Button variant="outline">
        Close
      </Button>
    </DialogClose>
  </div>
</template>
