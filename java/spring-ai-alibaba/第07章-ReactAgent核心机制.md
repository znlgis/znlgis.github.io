---
layout: default
title: 第07章：ReactAgent 核心机制
---

# 第07章：ReactAgent 核心机制

## 本章导读

第 06 章我们把工具调用拆开看过：ToolCallback、方法工具、MCP 工具如何被注册、如何被执行。但一个真正能干活的 Agent，不只是"模型 + 工具"这么简单，它需要回答几个工程问题：模型什么时候该调用工具、调用完之后谁来执行、执行结果怎么回灌、循环什么时候停、多轮对话的状态存在哪里。

Spring AI Alibaba 的 `ReactAgent` 就是这些问题的答案。它不是又一个 ChatClient 语法糖，而是把 ReAct（Reasoning + Acting）循环展开成一张显式状态图，交给 Graph Core 去执行。理解这一点，后面的 Hooks、Checkpoint、流式事件、多智能体编排才站得住脚。

本章要解决四件事：

1. `ReactAgent.builder()` 这一条链路上到底做了哪些装配，哪些默认值会影响行为；
2. `initGraph()` 生成的图有哪几个节点、边是怎么连的、为什么 Hook 能插进循环里；
3. LLM 节点与工具节点各自负责什么，路由判定按什么顺序做；
4. `threadId` 到底决定什么，哪些状态会被持久化、哪些只是单次执行的临时变量。

> 版本说明：本章基于仓库 `main` 分支（`2.1.0.2-SNAPSHOT`，最近发布 2.1.0.1）的源码，依赖 Spring AI 2.1.0 / Spring Boot 4.2.0 / JDK 17。源码路径均以仓库根为基准，方便你直接对照。

## 一、ReactAgent 的定位：把 ReAct 循环显式化

从类型上看，继承链很短：

```text
Agent (abstract, 定义 invoke / stream / streamEvents 等对外 API)
  └── BaseAgent (abstract, 持有 outputKey / inputSchema / includeContents 等公共字段)
        └── ReactAgent (真正的 ReAct 实现)
```

对应的源码位置：

- `spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/Agent.java`
- `spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/BaseAgent.java`
- `spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/ReactAgent.java`

`ReactAgent` 内部持有的核心成员，直接决定了它的能力边界：

| 成员 | 类型 | 作用 |
| --- | --- | --- |
| `llmNode` | `AgentLlmNode` | 唯一的模型调用节点，负责拼 Prompt、跑拦截器链、拿响应 |
| `toolNode` | `AgentToolNode` | 工具执行节点，负责解析 tool call、并发执行、回填结果 |
| `hooks` | `List<? extends Hook>` | 按位置插进图里的钩子，会变成独立节点 |
| `modelInterceptors` | `List<ModelInterceptor>` | 包裹模型调用的拦截器链 |
| `toolInterceptors` | `List<ToolInterceptor>` | 包裹单次工具执行的拦截器链 |
| `streamingInterceptors` | `List<StreamingModelInterceptor>` | 流式响应逐 chunk 处理 |
| `instruction` | `String` | 每轮注入的指令（默认由 `InstructionAgentHook` 处理） |
| `stateSerializer` | `StateSerializer` | 状态序列化，默认 `SpringAIJacksonStateSerializer` |
| `threadIdStateMap` | `ConcurrentMap<String, Map<String, Object>>` | 按 threadId 保存的进程内临时状态（主要用于中断反馈） |
| `hasTools` | `Boolean` | 是否在图中创建工具节点，判定逻辑见第二节末尾 |

一句话概括：`ReactAgent` = `AgentLlmNode` + `AgentToolNode` + 一组 Hook 节点 + 一张 `StateGraph` + 一个 `BaseCheckpointSaver`。

## 二、构建器链路：builder() 到底装配了什么

### 2.1 入口：工厂 + 抽象 Builder

`ReactAgent.builder()` 本身只有一行：

```java
public static Builder builder() {
    return new DefaultAgentBuilderFactory().builder();
}
```

也就是说，真正 new 出来的是 `DefaultBuilder`（`DefaultAgentBuilderFactory.builder()` 返回它）。之所以绕一层工厂，是为了让 Nacos 配置中心、Admin 后台这类场景能替换构建策略——`ReactAgent.builder(AgentBuilderFactory)` 就是给它们留的口子。

`Builder` 抽象类（`.../agent/Builder.java`）里的字段就是你所有可配置项的清单，挑重点列一下：

| 分组 | 字段 | 默认值 / 说明 |
| --- | --- | --- |
| 身份 | `name`、`description` | `name` 必填，为空直接抛 `IllegalArgumentException` |
| 模型 | `model`、`chatClient`（已 @Deprecated）、`chatOptions`、`modelRoutingPolicy` | `model` 与 `chatClient` 至少给一个 |
| 人设 | `systemPrompt`、`instruction`、`templateRenderer` | 二者走不同通道，见 2.3 |
| 工具 | `tools`、`toolCallbackProviders`、`toolNames`、`resolver`、`methodTools(...)`、`toolContext` | 多个来源会合并去重 |
| 工具执行 | `parallelToolExecution`、`maxParallelTools`、`toolExecutionTimeout`、`wrapSyncToolsAsAsync`、`maxCallsPerTool`、`maxTotalToolCalls` | 默认串行、最多 5 并发、单次超时 5 分钟 |
| 上下文 | `contextWindowPolicy`、`checkpointContextCompaction`、`toolResultArchive` | 第 09 章展开 |
| 持久化 | `saver`、`releaseThread`、`compileConfig` | 不传 saver 则无持久化 |
| 扩展 | `hooks`、`interceptors`、`modelInterceptors`、`toolInterceptors`、`streamingInterceptors` | 第 08 章展开 |
| 输出 | `outputKey`、`outputKeyStrategy`、`inputSchema`、`inputType`、`outputSchema`、`outputType` | 结构化输出相关 |
| 其他 | `includeContents`、`returnReasoningContents`、`stateSerializer`、`executor`、`enableLogging`、`assistantMessageSanitizerEnabled` | `includeContents` 默认 true |

### 2.2 DefaultBuilder.build() 的装配顺序

`DefaultBuilder.build()`（`.../agent/DefaultBuilder.java`）做了 8 件事，顺序很重要：

