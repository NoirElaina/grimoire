<script setup lang="ts">
export interface TreeNode {
  name: string
  tag?: string
  note?: string
  children?: TreeNode[]
}

defineProps<{
  nodes: TreeNode[]
  nested?: boolean
}>()
</script>

<template>
  <ul :class="['note-tree-list', { 'is-root': !nested, 'is-nested': nested }]">
    <li v-for="(node, idx) in nodes" :key="idx" class="note-tree-item">
      <div class="note-tree-row">
        <span class="note-tree-name">{{ node.name }}</span>
        <span v-if="node.tag" class="note-tree-tag">{{ node.tag }}</span>
        <span v-if="node.note" class="note-tree-note">{{ node.note }}</span>
      </div>
      <NoteTree
        v-if="node.children && node.children.length"
        :nodes="node.children"
        nested
      />
    </li>
  </ul>
</template>
