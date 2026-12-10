const TARGETS: Record<string, string> = {
  '/settings': '/',
  '/obs': '/#obs',
  '/preferences': '/#appearance',
  '/data': '/#about',
  '/about': '/#about',
}

export default defineNuxtRouteMiddleware((to) => {
  const target = TARGETS[to.path]
  if (target) {
    return navigateTo(target, { replace: true })
  }
})