1. **校验**：`name` 非空；`chatClient == null && model == null`（含 `modelRoutingPolicy` 的默认目标）时报 "Either chatClient or model must be provided"。
2. **合并 ChatOptions**：从 ChatClient 默认 options 或 ChatModel 默认 options 取出，再用 `mergeSourceOptionsWithAgentOptions` 与 `.chatOptions(...)` 合并。
3. **准备 ChatClient**：若只给了 `model`，用 `ChatClient.builder(effectiveModel, observationRegistry, ...)` 现建一个，并把合并后的 options 作为默认值；若给了 `chatClient`，则 `chatClient.mutate()` 并**把 `dynamicTools` 置为 true**。
4. **建 `AgentLlmNode`**：装配 `agentName`、`chatOptions`、`contextWindowPolicy`、`modelRouting`、`chatClient`、`systemPrompt`、`instruction`、`outputKey`、结构化输出、`checkpointContextCompaction`、最终工具列表、`deferredToolCatalog`。
5. **拆分并补默认拦截器**：`separateInterceptorsByType()` 把 `.interceptors(...)` 里的对象按类型分到 `modelInterceptors` / `toolInterceptors`；`registerDefaultModelInterceptors()` 追加 `AssistantMessageSanitizerInterceptor`（可用 `assistantMessageSanitizerEnabled(false)` 关掉），它被刻意放在链尾，成为最内层，保证发给模型的最后一步消息是干净的。
6. **收集工具并去重**：`gatherLocalTools()` 汇总 `tools`、`toolCallbackProviders`、`toolNames`、`resolver`、来自拦截器的 `getTools()`、来自 Hook 的 `getTools()`，再用 `ToolCallbackUtils.deduplicateByName` 去重。此步还会做两处冲突校验：结构化输出的结果工具名被占用报错；启用了 `ToolResultArchive` 但工具里已有 `read_archived_tool_result` 也报错。启用 deferred tools 时，还会把 `search_tools` / `load_tools` 两个发现工具一并加进来。
7. **建 `AgentToolNode`**：装配 `toolPermissionPolicy`、`toolResultArchive`、`deferredToolCatalog`、`parallelToolExecution`、`maxParallelTools`、`toolCallLimits(...)`、`toolExecutionTimeout`、`wrapSyncToolsAsAsync`、异常处理器（默认 `alwaysThrow(false)`，即工具异常转成错误文本回给模型而不是炸掉整轮）。
8. **构造 ReactAgent**：`new ReactAgent(llmNode, toolNode, buildConfig(), this)`。

第 8 步里的 `buildConfig()` 值得单独看：

```java
protected CompileConfig buildConfig() {
    if (compileConfig != null) {
        return compileConfig;
    }
    SaverConfig saverConfig = SaverConfig.builder().register(saver).build();
    return CompileConfig.builder()
            .saverConfig(saverConfig)
            .recursionLimit(Integer.MAX_VALUE)
            .releaseThread(releaseThread)
            .build();
}
```

两个默认值容易踩坑：

- `recursionLimit` 默认是 `Integer.MAX_VALUE`，也就是框架不帮你兜住死循环，得靠 `ModelCallLimitHook` / `ToolCallLimitHook` 或自己写的终止条件；
- `saver` 为 null 时 `SaverConfig.register(null)` 依然成立，但此时没有任何 checkpoint，`threadId` 不会带来记忆。

### 2.3 systemPrompt、instruction 与模板渲染

这两个看起来都像"系统提示词"，实际通道不同：

- `systemPrompt` 进入 `AgentLlmNode` 的字段，最终变成请求里的 `SystemMessage`；
- `instruction` 不会每次塞进 SystemMessage，而是由框架默认注入的 `InstructionAgentHook` 在 `BEFORE_AGENT` 阶段包装成 `AgentInstructionMessage` 追加到消息列表末尾（见 `.../agent/hook/InstructionAgentHook.java`，它 `getOrder()` 返回 `-100`，是 beforeAgent 阶段最早执行的 Hook）。这样做的好处是：`ReactAgent` 作为子图节点复用时，instruction 不会被重复注入。

两者都支持占位符，由 `templateRenderer` 渲染。默认渲染器用花括号占位；如果你要自定义分隔符，可以传 `SaaStTemplateRenderer`（`com.alibaba.cloud.ai.graph.agent.renderer.SaaStTemplateRenderer`），源码里 `Builder.templateRenderer` 的注释给了示例。注意：自定义分隔符只是渲染器的事，占位符变量来自输入 Map 的键。

### 2.4 hasTools：一个容易被忽略的判定

`ReactAgent` 构造函数末尾：

```java
hasTools = !toolNode.getToolCallbacks().isEmpty() || builder.dynamicTools || builder.resolver != null
        || (mergedModelInterceptors != null && mergedModelInterceptors.stream()
            .anyMatch(i -> !(i instanceof AssistantMessageSanitizerInterceptor)));
```

翻成白话：**只要注册了任何一个非默认的 ModelInterceptor，图里就会建工具节点**。原因是拦截器（例如 `ToolSelectionInterceptor`、`SkillsInterceptor`）可以在请求时动态注入 `dynamicToolCallbacks`，模型有可能真的调工具，所以图必须留出工具执行路径。

这条判定带来两个现象：

- 你只写 `.interceptors(new ToolSelectionInterceptor(...))` 而没写 `.tools(...)`，图里依然有 `_AGENT_TOOL_` 节点；
- 反过来，如果工具全在 `chatClient` 自带的 default tools 里（`dynamicTools = true`），也会建工具节点。

## 三、图结构：initGraph() 生成的拓扑

`ReactAgent.initGraph()` 是理解一切 Hook 行为的入口。

### 3.1 先确定"有效 Hook 列表"

```java
List<Hook> effectiveHooks = new ArrayList<>();
effectiveHooks.add(InstructionAgentHook.create());
effectiveHooks.addAll(hooks);
if (hasTools && hooks.stream().noneMatch(HumanInTheLoopHook.class::isInstance)) {
    effectiveHooks.add(HumanInTheLoopHook.builder().build());
}
```

三点结论：

1. `InstructionAgentHook` 永远排在第一位（除非你自己又加了一个，那会在重名校验时抛 "Duplicate hook instances found"）；
2. 有工具时会自动补一个空的 `HumanInTheLoopHook`，它默认不对任何工具要求审批，纯粹占位，方便后续接入人工审批；
3. 所有 Hook 都会 `setAgentName(name)` 与 `setAgent(this)`，所以 Hook 内部可以拿到 `ReactAgent` 读 `instruction`、`outputKey`。

### 3.2 节点命名规则

节点名来自 `RunnableConfig` 里的常量（`spring-ai-alibaba-graph-core/src/main/java/com/alibaba/cloud/ai/graph/RunnableConfig.java`）：

```java
public static final String AGENT_MODEL_NAME = "_AGENT_MODEL_";
public static final String AGENT_TOOL_NAME = "_AGENT_TOOL_";
public static final String AGENT_HOOK_NAME_PREFIX = "_AGENT_HOOK_";
```

Hook 节点的完整名是前缀 + `hook.getName()` + 位置后缀，例如：

```text
_AGENT_HOOK_Summarization.beforeModel
_AGENT_HOOK_ModelCallLimit.afterModel
_AGENT_HOOK_InstructionAgentHook.before
```

这意味着两件事：`hook.getName()` 必须全局唯一；如果你在 Studio / 日志里看到 `_AGENT_HOOK_xxx`，可以直接反推是哪个 Hook。

### 3.3 拓扑长什么样

以"有工具 + 一个 beforeModel Hook + 一个 afterModel Hook + 一个 beforeAgent Hook"为例：

```text
START
  │
  ▼
_AGENT_HOOK_<beforeAgent>.before
  │
  ▼
_AGENT_HOOK_<beforeModel>.beforeModel
  │
  ▼
_AGENT_MODEL_            ◄──────────────┐
  │                                     │
  │ (最后一条是带 toolCalls 的 AssistantMessage)
  ▼                                     │
_AGENT_HOOK_<afterModel>.afterModel      │
  │                                     │
  │  (jump_to 为空且仍有待执行的 tool call)
  ▼                                     │
_AGENT_TOOL_  ──────────────────────────┘
  │
  │ (没有 tool call / jump_to=end)
  ▼
_AGENT_HOOK_<beforeAgent>.after
  │
  ▼
 END
```

节点与边的生成代码可以按四步读：

第一步，四个"锚点"变量：

