# dsh-desktop-dispatch

A host-side **desktop dispatch** plugin for DeepSeek Harness (DSH): drop a JSON task card into a folder, and the plugin turns it into a visible DSH desktop session in the workspace you choose, runs it, and writes a receipt.

DeepSeek Harness（DSH）的宿主内**桌面派单**插件：往文件夹里放一张 JSON 任务单，插件就在你指定的工作区里开一个可见的 DSH 会话自动跑完，并写回执。

> Status: v0.2.0 · experimental. Written in plain Node ESM with zero third-party dependencies; all DSH services are looked up softly via `ctx.get(...)`, so a missing service degrades instead of breaking plugin loading.

---

## English

### Features

- **Filesystem task queue** — `desktop_inbox → processing → done | failed`. A job is claimed by `rename` before work starts (at-most-once); after a host restart, jobs left in `processing/` longer than their `timeout_sec` are moved to `failed/` with a receipt (crash recovery).
- **Visible sessions** — each card becomes a real desktop session in the target workspace, with the prompt passed through verbatim.
- **Deliver to an existing session** (v0.2.0) — give `target_session_id` and the prompt is posted into that session instead of creating a new one. Its permission preset and approval policy are never touched.
- **Receipts** — Markdown with YAML front matter in `outbox/<job_id>.md`, plus structured JSON in `jobs/<job_id>.json`.
- **Host-side only** — no separate process, no port, no third-party dependencies, no `@deepseek-ai/*` imports.
- **Configurable** — poll interval, concurrency (default 1, serial), default permission preset / approval policy, status and log paths.

### Install

1. Get this folder (`git clone` or download the archive).
2. Add it to your DSH profile as a plugin bundle. The bundle entry is `cordis.patch.yml` (declared in `package.json` under `dsh.bundle.patch`); `package.json` exposes `./index.js`, `./locale/*.json` and `./icon.svg`. Use the local-bundle install flow of your DSH version.
3. Edit `cordis.patch.yml` and set `dispatchRoot` to the absolute path of the folder you want to use as the queue. Leave it empty (`''`) to use the default `~/.dsh/desktop-dispatch`.
4. Enable the plugin. Look at the status file (`~/.dsh/desktop-dispatch.status.json` by default): `recent` should contain an entry of kind `ready`.

The `cwd` you dispatch to should already exist. If it is not a registered workspace, the session is still created from `cwd` but is not grouped under a workspace (see "Session creation notes").

### Quick start

Write a task card to `<dispatchRoot>/desktop_inbox/<job_id>.json` — the file name must equal `job_id`:

```json
{
  "schema": "dsh.desktop_dispatch/1",
  "job_id": "20261213-010500-a1b2c3",
  "title": "Nightly check",
  "prompt": "Run the test suite in this workspace and summarize the failures.",
  "cwd": "/absolute/path/to/your/project",
  "permission_preset": "workspace-write",
  "approval_policy": "ask",
  "timeout_sec": 1800
}
```

Within a poll interval you should see:

- the file move `desktop_inbox/` → `processing/` → `done/` (or `failed/`),
- a new session appear in that workspace and start running,
- `counters.dispatched` go from 0 to 1 in the status file,
- a receipt at `outbox/<job_id>.md` (YAML header with `status: ok`) and `jobs/<job_id>.json`.

### Task card protocol `dsh.desktop_dispatch/1`

| Field | Required | Description |
|---|---|---|
| `schema` | yes | Must be exactly `dsh.desktop_dispatch/1`; anything else is rejected. |
| `job_id` | yes | Must equal the file name stem. |
| `prompt` | yes | Task body, delivered verbatim to the agent. |
| `cwd` | required unless `target_session_id` is given | Absolute path. When it resolves to a registered workspace the session is created with that `workspaceId` (see below). |
| `permission_preset` | no | Must be an existing preset name in the profile; omit if unsure. |
| `approval_policy` | no | `never` or `ask`; plugin default is `never`. |
| `reply.outbox` / `reply.status` | no | Defaults: `<dispatchRoot>/outbox/<job_id>.md` and `<dispatchRoot>/jobs/<job_id>.json`. |
| `target_session_id`, `on_target_missing`, `on_target_busy` | no | v0.2.0; see the next section. |
| `title`, `add_dirs`, `agent_preset`, `model`, `timeout_sec` | no | `title` only titles the receipt; `model` and `add_dirs` are not wired up in this version (see Known limitations). |

