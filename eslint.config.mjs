import antfu from '@antfu/eslint-config'

export default antfu({
  vue: true,
  typescript: true,
  ignores: [
    'dist-electron/**',
    'release/**',
    '.output/**',
    '.nuxt/**',
    'liveStickInteractionPage/**',
    'node_modules/**',
    'server/prisma/migrations/**',
    'interactionPage/package-lock.json',
  ],
  rules: {
    'no-console': 'off',
    'style/max-statements-per-line': 'off',
  },
})