```java
String entryNode     = determineEntryNode(beforeAgentHooks, beforeModelHooks);
String loopEntryNode = determineLoopEntryNode(beforeModelHooks);
String loopExitNode  = determineLoopExitNode(afterModelHooks);
String exitNode      = determineExitNode(afterAgentHooks);
```

| 变量 | 有对应 Hook 时 | 没有时 |
| --- | --- | --- |
| `entryNode` | 第一个 beforeAgent Hook 的 `.before`；否则第一个 beforeModel Hook 的 `.beforeModel` | `_AGENT_MODEL_` |
| `loopEntryNode` | 第一个 beforeModel Hook 的 `.beforeModel` | `_AGENT_MODEL_` |
| `loopExitNode` | 第一个 afterModel Hook 的 `.afterModel` | `_AGENT_MODEL_` |
| `exitNode` | 最后一个 afterAgent Hook 的 `.after` | `END` |

第二步，正向串 beforeAgent / beforeModel，反向串 afterModel / afterAgent：

- `chainHook(...)` 让列表按顺序 `hook[0] → hook[1] → ... → defaultNext`；
- `chainModelHookReverse(...)` / `chainAgentHookReverse(...)` 反向串，因为"后置"语义上要逆序执行（谁在列表后面，谁最靠近模型/终点）。

第三步，加边时检查 `canJumpTo()`：如果 Hook 声明了可跳转目标，这条边就不是普通 `addEdge`，而是 `addConditionalEdges`，路由函数读取状态里的 `jump_to`：

```java
Object jumpToValue = state.value("jump_to").orElse(null);
JumpTo jumpTo = jumpToValue instanceof JumpTo j ? j
        : (jumpToValue instanceof String s ? JumpTo.fromStringOrNull(s) : null);
return resolveJump(jumpTo, modelDestination, endDestination, defaultDestination);
```

`JumpTo` 只有三个枚举值：`tool`、`model`、`end`（`.../agent/hook/JumpTo.java`）。Hook 通过返回状态更新 `{"jump_to": JumpTo.end}` 就能让图直接收口——`ModelCallLimitHook`、`ToolCallLimitHook` 都是这么做的。跳转是"一次性"的：`consumeJump` 会把 `jump_to` 标记为 `OverAllState.MARK_FOR_REMOVAL`，下一轮不会残留。

第四步，如果有工具，接上双向路由：

```java
graph.addConditionalEdges(loopExitNode,
        consumeJump(agentInstance.makeModelToTools(loopEntryNode, exitNode)),
        Map.of(AGENT_TOOL_NAME, AGENT_TOOL_NAME, exitNode, exitNode, loopEntryNode, loopEntryNode));

graph.addConditionalEdges(AGENT_TOOL_NAME,
        agentInstance.makeToolsToModelEdge(loopEntryNode, exitNode),
        Map.of(loopEntryNode, loopEntryNode, exitNode, exitNode));
```

### 3.4 键策略：messages 为什么不会重复

图状态的合并规则由 `KeyStrategyFactory` 决定，`buildMessagesKeyStrategyFactory` 里写得很清楚：

```java
keyStrategyHashMap.put("messages", new MessageIdStrategy());
```

`MessageIdStrategy` 按消息 id 合并，同一个 id 不会重复追加；这是 `ReactAgent` 与手写 `StateGraph` 最大的区别之一——你不用担心每次节点返回 `messages` 就把历史翻倍。

另外：

- `outputKey` 的策略默认 `ReplaceStrategy`，可用 `outputKeyStrategy(...)` 覆盖；
- 启用了 deferred tools 时，会额外注册 `_DEFERRED_TOOLS_<agentName>` 键；
- 每个 Hook 的 `getKeyStrategys()` 会被合并进来，`InterruptionHook`、`HumanInTheLoopHook` 都是靠这个给自定义键声明策略。

> 值得记住的经验：**普通 `AgentHook` 直接返回 `Map.of("messages", 完整列表)` 会走默认合并策略，容易造成重复**。要"整体替换消息列表"，请用 `MessagesAgentHook` / `MessagesModelHook` 并返回 `UpdatePolicy.REPLACE`（第 08 章详述）。

## 四、LLM 节点：AgentLlmNode

`AgentLlmNode`（`.../agent/node/AgentLlmNode.java`）实现 `NodeActionWithConfig`，是图里唯一真正调用模型的地方。它的 `apply` 可以按七步读。

**第一步：迭代计数。** 用 `RunnableConfig.context()` 里的 `AtomicInteger` 记录本线程调了几次模型，键名是：

```java
public static final String MODEL_ITERATION_KEY = "_MODEL_ITERATION_";
```

注意它在 `config.context()` 里，不在 `OverAllState` 里，所以**不会被 checkpoint 持久化**，每次新的执行都从 0 开始。

**第二步：取消息。** 从状态里读 `messages`；为空时回退读 `input` 键并转成 `UserMessage`；两者都没有则抛 "Either 'instruction' or 'includeContents' must be set for Agent."。这就是为什么把 Agent 当子图节点用时，父图至少要给 `messages` 或 `input`。

**第三步：checkpoint 级压缩。** 如果配了 `checkpointContextCompaction`，先调用 `prepare(messages, savedRecord)`，拿到投影后的消息和需要写回的 checkpoint 记录：

```java
var prepared = this.checkpointContextCompaction.prepare(messages, state.value(key).orElse(null));
messages = new ArrayList<>(prepared.messages());
if (!prepared.checkpointUpdate().isEmpty()) {
    updatedState.put(key, prepared.checkpointUpdate());
}
```

**第四步：模板渲染与输出格式增强。** `renderTemplatedUserMessage` 用状态数据渲染最后一条用户消息里的占位符；`augmentUserMessage` 在非结构化输出模式下把 `outputSchema` 的描述性要求追加进去。

**第五步：构建 `ModelRequest`。** 这个对象是拦截器的"输入契约"，字段包括：

| 字段 | 来源 | 用途 |
| --- | --- | --- |
| `messages` | 状态 `messages` | 对话历史 |
| `systemMessage` | `systemPrompt` | 系统提示 |
| `options` | `chatOptions` + 当前工具回调 | `ToolCallingChatOptions` |
| `context` | `state.data()` 与 `config.metadata()` 合并 | 拦截器读业务上下文（如 tenant、role） |
| `availableTools` / `toolDescriptions` | 本次可用工具名与描述 | 供 `ToolSelectionInterceptor` 判断 |
| `dynamicToolCallbacks` | 拦截器可改写 | 动态注入的工具 |

**第六步：跑拦截器链。** 由 `InterceptorChain.chainModelInterceptors(modelInterceptors, baseHandler)` 组合，**第一个拦截器是最外层**（源码注释明确写了这点），链尾是真正调用模型的 handler。

**第七步：流式开关。** 是否流式由 `config.metadata("_stream_")` 决定，缺省 true：

```java
boolean stream = config.metadata("_stream_", new TypeRef<Boolean>(){}).orElse(true);
```

想彻底关掉流式（比如调试时只想拿完整响应），可以在调用前把 `_stream_` 置为 false。

## 五、工具节点：AgentToolNode

`AgentToolNode`（`.../agent/node/AgentToolNode.java`）比 LLM 节点大得多（1300 多行），因为它要处理并发、超时、审批、数量限制、结果归档、延迟工具等一堆事。日常开发只需要关心下面几条主线。

### 5.1 两个内部状态键

构造时生成：

