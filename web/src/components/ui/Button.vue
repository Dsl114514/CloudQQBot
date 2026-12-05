<script setup lang="ts">
/**
 * Button.
 *
 * `as-child` is not supported (this is not reka-ui's Slot) — when a control needs to navigate, use an
 * `<a>` with `buttonVariants()` rather than nesting a button inside a link, which is invalid HTML and
 * breaks keyboard activation.
 */
import { computed } from 'vue';
import { cn } from '../../lib/utils';
import { buttonVariants, type ButtonVariants } from './button';

const props = withDefaults(
  defineProps<{
    variant?: ButtonVariants['variant'];
    size?: ButtonVariants['size'];
    type?: 'button' | 'submit' | 'reset';
    disabled?: boolean;
    class?: string;
  }>(),
  { type: 'button', variant: 'default', size: 'default', disabled: false },
);

const classes = computed(() => cn(buttonVariants({ variant: props.variant, size: props.size }), props.class));
</script>

<template>
  <button :type="type" :disabled="disabled" :class="classes">
    <slot />
  </button>
</template>
