<script setup lang="ts">
/**
 * Table primitives.
 *
 * Split into Table / THead / TBody / Tr / Th / Td rather than one component with a `columns` prop,
 * because every view here needs cells that are not strings: a badge, a button, a link into another view.
 * A column-config API would force those through a render-function escape hatch, which is worse than the
 * markup it replaces.
 */
import { cn } from '../../lib/utils';
</script>

<template>
  <div class="w-full overflow-x-auto scroll-thin">
    <table class="w-full border-collapse text-sm">
      <slot />
    </table>
  </div>
</template>
