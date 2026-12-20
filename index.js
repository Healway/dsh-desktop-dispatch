/**
 * dsh-desktop-dispatch — 桌面端前台派单插件（Host 侧）
 *
 * 监听 <dispatchRoot>/desktop_inbox 里的任务单 JSON（协议 dsh.desktop_dispatch/1），
 * 把每张单子变成一个「在指定工作区里可见」的 DSH 会话并自动开跑，
 * 完成后把回执写到 reply.outbox（Markdown）与 reply.status（JSON）。
 *
 * v0.2.0：支持 target_session_id 把任务单投到「已有会话」——
 * - 有 target_session_id 时直接 sessionController.prompt({ requestId, sessionId, mode, content }, signal)，
 *   不再 resolveAgent()、不 create()、绝不改该会话的权限预设/审批策略；
 * - 目标缺失由 error?.code === 'session/not-found' 或 String(error) 含 not-found/not found 判定，
 *   按 on_target_missing（默认 reject，不静默新建）；
 * - 目标忙碌由 agent.status === 'running' 判定：on_target_busy 为 steer 时仅 running 才 steer，
 *   reject 时回执标 TARGET_BUSY，queue 时直接 prompt(mode:'queue') 原生入队。
 * 注：会话 ID 带 `session-` 前缀；prompt() 的 sessionId 传原样 target_session_id。
 *
 * 设计约束（都是踩过/查过的结论，别随手改）：
 * 1. 零第三方依赖、零 `@deepseek-ai/*` 导入 —— 外部插件解析不到宿主内部包，
 *    所以 user 消息对象在这里手工构造（等价于 dsh-llm 的 createUserMessage）。
 * 2. 所有服务用 ctx.get(...) 软取 —— 服务不在就降级/报错，不让插件加载失败。
 * 3. 文件操作走 node:fs/promises —— 不用 ctx.fs，避免沙箱围栏与 moveFile 语义未验证。
 * 4. 状态机用「移动文件」表达（inbox -> processing -> done|failed），天然幂等。
 * 5. 默认串行（maxConcurrent = 1）—— 两个会话同时写同一批文件是真实风险。
 */

import { randomUUID } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const name = 'desktop-dispatch'
export const inject = []

const SCHEMA = 'dsh.desktop_dispatch/1'
const DEFAULT_TIMEOUT_SEC = 1800
const RESOLVE_TRIES = 20
const RESOLVE_DELAY_MS = 100
const RECENT_MAX = 30
const TAIL_MAX_CHARS = 20000

