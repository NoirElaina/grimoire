<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { withBase } from 'vitepress'

declare global {
  interface Window {
    Live2DCubismCore?: unknown
    __grimoireCubismCorePromise?: Promise<void>
  }
}

const STAGE_WIDTH = 260
const STAGE_HEIGHT = 320
const STORAGE_KEY = 'grimoire-elaina-visible'

const canvasRef = ref<HTMLCanvasElement | null>(null)
const isVisible = ref(true)
const isMounted = ref(false)

let pixiApp: {
  ticker: { start: () => void; stop: () => void }
  destroy: (removeView?: boolean, stageOptions?: Record<string, boolean>) => void
} | null = null
let onPointerMove: ((e: PointerEvent) => void) | null = null
let initialized = false
let initializing = false

function loadCubismCore(src: string): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve()
  if (window.Live2DCubismCore) return Promise.resolve()
  if (window.__grimoireCubismCorePromise) return window.__grimoireCubismCorePromise

  window.__grimoireCubismCorePromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = src
    script.async = true
    script.onload = () => resolve()
    script.onerror = () => reject(new Error(`Failed to load ${src}`))
    document.head.appendChild(script)
  })

  return window.__grimoireCubismCorePromise
}

async function initModel() {
  if (initialized || initializing || typeof window === 'undefined' || window.innerWidth <= 960) return
  const canvas = canvasRef.value
  if (!canvas) return

  initializing = true
  try {
    await loadCubismCore(withBase('/live2d/live2dcubismcore.min.js'))

    const PIXI = await import('pixi.js')
    const { Live2DModel } = await import('pixi-live2d-display/cubism4')
    Live2DModel.registerTicker(PIXI.Ticker)

    const app = new PIXI.Application({
      view: canvas,
      width: STAGE_WIDTH,
      height: STAGE_HEIGHT,
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2)
    })

    const model = await Live2DModel.from(
      withBase('/live2d/elaina/LSS.model3.json'),
      { autoInteract: false }
    )

    const scale = Math.min(
      (STAGE_WIDTH * 0.96) / model.width,
      (STAGE_HEIGHT * 0.96) / model.height
    )
    model.scale.set(scale)
    model.anchor.set(0.5, 1)
    model.x = STAGE_WIDTH / 2
    model.y = STAGE_HEIGHT
    app.stage.addChild(model)

    onPointerMove = (e: PointerEvent) => {
      if (!isVisible.value) return
      const rect = canvas.getBoundingClientRect()
      model.focus(e.clientX - rect.left, e.clientY - rect.top)
    }
    window.addEventListener('pointermove', onPointerMove, { passive: true })

    pixiApp = app
    initialized = true

    if (!isVisible.value) {
      app.ticker.stop()
    }
  } catch (err) {
    console.error('[Live2DElaina] 模型初始化失败:', err)
  } finally {
    initializing = false
  }
}

function toggleVisible() {
  isVisible.value = !isVisible.value
}

watch(isVisible, (visible) => {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, visible ? '1' : '0')
    } catch {}
  }

  if (visible) {
    if (!initialized) {
      void initModel()
    } else {
      pixiApp?.ticker.start()
    }
  } else {
    pixiApp?.ticker.stop()
  }
})

onMounted(() => {
  if (typeof window === 'undefined') return
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY)
    if (saved === '0') {
      isVisible.value = false
    }
  } catch {}
  isMounted.value = true

  if (isVisible.value) {
    void initModel()
  }
})

onBeforeUnmount(() => {
  if (onPointerMove) {
    window.removeEventListener('pointermove', onPointerMove)
    onPointerMove = null
  }
  pixiApp?.destroy(false, { children: true, texture: true, baseTexture: true })
  pixiApp = null
  initialized = false
})
</script>

<template>
  <div v-if="isMounted" class="grimoire-elaina-root">
    <div
      class="grimoire-elaina-stage"
      :class="{ 'is-hidden': !isVisible }"
      aria-hidden="true"
    >
      <canvas ref="canvasRef" class="grimoire-elaina-canvas" />
    </div>

    <button
      type="button"
      class="grimoire-elaina-toggle"
      :class="{ 'is-collapsed': !isVisible }"
      :title="isVisible ? '隐藏依蕾娜' : '显示依蕾娜'"
      :aria-label="isVisible ? '隐藏依蕾娜' : '显示依蕾娜'"
      :aria-pressed="isVisible"
      @click="toggleVisible"
    >
      <svg
        v-if="isVisible"
        class="grimoire-elaina-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M18 6 6 18" />
        <path d="m6 6 12 12" />
      </svg>
      <svg
        v-else
        class="grimoire-elaina-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
      </svg>
      <span v-if="!isVisible" class="grimoire-elaina-label">依蕾娜</span>
    </button>
  </div>
</template>

<style scoped>
.grimoire-elaina-root {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 20;
}

.grimoire-elaina-stage {
  position: fixed;
  right: 12px;
  bottom: 0;
  width: 260px;
  height: 320px;
  pointer-events: none;
  user-select: none;
  opacity: 1;
  transform: translateY(0);
  transition: opacity 0.28s ease, transform 0.28s ease;
}

.grimoire-elaina-stage.is-hidden {
  opacity: 0;
  transform: translateY(16px);
}

.grimoire-elaina-canvas {
  display: block;
  width: 100%;
  height: 100%;
}

.grimoire-elaina-toggle {
  position: fixed;
  right: 18px;
  bottom: 18px;
  height: 32px;
  min-width: 32px;
  padding: 0 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: 999px;
  border: 1px solid rgba(44, 113, 234, 0.16);
  background: rgba(255, 255, 255, 0.72);
  color: #3b5276;
  box-shadow: 0 4px 16px rgba(15, 23, 42, 0.08);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  cursor: pointer;
  pointer-events: auto;
  opacity: 0.48;
  transition:
    opacity 0.2s ease,
    transform 0.2s ease,
    background-color 0.2s ease,
    border-color 0.2s ease,
    color 0.2s ease;
}

.grimoire-elaina-toggle.is-collapsed {
  padding: 0 12px 0 10px;
  opacity: 0.85;
}

.grimoire-elaina-toggle:hover {
  opacity: 1;
  transform: translateY(-1px);
  border-color: rgba(44, 113, 234, 0.36);
  background: rgba(255, 255, 255, 0.92);
  color: #2c71ea;
}

.grimoire-elaina-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}

.grimoire-elaina-label {
  font-size: 12px;
  font-weight: 500;
  letter-spacing: 0.02em;
  line-height: 1;
}

:global(.dark) .grimoire-elaina-toggle {
  border-color: rgba(148, 163, 184, 0.22);
  background: rgba(15, 23, 42, 0.72);
  color: #cbd5e1;
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.28);
}

:global(.dark) .grimoire-elaina-toggle:hover {
  border-color: rgba(96, 165, 250, 0.45);
  background: rgba(15, 23, 42, 0.9);
  color: #93c5fd;
}

@media (max-width: 960px) {
  .grimoire-elaina-root {
    display: none;
  }
}
</style>
