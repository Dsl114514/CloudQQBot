<script setup lang="ts">
/**
 * Banner — a page-level message.
 *
 * Distinct from Badge on purpose: a Badge labels a row, a Banner interrupts the page. The distinction is
 * why the bad tone here is louder than the bad tone on a pill.
 */
import { computed } from 'vue';
import { cn } from '../../lib/utils';

const props = withDefaults(
  defineProps<{ tone?: 'good' | 'warn' | 'bad' | 'note'; class?: string }>(),
  { tone: 'note' },
);

const TONES: Record<string, string> = {
  good: 'bg-good-soft text-good-fg border-good/30',
  warn: 'bg-warn-soft text-warn-fg border-warn/30',
  bad: 'bg-bad-soft text-bad-fg border-bad/30',
  note: 'bg-note-soft text-note-fg border-note/30',
};

const classes = computed(() => cn('rounded-card border px-3.5 py-2.5 text-sm', TONES[props.tone], props.class));
</script>

<template>
  <div :class="classes" role="status">
    <slot />
  </div>
</template>
