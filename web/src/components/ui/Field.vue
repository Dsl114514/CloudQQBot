<script setup lang="ts">
/**
 * Field — label + control + hint, so every form row lines up without each view re-deriving the spacing.
 *
 * The hint is a slot as well as a prop because the useful ones are not plain strings: a token fingerprint,
 * a countdown, or a link to the page that fixes the problem.
 *
 * `htmlFor` rather than `for`: `for` is a reserved word, so a prop with that name cannot be declared in a
 * TypeScript generic without quoting it — and a quoted prop name is a trap for the next reader.
 */
withDefaults(defineProps<{ label?: string; hint?: string; htmlFor?: string; class?: string }>(), {});

/**
 * `$props.class` is destructured through `useAttrs`-free means below: in `<script setup>` the `class` attr
 * is merged onto the root element automatically, so it does not need to be read here.
 */
</script>

<template>
  <div class="flex flex-col gap-1">
    <label v-if="label" :for="htmlFor" class="text-xs font-medium text-fg-muted">{{ label }}</label>
    <slot />
    <p v-if="hint" class="text-xs text-fg-subtle">{{ hint }}</p>
    <slot name="hint" />
  </div>
</template>
