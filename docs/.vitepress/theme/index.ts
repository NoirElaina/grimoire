// https://vitepress.dev/guide/custom-theme
import { h } from 'vue'
import type { Theme } from 'vitepress'
import DefaultTheme from 'vitepress/theme'
import NoteTree from './components/NoteTree.vue'
import NoteFlow from './components/NoteFlow.vue'
import DocWidthToggle from './components/DocWidthToggle.vue'
import SidebarEnhancer from './components/SidebarEnhancer.vue'
import HomeBackdrop from './components/HomeBackdrop.vue'
import Live2DElaina from './components/Live2DElaina.vue'
import './style.css'

export default {
  extends: DefaultTheme,
  Layout: () => {
    return h(DefaultTheme.Layout, null, {
      'nav-bar-content-after': () => h(DocWidthToggle),
      'sidebar-nav-before': () => h(SidebarEnhancer),
      'home-hero-before': () => h(HomeBackdrop),
      'layout-bottom': () => h(Live2DElaina)
    })
  },
  enhanceApp({ app }) {
    app.component('NoteTree', NoteTree)
    app.component('NoteFlow', NoteFlow)
  }
} satisfies Theme