```java
this.budgetStateKey = "_TOOL_CALL_BUDGET_:" + Objects.toString(agentName, "");
this.pendingAgentToolsStateKey = "_PENDING_AGENT_TOOLS_:" + Objects.toString(agentName, "");
```

- `_TOOL_CALL_BUDGET_<agent>`：本轮工具调用预算，配合 `maxCallsPerTool` / `maxTotalToolCalls` 使用；
- `_PENDING_AGENT_TOOLS_<agent>`：尚未完成的 Agent 工具（`AgentTool`）调用，用于中断后继续。

这两个键在 Studio 的图状态里能看到，排障时很有用。

### 5.2 执行入口

```java
@Override
public Map<String, Object> apply(OverAllState state, RunnableConfig config) throws Exception {
    return apply(state, config, CancellationToken.NONE);
}

public CompletableFuture<Map<String, Object>> applyAsync(OverAllState state, RunnableConfig config) {
    var cancellation = new DefaultCancellationToken();
    return Mono.fromCallable(() -> apply(state, config, cancellation))
            .subscribeOn(Schedulers.boundedElastic())
            .doOnCancel(cancellation::cancel).toFuture();
}
```

图里注册的是 `this.toolNode::applyAsync`，也就是工具执行默认跑在 Reactor 的 `boundedElastic` 调度器上，避免阻塞图执行线程。

### 5.3 并发与限制

| 配置方法 | 默认值 | 行为 |
| --- | --- | --- |
| `parallelToolExecution(boolean)` | `false` | 同一批 tool call 是否并发 |
| `maxParallelTools(int)` | `5` | 并发上限，内部用 `Semaphore` 控制 |
| `toolExecutionTimeout(Duration)` | `5 分钟` | 单个工具超时，超时转成错误结果 |
| `wrapSyncToolsAsAsync(boolean)` | `false` | 把同步 `ToolCallback` 包成异步，才能真正并发 |
| `toolCallLimits(int perTool, int total)` | 取 Spring AI `DefaultToolCallingManager` 的默认值 | 单工具次数上限 / 总次数上限 |

一个常见误区：只开 `parallelToolExecution(true)` 而不开 `wrapSyncToolsAsAsync(true)`，普通同步工具依然会串行占据线程；要真正并发，两者需要一起开。

### 5.4 结果如何回灌

工具节点的输出是一条 `ToolResponseMessage`，追加进 `messages`。如果某个工具被要求"直接返回"（`ReturnDirectModelHook` 场景），结果消息的 metadata 里会带上完成原因键（`ReturnDirectConstants.FINISH_REASON_METADATA_KEY`），下一节的路由会据此直接收口。

## 六、ReAct 循环的路由判定

路由是"显式状态图"最值钱的地方：它是纯函数，输入是状态，输出是下一个节点名，因此完全可预测、可测试。

### 6.1 模型 → 工具（makeModelToTools）

判定顺序严格是三级：

```text
1. 状态里有 jump_to 吗？
   ├── 有 → tool / model / end 三选一，直接返回
   └── 没有 ↓
2. messages 为空吗？
   ├── 空 → 记一条 warn，返回 exitNode
   └── 非空 ↓
3. 看最后一条消息类型
   ├── AssistantMessage
   │     ├── hasToolCalls() == true  → _AGENT_TOOL_
   │     └── hasToolCalls() == false → exitNode
   ├── ToolResponseMessage
   │     ├── 消息数 < 2 → 抛异常（理论上不该出现）
   │     └── 取倒数第二条 AssistantMessage：
   │           requestedToolIds = ToolCallDecisions.toolCallKeys(assistant)
   │           executedToolIds  = ToolCallResults.settledKeys(assistant, results)
   │           ├── executed ⊇ requested → loopEntryNode（回到模型）
   │           └── 否则               → _AGENT_TOOL_（还有工具没跑）
   └── 其他 → exitNode
```

这里有两个设计细节值得学：

- **jump_to 优先于一切**，所以 Hook 可以"劫持"路由，这就是 `ModelCallLimitHook` 能在模型节点之后直接 `end` 的机制；
- **按 toolCallId 对账**而不是简单看"有没有工具消息"，能正确处理并行工具、部分失败、人工拒绝等情形。

### 6.2 工具 → 模型（makeToolsToModelEdge）

```java
boolean usesCustomHook = hooks.stream().anyMatch(ReturnDirectModelHook.class::isInstance);
var hook = new ReturnDirectModelHook();
hook.setAgent(this);
var directOutput = MessagesModelHook.beforeModelAction(hook);
return (state, config) -> {
    var messages = state.<List<Message>>value("messages").orElseGet(List::of);
    if (!usesCustomHook && !messages.isEmpty()
            && messages.get(messages.size() - 1) instanceof ToolResponseMessage response
            && FINISH_REASON.equals(response.getMetadata().get(FINISH_REASON_METADATA_KEY))) {
        return directOutput.apply(state, config).thenApply(update -> {
            update.remove("jump_to");
            return new Command(endDestination, update);
        });
    }
    return CompletableFuture.completedFuture(new Command(modelDestination));
};
```

逻辑很直白：默认回模型；如果最后一条工具结果声明了"完成原因"且用户没自定义 `ReturnDirectModelHook`，就按`ReturnDirect` 的语义直接结束，把工具结果当成最终答案。

### 6.3 循环终止条件汇总

| 终止条件 | 触发点 | 说明 |
| --- | --- | --- |
| 模型不再返回 tool call | `makeModelToTools` | 最常见的正常结束 |
| Hook 设置 `jump_to = end` | 任意可跳转 Hook | `ModelCallLimitHook`、`ToolCallLimitHook` 的 `END` 模式 |
| 工具结果声明 FINISH_REASON | `makeToolsToModelEdge` | `ReturnDirect` 语义 |
| 抛异常 | 节点内部 | `ModelCallLimitExceededException`、`ToolCallLimitExceededException` 等 |
| 外层中断 | `CompileConfig.interruptBefore/After` | 人类介入、断点调试 |
| recursionLimit | Graph Core | 默认 `Integer.MAX_VALUE`，等于不限制 |

## 七、threadId 与状态：三个层次别搞混

这是新手最容易混的地方。`ReactAgent` 的状态实际分三层，生命周期完全不同。

| 层次 | 载体 | 生命周期 | 典型用途 |
| --- | --- | --- | --- |
| 图状态 | `OverAllState`，键如 `messages`、`outputKey` | 由 `BaseCheckpointSaver` 按 `threadId` 持久化，可跨进程恢复 | 对话历史、中间产物 |
| 执行上下文 | `RunnableConfig.context()` 的 `Map` | 单次执行，进程内 | `_MODEL_ITERATION_`、模型/工具调用计数 |
| Agent 线程暂存 | `ReactAgent.threadIdStateMap` | 进程内 `ConcurrentHashMap`，按 `threadId` | 中断反馈（`INTERRUPTION_FEEDBACK`） |

### 7.1 RunnableConfig：把 threadId 带上

`RunnableConfig` 常用键（`RunnableConfig.java`）：

| 方法 | 含义 |
| --- | --- |
| `threadId(String)` | 线程 ID，决定 checkpoint 的隔离维度 |
| `checkPointId(String)` / `withCheckPointId(...)` | 指定从哪个检查点继续 |
| `nextNode(String)` | 指定下一个执行节点（恢复时用） |
| `addMetadata(k, v)` | 元数据，会合入 `ModelRequest.context`，拦截器可读 |
| `resume()` | 加"恢复"元数据，从最近检查点继续而不是从 START 重跑 |

