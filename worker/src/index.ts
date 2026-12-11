import type { Env, ExecutionContext, ScheduledEvent } from './types'
import { handleRequest, handleScheduled } from './app'

export default {
  fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, context)
  },
  scheduled(event: ScheduledEvent, env: Env, context: ExecutionContext): Promise<void> {
    return handleScheduled(event, env, context)
  },
}
