---
description: "面向需要释放可选工作的服务的宿主级 V8 堆软内存压力监控与切换事件。"
kind: "package-reference"
---

# @deepseek-ai/dsh-memory-pressure

[English](README.md) | 中文

## 概述

挂载 `@deepseek-ai/dsh-memory-pressure` 以提供 `ctx.memoryPressure` 与 `memory-pressure/transition` 事件。服务按配置的堆上限采样宿主 V8 堆，在上限比例进入软压力，并在较低比例清除软压力，消费方据此驱逐缓存或暂停可选源的生成。它不拥有 Session 数据，不拒绝任何合法历史记录，也不进行模型调用；最新快照与切换计数仅存在于宿主。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

挂载本插件可发布一个宿主级软压力信号。基础 bundle 已经挂载它；如果其他资源策略负责进程，profile 可以覆盖其阈值或禁用该行。

### 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `sampleIntervalMs` | `1000` | 两次堆采样之间的毫秒数；接受 1 到 2,147,483,647 |
| `softHeapRatio` | `0.8` | 堆使用比例达到或超过该值时进入软压力 |
| `resumeHeapRatio` | `0.7` | 堆使用比例降至或低于该值时清除软压力 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-memory-pressure)列出所有接受的字段。`resumeHeapRatio` 必须小于 `softHeapRatio`；无法形成滞回区间的配置会在启动采样器之前被拒绝。

```yaml
- name: '@deepseek-ai/dsh-memory-pressure'
  config:
    sampleIntervalMs: 1000
    softHeapRatio: 0.8
    resumeHeapRatio: 0.7
```

### 读取压力

`ctx.memoryPressure.snapshot` 返回最新采样：`level` 为 `normal` 或 `soft`，字节字段记录堆使用量与 V8 堆上限，`sampledAt` 记录采样时间，`samples`、`softTransitions` 与 `resumedTransitions` 是服务启动以来的累计计数。通过 `memory-pressure/transition` 事件响应后续级别变化。服务在初始化时取得首个采样，并在该采样已是软压力时发出事件，因此晚于服务挂载的消费方可以读取 `snapshot` 获取当前级别。

当 `heapUsedBytes / heapLimitBytes` 达到 `softHeapRatio` 时级别从 `normal` 变为 `soft`；只有比例降至 `resumeHeapRatio` 或以下时才回到 `normal`。堆上限非正时保持当前级别。事件携带的切换快照与切换时的 `ctx.memoryPressure.snapshot` 相同。

服务在压力下不会自行执行其他操作。释放或暂停什么由消费方决定：例如 [Session Query](../../session-query/session-query/README.zh.md#observation-cache) 在收到软压力时驱逐所有未钉住的已准备观察，在压力持续期间不再缓存新的已准备观察，并按需重新加载被驱逐的 Session，而 [Gateway](../../api/gateway/README.zh.md) 会暂停其 Remote mux 承载的流的源生成直到压力清除。抛出异常的监听器会被服务记录日志，后续采样继续。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部——点击展开</summary>

采样器读取 `process.memoryUsage().heapUsed` 与 `v8.getHeapStatistics().heap_size_limit`。若宿主运行时没有暴露这两个 Node 堆 API（例如 WebWorker preview），服务以零值 `normal` 快照激活并启动计时器。否则服务只保留一个冻结的原始快照和一个间隔计时器；计时器通过服务上下文 effect 注册并被 `unref()`，因此不会让宿主进程保持存活，卸载插件会清除它。服务本身不执行缓存驱逐、I/O 或 Session 访问。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `MemoryPressureMonitor`：配置、采样、滞回、快照、计时器生命周期与切换事件 |
| [`src/heap.ts`](src/heap.ts) | 采样器使用的 Node 堆与 V8 上限读取 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [工作集 Session 内存](../../../.agents/notes/implemented/architecture/2026-12-16-working-set-session-memory.zh.md)——宿主为什么通告压力，而把驱逐决策留给资源拥有者。
- [Session Query 观察缓存](../../session-query/session-query/README.zh.md#observation-cache)——已准备观察的驱逐消费方。
- [基础 bundle](../../bundle/base/README.zh.md)——挂载此监控器的随附组合。

-----

<a id="model-experience"></a>
## 模型体验

无，因为本包监控宿主堆状态并通告切换；它不添加提示词、消息、schema、工具或 Session 事件。

#### KV Cache 影响

无直接影响；本包不添加请求内容，也不使任何模型可见前缀失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制定义当前信号的范围；它们是包约束，不是通用内存策略。

- **仅采样 V8 堆**——比例使用 `heapUsed` 与 `heap_size_limit`；RSS、外部内存、ArrayBuffer 与原生分配不在该信号范围内。
- **浏览器式宿主没有堆信号**——WebWorker preview 安装的 Node shim 不完整，没有 `process.memoryUsage` 或 V8 堆统计；监控器在那里保持 `normal`，消费方继续启用可选工作。
- **采样是周期性的**——两次采样之间的尖峰可能延迟到下一次采样才被观察到；`sampleIntervalMs` 控制采样节奏。
- **消费方负责响应**——本服务本身不驱逐、不暂停；它的价值取决于释放缓存、暂停源生成或延迟可选工作的监听器。
- **没有持久化的切换历史**——只保留内存中的最新快照与累计计数；重新加载插件会重置它们。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>面向维护者的工作上下文——点击展开</summary>

无。

</details>
