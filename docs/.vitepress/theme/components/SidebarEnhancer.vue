<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import { useRoute, withBase } from 'vitepress'

const ACCORDION_KEY = 'grimoire-sidebar-accordion'

const route = useRoute()
const hasCollapsibleGroups = ref(false)
const allExpanded = ref(false)
const accordionMode = ref(true)

const isInTopic = computed(() => {
  const path = route.path
  return path.startsWith('/notes/') && path !== '/notes/' && path !== '/notes/index.html'
})

const notesHomeHref = computed(() => withBase('/notes/'))

function getCollapsibleGroups(): HTMLElement[] {
  if (typeof document === 'undefined') return []
  return Array.from(
    document.querySelectorAll<HTMLElement>('.VPSidebar .VPSidebarItem.level-0.collapsible')
  )
}

function syncGroupState() {
  const groups = getCollapsibleGroups()
  hasCollapsibleGroups.value = groups.length > 1
  if (groups.length > 0) {
    allExpanded.value = groups.every((g) => !g.classList.contains('collapsed'))
  }
}

function toggleGroup(groupEl: HTMLElement, shouldExpand: boolean) {
  const isCollapsed = groupEl.classList.contains('collapsed')
  if ((shouldExpand && isCollapsed) || (!shouldExpand && !isCollapsed)) {
    const trigger =
      groupEl.querySelector<HTMLElement>(':scope > .item > .caret') ??
      groupEl.querySelector<HTMLElement>(':scope > .item')
    trigger?.click()
  }
}

function toggleAllGroups() {
  const groups = getCollapsibleGroups()
  const targetExpand = !allExpanded.value
  const prevAccordion = accordionMode.value
  if (targetExpand && prevAccordion) {
    accordionMode.value = false
    try {
      localStorage.setItem(ACCORDION_KEY, '0')
    } catch {
      // ignore
    }
  }
  groups.forEach((g) => toggleGroup(g, targetExpand))
  nextTick(syncGroupState)
}

function toggleAccordionMode() {
  accordionMode.value = !accordionMode.value
  try {
    localStorage.setItem(ACCORDION_KEY, accordionMode.value ? '1' : '0')
  } catch {
    // ignore
  }
  if (accordionMode.value) {
    const groups = getCollapsibleGroups()
    const activeGroup =
      groups.find((g) => g.classList.contains('has-active')) ??
      groups.find((g) => !g.classList.contains('collapsed'))
    groups.forEach((g) => {
      if (g !== activeGroup && !g.classList.contains('collapsed')) {
        toggleGroup(g, false)
      }
    })
    nextTick(syncGroupState)
  }
}

function scrollActiveIntoView() {
  if (typeof document === 'undefined') return
  const activeLink = document.querySelector<HTMLElement>(
    '.VPSidebar .VPSidebarItem.is-active > .item'
  )
  activeLink?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
}

let isAutoClosing = false

function handleSidebarClick(event: MouseEvent) {
  if (isAutoClosing) return
  const target = event.target as HTMLElement | null
  if (!target) return

  const itemHeader = target.closest<HTMLElement>('.VPSidebarItem.level-0.collapsible > .item')
  if (!itemHeader) return

  const clickedGroup = itemHeader.parentElement as HTMLElement | null
  if (!clickedGroup) return

  const wasCollapsed = clickedGroup.classList.contains('collapsed')

  setTimeout(() => {
    if (accordionMode.value && wasCollapsed && !clickedGroup.classList.contains('collapsed')) {
      isAutoClosing = true
      try {
        const groups = getCollapsibleGroups()
        groups.forEach((g) => {
          if (g !== clickedGroup && !g.classList.contains('collapsed')) {
            toggleGroup(g, false)
          }
        })
      } finally {
        isAutoClosing = false
      }
    }
    syncGroupState()
  }, 0)
}

onMounted(() => {
  try {
    const saved = localStorage.getItem(ACCORDION_KEY)
    if (saved === '0') accordionMode.value = false
  } catch {
    // ignore
  }

  document.addEventListener('click', handleSidebarClick, true)
  nextTick(() => {
    syncGroupState()
    scrollActiveIntoView()
  })
})

onBeforeUnmount(() => {
  document.removeEventListener('click', handleSidebarClick, true)
})

watch(
  () => route.path,
  () => {
    nextTick(() => {
      syncGroupState()
      scrollActiveIntoView()
    })
  }
)
</script>

<template>
  <div v-if="isInTopic || hasCollapsibleGroups" class="sidebar-sticky-head">
    <div v-if="hasCollapsibleGroups" class="sidebar-tools">
      <button
        type="button"
        class="sidebar-tool-btn"
        :title="allExpanded ? '收起全部目录分组' : '展开全部目录分组'"
        @click="toggleAllGroups"
      >
        {{ allExpanded ? '全部收起' : '全部展开' }}
      </button>
      <button
        type="button"
        class="sidebar-tool-btn"
        :class="{ 'is-active': accordionMode }"
        title="开启后点击某个分组会自动收起其他分组"
        @click="toggleAccordionMode"
      >
        手风琴{{ accordionMode ? ' · 开' : ' · 关' }}
      </button>
    </div>

    <div v-if="isInTopic" class="sidebar-home-block">
      <div class="sidebar-home-title">笔记</div>
      <a class="sidebar-home-link" :href="notesHomeHref">笔记首页</a>
    </div>
  </div>
</template>