最常用的写法：

```java
RunnableConfig config = RunnableConfig.builder()
        .threadId("order-" + userId)
        .addMetadata("tenant", "tenant-a")
        .build();
```

### 7.2 没有 saver，threadId 就是空转

这是最高频的误用。`threadId` 只是"分区键"，真正存历史的是 `BaseCheckpointSaver`：

```java
// 有记忆：内存版 saver，进程重启即丢
ReactAgent agent = ReactAgent.builder()
        .name("order_assistant")
        .model(chatModel)
        .saver(new MemorySaver())
        .build();
```

要跨重启，换 `FileSystemSaver`、`JdbcCheckpointSaver` 家族（Postgres / MySQL / Oracle / Redis / Mongo）或 `H2Saver`，见 `spring-ai-alibaba-graph-core/src/main/java/com/alibaba/cloud/ai/graph/checkpoint/savers/`。持久化细节放在第 14 章。

### 7.3 interrupt 与 threadIdStateMap

`ReactAgent` 提供了三个 `interrupt` 重载，本质都是往 `threadIdStateMap` 写 `INTERRUPTION_FEEDBACK`：

```java
public void interrupt(String userMessage, RunnableConfig config) {
    updateAgentState(List.of(UserMessage.builder().text(userMessage).build()), config);
}

public void updateAgentState(Object state, RunnableConfig config) {
    String threadId = config.threadId()
            .orElseThrow(() -> new IllegalArgumentException(
                "threadId must be provided in RunnableConfig for interruption."));
    Map<String, Object> stateStatus = threadIdStateMap.computeIfAbsent(threadId, k -> new ConcurrentHashMap<>());
    stateStatus.put(INTERRUPTION_FEEDBACK_KEY, state);
}
```

配套的 `InterruptionHook`（`BEFORE_MODEL` 位置）在下一轮开始时把它 `remove` 出来，转成消息注入。因为用的是 `ConcurrentHashMap` + 原子 `remove`，所以"运行中异步打断"是线程安全的。注意这个 Map 在进程内，重启后不存在；需要跨重启的中断请走 checkpoint 的恢复路径（第 11 章）。

### 7.4 读状态的两个方法

```java
StateSnapshot snapshot = agent.getCurrentState(config);
Optional<InterruptionMetadata> pending = agent.getPendingInterruption(config);
```

`getCurrentState` 适合做"会话详情"接口；`getPendingInterruption` 适合判断"这个会话是不是停在等人审批"。

### 7.5 一次 ReAct 轮次的完整轨迹

把上面的机制串起来，一次带工具的提问会在图里走出这样一条轨迹。假设用户问"帮我查一下订单 SO20260101001 到哪了"，Agent 配了一个 `queryOrderStatus` 工具：

```text
[1] START
      → _AGENT_HOOK_InstructionAgentHook.before
          状态变化：messages 末尾追加 AgentInstructionMessage（instruction 非空时）
      → _AGENT_MODEL_（第 1 次模型调用）
          _MODEL_ITERATION_ 从 0 → 1
          模型返回 AssistantMessage，含 1 个 toolCall：
            name = queryOrderStatus, arguments = {"orderId":"SO20260101001"}
[2] 路由 makeModelToTools
      最后一条是 AssistantMessage 且 hasToolCalls() == true
      → _AGENT_TOOL_
[3] _AGENT_TOOL_
      解析 tool call → 并发/串行执行 → 产出 ToolResponseMessage
      记录 toolCallId，写入 _TOOL_CALL_BUDGET_<agent>
[4] 路由 makeToolsToModelEdge
      最后一条是 ToolResponseMessage，metadata 里没有 FINISH_REASON
      → 回到 _AGENT_MODEL_（第 2 次模型调用）
          _MODEL_ITERATION_ 从 1 → 2
          模型基于工具结果生成最终回答，无 toolCall
[5] 路由 makeModelToTools
      最后一条是 AssistantMessage 且无 toolCall
      → exitNode（无 afterAgent Hook 时就是 END）
```

如果你在每一步上挂了 `enableLogging(true)`，日志里能直接看到 `_AGENT_MODEL_` 与 `_AGENT_TOOL_` 交替出现，这就是"循环"的全部真相——没有魔法，就是状态机在转。

反过来，如果模型第一次就直接回答（不调工具），轨迹只有 `[1] → [5]`；如果模型一轮返回 3 个 tool call，第 [3] 步会执行 3 次（并发上限由 `maxParallelTools` 控制），第 [4] 步的对账会确认 3 个 id 全部落地后才回到模型。

再补一个容易忽略的点：`_MODEL_ITERATION_` 是"每次执行"的计数，而不是"每个 thread"的计数。同一 threadId 连发两次请求，第二次的迭代计数从 0 重新开始；如果你需要"这个会话总共调了多少次模型"，得自己写 Hook 把计数写进 `OverAllState`（配合 `getKeyStrategys()` 声明策略），而不是读 `context()`。

### 7.6 threadId 的三种典型用法对照

同样是 `threadId`，三种场景的配法完全不同，混用就会出问题：

| 场景 | 需要的配置 | 不需要的配置 | 常见错误 |
| --- | --- | --- | --- |
| 单次问答，无记忆 | 不传 `threadId` | 不配 `saver` | 配了 `MemorySaver` 却没传 `threadId`，所有请求挤在默认线程上互相污染 |
| 多轮会话 | `threadId` + `saver` | `releaseThread` 保持 false | 每次请求换一个 `threadId`（例如用了 UUID），导致永远是新会话 |
| 一次性批处理 | `threadId` + `releaseThread(true)` | 不需要长期保留 | 不释放，长期运行后内存/存储只增不减 |

对应的三种写法：

```java
// 1) 无记忆：不传 config
AssistantMessage reply = agent.call("你好");

// 2) 多轮：稳定 threadId + saver
RunnableConfig session = RunnableConfig.builder().threadId("user-42").build();
agent.call("我上个月买了什么？", session);
agent.call("那单退货了吗？", session);      // 能看见上一轮

// 3) 批处理：用一次就释放
ReactAgent batchAgent = ReactAgent.builder()
        .name("batch_agent").model(chatModel)
        .saver(new MemorySaver())
        .releaseThread(true)
        .build();
```

另外要区分"`threadId` 的隔离"和"业务上的用户隔离"：`threadId` 只隔离状态，不隔离权限。多租户系统里，请在 `metadata` 里带上租户标识，并让工具/拦截器显式校验，别指望 `threadId` 充当安全边界。

## 八、完整可运行示例

下面这套示例可以直接跑：Spring Boot 4.2.0 + JDK 17。

### 8.1 Maven 依赖

```xml
<dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>org.springframework.ai</groupId>
      <artifactId>spring-ai-bom</artifactId>
      <version>2.1.0</version>
      <type>pom</type>
      <scope>import</scope>
    </dependency>
    <dependency>
      <groupId>com.alibaba.cloud.ai</groupId>
      <artifactId>spring-ai-alibaba-bom</artifactId>
      <version>2.1.0.1</version>
      <type>pom</type>
      <scope>import</scope>
    </dependency>
    <dependency>
      <groupId>com.alibaba.cloud.ai</groupId>
      <artifactId>spring-ai-alibaba-extensions-bom</artifactId>
      <version>2.1.0.1</version>
      <type>pom</type>
      <scope>import</scope>
    </dependency>
  </dependencies>
</dependencyManagement>

<dependencies>
  <dependency>
    <groupId>com.alibaba.cloud.ai</groupId>
    <artifactId>spring-ai-alibaba-agent-framework</artifactId>
  </dependency>
  <!-- DashScope 模型接入：来自 spring-ai-alibaba-extensions 仓库 -->
  <dependency>
    <groupId>com.alibaba.cloud.ai</groupId>
    <artifactId>spring-ai-alibaba-starter-dashscope</artifactId>
  </dependency>
</dependencies>
```

