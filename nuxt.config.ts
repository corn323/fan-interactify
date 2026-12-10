import pkg from './package.json'

export default defineNuxtConfig({
  ssr: false,
  compatibilityDate: '2025-07-15',
  devtools: { enabled: false },
  css: ['~/assets/main.css'],
  app: {
    head: {
      title: 'Fan-Interactify',
      htmlAttrs: { lang: 'zh-Hant' },
      meta: [
        { charset: 'utf-8' },
        { name: 'viewport', content: 'width=device-width, initial-scale=1' },
        { name: 'theme-color', content: '#0e1116' },
        { name: 'description', content: '直播互動應援工具' },
      ],
      script: [
        {
          innerHTML: `(() => {
            try {
              const saved = localStorage.getItem('fan-interactify-theme')
              const dark = saved === 'dark' || ((!saved || saved === 'system') && window.matchMedia('(prefers-color-scheme: dark)').matches)
              document.documentElement.dataset.theme = dark ? 'dark' : 'light'
            } catch { document.documentElement.dataset.theme = 'dark' }
          })()`,
          tagPosition: 'head',
        },
      ],
    },
  },
  experimental: {
    appManifest: false,
  },
  typescript: {
    strict: true,
    typeCheck: false,
  },
  vite: {
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
    },
  },
  devServer: {
    port: 3000,
  },
})