### Delivering to an existing session (`target_session_id`)

With `target_session_id` the plugin does not create a session. It posts the prompt into the target:

```js
sessionController.prompt(
  { requestId: job_id, sessionId: target_session_id, mode, content: [{ type: 'text', text: prompt }] },
  signal,
)
```

It does **not** call `create()`, does **not** call `resolveAgent()`, and never changes the target session's permission preset or approval policy.

```json
{
  "schema": "dsh.desktop_dispatch/1",
  "job_id": "20261215-011000-abc123",
  "target_session_id": "session-f6da1dae-cd59-4753-b26b-32e5414600d6",
  "on_target_missing": "reject",
  "on_target_busy": "queue",
  "prompt": "Task text"
}
```

| Field | Required | Description |
|---|---|---|
| `target_session_id` | no | Target session ID (starts with `session-`). Given → post there instead of creating a session. |
| `cwd` | optional with a target | Required when creating a session; can be omitted when delivering to an existing session (the target keeps its own cwd). |
| `on_target_missing` | no | `reject` (default: receipt `TARGET_NOT_FOUND`, never silently creates a session) or `create_new` (fall back to creating a session; then `cwd` is needed). |
| `on_target_busy` | no | `queue` (default: native queue via `mode: 'queue'`) / `steer` (only steers when the target status is `running`; an idle target is not steered) / `reject` (receipt `TARGET_BUSY`). |

Extra receipt fields for this mode: `replied_to_existing` (`true` only when delivery to an existing session was accepted), `target_session_id`, `target_resolution` (`existing` / `created_new` / `missing` / `rejected`) and `tail_scope` (fixed `session_last_message`). Error prefixes: `TARGET_NOT_FOUND: ...`, `TARGET_BUSY: ...`.

### Directory state machine

```
desktop_inbox/<job_id>.json              waiting
   │  read → rename into processing/ first (at-most-once)
   ▼
desktop_inbox/processing/<job_id>.json   in flight
   │  success / timeout → done/  ;  failure / rejection → failed/
   ▼
desktop_inbox/done/  |  desktop_inbox/failed/
```

After a host restart, a card still in `processing/` whose `timeout_sec` has passed is treated as an orphan: it is moved to `failed/` and a receipt explaining this is written. That is the crash-recovery path.

### Configuration (`cordis.patch.yml`)

| Key | Default | Description |
|---|---|---|
| `enabled` | `true` | Master switch; `false` loads the plugin but stops scanning. |
| `dispatchRoot` | `''` → `~/.dsh/desktop-dispatch` | Queue root directory. Set an absolute path. |
| `pollMs` | `3000` | Scan interval (polling; `readdir` on every tick, no `fs.watch`). |
| `maxConcurrent` | `1` | Number of cards processed at once. Default is serial on purpose: two sessions writing the same files is a real risk. |
| `defaultPermissionPreset` | `null` | Used when a card has no `permission_preset`; `null` means the profile default. |
| `defaultApprovalPolicy` | `never` | Used when a card has no `approval_policy`. |
| `statusPath` | `~/.dsh/desktop-dispatch.status.json` | Status file. |
| `logPath` | `~/.dsh/desktop-dispatch.log` | Log file. |

### Session creation notes

`sessionController.create()` only attaches a session to a workspace when it is given a `workspaceId`; passing only `cwd` creates the session but does not group it. This plugin therefore:

1. tries `workspaceRegistry.resolveByPath(cwd)` to map `cwd` to a registered workspace;
2. if found → `create({ workspaceId })` (create attaches the session itself; the session cwd is the workspace path);
3. if not found → falls back to `create({ cwd })`; the session still exists, just ungrouped.

### Security notes

