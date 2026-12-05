<script setup lang="ts">
/**
 * Badge — the status pill.
 *
 * The tones map onto the semantic tokens, so "good" is the same green here as in a banner. A view picks a
 * tone from meaning, never from a colour name.
 */
import { computed } from 'vue';
import { cn } from '../../lib/utils';

const props = withDefaults(
  defineProps<{
    tone?: 'neutral' | 'good' | 'warn' | 'bad' | 'note' | 'accent';
    class?: string;
  }>(),
  { tone: 'neutral' },
);

const TONES: Record<string, string> = {
  neutral: 'bg-panel-2 text-fg-muted border-line',
  good: 'bg-good-soft text-good-fg border-transparent',
  warn: 'bg-warn-soft text-warn-fg border-transparent',
  bad: 'bg-bad-soft text-bad-fg border-transparent',
  note: 'bg-note-soft text-note-fg border-transparent',
  accent: 'bg-accent-soft text-accent border-transparent',
};

const classes = computed(() =>
  cn(
    'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold leading-5',
    TONES[props.tone],
    props.class,
  ),
);
</script>

<template>
  <span :class="classes"><slot /></span>
</template>
