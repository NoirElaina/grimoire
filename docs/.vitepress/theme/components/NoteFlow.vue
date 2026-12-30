<script setup lang="ts">
export interface FlowStep {
  title: string
  tag?: string
  desc?: string
  items?: string[]
}

defineProps<{
  steps: FlowStep[]
}>()
</script>

<template>
  <ol class="note-flow">
    <li v-for="(step, idx) in steps" :key="idx" class="note-flow-step">
      <div class="note-flow-marker">{{ idx + 1 }}</div>
      <div class="note-flow-content">
        <div class="note-flow-head">
          <span class="note-flow-title">{{ step.title }}</span>
          <span v-if="step.tag" class="note-flow-tag">{{ step.tag }}</span>
        </div>
        <p v-if="step.desc" class="note-flow-desc">{{ step.desc }}</p>
        <ul v-if="step.items && step.items.length" class="note-flow-sub">
          <li v-for="(item, i) in step.items" :key="i">{{ item }}</li>
        </ul>
      </div>
    </li>
  </ol>
</template>