- Anyone who can write to the inbox can make your agent run a prompt in a workspace with the permissions you configured. Treat the queue directory as trusted input and restrict who can write it.
- The default `defaultApprovalPolicy` is `never` (no approval prompts). Use `ask` in the card or change the default if you want confirmations.
- This plugin does not check `cwd` against an allowed-roots list. If your setup is multi-user or the inocoming cards are not trusted, validate paths on the side that writes them.
- `permission_preset` must name a preset that exists in the profile; omit it if unsure.
- Delivery to an existing session only means the prompt was accepted — it does not wait for the turn to finish (a timeout is still recorded as `status: timeout` with `replied_to_existing: true`).

### Known limitations

- **Agent output is not copied.** `bestEffortTail()` does a best-effort read of the last assistant text from internal structures it can guess; if that fails it writes "open the session to view". The host has no public message-read API.
- **`model` / `add_dirs` are not effective** in this version (they would need `agentDefaultModel` and extra directory injection).
- **No window switching** — opening a session is a Client Context feature and would need a separate client plugin; this plugin deliberately avoids stealing focus.
- **Polling, not `fs.watch`** — one `readdir` of a small directory every 3 s; cheap and does not depend on the fs service.
- **Busy check race** — `agent.status === 'running'` is checked before `prompt()`; the host itself throws `session/agent-busy`-like errors if that changes, and the receipt records the failure.
- **`replied_to_existing` only means accepted**, not finished; a timeout is still `status: timeout` with `replied_to_existing: true`.

### Disable / uninstall

1. Disable the plugin with your DSH plugin manager (`set_plugin`, `enabled: false`); scanning stops immediately, already-running sessions are unaffected.
2. If cards are left in `processing/`, move them back to `inbox/` or into `failed/` by hand.
3. Remove the bundle with the plugin manager (`remove_bundle`); deleting the source folder afterwards does not affect an installed copy.

### License

MIT — see [LICENSE](LICENSE).

---

## 中文

### 这是什么

DSH（DeepSeek Harness）的宿主内**桌面派单**插件：往队列文件夹里丢一张 JSON 任务单，插件把它变成一个在指定工作区里可见的 DSH 会话并自动开跑，跑完写回执（`reply.outbox` 的 Markdown + `reply.status` 的 JSON）。

### 特性

- **文件目录任务队列** — `desktop_inbox → processing → done | failed`。认领靠 `rename`（至多一次）；宿主重启后 `processing/` 里超过该任务 `timeout_sec` 的单子会被当作孤儿移到 `failed/` 并写回执，即崩溃恢复。
- **可见会话** — 每张单子对应一个真实的桌面会话，`prompt` 原样投递。
- **投递到已有会话**（v0.2.0）— 任务单带 `target_session_id` 时不新建会话，直接把 `prompt` 投进目标会话；不碰目标会话的权限预设 / 审批策略。
- **回执** — `outbox/<job_id>.md`（YAML 头 + 结果）与 `jobs/<job_id>.json` 结构化状态。
- **纯宿主内** — 无独立进程、无端口、零第三方依赖、不导入 `@deepseek-ai/*`。
- **可配置** — 轮询间隔、并发数（默认 1，串行）、默认权限预设 / 审批策略、状态与日志路径。

### 安装

1. 拿到这个文件夹（`git clone` 或下载压缩包）。
2. 把它作为插件 bundle 加进你的 DSH profile。bundle 入口是 `cordis.patch.yml`（在 `package.json` 的 `dsh.bundle.patch` 里声明），`package.json` 暴露了 `./index.js`、`./locale/*.json`、`./icon.svg`。按你所用 DSH 版本的本地 bundle 安装方式操作。
3. 编辑 `cordis.patch.yml`，把 `dispatchRoot` 设成你用作队列目录的绝对路径；留空（`''`）则用默认值 `~/.dsh/desktop-dispatch`。
4. 启用插件。看状态文件（默认 `~/.dsh/desktop-dispatch.status.json`），`recent` 里应有一条 `ready`。

派单的 `cwd` 应当已经存在。若它解析不到已注册的工作区，会话仍会建，只是不归组（见「建会话说明」）。

