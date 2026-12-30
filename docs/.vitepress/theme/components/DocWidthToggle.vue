<script setup lang="ts">
import { ref, onMounted, computed } from 'vue'
import { useData } from 'vitepress'

type WidthMode = 'standard' | 'wide' | 'full'

const STORAGE_KEY = 'grimoire-doc-width'
const MODES: { id: WidthMode; label: string; title: string }[] = [
  { id: 'standard', label: '标准', title: '正文宽度：标准（780px）' },
  { id: 'wide', label: '宽屏', title: '正文宽度：宽屏（1040px）' },
  { id: 'full', label: '铺满', title: '正文宽度：铺满可用宽度' }
]

const { frontmatter } = useData()
const mode = ref<WidthMode>('wide')

const isHome = computed(() => frontmatter.value.layout === 'home')
const current = computed(() => MODES.find((m) => m.id === mode.value) ?? MODES[1])

function applyMode(next: WidthMode) {
  mode.value = next
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-doc-width', next)
  }
  try {
    localStorage.setItem(STORAGE_KEY, next)
  } catch {
    // ignore storage errors in private mode
  }
}

function cycleMode() {
  const idx = MODES.findIndex((m) => m.id === mode.value)
  const next = MODES[(idx + 1) % MODES.length].id
  applyMode(next)
}

onMounted(() => {
  try {
    const saved = localStorage.getItem(STORAGE_KEY) as WidthMode | null
    if (saved && MODES.some((m) => m.id === saved)) {
      applyMode(saved)
      return
    }
  } catch {
    // ignore
  }
  applyMode('wide')
})
</script>

<template>
  <div v-if="!isHome" class="doc-width-control">
    <button
      type="button"
      class="doc-width-btn"
      :title="`${current.title}（点击切换）`"
      :aria-label="current.title"
      @click="cycleMode"
    >
      <svg
        class="doc-width-icon"
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M3 5v10M17 5v10M6 10h8M8 8l-2 2 2 2M12 8l2 2-2 2" />
      </svg>
      <span class="doc-width-label">{{ current.label }}</span>
    </button>
  </div>
</template>
