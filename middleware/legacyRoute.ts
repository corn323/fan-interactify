const TARGETS: Record<string, { path: string, hash?: string }> = {
  '/obs': { path: '/settings', hash: '#obs' },
  '/preferences': { path: '/waving-items' },
  '/data': { path: '/settings' },
  '/about': { path: '/', hash: '#developer' },
}

export default defineNuxtRouteMiddleware((to) => {
  const target = TARGETS[to.path]
  if (target) {
    return navigateTo(target, { replace: true })
  }
})