说明：`spring-ai-alibaba-agent-framework` 在本仓库 `spring-ai-alibaba-agent-framework/pom.xml` 里定义，依赖 `spring-ai-alibaba-graph-core`；`spring-ai-alibaba-starter-dashscope` 与 `com.alibaba.cloud.ai.dashscope.*` 的实现位于 spring-ai-alibaba-extensions 仓库（版本 2.1.0.1），本仓库的 `examples/documentation/pom.xml` 就是这么引的。

### 8.2 配置

```yaml
server:
  port: 8080

spring:
  ai:
    dashscope:
      api-key: ${DASHSCOPE_API_KEY}
      chat:
        model: qwen-plus

logging:
  level:
    com.alibaba.cloud.ai: DEBUG
```

### 8.3 工具类

```java
package com.example.reactdemo.tool;

import org.springframework.ai.tool.annotation.Tool;
import org.springframework.ai.tool.annotation.ToolParam;

public class OrderTools {

    @Tool(description = "根据订单号查询订单的当前物流状态")
    public String queryOrderStatus(@ToolParam(description = "订单号，例如 SO20260101001") String orderId) {
        // 真实项目里替换成订单服务调用
        return "订单 " + orderId + " 已发货，预计 2 天后送达";
    }

    @Tool(description = "查询某用户近 30 天的订单列表")
    public String listRecentOrders(@ToolParam(description = "用户 ID") String userId) {
        return "用户 " + userId + " 近 30 天共 3 笔订单";
    }
}
```

### 8.4 Agent 装配

```java
package com.example.reactdemo.config;

import com.alibaba.cloud.ai.graph.agent.ReactAgent;
import com.alibaba.cloud.ai.graph.checkpoint.savers.MemorySaver;
import com.example.reactdemo.tool.OrderTools;

import org.springframework.ai.chat.model.ChatModel;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class AgentConfig {

    @Bean
    public ReactAgent orderAgent(ChatModel chatModel) {
        return ReactAgent.builder()
                .name("order_assistant")
                .description("查询订单与物流状态的助手")
                .model(chatModel)
                .systemPrompt("你是一名电商客服助手，回答要简洁，涉及订单时先调用工具确认。")
                .instruction("每次回答前，先判断是否需要查询订单数据；如果需要，请调用工具而不是猜测。")
                .methodTools(new OrderTools())
                .saver(new MemorySaver())          // 多轮记忆的前提
                .includeContents(true)             // 把历史消息带给子图/模型
                .toolCallLimits(3, 10)             // 单工具最多 3 次，单轮最多 10 次
                .parallelToolExecution(true)
                .wrapSyncToolsAsAsync(true)
                .maxParallelTools(4)
                .toolExecutionTimeout(java.time.Duration.ofSeconds(30))
                .enableLogging(true)
                .build();
    }
}
```

### 8.5 调用：多轮 + 流式

```java
package com.example.reactdemo.web;

import com.alibaba.cloud.ai.graph.NodeOutput;
import com.alibaba.cloud.ai.graph.RunnableConfig;
import com.alibaba.cloud.ai.graph.agent.ReactAgent;

import org.springframework.ai.chat.messages.AssistantMessage;
import org.springframework.web.bind.annotation.*;

import reactor.core.publisher.Flux;

@RestController
@RequestMapping("/api/agent")
public class AgentController {

    private final ReactAgent agent;

    public AgentController(ReactAgent agent) {
        this.agent = agent;
    }

    /** 一次同步调用：返回最终助手消息 */
    @PostMapping("/chat")
    public String chat(@RequestParam String userId, @RequestBody String question) throws Exception {
        RunnableConfig config = RunnableConfig.builder()
                .threadId("order-" + userId)
                .addMetadata("tenant", "tenant-a")
                .build();
        AssistantMessage reply = agent.call(question, config);
        return reply.getText();
    }

    /** 流式：按节点输出逐个推送 */
    @GetMapping(value = "/chat/stream", produces = "text/event-stream")
    public Flux<String> stream(@RequestParam String userId, @RequestParam String question) throws Exception {
        RunnableConfig config = RunnableConfig.builder()
                .threadId("order-" + userId)
                .build();
        return agent.stream(question, config)
                .map(NodeOutput::node)
                .distinct();
    }
}
```

调用两次 `/api/agent/chat`（同一个 `userId`）后，第二次模型能看到第一轮的消息——因为 `MemorySaver` + `threadId` 把 `messages` 存下来了。把 `saver` 去掉再试，第二轮就是"失忆"状态。

### 8.6 返回值的五种形态

`ReactAgent` 的 API 看起来很多，其实按"返回什么"可以分为五类，选错会让代码很别扭：

| 方法 | 返回类型 | 适用场景 | 备注 |
| --- | --- | --- | --- |
| `call(...)` | `AssistantMessage` | 只想要最终回答 | 内部取 `messages` 里最后一条 AssistantMessage，或 `outputKey` 指定的值 |
| `invoke(...)` | `Optional<OverAllState>` | 想读完整状态 | 状态里有 `messages`、自定义键、中间产物 |
| `invokeAndGetOutput(...)` | `Optional<NodeOutput>` | 需要节点信息或可能是中断 | 返回值可能是 `InterruptionMetadata`，用 `instanceof` 判断 |
| `stream(...)` / `streamMessages(...)` | `Flux<NodeOutput>` / `Flux<Message>` | 流式 UI | 前者按节点输出，后者只出消息增量 |
| `streamEvents(...)` | `Flux<RunEvent>` | 需要细粒度事件（token、工具开始/结束、节点起止） | 配合 `StreamOptions` 控制粒度 |

几个实用细节：

- `call(...)` 在 `outputKey` 非空时会**优先**读 `outputKey`，读不到就抛 `IllegalStateException`；而默认路径是"取最后一条 AssistantMessage"，没有则抛 `AgentException`。如果你既想要结构化输出又用 `call`，记得 `outputKey` 必须真的被写入了。
- `callStructured(message, Type.class)` 是 `call` 的强类型版本，内部走 `structuredOutput(...)`，从 AssistantMessage 的 metadata 里取结构化结果；如果遇到的中断被暂停，它会明确抛 `StructuredOutputException` 而不是返回错类型。
- `stream(...)` 的每个元素是 `NodeOutput`，它的 `node()` 是节点名（`_AGENT_MODEL_`、`_AGENT_TOOL_`、Hook 节点），`state()` 是当时的快照。做"思考过程可视化"时，按 `node()` 分组比按消息分更容易。

### 8.7 把 ReactAgent 当子图节点复用

`BaseAgent.asNode(...)` 与 `ReactAgent.asNode(boolean, boolean)` 提供了"Agent 当节点"的能力：

