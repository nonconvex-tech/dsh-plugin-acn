// 从账号目录发现工作配置并发布隔离领域服务，未配置时不启动知识任务。
import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { resolveConfig } from '../config.js';
import { AcnKnowledge } from '../knowledge/service.js';
import { UploadScheduler } from '../upload/scheduler.js';
import { bindSession, sessionChanged, unboundSession, observeSelection, runningConfiguration, rememberConfiguration, sessionAllowed } from '../dsh-adapter/session-binding.js';
import { protectKnowledgePaths } from '../dsh-adapter/knowledge-paths.js';
import { RuntimePool } from '../dsh-adapter/runtime-pool.js';
import { teamCredentials } from '../dsh-adapter/team-credentials.js';
import { prepareLibraryDirectory, syncLibraryIndex } from '../store/library-directory.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    acnKnowledge: AcnKnowledge;
  }
}

export const name = 'acn-knowledge';
export const inject: string[] = [];

// 宿主 schema 提供配置发现；严格字段与交叉约束仍由领域解析器统一校验。
const number = (value: number) => Schema.number().default(value);
const boolean = (value: boolean) => Schema.boolean().default(value);
export const Config: Schema = Schema.object({
  agentId: Schema.string().default(''), home: Schema.string().default('~/.acn-dsh'), sessionEpoch: number(0),
  connections: Schema.array(Schema.object({ id: Schema.string(), name: Schema.string(), enabled: boolean(true), agentId: Schema.string(), routerEndpoint: Schema.string(), maintainerEndpoint: Schema.string(), keyEnv: Schema.string().default(''), timeoutMs: number(15_000) })).default([]),
  upstream: Schema.string().default(''),
  upstreams: Schema.any(),
  defaultConnection: Schema.string().default(''), legacyEnabled: boolean(true), showCompletion: boolean(true),
  team: Schema.object({
    routerEndpoint: Schema.string().default(''), maintainerEndpoint: Schema.string().default(''), keyEnv: Schema.string().default(''),
    timeoutMs: number(15_000), routerTimeoutMs: number(50_000), retryCount: number(3), retryBaseDelayMs: number(500), retryMaxDelayMs: number(8000),
  }),
  llm: Schema.object({ provider: Schema.string().default(''), model: Schema.string().default(''), maxOutputTokens: number(131_072), timeoutMs: number(600_000), structuredRetries: number(5) }),
  catalog: Schema.object({ maxClaims: number(20), maxChars: number(24_000) }),
  formation: Schema.object({ recapOnCompaction: boolean(true), idleRecap: boolean(true), recapMinTurns: number(10), recapMinTokens: number(100_000), recapBatchIdleMinutes: number(5), recapTailIdleMinutes: number(60), recapScanSeconds: number(30), finalizeIdleMinutes: number(0), finalizeOnDispose: boolean(false) }),
  inbox: Schema.object({ pullOnSessionStart: boolean(true), processingStaleAfterSecs: number(600) }),
  dream: Schema.object({ enabled: boolean(true), minIntervalHours: number(24), minChangedClaims: number(5), checkIntervalHours: number(4), evidenceCalibration: boolean(false), maxModelSteps: number(100), maxWrapUpSteps: number(8), evidenceMaxCalls: number(32), evidenceMaxSteps: number(24), evidenceMaxBytes: number(1_048_576), evidenceMaxChars: number(16_000), evidenceMaxFiles: number(256) }),
});

export async function apply(ctx: Context, input: unknown = {}): Promise<void> {
  const raw = input as Record<string, unknown>;
  const config = resolveConfig(await prepareLibraryDirectory(raw, raw));
  await syncLibraryIndex(config, ctx.logger);
  const knowledge = new AcnKnowledge(config.upstreams === undefined ? config : { ...config, agentId: '' }, ctx.logger, teamCredentials(ctx));
  await knowledge.initialize();
  ctx.provide('acnKnowledge', knowledge);
  const pool = new RuntimePool(ctx, knowledge);
  ctx.provide('acnRuntime', pool);
  ctx.effect(() => () => pool.close());
  if (knowledge.configured || config.upstreams !== undefined || config.connections.length > 0) void ctx.inject(['fs', 'tools', 'workingDirectory'], (child) => { protectKnowledgePaths(child, knowledge); });
  const uploads = knowledge.configured && knowledge.active ? new UploadScheduler(knowledge) : null;
  ctx.effect(() => {
    const abort = new AbortController();
    if (knowledge.active && knowledge.team !== null) void knowledge.team.health(abort.signal).catch(() => { ctx.logger.warn('Team health check could not complete.'); });
    uploads?.start();
    return async () => { abort.abort(); await uploads?.close(); await knowledge.jobs?.close(); await knowledge.team?.close(); };
  });
  void ctx.inject(['agents', 'sessions', 'tools'], (child) => {
    child.on('session/event', (session, event) => { observeSelection(session.header, event); });
    child.on('agent/pre-step', async ({ agent }, next) => {
      if (!pool.chatAllowed(agent.session.header)) throw new Error(sessionChanged);
      return next();
    });
    child.tools.guard((execution) => ['claim', 'consult_router'].includes(execution.name) && execution.agent !== undefined && (!pool.foreground.available(execution.agent.session.id) || !pool.allowed(execution.agent.session.header)) ? pool.unbound(execution.agent.session.header) ? unboundSession : sessionChanged : undefined);
    child.on('agent/created', ({ agent }) => {
      if (config.upstreams === undefined) {
        bindSession(child, knowledge.config, agent.session.header);
        if (runningConfiguration(agent.session.header) === undefined && sessionAllowed(child, knowledge.config, agent.session.header)) rememberConfiguration(agent.session.header, knowledge.config);
      }
      uploads?.kick();
    });
    if (config.upstreams === undefined) for (const agent of child.agents.list()) bindSession(child, knowledge.config, agent.session.header);
  });
  if (knowledge.active) await knowledge.jobs?.start();
  ctx.logger.info('ACN knowledge plugin activated.');
}

export default { name, Config, inject, apply };
