<script setup lang="ts">
/** Select — a native `<select>` with the shared control recipe. */
import { computed } from 'vue';
import { cn } from '../../lib/utils';

const props = withDefaults(
  defineProps<{
    modelValue?: string;
    disabled?: boolean;
    class?: string;
  }>(),
  {},
);

const emit = defineEmits<{ 'update:modelValue': [value: string] }>();

const classes = computed(() =>
  cn(
    'h-9 w-full rounded-md border border-line bg-bg px-2 text-sm text-fg',
    'focus-visible:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/30',
    'disabled:opacity-50',
    props.class,
  ),
);
</script>

<template>
  <select
    :value="modelValue ?? ''"
    :disabled="disabled"
    :class="classes"
    @change="emit('update:modelValue', ($event.target as HTMLSelectElement).value)"
  >
    <slot />
  </select>
</template>
