<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount } from 'vue'

const canvasRef = ref<HTMLCanvasElement | null>(null)
let rafId = 0
let cleanup: (() => void) | null = null

interface Mote {
  x: number
  y: number
  vx: number
  vy: number
  r: number
  alpha: number
  phase: number
  speed: number
}

onMounted(() => {
  if (typeof window === 'undefined') return
  const canvas = canvasRef.value
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const dpr = Math.min(window.devicePixelRatio || 1, 2)

  let width = 0
  let height = 0
  let motes: Mote[] = []

  const pointer = {
    x: -9999,
    y: -9999,
    tx: -9999,
    ty: -9999,
    active: false
  }

  function initMotes() {
    const count = Math.max(26, Math.min(54, Math.floor((width * height) / 28000)))
    motes = Array.from({ length: count }, () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      vx: (Math.random() - 0.5) * 0.22,
      vy: -(0.12 + Math.random() * 0.26),
      r: 1.1 + Math.random() * 1.9,
      alpha: 0.22 + Math.random() * 0.42,
      phase: Math.random() * Math.PI * 2,
      speed: 0.008 + Math.random() * 0.012
    }))
  }

  function resize() {
    if (!canvas || !ctx) return
    width = window.innerWidth
    height = window.innerHeight
    canvas.width = Math.floor(width * dpr)
    canvas.height = Math.floor(height * dpr)
    canvas.style.width = `${width}px`
    canvas.style.height = `${height}px`
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    initMotes()
  }

  function onMouseMove(e: MouseEvent) {
    pointer.tx = e.clientX
    pointer.ty = e.clientY
    if (!pointer.active) {
      pointer.x = e.clientX
      pointer.y = e.clientY
      pointer.active = true
    }
  }

  function onMouseLeave() {
    pointer.active = false
  }

  resize()
  window.addEventListener('resize', resize, { passive: true })
  window.addEventListener('mousemove', onMouseMove, { passive: true })
  document.addEventListener('mouseleave', onMouseLeave, { passive: true })

  function draw() {
    if (!ctx) return
    ctx.clearRect(0, 0, width, height)

    const isDark = document.documentElement.classList.contains('dark')

    // Smooth pointer aura
    if (pointer.active) {
      pointer.x += (pointer.tx - pointer.x) * 0.08
      pointer.y += (pointer.ty - pointer.y) * 0.08

      const glow = ctx.createRadialGradient(
        pointer.x,
        pointer.y,
        0,
        pointer.x,
        pointer.y,
        280
      )
      if (isDark) {
        glow.addColorStop(0, 'rgba(96, 165, 250, 0.14)')
        glow.addColorStop(0.5, 'rgba(96, 165, 250, 0.04)')
        glow.addColorStop(1, 'rgba(96, 165, 250, 0)')
      } else {
        glow.addColorStop(0, 'rgba(75, 143, 255, 0.13)')
        glow.addColorStop(0.5, 'rgba(130, 188, 255, 0.045)')
        glow.addColorStop(1, 'rgba(130, 188, 255, 0)')
      }
      ctx.fillStyle = glow
      ctx.fillRect(0, 0, width, height)
    }

    // Update & render floating silver-blue motes
    for (let i = 0; i < motes.length; i++) {
      const m = motes[i]
      if (!reduceMotion) {
        m.phase += m.speed
        m.x += m.vx + Math.sin(m.phase) * 0.12
        m.y += m.vy

        if (pointer.active) {
          const dx = m.x - pointer.x
          const dy = m.y - pointer.y
          const dist = Math.hypot(dx, dy)
          if (dist > 0 && dist < 150) {
            const force = ((150 - dist) / 150) * 0.08
            m.x += (dx / dist) * force
            m.y += (dy / dist) * force
          }
        }

        if (m.y < -12) {
          m.y = height + 12
          m.x = Math.random() * width
        }
        if (m.x < -12) m.x = width + 12
        if (m.x > width + 12) m.x = -12
      }

      const twinkle = 0.65 + 0.35 * Math.sin(m.phase * 1.4)
      const a = m.alpha * twinkle

      ctx.beginPath()
      ctx.arc(m.x, m.y, m.r, 0, Math.PI * 2)
      ctx.fillStyle = isDark
        ? `rgba(186, 218, 255, ${a.toFixed(3)})`
        : `rgba(56, 120, 224, ${(a * 0.72).toFixed(3)})`
      ctx.fill()
    }

    // Delicate constellation hairlines between nearby motes
    const maxDist = 118
    ctx.lineWidth = 0.7
    for (let i = 0; i < motes.length; i++) {
      for (let j = i + 1; j < motes.length; j++) {
        const dx = motes[i].x - motes[j].x
        const dy = motes[i].y - motes[j].y
        const dist = Math.hypot(dx, dy)
        if (dist < maxDist) {
          const opacity = (1 - dist / maxDist) * (isDark ? 0.14 : 0.095)
          ctx.beginPath()
          ctx.moveTo(motes[i].x, motes[i].y)
          ctx.lineTo(motes[j].x, motes[j].y)
          ctx.strokeStyle = isDark
            ? `rgba(148, 194, 255, ${opacity.toFixed(3)})`
            : `rgba(44, 113, 234, ${opacity.toFixed(3)})`
          ctx.stroke()
        }
      }
    }

    if (!reduceMotion) {
      rafId = window.requestAnimationFrame(draw)
    }
  }

  draw()

  cleanup = () => {
    window.cancelAnimationFrame(rafId)
    window.removeEventListener('resize', resize)
    window.removeEventListener('mousemove', onMouseMove)
    document.removeEventListener('mouseleave', onMouseLeave)
  }
})

onBeforeUnmount(() => {
  cleanup?.()
})
</script>

<template>
  <div class="home-ambient" aria-hidden="true">
    <div class="home-orb home-orb-left" />
    <div class="home-orb home-orb-right" />
    <canvas ref="canvasRef" class="home-motes-canvas" />
  </div>
</template>
