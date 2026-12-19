/**
 * Optional Cordis plugin entrypoint (`dsh-swarm/agent-router`) mounted by
 * `cordis.agent-router.patch.yml` (which disables the stock `agent-loop` row
 * and inserts this router so single-session chats can run natively on DSH OR
 * seamlessly on external ACP / Pi RPC harnesses).
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from './index.ts'
import { SwarmAgentRouter } from './host/dsh-bridge/agent-router.ts'

export const name = 'dsh-swarm-agent-router'
export const inject = [
  'agents',
  'harnessRegistry',
  'sessions',
  'llm',
  'tools',
  'systemPrompt',
  'sessionProjections',
  'sessionData',
] as const

export const Config = Schema.object({})

export type AgentRouterConfig = ReturnType<typeof Config>

export async function apply(ctx: Context, _config: AgentRouterConfig): Promise<void> {
  const harnessService = ctx.harnessRegistry as typeof ctx.harnessRegistry & {
    readonly orchestrator?: import('./core/swarm/orchestrator.ts').SwarmOrchestrator
    readonly syncCoordinatorTools?: (agent: import('@deepseek-ai/dsh-agent').Agent) => void
  }
  const router = new SwarmAgentRouter(ctx, {
    storage: harnessService.storage,
    registry: harnessService.registry,
    permissionBroker: harnessService.permissionBroker,
    ...(harnessService.orchestrator !== undefined ? { orchestrator: harnessService.orchestrator } : {}),
    ...(harnessService.syncCoordinatorTools !== undefined
      ? { syncCoordinatorTools: (agent) => harnessService.syncCoordinatorTools?.(agent) }
      : {}),
    ensureSyntheticModel: (harnessId, modelId) => harnessService.ensureSyntheticModel(harnessId, modelId),
  })
  try {
    await router.start()
  } catch (error) {
    ctx.logger.error(
      `dsh-swarm-agent-router: failed to initialize multi-backend AgentFactory router: ${String(error)}`,
    )
    throw error
  }
}

export { SwarmAgentRouter, ExternalHarnessAgent } from './host/dsh-bridge/agent-router.ts'
