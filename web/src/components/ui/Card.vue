<script setup lang="ts">
/**
 * Card — the panel every view is built from.
 *
 * The header is a slot rather than a `title` prop so a view can put a count, a pill or an action button in
 * it without the Card having to know about any of those.
 */
import { computed } from 'vue';
import { cn } from '../../lib/utils';

const props = withDefaults(defineProps<{ class?: string; padded?: boolean }>(), { padded: true });

const bodyClass = computed(() => (props.padded ? 'p-4' : ''));
</script>

<template>
  <section :class="cn('rounded-card border border-line bg-panel', props.class)">
    <header v-if="$slots.header" class="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
      <slot name="header" />
    </header>
    <div :class="bodyClass">
      <slot />
    </div>
    <footer v-if="$slots.footer" class="border-t border-line px-4 py-2.5">
      <slot name="footer" />
    </footer>
  </section>
</template>