```java
Node node = agent.asNode(false, false);   // 不带上父图历史、不返回推理内容
StateGraph workflow = new StateGraph("order_flow", ...)
        .addNode("classify", classifyAction)
        .addNode("order_agent", node)
        .addEdge(START, "classify")
        .addEdge("classify", "order_agent")
        .addEdge("order_agent", END);
```

两个布尔参数就是 `includeContents` 与 `returnReasoningContents`，含义与 Builder 上的同名方法一致：

- `includeContents = true`：把父图的 `messages` 全量拷进子图，适合"一个对话里串多个专家"；
- `includeContents = false`：子图只拿本次输入，适合"批处理式调用"，能显著减少 token；
- `returnReasoningContents = false`：只把最后一条消息回传给父图，避免中间推理污染父图历史。

源码里 `AgentToSubCompiledGraphNodeAdapter` 会做一次 "messages 去重投影"：先记下父图继承来的消息，子图跑完后再从结果里剔除这些消息，只保留子图新增的部分。这就是为什么子图复用不会让父图历史翻倍——前提是你别在子图里用普通 AgentHook 反向覆写 messages。

### 8.8 调试 ReactAgent 的四个抓手

1. **看图**：`agent.getStateGraph()` 拿到 `StateGraph`，或者 `agent.getAndCompileGraph()` 拿到 `CompiledGraph`，配合 Graph Core 的 `PlantUMLGenerator` / `MermaidGenerator` 可以直接导出拓扑图，比对着日志猜快得多。
2. **看状态**：`getCurrentState(config)` 打印 `messages` 数量与键集合，立刻能判断"记忆有没有生效"。
3. **看节点序列**：`stream(...).map(NodeOutput::node)` 收集一遍，就知道这轮走了几次模型、几次工具。
4. **看 Hook 是否命中**：给 Hook 里加日志，或者在 `getName()` 里带上业务前缀，日志里搜 `_AGENT_HOOK_` 即可。

### 8.9 高频 Builder 方法速查

下面这张表按"你可能要改的默认值"排序，左边是方法，右边是改完之后的行为变化。找不到的方法，说明默认值一般够用。

| 想解决的问题 | 该调的方法 | 副作用 |
| --- | --- | --- |
| 模型不调用工具就瞎编 | `.systemPrompt(...)` + 工具描述写清楚 | 无 |
| 每轮都要强调一次规则 | `.instruction(...)` | 每轮多一条消息，注意 token |
| 工具太多、模型选不准 | `.interceptors(ToolSelectionInterceptor.builder()...)` | 多一次选择模型调用 |
| 工具总超时 | `.toolExecutionTimeout(Duration.ofSeconds(30))` | 超时会变成错误结果回给模型 |
| 工具被反复调用 | `.toolCallLimits(3, 20)` | 超限会被中断或报错，取决于上层 Hook |
| 一批工具想并行 | `.parallelToolExecution(true)` + `.wrapSyncToolsAsAsync(true)` | 注意工具是否线程安全 |
| 上下文太长被截断 | `.contextWindowPolicy(...)` / `.checkpointContextCompaction(...)` | 第 09 章展开 |
| 想要多轮记忆 | `.saver(new MemorySaver())` + 调用侧传 `threadId` | 需要容量规划 |
| 想批量跑完就清 | `.releaseThread(true)` | 之后无法再从该线程恢复 |
| 想看推理过程 | `.enableLogging(true)` | 日志量大，生产关闭 |
| 某些模型不接受空文本的 tool call | 保持 `assistantMessageSanitizerEnabled` 默认 true | 关掉可能触发厂商 400 |

补充两个不写在表里、但值得记住的默认行为：

- **结构化输出会占用一个保留工具名**。如果启用了 `outputSchema` 或 `outputType`，框架会注册一个内部结果工具；此时你的工具列表里不能再有同名工具，否则 `DefaultBuilder` 直接抛 `IllegalArgumentException`。
- **默认放行所有工具异常**。`DefaultBuilder` 在不传 `toolExecutionExceptionProcessor` 时会用 `alwaysThrow(false)`，也就是把异常转成错误文本让模型自己处理。如果你希望"工具炸了就中断整轮"，需要显式传入会抛异常的处理器。

## 九、参数对照表

### 9.1 装配类

| 方法 | 默认值 | 影响 |
| --- | --- | --- |
| `name(String)` | 无 | 必填，也是 Hook 全名的前缀来源 |
| `model(ChatModel)` | 无 | 与 `chatClient` 二选一 |
| `chatClient(ChatClient)` | 无 | 已废弃；传入后会置 `dynamicTools = true` |
| `systemPrompt(String)` | null | 变成 SystemMessage |
| `instruction(String)` | null | 由 `InstructionAgentHook` 每轮注入 |
| `methodTools(Object...)` | 空 | 扫描 `@Tool` 方法 |
| `tools(ToolCallback...)` | 空 | 直接给回调 |
| `toolNames(String...)` | 空 | 按名解析，依赖 `resolver` |
| `toolContext(Map)` | 空 | 透传给工具的 `ToolContext` |
| `includeContents(boolean)` | true | 子图/模型是否带完整历史 |
| `returnReasoningContents(boolean)` | false | 返回内容是否包含推理过程 |

### 9.2 执行类

| 方法 | 默认值 | 影响 |
| --- | --- | --- |
| `saver(BaseCheckpointSaver)` | null | 有无持久化 |
| `releaseThread(boolean)` | false | 执行完是否释放线程上的 checkpoint |
| `compileConfig(CompileConfig)` | null | 传了就以它为准，`recursionLimit` 不再默认拉满 |
| `parallelToolExecution(boolean)` | false | 工具并发 |
| `maxParallelTools(int)` | 5 | 并发上限 |
| `toolExecutionTimeout(Duration)` | 5 分钟 | 单工具超时 |
| `wrapSyncToolsAsAsync(boolean)` | false | 同步工具转异步 |
| `toolCallLimits(int, int)` | Spring AI 默认 | 单工具 / 总调用上限 |
| `enableLogging(boolean)` | false | 打开推理与执行日志 |
| `assistantMessageSanitizerEnabled(boolean)` | true | 是否自动注册默认清洗拦截器 |
| `executor(Executor)` | 框架默认 | 并行节点使用的线程池 |

### 9.3 ReAct 循环相关常量

| 常量 | 值 | 所在类 |
| --- | --- | --- |
| `AGENT_MODEL_NAME` | `_AGENT_MODEL_` | `RunnableConfig` |
| `AGENT_TOOL_NAME` | `_AGENT_TOOL_` | `RunnableConfig` |
| `AGENT_HOOK_NAME_PREFIX` | `_AGENT_HOOK_` | `RunnableConfig` |
| `MODEL_ITERATION_KEY` | `_MODEL_ITERATION_` | `AgentLlmNode` |
| `INTERRUPTION_FEEDBACK_KEY` | `INTERRUPTION_FEEDBACK` | `InterruptionHook` |

### 9.4 框架内部状态键速查

调试 Agent 时，光看"消息对不对"往往不够，还要知道框架自己在状态里写了什么。下面这些键都是源码里的常量，出问题时可以直接在 Studio、日志或 `getCurrentState` 里搜。