### 快速上手

往 `<dispatchRoot>/desktop_inbox/<job_id>.json` 写一张任务单（文件名必须等于 `job_id`）：

```json
{
  "schema": "dsh.desktop_dispatch/1",
  "job_id": "20261213-010500-a1b2c3",
  "title": "夜间检查",
  "prompt": "在这个工作区跑测试，并汇总失败的用例。",
  "cwd": "D:\\work\\my-project",
  "permission_preset": "workspace-write",
  "approval_policy": "ask",
  "timeout_sec": 1800
}
```

一个轮询周期内应当看到：

- 文件 `desktop_inbox/` → `processing/` → `done/`（或 `failed/`）；
- 那个工作区里出现一个新会话并开始运行；
- 状态文件里的 `counters.dispatched` 从 0 变 1；
- 回执 `outbox/<job_id>.md`（YAML 头 `status: ok`）与 `jobs/<job_id>.json`。

### 任务单协议 `dsh.desktop_dispatch/1`

| 字段 | 必填 | 说明 |
|---|---|---|
| `schema` | 是 | 固定 `dsh.desktop_dispatch/1`，不符直接拒收。 |
| `job_id` | 是 | 必须等于文件名主干。 |
| `prompt` | 是 | 任务正文，原样投给 agent。 |
| `cwd` | 无 `target_session_id` 时必填 | 绝对路径；能解析到已注册工作区时用 `workspaceId` 建会话（见下）。 |
| `permission_preset` | 否 | 必须是 profile 里已存在的预设名，不确定就省略。 |
| `approval_policy` | 否 | `never` / `ask`；插件默认 `never`。 |
| `reply.outbox` / `reply.status` | 否 | 不给就落到 `<dispatchRoot>/outbox/<job_id>.md` 与 `<dispatchRoot>/jobs/<job_id>.json`。 |
| `target_session_id`、`on_target_missing`、`on_target_busy` | 否 | v0.2.0 新增，见下节。 |
| `title` / `add_dirs` / `agent_preset` / `model` / `timeout_sec` | 否 | `title` 只用于回执抬头；`model` 与 `add_dirs` 本版未生效（见「已知限制」）。 |

### 投递到已有会话（`target_session_id`）

带 `target_session_id` 时不再新建会话，而是把 `prompt` 投到那个会话：

```js
sessionController.prompt(
  { requestId: job_id, sessionId: target_session_id, mode, content: [{ type: 'text', text: prompt }] },
  signal,
)
```

**不调 `create()`、不调 `resolveAgent()`，绝不改目标会话的权限预设 / 审批策略。**

```json
{
  "schema": "dsh.desktop_dispatch/1",
  "job_id": "20261215-011000-abc123",
  "target_session_id": "session-f6da1dae-cd59-4753-b26b-32e5414600d6",
  "on_target_missing": "reject",
  "on_target_busy": "queue",
  "prompt": "任务正文"
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `target_session_id` | 否 | 目标会话 ID（以 `session-` 开头）；给了就投到该会话，不再新建。 |
| `cwd` | 有 target 时可选 | 新建会话时必填；投到已有会话时可省略（沿用目标会话自己的 cwd）。 |
| `on_target_missing` | 否 | `reject`（默认：回执 `TARGET_NOT_FOUND`，不静默新建）或 `create_new`（目标不存在时新建会话兜底，此时需要 `cwd`）。 |
| `on_target_busy` | 否 | `queue`（默认：`mode: 'queue'` 原生入队）/ `steer`（仅当目标 `status === 'running'` 才 steer，空闲不 steer）/ `reject`（回执 `TARGET_BUSY`）。 |

该模式的回执额外给出：`replied_to_existing`（仅当确实投到既有会话时为 `true`）、`target_session_id`、`target_resolution`（`existing` / `created_new` / `missing` / `rejected`）、`tail_scope`（固定 `session_last_message`）。错误前缀：`TARGET_NOT_FOUND: ...`、`TARGET_BUSY: ...`。

### 目录状态机

```
desktop_inbox/<job_id>.json              待认领
   │  读到 → 先 rename 到 processing/ 再干活（at-most-once）
   ▼
