<script setup lang="ts">
/**
 * Input / Select / Textarea share one look, so they share one file per control but one class recipe.
 *
 * The recipe lives here rather than in each component so a view that styles a native `<input>` by hand
 * still matches the ones inside components — otherwise two inputs on the same page have two heights.
 */
import { computed } from 'vue';
import { cn } from '../../lib/utils';

const props = withDefaults(
  defineProps<{
    modelValue?: string | number | null;
    type?: string;
    placeholder?: string;
    disabled?: boolean;
    class?: string;
    autocomplete?: string;
    minlength?: number;
    required?: boolean;
  }>(),
  { type: 'text' },
);

const emit = defineEmits<{ 'update:modelValue': [value: string] }>();

const classes = computed(() =>
  cn(
    'h-9 w-full rounded-md border border-line bg-bg px-2.5 text-sm text-fg',
    'placeholder:text-fg-subtle',
    'focus-visible:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/30',
    'disabled:opacity-50',
    props.class,
  ),
);

function onInput(e: Event) {
  emit('update:modelValue', (e.target as HTMLInputElement).value);
}
</script>

<template>
  <input
    :type="type"
    :value="modelValue ?? ''"
    :placeholder="placeholder"
    :disabled="disabled"
    :autocomplete="autocomplete"
    :minlength="minlength"
    :required="required"
    :class="classes"
    @input="onInput"
  />
</template>