| 状态键 / 前缀 | 写入方 | 是否持久化 | 用途 |
| --- | --- | --- | --- |
| `messages` | 各节点 | 是 | 对话历史，用 `MessageIdStrategy` 合并 |
| `jump_to` | Hook / 路由 | 否（消费后标记删除） | 一次性跳转指令 |
| `outputKey` 指定键 | LLM 节点 / 限额 Hook | 是 | 最终答案，`call(...)` 优先读它 |
| `_MODEL_ITERATION_` | `AgentLlmNode` | 否（在 `config.context()`） | 本轮第几次模型调用 |
| `_TOOL_CALL_BUDGET_:<agentName>` | `AgentToolNode` | 是 | 工具调用预算 |
| `_PENDING_AGENT_TOOLS_:<agentName>` | `AgentToolNode` | 是 | 未完成的 Agent 工具调用（中断后继续） |
| `_DEFERRED_TOOLS_:<agentName>` | `DeferredToolCatalog` | 是 | 已激活的延迟工具名单 |
| `_CONTEXT_COMPACTION_:<agentName>` | `CheckpointContextCompaction` | 是 | 跨重启的对话摘要记录 |
| `INTERRUPTION_FEEDBACK` | `ReactAgent.updateAgentState` | 否（进程内 Map） | 外部打断注入的反馈 |
| `__model_call_limit_thread_count__` / `__model_call_limit_run_count__` | `ModelCallLimitHook` | 否（在 `config.context()`） | 模型调用计数 |
| `__tool_call_limit_thread_count__...` | `ToolCallLimitHook` | 是 | 工具调用计数（带 agentName 与 Hook 名） |

三条实用结论：

1. **"为什么我的自定义键重启后没了"** —— 先分清它写在 `OverAllState` 还是 `config.context()`。后者永远是单次执行的。
2. **"为什么预算超了没停"** —— 看 `_TOOL_CALL_BUDGET_` 是否真的在增长。它不增长通常意味着工具调用走的是 `AgentTool`（子 Agent 委派）路径，预算记在子图里。
3. **"为什么摘要没生效"** —— 看 `_CONTEXT_COMPACTION_` 有没有新记录。没有记录一般是因为"摘要没有让输入变短"，框架主动丢弃了那次摘要。

### 9.5 状态键的命名约定

自己写 Hook 或节点时，建议遵守框架的隐式约定，避免和内部键撞车：

| 前缀 | 归属 | 例子 |
| --- | --- | --- |
| `_` 开头且全大写加下划线 | 框架内部保留 | `_MODEL_ITERATION_`、`_TOOL_CALL_BUDGET_` |
| `__` 双下划线 | 某组件私有计数 | `__model_call_limit_run_count__` |
| 无前缀小写下划线 | 业务自定义 | `order_id`、`tenant`、`case_id` |

原因是 `ReactAgent` 会把 `state.data()` 与 `config.metadata()` 合并成 `ModelRequest.context` 传给拦截器。如果你的业务键和内部键同名，拦截器读到的可能是框架的计数而不是你的数据，排查成本极高。用无前缀命名基本可以规避。

另外，需要被 checkpoint 持久化的自定义键，记得两件事：**值必须可序列化**（默认 `SpringAIJacksonStateSerializer`），以及**如果跨版本重启，键结构要保持兼容**。

## 十、常见坑与最佳实践

**坑 1：以为传了 threadId 就有记忆。** `threadId` 只是分区键，没有 `saver` 就没有历史。排查手段：`agent.getCurrentState(config)` 看 `messages` 长度。

**坑 2：用普通 AgentHook 改 messages 导致重复。** `AgentHook` 返回的 Map 走默认合并策略，`messages` 是 `MessageIdStrategy`，同一 id 才去重；你返回的是"新的完整列表"，id 不同，于是历史翻倍。正确做法是用 `MessagesAgentHook` / `MessagesModelHook` + `UpdatePolicy.REPLACE`。源码注释里明确写了这个坑（`HooksExample.java` 的 `QueryEnhancementHook` 注释）。

**坑 3：只开并发不开同步包装。** `parallelToolExecution(true)` 对同步 `ToolCallback` 无效，需要同时 `wrapSyncToolsAsAsync(true)`。

**坑 4：以为 recursionLimit 会兜底。** 默认 `Integer.MAX_VALUE`。生产环境请显式配 `ModelCallLimitHook` 或 `ToolCallLimitHook`，并给 `CompileConfig` 一个合理的 `recursionLimit`。

**坑 5：加了拦截器却没工具，结果图里多了工具节点。** 见 2.4 的 `hasTools` 判定。如果你确实希望"只改 Prompt、不碰工具"，可以显式传一个"无工具"的配置，或接受多一个空转节点的开销（它不会被执行）。

**坑 6：同一个 Hook 类实例注册两次。** `hookNames.add(Hook.getFullHookName(hook))` 会失败并抛 "Duplicate hook instances found"。多实例请给不同 `getName()`。

**坑 7：instruction 与 messages 都为空。** 直接抛 "Either 'instruction' or 'includeContents' must be set for Agent."。作为子图节点复用时尤其容易遇到。

**坑 8：关掉了流式却还在用 stream 接口。** `_stream_` 元数据为 false 时，内部走非流式调用，`stream()` 依然能拿到节点输出，但拿不到增量 chunk，别把两者混为一谈。

**最佳实践清单：**

1. `name` 用"业务域 + 职责"，别用 `my_agent`，它会出现在日志、Hook 全名、Studio 里；
2. 生产环境显式设置 `toolCallLimits` 与 `recursionLimit`；
3. 单轮工具很多时，先评估 `ToolSelectionInterceptor`（第 08 章），而不是把 100 个工具全塞给模型；
4. 调试期打开 `enableLogging(true)`，上线关掉；
5. 只在需要"跨请求记忆"时开 saver，纯无状态场景别开，省一份存储。

## 十一、小结与延伸阅读

本章的要点可以压缩成五句话：

1. `ReactAgent` 是"装配器"，把 `AgentLlmNode`、`AgentToolNode`、Hook 节点拼成一张显式状态图；
2. `DefaultBuilder.build()` 的装配顺序决定了默认拦截器位置、工具去重、`hasTools` 判定等隐性行为；
3. `initGraph()` 里的四个锚点变量（entry / loopEntry / loopExit / exit）加 `canJumpTo()` 条件边，构成了 Hook 能"插队"和"改道"的基础；
4. ReAct 循环的路由是三级判断：`jump_to` → 消息类型 → toolCallId 对账；
5. `threadId` 只决定分区，状态能否留住取决于 `saver`；`config.context()` 与 `threadIdStateMap` 都是进程内、不持久化的。

接下来两章是本篇的"控制面"与"上下文面"：第 08 章讲 Hooks 与 Interceptors 如何在不改 Agent 主流程的前提下加入重试、回退、工具选择、技能、PII 脱敏；第 09 章讲上下文工程，也就是当对话变长、工具结果变大时，框架提供了哪几把"剪刀"。

**延伸阅读**

- 源码：`spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/`（`ReactAgent.java`、`Builder.java`、`DefaultBuilder.java`、`node/AgentLlmNode.java`、`node/AgentToolNode.java`）
- 图状态与常量：`spring-ai-alibaba-graph-core/src/main/java/com/alibaba/cloud/ai/graph/RunnableConfig.java`
- 示例：`examples/documentation/src/main/java/com/alibaba/cloud/ai/examples/documentation/framework/tutorials/AgentsExample.java`
- 官方站点：<https://java2ai.com>

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第06章-工具调用体系与内置工具/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第08章-Hooks与拦截器机制/" class="chapter-nav__next">下一章 →</a>
</div>
