<script setup lang="ts">
/** Textarea — same recipe as Input, taller, with a sensible minimum height for prompts. */
import { computed } from 'vue';
import { cn } from '../../lib/utils';

const props = withDefaults(
  defineProps<{
    modelValue?: string;
    rows?: number;
    placeholder?: string;
    disabled?: boolean;
    class?: string;
  }>(),
  { rows: 3 },
);

const emit = defineEmits<{ 'update:modelValue': [value: string] }>();

const classes = computed(() =>
  cn(
    'w-full resize-y rounded-md border border-line bg-bg px-2.5 py-2 text-sm text-fg',
    'placeholder:text-fg-subtle',
    'focus-visible:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/30',
    'disabled:opacity-50',
    props.class,
  ),
);

function onInput(e: Event) {
  emit('update:modelValue', (e.target as HTMLTextAreaElement).value);
}
</script>

<template>
  <textarea
    :value="modelValue ?? ''"
    :rows="rows"
    :placeholder="placeholder"
    :disabled="disabled"
    :class="classes"
    @input="onInput"
  />
</template>