const nowIso = () => new Date().toISOString()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function errText(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function isNotFoundError(error) {
  if (error?.code === 'session/not-found') return true
  const text = String(error).toLowerCase()
  return text.includes('not-found') || text.includes('not found')
}

export function apply(ctx, config) {
  const cfg = config ?? {}
  const dispatchRoot = cfg.dispatchRoot || path.join(os.homedir(), '.dsh', 'desktop-dispatch')
  const pollMs = Number(cfg.pollMs) > 0 ? Number(cfg.pollMs) : 3000
  const maxConcurrent = Number(cfg.maxConcurrent) > 0 ? Math.floor(Number(cfg.maxConcurrent)) : 1
  const defaultPermissionPreset = cfg.defaultPermissionPreset || null
  const defaultApprovalPolicy = cfg.defaultApprovalPolicy || 'never'
  const statusPath = cfg.statusPath || path.join(os.homedir(), '.dsh', 'desktop-dispatch.status.json')
  const logPath = cfg.logPath || path.join(os.homedir(), '.dsh', 'desktop-dispatch.log')

  const inbox = path.join(dispatchRoot, 'desktop_inbox')
  const dirs = {
    inbox,
    processing: path.join(inbox, 'processing'),
    done: path.join(inbox, 'done'),
    failed: path.join(inbox, 'failed'),
    jobs: path.join(dispatchRoot, 'jobs'),
    outbox: path.join(dispatchRoot, 'outbox'),
  }

  const state = {
    enabled: cfg.enabled !== false,
    active: 0,
    busy: new Set(),
    startedAt: nowIso(),
    polls: 0,
    lastScanAt: null,
    counters: {
      claimed: 0, dispatched: 0, done: 0, failed: 0,
      rejected: 0, recovered: 0, crashed: 0,
    },
    recent: [],
  }

  let writing = null
  let pendingWrite = false
  let timer = null

  // ---------------------------------------------------------------- 状态与日志

  function remember(kind, detail) {
    state.recent.push({ at: nowIso(), kind, detail })
    if (state.recent.length > RECENT_MAX) state.recent.splice(0, state.recent.length - RECENT_MAX)
    void writeStatus()
  }

  async function writeLog(kind, detail) {
    const line = `${nowIso()} [${kind}] ${detail}\n`
    try {
      await fsp.appendFile(logPath, line, 'utf8')
    } catch {
      /* 日志写不进去不影响主流程 */
    }
    ctx.logger?.info?.(`desktop-dispatch: [${kind}] ${detail}`)
  }

  async function writeStatus() {
    if (writing) {
      pendingWrite = true
      return writing
    }
    writing = (async () => {
      do {
        pendingWrite = false
        const payload = {
          updatedAt: nowIso(),
          pid: process.pid,
          enabled: state.enabled,
          startedAt: state.startedAt,
          dispatchRoot,
          pollMs,
          maxConcurrent,
          active: state.active,
          polls: state.polls,
          lastScanAt: state.lastScanAt,
          counters: state.counters,
          recent: state.recent,
        }
        try {
          await fsp.mkdir(path.dirname(statusPath), { recursive: true })
          const tmp = `${statusPath}.tmp`
          await fsp.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8')
          await fsp.rename(tmp, statusPath)
        } catch (error) {
          ctx.logger?.warn?.(`desktop-dispatch: 状态文件写入失败 ${errText(error)}`)
        }
      } while (pendingWrite)
    })().finally(() => { writing = null })
    return writing
  }

  async function writeJsonAtomic(target, payload) {
    await fsp.mkdir(path.dirname(target), { recursive: true })
    const tmp = `${target}.${randomUUID().slice(0, 8)}.tmp`
    await fsp.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8')
    await fsp.rename(tmp, target)
  }

  async function moveInto(dir, fileName, sourcePath) {
    await fsp.mkdir(dir, { recursive: true })
    const target = path.join(dir, fileName)
    try {
      await fsp.rename(sourcePath, target)
      return target
    } catch {
      // 跨卷或目标已存在时退化为复制后删除
      await fsp.copyFile(sourcePath, target)
      await fsp.rm(sourcePath, { force: true })
      return target
    }
  }

  // ---------------------------------------------------------------- 任务单校验

  function validate(job, fileName) {
    if (job === null || typeof job !== 'object' || Array.isArray(job)) return '任务单不是 JSON 对象'
    if (job.schema !== SCHEMA) return `schema 不匹配：期望 "${SCHEMA}"，收到 ${JSON.stringify(job.schema)}`
    if (typeof job.job_id !== 'string' || job.job_id.trim() === '') return 'job_id 缺失或不是字符串'
    if (typeof job.prompt !== 'string' || job.prompt.trim() === '') return 'prompt 缺失或为空'
    const hasTarget = typeof job.target_session_id === 'string' && job.target_session_id.trim() !== ''
    if (job.target_session_id !== undefined && job.target_session_id !== null && typeof job.target_session_id !== 'string') {
      return 'target_session_id 必须是字符串'
    }
    if (hasTarget && /\s/.test(job.target_session_id)) return `target_session_id 不能包含空白字符：${JSON.stringify(job.target_session_id)}`
    if (hasTarget && !job.target_session_id.startsWith('session-')) {
      return `target_session_id 必须以 "session-" 开头，收到 ${JSON.stringify(job.target_session_id)}`
    }
    if (job.on_target_missing !== undefined && !['reject', 'create_new'].includes(job.on_target_missing)) {
      return `on_target_missing 只能是 reject 或 create_new，收到 ${JSON.stringify(job.on_target_missing)}`
    }
    if (job.on_target_busy !== undefined && !['queue', 'steer', 'reject'].includes(job.on_target_busy)) {
      return `on_target_busy 只能是 queue、steer 或 reject，收到 ${JSON.stringify(job.on_target_busy)}`
    }
    if (!hasTarget) {
      if (typeof job.cwd !== 'string' || job.cwd.trim() === '') return 'cwd 缺失（新建会话时必填；已有 target_session_id 时可省略）'
      if (!path.isAbsolute(job.cwd)) return `cwd 必须是绝对路径，收到 ${job.cwd}`
    } else if (job.cwd !== undefined && job.cwd !== null) {
      // 有 target_session_id 时 cwd 放宽为可选；给了就仍需是绝对路径
      if (typeof job.cwd !== 'string' || job.cwd.trim() === '' || !path.isAbsolute(job.cwd)) {
        return `cwd 必须是绝对路径，收到 ${JSON.stringify(job.cwd)}（已有 target_session_id 时可省略）`
      }
    }
    if (job.reply !== undefined) {
      if (job.reply === null || typeof job.reply !== 'object') return 'reply 必须是对象'
      for (const key of ['outbox', 'status']) {
        const value = job.reply[key]
        if (value !== undefined && (typeof value !== 'string' || !path.isAbsolute(value))) {
          return `reply.${key} 必须是绝对路径`
        }
      }
    }
    const stem = fileName.replace(/\.json$/i, '')
    if (job.job_id !== stem) return `job_id 与文件名不一致：job_id=${job.job_id}，文件名=${stem}`
    return null
  }

  function replyPaths(job) {
    const outbox = job.reply?.outbox || path.join(dirs.outbox, `${job.job_id}.md`)
    const status = job.reply?.status || path.join(dirs.jobs, `${job.job_id}.json`)
    return { outbox, status }
  }

  function renderOutbox({ job, status, sessionId, startedAt, finishedAt, elapsedSec, error, tail, replyMeta }) {
    const meta = replyMeta ?? {}
    const repliedToExisting = meta.replied_to_existing === true
    const targetSessionId = meta.target_session_id ?? null
    const targetResolution = meta.target_resolution ?? 'created_new'
    const head = [
      '---',
      `job_id: ${job.job_id}`,
      `status: ${status}`,
      `session_id: ${sessionId ?? 'null'}`,
      `replied_to_existing: ${repliedToExisting ? 'true' : 'false'}`,
      `target_session_id: ${targetSessionId === null ? 'null' : JSON.stringify(targetSessionId)}`,
      `target_resolution: ${targetResolution}`,
      `tail_scope: "session_last_message"`,
      `started_at: ${startedAt}`,
      `finished_at: ${finishedAt}`,
      `elapsed_sec: ${elapsedSec}`,
      `error: ${error === null ? 'null' : JSON.stringify(error)}`,
      '---',
      '',
      '## 结果',
      '',
    ]
    const body = tail
      ? tail
      : `本插件不搬运 agent 输出正文，请打开会话 \`${sessionId ?? '(未创建)'}\` 查看。`
    const cwdLine = typeof job.cwd === 'string' && job.cwd !== '' ? '`' + job.cwd + '`' : '(沿用目标会话)'
    return [...head, body, '', '## 来源', '', '- 任务单：' + job.job_id + '.json', '- cwd：' + cwdLine, ''].join('\n')
  }

  // ---------------------------------------------------------------- 会话侧

  function buildPromptText(job) {
    // 任务单正文原样投递；title 只作为人读的抬头，不塞进 prompt 免得污染指令
    return job.prompt
  }

  function buildUserMessage(text) {
    // 等价于 dsh-llm 的 createUserMessage({ content, source: { kind: 'user' } })
    return Object.freeze({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
  }

  async function resolveAgentWithRetry(controller, sessionId) {
    let lastError = '未知原因'
    for (let attempt = 0; attempt < RESOLVE_TRIES; attempt += 1) {
      try {
        const result = await controller.resolveAgent(sessionId)
        if (result && result.agent) return result.agent
        if (result && result.error) lastError = errText(result.error?.message ?? result.error)
      } catch (error) {
        lastError = errText(error)
      }
      await sleep(RESOLVE_DELAY_MS)
    }
    throw new Error(`resolveAgent 超时（${RESOLVE_TRIES} 次）：${lastError}`)
  }

  /**
   * 尽力而为地取最后一段 assistant 文本。
   * 宿主内部消息结构没有公开读取 API，这里只在能猜到的位置上试，失败一律忽略。
   */
  function bestEffortTail(agent) {
    try {
      const session = agent?.session
      const buckets = [session?.messages, session?.events, session?.log]
      for (const bucket of buckets) {
        if (!Array.isArray(bucket)) continue
        for (let index = bucket.length - 1; index >= 0; index -= 1) {
          const item = bucket[index]
          const message = item?.message ?? item
          if (message?.role !== 'assistant') continue
          const blocks = Array.isArray(message.content) ? message.content : []
          const text = blocks
            .filter(block => block?.type === 'text' && typeof block.text === 'string')
            .map(block => block.text)
            .join('\n')
            .trim()
          if (text !== '') return text.length > TAIL_MAX_CHARS ? `${text.slice(0, TAIL_MAX_CHARS)}\n\n…（已截断）` : text
        }
      }
    } catch {
      /* 尽力而为 */
    }
    return null
  }

  async function runJob(job, fileName, claimedPath) {
    const startedAt = nowIso()
    const startedMs = Date.now()
    const { outbox: outboxPath, status: statusPathForJob } = replyPaths(job)
    const targetReplied = typeof job.target_session_id === 'string' && job.target_session_id.trim() !== ''
    const hasCwd = typeof job.cwd === 'string' && job.cwd.trim() !== ''
    let sessionId = null
    let agent = null
    let status = 'failed'
    let error = null
    let timedOut = false
    let tail = null
    let repliedToExisting = false
    let targetSessionId = targetReplied ? job.target_session_id : null
    let targetResolution = targetReplied ? 'existing' : 'created_new'

    const promptContent = [{ type: 'text', text: buildPromptText(job) }]

    async function dispatchToTarget(controller) {
      const targetId = job.target_session_id
      const missingPolicy = job.on_target_missing ?? 'reject'
      const busyPolicy = job.on_target_busy ?? 'queue'
      const abortSignal = new AbortController().signal

      // 先探一次目标是否存在：不存在时按 on_target_missing 分支，不静默新建
      let found = null
      if (typeof controller.resolveAgent === 'function') {
        try {
          found = await controller.resolveAgent(targetId)
        } catch (probeError) {
          if (!isNotFoundError(probeError)) throw probeError
          found = { error: probeError }
        }
      }
      if (found && found.error) {
        if (!isNotFoundError(found.error)) throw found.error
        if (missingPolicy === 'create_new') {
          targetResolution = 'created_new'
          return { fallbackCreate: true }
        }
        targetResolution = 'missing'
        throw new Error('TARGET_NOT_FOUND: ' + errText(found.error))
      }

      // 目标在线才做忙碌判断：agent.status === 'running' 才可能 steer
      let existingAgent = found && found.agent ? found.agent : null
      const running = existingAgent ? existingAgent.status === 'running' : false
      sessionId = targetId
      agent = existingAgent

      if (running && busyPolicy === 'reject') {
        targetResolution = 'rejected'
        throw new Error('TARGET_BUSY: session ' + targetId + ' is running')
      }

      repliedToExisting = true
      targetResolution = 'existing'

      const mode = busyPolicy === 'steer' && running ? 'steer' : 'queue'
      let accepted
      try {
        accepted = await controller.prompt(
          { requestId: job.job_id, sessionId: targetId, mode, content: promptContent },
          abortSignal,
        )
      } catch (promptError) {
        if (isNotFoundError(promptError)) {
          if (missingPolicy === 'create_new') {
            targetResolution = 'created_new'
            repliedToExisting = false
            sessionId = null
            agent = null
            return { fallbackCreate: true }
          }
          targetResolution = 'missing'
          throw new Error('TARGET_NOT_FOUND: ' + errText(promptError))
        }
        throw promptError
      }
      if (accepted && accepted.accepted === false) {
        throw new Error('prompt() 未接受消息：' + JSON.stringify(accepted))
      }

      const httpAgent = existingAgent
      const execution = httpAgent && typeof httpAgent.whenIdle === 'function' ? httpAgent.whenIdle() : undefined
      const sessions = ctx.get('sessions') ?? ctx.sessions
      if (sessions && typeof sessions.flush === 'function' && httpAgent && httpAgent.session) {
        try {
          await sessions.flush(httpAgent.session)
        } catch (flushError) {
          await writeLog('flush-failed', `${job.job_id} ${errText(flushError)}`)
        }
      } else {
        await writeLog('flush-unavailable', `${job.job_id} sessions.flush 不可用，prompt() 已受理即继续`)
      }
      return { fallbackCreate: false, execution }
    }

    try {
      const controller = ctx.get('sessionController')
      if (!controller) throw new Error('sessionController 服务不可用（桌面端 profile 未加载该服务？）')

      let outgoing = null
      if (targetReplied) {
        outgoing = await dispatchToTarget(controller)
      }

      if (targetReplied && outgoing && !outgoing.fallbackCreate) {
        // 已经 prompt() 到既有会话：绝不碰 permissionPresets / userApproval
        sessionId = job.target_session_id
        const execution = outgoing.execution
        if (execution) {
          const timeoutMs = (Number(job.timeout_sec) > 0 ? Number(job.timeout_sec) : DEFAULT_TIMEOUT_SEC) * 1000
          await Promise.race([
            execution,
            sleep(timeoutMs).then(() => { timedOut = true }),
          ])
        }
      } else {
        // 新建会话（无 target_session_id，或 target 缺失且 on_target_missing=create_new）
        if (targetReplied) {
          await writeLog('target-missing-create-new', `${job.job_id} target=${job.target_session_id} 不存在，按 on_target_missing=create_new 新建会话`)
        }
        if (!hasCwd) throw new Error('新建会话缺少 cwd')

        // 优先走 workspaceId —— 只有传 workspaceId 时 create() 才会自己 attach
        let request = { cwd: job.cwd }
        const registry = ctx.get('workspaceRegistry')
        if (registry && typeof registry.resolveByPath === 'function') {
          try {
            const workspace = await registry.resolveByPath(job.cwd)
            if (workspace?.id) request = { workspaceId: workspace.id }
          } catch (resolveError) {
            await writeLog('workspace-lookup-miss', `${job.job_id} cwd=${job.cwd} ${errText(resolveError)}`)
          }
        }
        if (job.agent_preset) request.agentPreset = job.agent_preset

        const created = await controller.create(request)
        sessionId = created?.sessionId ?? null
        if (!sessionId) throw new Error('sessionController.create() 未返回 sessionId')

        agent = await resolveAgentWithRetry(controller, sessionId)
        repliedToExisting = false
        targetResolution = 'created_new'

        const presetName = job.permission_preset ?? defaultPermissionPreset
        if (presetName) {
          const presets = ctx.get('permissionPresets')
          if (presets && typeof presets.set === 'function') {
            try {
              await presets.set(agent.session, presetName)
            } catch (presetError) {
              await writeLog('permission-preset-failed', `${job.job_id} ${presetName} ${errText(presetError)}`)
            }
          }
        }

        const policy = job.approval_policy ?? defaultApprovalPolicy
        if (policy) {
          const approval = ctx.get('userApproval')
          if (approval && typeof approval.setApprovalPolicy === 'function') {
            try {
              await approval.setApprovalPolicy(agent.session, policy)
            } catch (approvalError) {
              await writeLog('approval-policy-failed', `${job.job_id} ${policy} ${errText(approvalError)}`)
            }
          }
        }

        agent.followup(buildUserMessage(buildPromptText(job)))
        const execution = typeof agent.whenIdle === 'function' ? agent.whenIdle() : undefined
        const sessions = ctx.get('sessions') ?? ctx.sessions
        if (!sessions || typeof sessions.flush !== 'function') throw new Error('sessions 服务不可用，无法确认消息落盘')
        const flushed = await sessions.flush(agent.session)
        if (flushed === false) throw new Error('会话持久化未确认这条用户消息')

        if (execution) {
          const timeoutMs = (Number(job.timeout_sec) > 0 ? Number(job.timeout_sec) : DEFAULT_TIMEOUT_SEC) * 1000
          await Promise.race([
            execution,
            sleep(timeoutMs).then(() => { timedOut = true }),
          ])
        }
      }

      state.counters.dispatched += 1
      remember('dispatched', `${job.job_id} -> ${sessionId}`)
      await writeLog('dispatched', `${job.job_id} session=${sessionId} cwd=${job.cwd ?? '(沿用目标会话)'} replied_to_existing=${repliedToExisting} target_resolution=${targetResolution}`)

      status = timedOut ? 'timeout' : 'ok'
      if (timedOut) error = `超过 ${job.timeout_sec ?? DEFAULT_TIMEOUT_SEC} 秒仍未结束（会话仍在跑，可继续观察）`
    } catch (thrown) {
      status = 'failed'
      error = errText(thrown)
      if (error.startsWith('TARGET_NOT_FOUND')) {
        targetResolution = 'missing'
        state.counters.rejected += 1
      } else if (error.startsWith('TARGET_BUSY')) {
        targetResolution = 'rejected'
        state.counters.rejected += 1
      }
      state.counters.failed += 1
      await writeLog('failed', `${job.job_id} ${error}`)
    }

    const finishedAt = nowIso()
    const elapsedSec = Math.round((Date.now() - startedMs) / 1000)
    tail = status === 'ok' ? bestEffortTail(agent) : null
    const replyMeta = {
      replied_to_existing: repliedToExisting,
      target_session_id: targetSessionId,
      target_resolution: targetResolution,
      tail_scope: 'session_last_message',
    }

    try {
      await fsp.mkdir(path.dirname(outboxPath), { recursive: true })
      await fsp.writeFile(outboxPath, renderOutbox({ job, status, sessionId, startedAt, finishedAt, elapsedSec, error, tail, replyMeta }), 'utf8')
    } catch (writeError) {
      await writeLog('outbox-write-failed', `${job.job_id} ${errText(writeError)}`)
    }

    try {
      let previous = {}
      try {
        previous = JSON.parse(await fsp.readFile(statusPathForJob, 'utf8'))
      } catch {
        previous = {}
      }
      await writeJsonAtomic(statusPathForJob, {
        ...previous,
        job_id: job.job_id,
        title: previous.title ?? job.title ?? job.job_id,
        status,
        cwd: job.cwd,
        session_id: sessionId,
        replied_to_existing: repliedToExisting,
        target_session_id: targetSessionId,
        target_resolution: targetResolution,
        tail_scope: 'session_last_message',
        started_at: startedAt,
        finished_at: finishedAt,
        elapsed_sec: elapsedSec,
        dispatch: 'desktop',
        outbox_path: outboxPath,
        error,
      })
    } catch (writeError) {
      await writeLog('status-write-failed', `${job.job_id} ${errText(writeError)}`)
    }

    if (status === 'ok' || status === 'timeout') {
      state.counters.done += 1
      await moveInto(dirs.done, fileName, claimedPath)
    } else {
      await moveInto(dirs.failed, fileName, claimedPath)
    }
    remember(status, `${job.job_id} ${sessionId ?? '(无会话)'} ${elapsedSec}s`)
  }

  async function rejectJob(fileName, reason) {
    state.counters.rejected += 1
    const source = path.join(dirs.inbox, fileName)
    let job = null
    try {
      job = JSON.parse(await fsp.readFile(source, 'utf8'))
    } catch {
      job = null
    }
    const jobId = typeof job?.job_id === 'string' ? job.job_id : fileName.replace(/\.json$/i, '')
    const targets = job ? replyPaths(job) : { outbox: path.join(dirs.outbox, `${jobId}.md`), status: path.join(dirs.jobs, `${jobId}.json`) }
    const stamp = nowIso()
    try {
      const rejectTarget = typeof job?.target_session_id === 'string' && job.target_session_id.trim() !== '' ? job.target_session_id : null
      await fsp.mkdir(path.dirname(targets.outbox), { recursive: true })
      await fsp.writeFile(
        targets.outbox,
        ['---', `job_id: ${jobId}`, 'status: rejected', 'session_id: null',
          'replied_to_existing: false',
          `target_session_id: ${rejectTarget === null ? 'null' : JSON.stringify(rejectTarget)}`,
          `target_resolution: ${rejectTarget === null ? 'created_new' : 'rejected'}`,
          'tail_scope: "session_last_message"',
          `started_at: ${stamp}`, `finished_at: ${stamp}`, 'elapsed_sec: 0',
          `error: ${JSON.stringify(reason)}`, '---', '', '## 结果', '', `任务单被拒收：${reason}`, ''].join('\n'),
        'utf8',
      )
      await writeJsonAtomic(targets.status, {
        job_id: jobId,
        status: 'rejected',
        dispatch: 'desktop',
        replied_to_existing: false,
        target_session_id: rejectTarget,
        target_resolution: rejectTarget === null ? 'created_new' : 'rejected',
        tail_scope: 'session_last_message',
        error: reason,
        finished_at: stamp,
      })
    } catch (error) {
      await writeLog('reject-write-failed', `${fileName} ${errText(error)}`)
    }
    await moveInto(dirs.failed, fileName, source)
    await writeLog('rejected', `${fileName} ${reason}`)
    remember('rejected', `${fileName} ${reason}`)
  }

  // ---------------------------------------------------------------- 扫描主循环

  async function scan() {
    if (!state.enabled) return
    if (state.active >= maxConcurrent) return
    let entries
    try {
      entries = await fsp.readdir(dirs.inbox, { withFileTypes: true })
    } catch {
      return
    }
    state.polls += 1
    state.lastScanAt = nowIso()
    // 心跳：每 20 次扫描（默认约 1 分钟）落一次盘 —— 证明轮询还活着，又不至于每 3 秒写一次文件
    if (state.polls % 20 === 1) void writeStatus()
    const names = entries
      .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.json'))
      .map(entry => entry.name)
      .filter(entry => !state.busy.has(entry))
      .sort()
    for (const fileName of names) {
      if (state.active >= maxConcurrent) break
      state.busy.add(fileName)
      state.active += 1
      void handleFile(fileName)
        .catch(error => { state.counters.crashed += 1; return writeLog('handle-crash', `${fileName} ${errText(error)}`) })
        .finally(() => {
          state.busy.delete(fileName)
          state.active -= 1
          void writeStatus()
        })
    }
  }

  async function handleFile(fileName) {
    const source = path.join(dirs.inbox, fileName)
    let raw
    try {
      raw = await fsp.readFile(source, 'utf8')
    } catch (error) {
      await writeLog('read-failed', `${fileName} ${errText(error)}`)
      return
    }
    let job
    try {
      job = JSON.parse(raw)
    } catch (error) {
      await rejectJob(fileName, `JSON 解析失败：${errText(error)}`)
      return
    }
    const problem = validate(job, fileName)
    if (problem) {
      await rejectJob(fileName, problem)
      return
    }
    await fsp.mkdir(dirs.processing, { recursive: true })
    const claimedPath = path.join(dirs.processing, fileName)
    try {
      await fsp.rename(source, claimedPath)
    } catch (error) {
      await writeLog('claim-failed', `${fileName} ${errText(error)}`)
      return
    }
    state.counters.claimed += 1
    await runJob(job, fileName, claimedPath)
  }

  // ---------------------------------------------------------------- 崩溃恢复

  async function recoverOrphans() {
    let entries
    try {
      entries = await fsp.readdir(dirs.processing, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue
      const full = path.join(dirs.processing, entry.name)
      let job = null
      try {
        job = JSON.parse(await fsp.readFile(full, 'utf8'))
      } catch {
        job = null
      }
      const limitSec = (Number(job?.timeout_sec) > 0 ? Number(job.timeout_sec) : DEFAULT_TIMEOUT_SEC) * 1000
      let ageMs = 0
      try {
        ageMs = Date.now() - (await fsp.stat(full)).mtimeMs
      } catch {
        ageMs = limitSec + 1
      }
      if (ageMs <= limitSec) continue
      state.counters.recovered += 1
      const jobId = typeof job?.job_id === 'string' ? job.job_id : entry.name.replace(/\.json$/i, '')
      const targets = job ? replyPaths(job) : { outbox: path.join(dirs.outbox, `${jobId}.md`), status: path.join(dirs.jobs, `${jobId}.json`) }
      const stamp = nowIso()
      try {
        await fsp.mkdir(path.dirname(targets.outbox), { recursive: true })
        await fsp.writeFile(
          targets.outbox,
          ['---', `job_id: ${jobId}`, 'status: failed', 'session_id: null',
            `started_at: ${stamp}`, `finished_at: ${stamp}`, 'elapsed_sec: 0',
            'error: "认领后宿主退出，未完成"', '---', '', '## 结果', '', '这条任务单在 processing/ 里成了孤儿（宿主重启或崩溃），未完成。', ''].join('\n'),
          'utf8',
        )
      } catch {
        /* 忽略 */
      }
      await moveInto(dirs.failed, entry.name, full)
      await writeLog('recovered-orphan', `${entry.name} 已移入 failed/`)
      remember('recovered', entry.name)
    }
  }

  // ---------------------------------------------------------------- 生命周期

  void (async () => {
    for (const dir of [dirs.inbox, dirs.processing, dirs.done, dirs.failed, dirs.jobs, dirs.outbox]) {
      try {
        await fsp.mkdir(dir, { recursive: true })
      } catch (error) {
        await writeLog('mkdir-failed', `${dir} ${errText(error)}`)
      }
    }
    await recoverOrphans()
    remember('ready', `enabled=${state.enabled} root=${dispatchRoot} poll=${pollMs}ms maxConcurrent=${maxConcurrent}`)
    await writeLog('ready', `root=${dispatchRoot} poll=${pollMs}ms maxConcurrent=${maxConcurrent} enabled=${state.enabled}`)
    if (state.enabled) {
      await scan()
      timer = setInterval(() => { void scan() }, pollMs)
      timer?.unref?.()
    }
  })()

  ctx.effect(() => () => {
    if (timer !== null) clearInterval(timer)
    timer = null
    void writeStatus()
  })
}