desktop_inbox/processing/<job_id>.json   处理中
   │  成功 / 超时 → done/  ；  失败 / 拒收 → failed/
   ▼
desktop_inbox/done/  |  desktop_inbox/failed/
```

宿主重启时，`processing/` 里超过该任务 `timeout_sec` 仍未完成的单子会被判为孤儿，移进 `failed/` 并写一条说明回执 —— 这就是崩溃恢复。

### 配置（`cordis.patch.yml`）

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；`false` 时插件加载但不扫描。 |
| `dispatchRoot` | `''` → `~/.dsh/desktop-dispatch` | 队列根目录，请设为绝对路径。 |
| `pollMs` | `3000` | 扫描间隔（轮询，每次重新 `readdir`，不依赖 `fs.watch`）。 |
| `maxConcurrent` | `1` | 同时处理几张单子。默认串行：两个会话同时写同一批文件是真实风险。 |
| `defaultPermissionPreset` | `null` | 任务单没给 `permission_preset` 时用；`null` = 用 profile 默认。 |
| `defaultApprovalPolicy` | `never` | 任务单没给 `approval_policy` 时用。 |
| `statusPath` | `~/.dsh/desktop-dispatch.status.json` | 状态文件。 |
| `logPath` | `~/.dsh/desktop-dispatch.log` | 日志。 |

### 建会话说明

`sessionController.create()` 只在传 `workspaceId` 时才自己 attach 会话；只传 `cwd` 时不会归组。所以本插件：

1. `workspaceRegistry.resolveByPath(cwd)` 试着把 `cwd` 解析成已注册工作区；
2. 解析到了 → `create({ workspaceId })`（create 内部会 attach，会话 cwd = 工作区 path）；
3. 解析不到 → 退化为 `create({ cwd })`；会话仍会建，只是不归组。

### 安全提示

- 能往 inbox 目录写文件的人，就能让你的 agent 以你配置的权限在某个工作区里跑一段 prompt。请把队列目录当作可信输入，并限制谁有权写它。
- 默认 `defaultApprovalPolicy` 是 `never`（不弹审批）。想要确认就改成 `ask`，或在任务单里给 `ask`。
- 本插件不校验 `cwd` 是否在允许的根目录内。多用户环境或任务单来源不可信时，请在写单子的一侧校验路径。
- `permission_preset` 必须是 profile 里存在的预设名；不确定就省略。
- 投递到已有会话只代表投递被受理，不代表回合跑完（超时仍记 `status: timeout`，`replied_to_existing: true`）。

### 已知限制

- **不搬运 agent 输出正文**：`bestEffortTail()` 只在能猜到的内部结构上尽力取最后一段 assistant 文本，取不到就写「请打开会话查看」。宿主没有公开的消息读取 API。
- **`model` / `add_dirs` 未生效**：需要 `agentDefaultModel` 与额外目录注入。
- **不自动切窗**：打开会话属于 Client Context，需要另写 client 插件；本插件刻意不抢焦点。
- **轮询而非 `fs.watch`**：每 3 秒 `readdir` 一个小目录，成本可忽略，换来不依赖 fs 服务的语义。
- **忙碌判断有竞态**：`agent.status === 'running'` 的判定在 `prompt()` 之前；状态变了宿主自己会抛 `session/agent-busy` 之类的错误，回执如实记为失败。
- **`replied_to_existing` 仅表示已受理**，不代表跑完；超时仍记 `status: timeout` 且 `replied_to_existing: true`。

### 停用 / 卸载

1. 用 DSH 插件管理器停用（`set_plugin`, `enabled: false`）：立即停止扫描，已在跑的会话不受影响。
2. `processing/` 里若还有单子，手工移回 `inbox/` 或移进 `failed/`。
3. 用插件管理器移除 bundle（`remove_bundle`）；之后删掉源码目录不影响已安装的副本。

### 许可

MIT，见 [LICENSE](LICENSE)。
