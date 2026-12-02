---
layout: default
title: 第08章：Hooks 与拦截器机制
---

# 第08章：Hooks 与拦截器机制

## 本章导读

第 07 章我们看到，`ReactAgent` 把 ReAct 循环展开成一张状态图：`_AGENT_MODEL_` 与 `_AGENT_TOOL_` 交替执行。但真实业务里，你几乎一定需要在这条主流程上加东西：

- 调用模型前把消息压短一点；
- 模型调用失败了自动重试，或者换个模型再试；
- 工具报错了不要中断整轮，把错误文本回灌给模型；
- 工具太多时先让一个"小模型"挑几个再给主模型；
- 用户输入里有手机号、邮箱，落库前必须脱敏；
- 一次任务最多调 20 次模型，超了就停下来并给个说明。

这些需求如果都写进业务代码，Agent 会变成一坨 if-else。Spring AI Alibaba 把它们拆成两种扩展点：

| 扩展点 | 抽象 | 作用位置 | 能改什么 | 典型用途 |
| --- | --- | --- | --- | --- |
| **Hook** | `AgentHook` / `ModelHook` / `MessagesAgentHook` / `MessagesModelHook` | 图节点（Agent 级 / 模型级） | 图状态（`messages`、自定义键）、路由（`jump_to`）、键策略、可注入拦截器 | 消息压缩、调用限额、人工审批、技能加载、PII 检测 |
| **Interceptor** | `ModelInterceptor` / `ToolInterceptor` / `StreamingModelInterceptor` | 调用链（包裹模型调用 / 工具调用） | 请求对象、响应对象、执行次数（重试）、异常处理 | 重试、回退、工具选择、工具模拟、结果驱逐 |

一句话区分：**Hook 改"图怎么走"和"状态是什么"，Interceptor 改"这次调用怎么做"。**

本章按四个部分展开：Hook 的类型体系与执行位置、内置 Hook 逐个拆解、Interceptor 体系与内置实现、以及两者如何被合并进同一条链。所有类名、方法签名都来自仓库源码，路径会标在正文里。

## 一、Hook 的类型体系

### 1.1 Hook 接口：一个 Hook 能提供什么

`Hook` 接口（`spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/hook/Hook.java`）定义了一个 Hook 的全部能力面：

```java
public interface Hook extends Prioritized {
    String getName();
    void setAgentName(String agentName);
    String getAgentName();
    ReactAgent getAgent();
    void setAgent(ReactAgent agent);

    default List<ModelInterceptor> getModelInterceptors() { return List.of(); }
    default List<UnaryOperator<AssistantMessage>> getStreamingOutputFilters() { return List.of(); }
    default List<ToolInterceptor> getToolInterceptors() { return List.of(); }
    default List<ToolCallback> getTools() { return List.of(); }
    default List<JumpTo> canJumpTo() { return List.of(); }
    default Map<String, KeyStrategy> getKeyStrategys() { return Map.of(); }
    default HookPosition[] getHookPositions() { ... }

    static String getFullHookName(Hook hook) {
        return AGENT_HOOK_NAME_PREFIX + hook.getName();
    }
}
```

七个默认方法对应七种"增值方式"：

| 方法 | 作用 | 谁在用 |
| --- | --- | --- |
| `getModelInterceptors()` | 由 Hook 顺带提供模型拦截器 | `SkillsAgentHook` 返回 `SkillsInterceptor` |
| `getStreamingOutputFilters()` | 流式输出逐条过滤（整条 AssistantMessage 粒度） | `PIIDetectionHook` 用于输出脱敏 |
| `getToolInterceptors()` | 由 Hook 顺带提供工具拦截器 | 自定义 Hook |
| `getTools()` | 由 Hook 提供工具回调 | `SkillsAgentHook`、`TodoListInterceptor` 提供内置工具 |
| `canJumpTo()` | 声明可以跳转到哪些节点 | `ModelCallLimitHook` 声明 `JumpTo.end` |
| `getKeyStrategys()` | 声明自己写入的状态键该如何合并 | `InterruptionHook`、`HumanInTheLoopHook` |
| `getHookPositions()` | 声明自己在哪些位置执行 | 所有内置 Hook |

`getOrder()` 来自 `Prioritized`，语义是"值越小越先执行"（`Prioritized.HIGHEST_PRECEDENCE = Integer.MIN_VALUE`）。

### 1.2 四个位置与四个基类

`HookPosition` 枚举只有四个值（`.../agent/hook/HookPosition.java`）：

```text
BEFORE_AGENT  → 整个 Agent 循环开始前（一次）
AFTER_AGENT   → 整个 Agent 循环结束后（一次）
BEFORE_MODEL  → 每次模型调用前（每轮都跑）
AFTER_MODEL   → 每次模型调用后（每轮都跑）
```

而基类决定你能覆写什么：

| 基类 | 覆写方法 | 参数形态 | 返回值 | 位置默认值 |
| --- | --- | --- | --- | --- |
| `AgentHook` | `beforeAgent` / `afterAgent` | `(OverAllState, RunnableConfig)` | `CompletableFuture<Map<String, Object>>` | BEFORE_AGENT + AFTER_AGENT |
| `ModelHook` | `beforeModel` / `afterModel` | `(OverAllState, RunnableConfig)` | `CompletableFuture<Map<String, Object>>` | BEFORE_MODEL + AFTER_MODEL |
| `MessagesAgentHook` | `beforeAgent` / `afterAgent` | `(List<Message>, RunnableConfig)` | `AgentCommand` | 同 AgentHook |
| `MessagesModelHook` | `beforeModel` / `afterModel` | `(List<Message>, RunnableConfig)` | `AgentCommand` | 同 ModelHook |

"Messages 版"的价值在于**整体替换消息列表是安全的**。原因在上一章 3.4 讲过：`messages` 用 `MessageIdStrategy` 合并，普通 Hook 返回"新的完整列表"会被当成新增消息追加，而 `MessagesModelHook` 返回 `UpdatePolicy.REPLACE` 时，框架会把消息包成 `ReplaceAllWith`，实现真正的覆盖。

源码证据（`.../hook/messages/MessagesModelHook.java` 的 `BeforeModelAction`）：

```java
AgentCommand command = messagesModelHook.beforeModel(messages, config);
Map<String, Object> result = new HashMap<>();
if (command.getMessages() != null) {
    if (UpdatePolicy.REPLACE == command.getUpdatePolicy()) {
        result.put("messages", ReplaceAllWith.of(command.getMessages()));
    } else {
        result.put("messages", command.getMessages());
    }
}
if (command.getJumpTo() != null) {
    result.put("jump_to", command.getJumpTo().name());
}
```

### 1.3 AgentCommand：一次 Hook 决策的三个要素

`AgentCommand`（`.../hook/messages/AgentCommand.java`）就是"改消息 + 改路由"的载体：

```java
public class AgentCommand {
    private JumpTo jumpTo;
    private List<Message> messages;
    private UpdatePolicy updatePolicy;

    public AgentCommand(JumpTo jumpTo, List<Message> messages, UpdatePolicy updatePolicy) { ... }
    public AgentCommand(JumpTo jumpTo, List<Message> messages) { ... }
    public AgentCommand(List<Message> messages, UpdatePolicy updatePolicy) { ... }
    public AgentCommand(List<Message> messages) { ... }
}
```

`UpdatePolicy` 只有两个值：

| 值 | 语义 | 底层实现 |
| --- | --- | --- |
| `REPLACE` | 用返回的列表替换整个 `messages` | `ReplaceAllWith.of(...)` |
| `APPEND` | 只追加新增消息 | 直接返回列表，走 `MessageIdStrategy` 合并 |

### 1.4 位置声明的两套写法

`@HookPositions` 注解（`.../hook/HookPositions.java`）用于显式声明：

```java
@HookPositions({HookPosition.BEFORE_AGENT, HookPosition.AFTER_AGENT})
public class AuditAgentHook extends AgentHook { ... }
```

不写注解时按类型兜底：`AgentHook` 默认注册在 `BEFORE_AGENT` + `AFTER_AGENT`，`ModelHook` 默认注册在 `BEFORE_MODEL` + `AFTER_MODEL`。

**这里有个高频坑**：不写注解的 `AgentHook` 会在"前"和"后"各执行一次，很多人只覆写了 `beforeAgent`，却在日志里看到两次 Hook 节点名，以为框架重复执行了。要么写注解只声明一个位置，要么接受"前后各一个空实现"。

## 二、Hook 是怎么变成图节点的

`ReactAgent.initGraph()` 会给每个 Hook 按位置创建独立节点，命名规则是 `_AGENT_HOOK_` + `getName()` + 位置后缀：

```text
_AGENT_HOOK_<name>.before        ← AgentHook.beforeAgent
_AGENT_HOOK_<name>.after         ← AgentHook.afterAgent
_AGENT_HOOK_<name>.beforeModel   ← ModelHook.beforeModel / MessagesModelHook.beforeModelAction
_AGENT_HOOK_<name>.afterModel    ← ModelHook.afterModel  / MessagesModelHook.afterModelAction
```

排序规则（`filterHooksByPosition`）：先按 `getOrder()` 升序，再按注册顺序。因为 `Hook` 一定实现了 `Prioritized`（接口继承），所以实际上就是"全部按 order 升序"：

| Hook | order | 结果 |
| --- | --- | --- |
| `InstructionAgentHook` | `-100` | beforeAgent 阶段第一个执行 |
| 普通自定义 Hook | `0`（基类默认） | 按注册顺序 |
| `ToolCallLimitHook` | `Integer.MIN_VALUE` | afterModel 阶段**最后**执行 |

最后一行值得停一下。`AFTER_MODEL` 的链是**反序**连接的（`chainModelHookReverse`），所以 order 最小的 Hook 在"反序链"里反而排在最后执行。代码注释写得很清楚：`AFTER_MODEL runs in reverse priority, after approval has settled denied calls.` 也就是说 `ToolCallLimitHook` 必须等人工审批的结果落定后，才知道"到底有几个工具真的要被算进配额"。

执行顺序可以画成这样（两个 beforeModel Hook A(order 0)、B(order 10)，一个 afterModel Hook）：

```text
BEFORE_MODEL：A.beforeModel → B.beforeModel → _AGENT_MODEL_
AFTER_MODEL ：_AGENT_MODEL_ → (order 大的先) ... → (order 小的后)
```

## 三、内置 Hook 逐个拆解

源码目录：`spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/hook/`。下面按"最常用"到"特定场景"排列。

### 3.1 InstructionAgentHook：每轮注入指令

- 位置：`BEFORE_AGENT`，order `-100`
- 基类：`MessagesAgentHook`
- 它做什么：读 `getAgent().instruction()`，非空时构造 `AgentInstructionMessage` 追加到消息末尾，返回 `AgentCommand(newMessages)`（APPEND 语义）
- 什么时候生效：`ReactAgent.initGraph()` 自动注入，你不需要手动加；自己再加一个会触发重名校验

设计意图写在类注释里：让 `ReactAgent` 作为子图节点复用时，instruction 不会在子图适配器里被重复添加。

### 3.2 SummarizationHook：按 token 阈值做对话摘要

- 位置：`BEFORE_MODEL`
- 基类：`MessagesModelHook`
- 触发条件：`tokenCounter.countTokens(messages) >= maxTokensBeforeSummary`

Builder 参数（`.../hook/summarization/SummarizationHook.java`）：

| 方法 | 说明 |
| --- | --- |
| `model(ChatModel)` | 用来生成摘要的模型（建议用便宜的小模型） |
| `maxTokensBeforeSummary(Integer)` | 触发阈值；传 null 表示关闭摘要 |
| `messagesToKeep(int)` | 保留最近多少条不摘要 |
| `summaryPrompt(String)` | 摘要提示词模板（含一个 %s 占位） |
| `summaryPrefix(String)` | 摘要消息的前缀，默认带"Summary of earlier conversation"语义 |
| `tokenCounter(TokenCounter)` | 自定义 token 估算，默认 `TokenCounter.approximateMsgCounter()`（4 字符 ≈ 1 token） |
| `keepFirstUserMessage(boolean)` | 是否保留第一条用户消息（通常要保留，它是任务目标） |

`beforeModel` 的核心逻辑值得抄下来，因为它解决了一个真实问题——**不能把 tool call 和 tool response 从中间切断**：

```java
int cutoffIndex = findSafeCutoff(previousMessages);
// findSafeCutoff：从"倒数第 messagesToKeep 条"往前找，
// 遇到带 toolCalls 的 AssistantMessage 就整体跨过它的所有 ToolResponseMessage，
// 跨过边界则把切点前移到该 AssistantMessage，保证成对消息不被拆开

SystemMessage summaryMessage = new SystemMessage(summaryPrefix + "\n" + summary);
List<Message> newMessages = new ArrayList<>();
if (firstUserMessage != null) { newMessages.add(firstUserMessage); }
newMessages.add(summaryMessage);
newMessages.addAll(recentMessages);
return new AgentCommand(newMessages, UpdatePolicy.REPLACE);
```

另外注意 `createSummary` 里的容错：摘要模型抛 `RuntimeException` 时只记 warn，返回 null，Hook 退化成"不修改消息"。这种"增强失败不影响主流程"的写法，值得在你自己的 Hook 里照做。

用法示例：

```java
SummarizationHook summarization = SummarizationHook.builder()
        .model(summaryModel)              // 建议 qwen-turbo 这类快模型
        .maxTokensBeforeSummary(4000)
        .messagesToKeep(20)
        .keepFirstUserMessage(true)
        .build();

ReactAgent agent = ReactAgent.builder()
        .name("long_chat_agent")
        .model(chatModel)
        .hooks(summarization)
        .saver(new MemorySaver())
        .build();
```

### 3.3 ModelCallLimitHook：限制模型调用次数

- 位置：`BEFORE_MODEL` + `AFTER_MODEL`
- 基类：`ModelHook`
- 计数器存在哪：`RunnableConfig.context()`，键名 `__model_call_limit_thread_count__` / `__model_call_limit_run_count__`

Builder：

| 方法 | 说明 |
| --- | --- |
| `threadLimit(Integer)` | 整个 thread 生命周期内的模型调用上限 |
| `runLimit(Integer)` | 单次执行（一次 `invoke`/`call`）内的上限 |
| `exitBehavior(ExitBehavior)` | `END`（默认）或 `ERROR` |

两个行为差异很关键：

| exitBehavior | 超限时 | 你拿到什么 |
| --- | --- | --- |
| `END`（默认） | 写一条 AssistantMessage 说明"limits exceeded"，并设置 `jump_to = JumpTo.end` | 正常返回，answer 是那条说明 |
| `ERROR` | 抛 `ModelCallLimitExceededException` | 异常里带 `threadCount`/`runCount`/`threadLimit`/`runLimit` |

`END` 模式必须有 `canJumpTo()` 支持，源码里：

```java
@Override
public List<JumpTo> canJumpTo() {
    if (exitBehavior == ExitBehavior.END) { return List.of(JumpTo.end); }
    return List.of();
}
```

这就是第 07 章讲的"条件边 + jump_to"的实际收益：Hook 不需要知道图长什么样，只要声明"我能跳"，框架就会给这条边装路由器。

注意 `threadLimit` 依赖 `context()`，而 `context()` 是**单次执行**的 Map。严格说 `threadLimit` 在多次 `invoke` 之间并不累计（除非你的调用方复用同一个 `RunnableConfig`）；把它当"单次执行的保险丝"用是可靠的，当"跨会话配额"用则需要自己落库。

### 3.4 ToolCallLimitHook：限制工具调用次数

- 位置：`BEFORE_MODEL` + `AFTER_MODEL`
- 基类：`ModelHook`
- 计数器存在哪：`OverAllState`，键名 `__tool_call_limit_thread_count__` + agentName + Hook 名，所以**会随 checkpoint 持久化**

Builder：

| 方法 | 说明 |
| --- | --- |
| `toolName(String)` | 只统计某个工具；不传则统计全部 |
| `threadLimit(Integer)` | 累计上限 |
| `runLimit(Integer)` | 单次执行上限 |
| `exitBehavior(ExitBehavior)` | `END` / `ERROR` |

它和 `ModelCallLimitHook` 最大的区别是**超限后不是简单结束**，而是把超出配额的调用"就地拒绝"：

1. 在 `afterModel` 里找出本批 tool call 中还未落地（未 settled）的部分；
2. 计算 `proposed = 已有 + 本批`，超过上限就构造 `ToolResultPart(isError = true)`，内容是"limits exceeded"；
3. 把这些错误结果按 call 顺序组装成 `ToolResponseMessage` 回写；
4. 同时追加一条 AssistantMessage 说明，并 `jump_to = end`；
5. 如果 Agent 配了 `outputKey`，还会把这条 AssistantMessage 写进 `outputKey`，保证 `call(...)` 能取到。

这套动作意味着：**模型感知到"这个工具被限流了"，而不是整轮莫名结束**。对 Agent 的可解释性更友好。

用法：

```java
// 单个工具最多 5 次，整轮所有工具合计最多 20 次
ToolCallLimitHook limit = ToolCallLimitHook.builder()
        .threadLimit(5)
        .runLimit(20)
        .exitBehavior(ToolCallLimitHook.ExitBehavior.END)
        .build();
```

### 3.5 PIIDetectionHook：输入输出脱敏

- 位置：`BEFORE_MODEL` + `AFTER_MODEL`
- 基类：`MessagesModelHook`（所以是"整表替换"语义）
- 额外能力：`getStreamingOutputFilters()`，流式输出也能过滤

Builder 参数：

| 方法 | 默认 | 说明 |
| --- | --- | --- |
| `piiType(PIIType)` | 无 | `EMAIL`、`CREDIT_CARD`、`IP`、`MAC_ADDRESS`、`URL` |
| `strategy(RedactionStrategy)` | 无 | `REDACT`（替换成占位）、`MASK`（部分掩码）、`BLOCK`（直接抛异常） |
| `detector(PIIDetector)` | 按 type 选内置 | 自定义正则检测器 |
| `applyToInput(boolean)` | false | 处理 UserMessage |
| `applyToOutput(boolean)` | false | 处理 AssistantMessage |
| `applyToToolResults(boolean)` | false | 处理 ToolResponseMessage |

内置检测器工厂在 `PIIDetectors`：`emailDetector()`、`creditCardDetector()`、`ipDetector()`、`macAddressDetector()`、`urlDetector()`，以及通用的 `regexDetector(String type, String pattern)`。

三个策略的差异：

```java
// REDACT：把命中片段换成固定占位
PIIDetectionHook redact = PIIDetectionHook.builder()
        .piiType(PIIType.EMAIL)
        .strategy(RedactionStrategy.REDACT)
        .applyToInput(true)
        .applyToOutput(true)
        .applyToToolResults(true)
        .build();

// MASK：保留部分字符，可读性更好
PIIDetectionHook mask = PIIDetectionHook.builder()
        .piiType(PIIType.CREDIT_CARD)
        .strategy(RedactionStrategy.MASK)
        .applyToToolResults(true)
        .build();

// BLOCK：命中直接抛 PIIDetectionException（带 piiType 与 matches）
PIIDetectionHook block = PIIDetectionHook.builder()
        .piiType(PIIType.IP)
        .strategy(RedactionStrategy.BLOCK)
        .applyToInput(true)
        .build();
```

`BLOCK` 策略需要你在全局异常处理里接住 `PIIDetectionException`（`.../hook/pii/PIIDetectionException.java`），它暴露 `getPiiType()` 与 `getMatches()`，方便审计。另一个细节：`afterModelStateUpdates` 会把脱敏后的文本同步写回 `outputKey`，所以用了 `outputKey` 的场景也不会漏。

### 3.6 其余内置 Hook 速览

| Hook | 位置 | 一句话说明 |
| --- | --- | --- |
| `HumanInTheLoopHook` | AFTER_MODEL | 工具级人工审批，`approvalOn(toolName, ToolConfig)` 声明哪些工具要确认；默认会为所有带工具的 Agent 注入一个"无事可做"的实例 |
| `InterruptionHook` | BEFORE_MODEL | 消费 `threadIdStateMap` 里的 `INTERRUPTION_FEEDBACK`，把外部打断转成消息注入 |
| `SkillsAgentHook` | BEFORE_AGENT | 加载技能注册表，把技能注册为工具/提示，并通过 `getModelInterceptors()` 返回 `SkillsInterceptor` |
| `ReturnDirectModelHook` | BEFORE_MODEL | 让标记为"直接返回"的工具结果成为最终答案 |
| `ShellToolAgentHook` | BEFORE_AGENT/AFTER_AGENT | 实现 `ToolInjection`，为 Shell 工具做准备与清理 |

人工审批与权限的完整用法放在第 11 章，这里只需要知道：**它们也是 Hook**，所以和本章其他 Hook 共享同一套排序、跳转、键策略机制。

## 四、自定义 Hook：三个可直接抄的模板

### 4.1 计时与审计（AgentHook）

```java
package com.example.hooks;

import com.alibaba.cloud.ai.graph.OverAllState;
import com.alibaba.cloud.ai.graph.RunnableConfig;
import com.alibaba.cloud.ai.graph.agent.hook.AgentHook;
import com.alibaba.cloud.ai.graph.agent.hook.HookPosition;
import com.alibaba.cloud.ai.graph.agent.hook.HookPositions;

import java.util.Map;
import java.util.concurrent.CompletableFuture;

@HookPositions({HookPosition.BEFORE_AGENT, HookPosition.AFTER_AGENT})
public class AuditAgentHook extends AgentHook {

    private static final String START_KEY = "_audit_start_at";

    @Override
    public String getName() {
        return "audit_agent_hook";          // 必须全局唯一，会成为节点名一部分
    }

    @Override
    public CompletableFuture<Map<String, Object>> beforeAgent(OverAllState state, RunnableConfig config) {
        // 只写自定义键，别碰 messages
        return CompletableFuture.completedFuture(Map.of(START_KEY, System.currentTimeMillis()));
    }

    @Override
    public CompletableFuture<Map<String, Object>> afterAgent(OverAllState state, RunnableConfig config) {
        long start = state.value(START_KEY).map(v -> (Long) v).orElse(System.currentTimeMillis());
        long cost = System.currentTimeMillis() - start;
        // 真实项目里换成 metrics / 审计日志
        System.out.println("agent " + getAgentName() + " cost " + cost + " ms");
        return CompletableFuture.completedFuture(Map.of());
    }
}
```

要点：

- 自定义键要配 `getKeyStrategys()`，否则多个 Hook 写同名键的行为不好预测（默认是覆盖还是追加取决于 `OverAllState` 的默认策略）。`START_KEY` 这种"只写一次、后读"的键，建议显式声明 `ReplaceStrategy`；
- 返回 `Map.of(...)` 是增量更新，不是全量替换；
- `getAgentName()` 由框架在 `initGraph()` 里注入。

### 4.2 消息修剪（MessagesModelHook）

```java
@HookPositions({HookPosition.BEFORE_MODEL})
public class MessageTrimmingHook extends MessagesModelHook {

    private static final int MAX_MESSAGES = 12;

    @Override
    public String getName() {
        return "message_trimming";
    }

    @Override
    public AgentCommand beforeModel(List<Message> previousMessages, RunnableConfig config) {
        if (previousMessages.size() <= MAX_MESSAGES) {
            return new AgentCommand(previousMessages);           // APPEND 语义，等于不变
        }
        int from = previousMessages.size() - MAX_MESSAGES;
        // 关键：不要从 tool call / tool response 中间切
        from = adjustToSafeIndex(previousMessages, from);
        List<Message> trimmed = new ArrayList<>(previousMessages.subList(from, previousMessages.size()));
        return new AgentCommand(trimmed, UpdatePolicy.REPLACE);  // 整体替换
    }

    private int adjustToSafeIndex(List<Message> messages, int from) {
        // 如果切点落在 ToolResponseMessage 上，往前退到对应的 AssistantMessage
        while (from > 0 && messages.get(from) instanceof ToolResponseMessage) {
            from--;
        }
        return from;
    }
}
```

### 4.3 允许跳转的 Hook（带路由控制）

```java
@HookPositions({HookPosition.AFTER_MODEL})
public class BudgetGuardHook extends MessagesModelHook {

    private final int maxAssistantMessages;

    public BudgetGuardHook(int maxAssistantMessages) {
        this.maxAssistantMessages = maxAssistantMessages;
    }

    @Override
    public String getName() {
        return "budget_guard";
    }

    @Override
    public List<JumpTo> canJumpTo() {
        return List.of(JumpTo.end);          // 声明：我可能会跳到 END
    }

    @Override
    public AgentCommand afterModel(List<Message> previousMessages, RunnableConfig config) {
        long assistantCount = previousMessages.stream().filter(AssistantMessage.class::isInstance).count();
        if (assistantCount > maxAssistantMessages) {
            // jumpTo + 说明消息，一步到位
            return new AgentCommand(JumpTo.end, List.of());
        }
        return new AgentCommand(previousMessages);
    }
}
```

注意 `canJumpTo()` 的返回值直接决定图里这条边是 `addEdge` 还是 `addConditionalEdges`。不声明就写 `jump_to` 会被静默忽略——这是调试"为什么我的 Hook 没停下来"的第一排查点。

## 五、Interceptor 体系

### 5.1 三种拦截器

| 抽象 | 方法 | 包裹什么 | 能做的事 |
| --- | --- | --- | --- |
| `ModelInterceptor` | `interceptModel(ModelRequest, ModelCallHandler)` → `ModelResponse` | 一次模型调用 | 改请求、重试、回退、缓存、日志 |
| `ToolInterceptor` | `interceptToolCall(ToolCallRequest, ToolCallHandler)` → `ToolCallResponse` | 一次工具执行 | 重试、模拟、错误封装、结果驱逐 |
| `StreamingModelInterceptor` | `beforeStreamCall` / `onStreamChunk` / `afterStreamComplete` / `onStreamError` | 流式 chunk | 逐 chunk 过滤/改写 |

`ModelInterceptor` 还可以提供工具：

```java
public abstract class ModelInterceptor implements Interceptor {
    public abstract ModelResponse interceptModel(ModelRequest request, ModelCallHandler handler);
    public List<ToolCallback> getTools() { return Collections.emptyList(); }
}
```

`getTools()` 提供的工具会在 `DefaultBuilder.gatherLocalTools()` 里被合并进 Agent 的工具列表——这就是 `TodoListInterceptor`、`SkillsInterceptor` 能给 Agent "凭空"加工具的原因。

### 5.2 链的组合顺序（很重要）

`InterceptorChain.chainModelInterceptors(interceptors, baseHandler)` 的注释写得很清楚：

```text
interceptors[0] → interceptors[1] → ... → baseHandler
第一个拦截器是最外层
```

反序组装（`for (int i = size - 1; i >= 0; i--)`）实现这一点。这条规则直接影响你的配置顺序：

| 你想实现的效果 | 正确顺序 |
| --- | --- |
| 重试要能把"回退 + 调用"整体重试一遍 | 重试放外层（先注册） |
| 日志要统计所有重试（包括失败尝试） | 日志放最外层 |
| 上下文编辑只作用于最终发给模型的消息 | 编辑放在重试内层、模型最外层 |
| 默认消息清洗必须最后执行 | `AssistantMessageSanitizerInterceptor` 由框架追加到链尾 |

**流式拦截器顺序相反**。`applyStreamingInterceptors` 的 javadoc 明确写了：第一个注册的拦截器是**最内层**（最先看到原始 chunk）。原因是 chunk 级处理通常希望"先看到模型原始输出"，再被后续拦截器加工。写流式过滤时别套用同步链的直觉。

### 5.3 ModelRequest 与 ModelResponse

`ModelRequest` 是拦截器的输入契约（`.../interceptor/ModelRequest.java`），常用字段：

| 方法 | 说明 |
| --- | --- |
| `getMessages()` | 当前消息列表 |
| `getSystemMessage()` | 系统消息 |
| `getOptions()` | `ToolCallingChatOptions`，可 mutate |
| `getModelTarget()` | 当前模型目标（多模型路由时用） |
| `getTools()` / `getToolDescriptions()` | 本次可用工具名与描述 |
| `getDynamicToolCallbacks()` | 动态工具回调 |
| `getContext()` | 业务上下文（`state.data()` + `config.metadata()`） |

改请求的标准写法是"以旧建新"：

```java
ModelRequest modified = ModelRequest.builder(request)
        .systemMessage(new SystemMessage(enhancedPrompt))
        .messages(newMessages)
        .build();
return handler.call(modified);
```

不要在拦截器里直接改 `request.getMessages()` 返回的列表——它可能是不可变视图。

## 六、内置 Interceptor 逐个拆解

### 6.1 ModelRetryInterceptor：模型调用重试

Builder（`.../interceptor/modelretry/ModelRetryInterceptor.java`）：

| 方法 | 说明 |
| --- | --- |
| `maxAttempts(int)` | 总尝试次数（含首次） |
| `initialDelay(long)` / `maxDelay(long)` | 初始与最大退避毫秒 |
| `backoffMultiplier(double)` | 指数退避倍数 |
| `retryableExceptionPredicate(Predicate<Exception>)` | 自定义可重试判定 |

两个实现细节值得知道：

1. 它既能处理"抛异常"，也能处理"模型返回以 `Exception:` 开头的文本"（`AgentLlmNode` 会把某些模型层异常转成文本消息），两条路径都会按退避重试；
2. `ContextWindowExceededException` 会被**直接抛出、不重试**——因为重试同样会超上下文，正确解法是压缩上下文或换大窗口模型（配 `ModelFallbackInterceptor`）。

```java
ModelRetryInterceptor retry = ModelRetryInterceptor.builder()
        .maxAttempts(3)
        .initialDelay(500)
        .maxDelay(5000)
        .backoffMultiplier(2.0)
        .build();
```

### 6.2 ModelFallbackInterceptor：模型回退

| 方法 | 说明 |
| --- | --- |
| `addFallbackModel(ChatModel)` | 追加一个回退模型 |
| `addFallbackModel(ChatModel, ContextWindowPolicy)` | 追加回退模型并给它单独的输入预算 |
| `fallbackModels(List<ChatModel>)` | 批量设置 |

它的跳过策略很聪明：

- 如果当前请求已经在该模型上，跳过它（避免原地重试）；
- 如果失败原因是 `ContextWindowExceededException` 且该回退模型**没有**配 `ContextWindowPolicy`，也跳过——因为换模型但预算不变，照样超；
- 流式响应会 `watchStream`：**只要已经吐出过 chunk 就不回退**（回退会造成内容错乱），没吐过才切换。

```java
ModelFallbackInterceptor fallback = ModelFallbackInterceptor.builder()
        .addFallbackModel(backupModel)                                   // 普通回退
        .addFallbackModel(wideContextModel, widePolicy)                  // 能处理长上下文的回退
        .build();
```

### 6.3 ToolRetryInterceptor：工具执行重试

| 方法 | 说明 |
| --- | --- |
| `maxAttempts(int)` / `maxRetries(int)` | 总尝试次数 / 重试次数（两个都提供，注意语义差别） |
| `toolName(String)` / `toolNames(Set<String>)` | 只对指定工具生效 |
| `retryOn(Class...)` / `retryOn(Predicate<Exception>)` | 可重试异常 |
| `onFailure(OnFailureBehavior)` | `RAISE`（抛异常）或 `RETURN_MESSAGE`（把错误文本作为工具结果） |
| `errorFormatter(Function<Exception, String>)` | 自定义错误文本 |
| `backoffFactor(double)` / `initialDelay(long)` / `maxDelay(long)` / `jitter(boolean)` | 退避与抖动 |

`maxAttempts` **包含首次调用**（源码注释：`maxAttempts counts the initial call plus retries and is always >= 1`）。另外它把"非 SUCCESS 状态"也当成失败来处理，所以工具返回 `ToolCallResponse.error(...)` 同样会触发重试。

生产中推荐组合：

```java
ToolRetryInterceptor toolRetry = ToolRetryInterceptor.builder()
        .maxAttempts(3)
        .toolNames(Set.of("queryOrderStatus", "callPaymentApi"))
        .retryOn(java.net.SocketTimeoutException.class, java.io.IOException.class)
        .onFailure(ToolRetryInterceptor.OnFailureBehavior.RETURN_MESSAGE)
        .backoffFactor(2.0)
        .initialDelay(300)
        .maxDelay(2000)
        .jitter(true)
        .build();
```

`RETURN_MESSAGE` 的意义：模型看到"这个工具失败了，原因是超时"，可以自己决定换参数重试或改用别的工具，而不是整轮崩掉。

### 6.4 ToolSelectionInterceptor：先选工具再调用

当工具有几十个时，把所有 schema 塞给模型既贵又容易选错。这个拦截器的做法是：用一个（通常更便宜的）模型先选出 Top-N 工具，再构造只含这些工具的请求。

| 方法 | 说明 |
| --- | --- |
| `selectionModel(ChatModel)` | 选择用的模型 |
| `systemPrompt(String)` | 自定义选择提示 |
| `maxTools(int)` | 最多选几个 |
| `maxToolSchemaTokens(int)` | schema token 预算，超了就触发选择 |
| `alwaysInclude(String...)` / `alwaysInclude(Set)` | 永远保留的工具 |
| `maxSelectionRetries(int)` | 选择失败重试次数 |
| `onSelectionFailure(FailureBehavior)` | `USE_AVAILABLE`（全给）或 `REQUIRED_ONLY`（只给 alwaysInclude） |

```java
ToolSelectionInterceptor selector = ToolSelectionInterceptor.builder()
        .selectionModel(smallModel)          // 用便宜模型做筛选
        .maxTools(3)
        .alwaysInclude("get_weather")        // 关键工具永远在
        .build();

ReactAgent agent = ReactAgent.builder()
        .name("travel_assistant")
        .model(chatModel)
        .methodTools(new TravelTools())
        .interceptors(selector)
        .build();
```

示例来源：`examples/documentation/src/main/java/com/alibaba/cloud/ai/examples/documentation/framework/advanced/toolselection/ToolSelectionExample.java`。

### 6.5 SkillsInterceptor：技能注入

`SkillsInterceptor` 通常不直接 new，而是通过 `SkillsAgentHook` 拿到（`hook.getModelInterceptors()`）。它的行为分两种模式：

| 模式 | 行为 |
| --- | --- |
| 预加载（默认） | 把注册表里所有技能的描述拼进 system prompt，技能工具一次性给全 |
| 按需（`onDemand`） | prompt 里只放"用 search_skills 找技能、read_skill 读技能"的说明，真正读过的技能才注入对应工具，且工具按页返回以控制长度 |

按需模式的收益在工具很多的场景非常明显：初始 prompt 小、工具少、上下文可控。第 09 章会把它和 `DeferredToolCatalog` 一起讲。

### 6.6 其余内置 Interceptor 速览

| Interceptor | 类型 | 一句话说明 |
| --- | --- | --- |
| `AssistantMessageSanitizerInterceptor` | Model | 默认注册、链尾执行，把 `text == null` 且带 tool call 的 AssistantMessage 规范化，兼容严格的厂商后端 |
| `ContextEditingInterceptor` | Model | 上下文超阈值时清理旧工具结果，第 09 章详述 |
| `ToolErrorInterceptor` | Tool | 把工具异常统一转成错误 `ToolCallResponse` |
| `ToolEmulatorInterceptor` | Tool | 用模型"模拟"工具返回，用于没有真实后端时的联调 |
| `TodoListInterceptor` | Model | 注入待办清单工具与提示，做 Planning |
| `LargeResultEvictionInterceptor` | Tool | 超大工具结果落盘，只回传摘要与文件路径，第 09 章详述 |
| `FilesystemInterceptor` | Tool | 提供受限文件系统工具（`readOnly`、自定义工具描述等） |
| `SubAgentInterceptor` | Tool | 子 Agent 委派（第 16 章） |
| `PatchToolCallsInterceptor` | Tool | 修正模型生成的"不合法 tool call" |

## 七、合并、选型与执行顺序

Hook 可以顺带提供拦截器，Agent 自己也配了拦截器，两者最终会合并进同一个链。合并逻辑在 `ReactAgent.collectAndMergeModelInterceptors()` / `collectAndMergeToolInterceptors()`：

1. **Agent 自己配的优先**：先放 `this.modelInterceptors`，并记录名字；
2. **按 Hook 注册顺序遍历**，把 `hook.getModelInterceptors()` 里名字未出现过的追加进去；
3. **同名跳过并打日志**：`Skipping model interceptor 'x' from hook 'y' because an interceptor with the same name already exists`；
4. **一个特例**：`SkillsInterceptor` 在 `onDemand` 模式下会被插到第一个 `ToolSelectionInterceptor` **之前**。原因很直白——先让技能相关工具参与选择，再让选择器裁掉多余工具；顺序反了，技能工具就被裁没了。

合并后的链按"第一个最外层"组合，链尾是模型调用本身。

一张时序图概括一次带 Hook 与拦截器的模型调用：

```text
beforeModel Hook 链（按 order 升序）
   ↓ 写状态/改 messages/jump_to
ModelInterceptor 链（第一个最外层）
   ├─ ModelRetryInterceptor（外层）
   │    ├─ ModelFallbackInterceptor
   │    │    ├─ ContextEditingInterceptor
   │    │    │    ├─ ToolSelectionInterceptor
   │    │    │    │    ├─ SkillsInterceptor（按需）
   │    │    │    │    │    └─ AssistantMessageSanitizerInterceptor（最内层）
   │    │    │    │    │         └── 真正调用模型
   ↓
afterModel Hook 链（按 order 反序）
```

## 八、完整可运行示例

下面这份配置把本章讲的东西串成一个"可上生产的最小组合"。

```java
package com.example.hooks;

import com.alibaba.cloud.ai.graph.agent.ReactAgent;
import com.alibaba.cloud.ai.graph.agent.hook.modelcalllimit.ModelCallLimitHook;
import com.alibaba.cloud.ai.graph.agent.hook.pii.PIIDetectionHook;
import com.alibaba.cloud.ai.graph.agent.hook.pii.PIIType;
import com.alibaba.cloud.ai.graph.agent.hook.pii.RedactionStrategy;
import com.alibaba.cloud.ai.graph.agent.hook.summarization.SummarizationHook;
import com.alibaba.cloud.ai.graph.agent.hook.toolcalllimit.ToolCallLimitHook;
import com.alibaba.cloud.ai.graph.agent.interceptor.modelfallback.ModelFallbackInterceptor;
import com.alibaba.cloud.ai.graph.agent.interceptor.modelretry.ModelRetryInterceptor;
import com.alibaba.cloud.ai.graph.agent.interceptor.toolretry.ToolRetryInterceptor;
import com.alibaba.cloud.ai.graph.agent.interceptor.toolselection.ToolSelectionInterceptor;
import com.alibaba.cloud.ai.graph.checkpoint.savers.MemorySaver;

import org.springframework.ai.chat.model.ChatModel;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import java.time.Duration;
import java.util.Set;

@Configuration
public class ProductionAgentConfig {

    @Bean
    public ReactAgent productionAgent(ChatModel chatModel,
                                      ChatModel smallModel,
                                      ChatModel backupModel,
                                      ChatModel summaryModel) {

        // 1) 上下文与限额类 Hook
        SummarizationHook summarization = SummarizationHook.builder()
                .model(summaryModel)
                .maxTokensBeforeSummary(6000)
                .messagesToKeep(16)
                .keepFirstUserMessage(true)
                .build();

        ModelCallLimitHook modelLimit = ModelCallLimitHook.builder()
                .runLimit(12)
                .exitBehavior(ModelCallLimitHook.ExitBehavior.END)
                .build();

        ToolCallLimitHook toolLimit = ToolCallLimitHook.builder()
                .runLimit(20)
                .exitBehavior(ToolCallLimitHook.ExitBehavior.END)
                .build();

        // 2) 合规类 Hook
        PIIDetectionHook pii = PIIDetectionHook.builder()
                .piiType(PIIType.EMAIL)
                .strategy(RedactionStrategy.REDACT)
                .applyToInput(true)
                .applyToOutput(true)
                .applyToToolResults(true)
                .build();

        // 3) 稳定性类 Interceptor
        ModelRetryInterceptor retry = ModelRetryInterceptor.builder()
                .maxAttempts(3)
                .initialDelay(500)
                .backoffMultiplier(2.0)
                .maxDelay(4000)
                .build();

        ModelFallbackInterceptor fallback = ModelFallbackInterceptor.builder()
                .addFallbackModel(backupModel)
                .build();

        ToolRetryInterceptor toolRetry = ToolRetryInterceptor.builder()
                .maxAttempts(2)
                .retryOn(java.net.SocketTimeoutException.class)
                .onFailure(ToolRetryInterceptor.OnFailureBehavior.RETURN_MESSAGE)
                .build();

        // 4) 成本类 Interceptor
        ToolSelectionInterceptor selector = ToolSelectionInterceptor.builder()
                .selectionModel(smallModel)
                .maxTools(4)
                .alwaysInclude("queryOrderStatus")
                .build();

        return ReactAgent.builder()
                .name("production_agent")
                .model(chatModel)
                .systemPrompt("你是一名严谨的电商客服，回答前先确认事实。")
                .methodTools(new OrderTools())
                .saver(new MemorySaver())
                // 注意顺序：retry 在外，fallback 在内，selector 更内
                .interceptors(retry, fallback, selector, toolRetry)
                .hooks(summarization, modelLimit, toolLimit, pii)
                .toolExecutionTimeout(Duration.ofSeconds(30))
                .enableLogging(true)
                .build();
    }
}
```

几条配置经验：

1. **Hook 的注册顺序不等于执行顺序**，执行顺序由 `getOrder()` 决定；但**同名 Hook 会报错**，所以自定义 Hook 一定要起唯一的 `getName()`。
2. **Interceptor 的注册顺序就是嵌套顺序**，第一个最外层。重试类放在最外面，才能覆盖"回退失败再重试"。
3. **限额用 END 而不是 ERROR**：Agent 场景多数希望"优雅收尾并给出说明"，而不是抛异常让上层 500。
4. **PII 的 `applyToToolResults` 建议开**：工具返回里最容易夹带手机号、地址。

### 8.1 选型决策：这个需求该写 Hook 还是 Interceptor

拿不准的时候，按下面四个问题依次问自己：

```text
Q1 我需要在"模型调用之间"保留状态、并让后续轮次看到吗？
   ├── 是 → Hook（只有 Hook 能写 OverAllState / checkpoint）
   └── 否 ↓
Q2 我需要"图走另一条路"（提前结束、跳去工具、跳回模型）吗？
   ├── 是 → Hook + canJumpTo() + jump_to
   └── 否 ↓
Q3 我只需要"把这一次调用做得更稳/更省/更安全"吗？
   ├── 是 → Interceptor
   └── 否 ↓
Q4 我要包裹的是模型调用还是工具执行？
   ├── 模型 → ModelInterceptor（或 StreamingModelInterceptor）
   └── 工具 → ToolInterceptor
```

几个典型判断示例：

| 需求 | 正确选择 | 为什么不是另一个 |
| --- | --- | --- |
| 统计整个会话花了多少 token 并累计到会话状态 | Hook | Interceptor 拿不到持久化状态 |
| 某次工具调用超时重试 | ToolInterceptor | Hook 管不到单次工具执行 |
| 命中敏感词就终止整轮 | Hook（jump_to=end）或 PII BLOCK | ToolInterceptor 只能改工具结果 |
| 把超长工具结果落盘并回传摘要 | ToolInterceptor | 它需要看到工具返回值本身 |
| 每轮开始前把"当前时间/用户画像"注入 system prompt | Hook（beforeModel）或 ModelInterceptor | 两者都行；需要落状态选 Hook，纯请求增强选 Interceptor |
| 模型 A 失败换模型 B | ModelInterceptor | Hook 无法包裹单次模型调用 |

一条实用经验：**先在 Interceptor 里做能做的事，只有确实需要改图状态时才升级成 Hook。** 因为 Interceptor 不参与图层编排，写错影响面小、调试成本低。

### 8.2 多个 Hook 的协作与冲突

一个 Agent 上挂 4~6 个 Hook 是常态。它们共享同一份 `OverAllState`，因此要注意三类冲突：

**冲突一：都改 messages。** 后执行的 Hook 看到的是前一个改完的结果。顺序由 `getOrder()` 决定，所以"压缩"必须早于"注入"——否则注入的上下文可能被压缩掉。经验排序：

```text
BEFORE_MODEL（order 升序）
  1. 注入类（把外部数据写进消息）        order = 0
  2. 修剪/压缩类（Summarization）        order = 50
  3. 合规类（PII 脱敏）                  order = 80
  4. 限额类（只读计数、最后决策）         order = 90
```

`SummarizationHook`、`PIIDetectionHook` 都没覆写 `getOrder()`，默认都是 0，也就是"按注册顺序"。如果你的 Agent 同时用了它们，**注册顺序就变成了执行顺序**：想让脱敏在压缩之后发生，就把 PII 放在后面注册。

**冲突二：都写同一个自定义键。** 默认策略是覆盖，后写赢。要累计（比如"本轮触发了几次护栏"）请实现 `getKeyStrategys()` 返回 `AppendStrategy`，或者用一个 `AtomicInteger` 放在 `config.context()` 里。

**冲突三：都声明 `jump_to`。** 单键覆盖，后写赢。需要仲裁就合并进一个 Hook。

### 8.3 与 Graph Core 的关系

本章所有 Hook 最终都编译成 `StateGraph` 的节点，所以它们也遵循 Graph Core 的通用规则：

- 节点抛异常会中断整张图，除非用 `CompileConfig` 的容错能力或自己 try-catch；
- `jump_to` 的跳转目标必须在 `canJumpTo()` 声明的集合内，否则条件边的 `Map` 里没有对应目标，图会报"目标不可达"；
- Hook 节点同样受 `recursionLimit` 约束；
- 想在图层面统一加横切（日志、观测），用 `CompileConfig.withLifecycleListener(...)`，而不是再加一个 Hook——前者不占 agent 语义，后者会出现在 Agent 的图里。

这一点在做可观测性时尤其重要：Agent 级指标（token、延迟、工具成功率）用 Hook 采集更自然；整张图（含业务节点）的追踪用 `GraphLifecycleListener` 或 OpenTelemetry 更合适。

## 九、参数与行为对照表

### 9.1 Hook 通用

| 能力 | 方法 | 返回值影响 |
| --- | --- | --- |
| 改名 | `getName()` | 节点名、重名校验、日志 |
| 优先级 | `getOrder()` | 升序；AFTER_MODEL 链反序导致"最小 order 最后执行" |
| 位置 | `getHookPositions()` 或 `@HookPositions` | 决定注册几个节点 |
| 改状态 | `beforeXxx` / `afterXxx` 返回值 | 走键策略合并 |
| 改路由 | `AgentCommand.jumpTo` + `canJumpTo()` | 决定边是否条件化 |
| 加拦截器 | `getModelInterceptors()` / `getToolInterceptors()` | 合并进拦截器链 |
| 加工具 | `getTools()` | 合并进 Agent 工具列表 |
| 改流式输出 | `getStreamingOutputFilters()` | 会触发缓冲，影响首字延迟 |

### 9.2 常用额度与阈值默认值

| 位置 | 默认值 | 说明 |
| --- | --- | --- |
| `SummarizationHook.maxTokensBeforeSummary` | null（关闭） | 必须显式设置才生效 |
| `SummarizationHook.messagesToKeep` | 由 builder 决定 | 保留的最近消息数 |
| `ModelCallLimitHook.exitBehavior` | `END` | 超限优雅结束 |
| `ToolCallLimitHook.exitBehavior` | `END` | 超限产生被拒的工具结果 |
| `PIIDetectionHook.applyToInput` | false | 输入默认不处理 |
| `ToolSelectionInterceptor.maxTools` | 由 builder 决定 | 建议 3~5 |
| `ToolRetryInterceptor.maxAttempts` | ≥1 | 含首次 |
| `ModelRetryInterceptor.maxAttempts` | ≥1 | 含首次 |
| `AssistantMessageSanitizerInterceptor` | 自动注册 | 可用 `assistantMessageSanitizerEnabled(false)` 关闭 |

### 9.3 一次请求里的完整生命周期

把 Hook 与 Interceptor 放在同一条时间线上，一次带工具的请求大概是这样的（横轴是执行顺序）：

```text
T1  BEFORE_AGENT Hook 链（按 order 升序，只跑一次）
      · 初始化资源、注入会话级上下文、审计开始时间
T2  BEFORE_MODEL Hook 链（本轮的第一次模型调用前）
      · 消息压缩 / 修剪 / PII 脱敏
T3  ModelInterceptor 链（外层 → 内层）
      · 重试包裹 → 回退包裹 → 请求增强 → 上下文编辑 → 工具选择
T4  真正调用模型，返回 AssistantMessage
T5  AFTER_MODEL Hook 链（按 order 反序）
      · 限额统计、审批收口、输出脱敏（流式则由 streamingOutputFilters 处理）
T6  路由判定：有 tool call → 工具节点
T7  ToolInterceptor 链（外层 → 内层）
      · 重试 → 结果驱逐/归档 → 错误封装 → 真正执行
T8  回到 T2（下一轮），直到模型不再返回 tool call
T9  AFTER_AGENT Hook 链（只跑一次）
      · 清理资源、落审计、计算总耗时
```

几个容易踩的时间点：

- **T2 与 T3 都可能改消息**，但 T2 改的是"图状态里的 messages"，T3 改的是"这次请求的副本"。T2 的修改会进入 checkpoint，T3 不会。
- **T5 在路由之前**。所以 `ToolCallLimitHook` 能在工具真正执行前拦下超额调用——它看到的是"模型刚产出的 tool call 列表"。
- **T7 的拦截器在工具节点内部**，对同一个 tool call 只跑一次；而 `ToolCallLimitHook` 是在 T5 统计"批"。
- **T9 一定在最终结果写入之前**。如果你在 `afterAgent` 里改 `outputKey`，`call(...)` 拿到的就是改后的值（`extractAssistantMessage` 优先读 `outputKey`）。

### 9.4 用日志验证顺序的三步法

纸上推演不如实测。三步就能看清自己这套配置的真实顺序：

**第一步：给每个扩展点起可辨识的名字并打开日志。**

```java
ReactAgent agent = ReactAgent.builder()
        .name("order_agent")
        .model(chatModel)
        .enableLogging(true)          // 打开推理与执行日志
        .hooks(myAuditHook, summarizationHook)
        .interceptors(retryInterceptor, selector)
        .build();
```

**第二步：用 `stream(...)` 收集节点序列。**

```java
List<String> nodes = agent.stream("帮我查订单 SO20260101001", config)
        .map(NodeOutput::node)
        .collectList()
        .block();
System.out.println(nodes);
// 典型输出：
// [InstructionAgentHook.before 对应的 _AGENT_HOOK_ 节点, _AGENT_MODEL_,
//  _AGENT_TOOL_, _AGENT_MODEL_, ...]
```

节点序列能验证"Hook 到底注册在哪个位置"以及"有没有多余的往返"。

**第三步：在自定义 Hook / 拦截器里打一行带自增序号的日志。**

```java
private final AtomicInteger seq = new AtomicInteger();

@Override
public CompletableFuture<Map<String, Object>> beforeModel(OverAllState state, RunnableConfig config) {
    System.out.println("[beforeModel] seq=" + seq.incrementAndGet() + " hook=my_hook");
    return CompletableFuture.completedFuture(Map.of());
}
```

同步链的日志顺序就是执行顺序；如果两行日志的顺序和你预期相反，回头看 `getOrder()` 与 `AFTER_MODEL` 的反序规则，基本能定位。

### 9.5 内置件全景表

把本章提到的所有内置扩展点按"包路径 + 形态 + 关注点"汇总，方便按需查找（路径均在 `spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/` 下）：

| 类 | 子包 | 形态 | 关注点 |
| --- | --- | --- | --- |
| `AgentHook` / `ModelHook` | `hook` | 抽象基类 | 自定义扩展起点 |
| `InstructionAgentHook` | `hook` | AgentHook | 注入 instruction（默认注册） |
| `InterruptionHook` | `hook` | ModelHook | 消费外部打断反馈 |
| `HumanInTheLoopHook` | `hook/hip` | ModelHook | 工具级人工审批 |
| `SummarizationHook` | `hook/summarization` | MessagesModelHook | 对话摘要压缩 |
| `ModelCallLimitHook` | `hook/modelcalllimit` | ModelHook | 模型调用限额 |
| `ToolCallLimitHook` | `hook/toolcalllimit` | ModelHook | 工具调用限额 |
| `PIIDetectionHook` | `hook/pii` | MessagesModelHook | PII 检测与脱敏 |
| `SkillsAgentHook` | `hook/skills` | AgentHook | 技能加载 |
| `ReturnDirectModelHook` | `hook/returndirect` | MessagesModelHook | 工具结果直接返回 |
| `ShellToolAgentHook` | `hook/shelltool` | AgentHook | Shell 工具准备/清理 |
| `ModelRetryInterceptor` | `interceptor/modelretry` | ModelInterceptor | 模型重试 |
| `ModelFallbackInterceptor` | `interceptor/modelfallback` | ModelInterceptor | 模型回退 |
| `ToolRetryInterceptor` | `interceptor/toolretry` | ToolInterceptor | 工具重试 |
| `ToolErrorInterceptor` | `interceptor/toolerror` | ToolInterceptor | 工具异常封装 |
| `ToolEmulatorInterceptor` | `interceptor/toolemulator` | ToolInterceptor | 工具模拟 |
| `ToolSelectionInterceptor` | `interceptor/toolselection` | ModelInterceptor | 工具预选 |
| `ContextEditingInterceptor` | `interceptor/contextediting` | ModelInterceptor | 上下文清理 |
| `SkillsInterceptor` | `interceptor/skills` | ModelInterceptor | 技能提示注入 |
| `TodoListInterceptor` | `interceptor/todolist` | ModelInterceptor | 计划清单 |
| `FilesystemInterceptor` | `extension/interceptor` | ToolInterceptor | 受限文件系统工具 |
| `LargeResultEvictionInterceptor` | `extension/interceptor` | ToolInterceptor | 大结果落盘 |
| `SubAgentInterceptor` | `extension/interceptor` | ToolInterceptor | 子 Agent 委派 |
| `PatchToolCallsInterceptor` | `extension/interceptor` | ToolInterceptor | 修复非法 tool call |
| `AssistantMessageSanitizerInterceptor` | `extension/interceptor` | ModelInterceptor | 默认消息清洗 |

这张表的价值在于"按包定位"：`hook/` 下是一等公民扩展，`interceptor/` 下是调用级增强，`extension/interceptor/` 下是内置的"高级能力包"——后者往往依赖额外能力（文件系统、子图、AgentTool），所以在 `extension` 包而不是核心包。

### 9.6 常见组合的推荐顺序

真实项目里经常一次配五六个，顺序乱了效果打折。下面给出三套经过验证的组合，可以直接当模板：

**组合一：稳定性优先（对外服务）**

```java
.interceptors(
    ModelRetryInterceptor.builder().maxAttempts(3).build(),   // 最外层：整体重试
    ModelFallbackInterceptor.builder().addFallbackModel(backup).build(),
    ToolRetryInterceptor.builder().maxAttempts(2)
        .onFailure(ToolRetryInterceptor.OnFailureBehavior.RETURN_MESSAGE).build())
.hooks(
    ModelCallLimitHook.builder().runLimit(12).build(),
    ToolCallLimitHook.builder().runLimit(20).build())
```

**组合二：成本优先（C 端高频）**

```java
.interceptors(
    ModelFallbackInterceptor.builder().addFallbackModel(cheapModel).build(),
    ToolSelectionInterceptor.builder().selectionModel(tinyModel).maxTools(3).build())
.hooks(
    SummarizationHook.builder().model(cheapModel).maxTokensBeforeSummary(4000)
        .messagesToKeep(12).build(),
    ModelCallLimitHook.builder().runLimit(6).build())
```

**组合三：合规优先（金融/医疗）**

```java
.hooks(
    PIIDetectionHook.builder().piiType(PIIType.EMAIL)
        .strategy(RedactionStrategy.REDACT)
        .applyToInput(true).applyToOutput(true).applyToToolResults(true).build(),
    PIIDetectionHook.builder().piiType(PIIType.CREDIT_CARD)
        .strategy(RedactionStrategy.MASK).applyToInput(true).build())
```

组合三里两个 `PIIDetectionHook` 实例之所以能共存，是因为它的 `getName()` 把类型带进了名字：`"PIIDetection[" + piiType.name() + "]"`，`EMAIL` 与 `CREDIT_CARD` 天然不同名。**但你自己写的 Hook 没有这个便利**——两个实例若 `getName()` 相同，`initGraph()` 里的 `Set<String>` 校验会直接抛 `IllegalArgumentException("Duplicate hook instances found")`。所以自定义 Hook 要么在名字里带上实例维度（如 `audit_hook_tenant_a`），要么做成单实例内部按配置区分规则。这是写多实例 Hook 时最容易踩的坑。

## 十、常见坑与最佳实践

**坑 1：AgentHook 里返回完整 messages 导致重复。** 用 `MessagesAgentHook` + `UpdatePolicy.REPLACE`。判断标准：你要"替换"还是"追加"。

**坑 2：没写 @HookPositions，Hook 跑了两次。** `AgentHook` 默认前后各注册一个节点。只写注解声明一个位置，或者接受空实现。

**坑 3：Hook 重名。** `initGraph` 用 `Set<String>` 校验 `getFullHookName`，重复直接抛 `IllegalArgumentException("Duplicate hook instances found")`。两个同类 Hook 请用不同名字，例如 `order_limit` 与 `payment_limit`。

**坑 4：写了 jump_to 没生效。** 十有八九是没实现 `canJumpTo()`，边还是普通边，路由函数不存在。第二可能是该位置没有条件边（例如链尾直连 END 的边）。

**坑 5：拦截器顺序配反，重试只重试了最后一次调用。** 记住"第一个最外层"。把 `ModelRetryInterceptor` 注册在最前面。

**坑 6：上下文超限疯狂重试。** `ModelRetryInterceptor` 对 `ContextWindowExceededException` 不重试，直接抛。要接住它，请配 `ModelFallbackInterceptor`（带 `ContextWindowPolicy` 的回退模型）或上 `CheckpointContextCompaction`。

**坑 7：PII BLOCK 策略把接口打成 500。** `PIIDetectionException` 是 RuntimeException，需要在 `@ControllerAdvice` 里转成 4xx 并记录审计。

**坑 8：多个 Hook 同时 `jump_to = end`。** 状态里 `jump_to` 是单键，后写的覆盖先写的。如果需要"谁先触发就谁生效"，把逻辑合并进一个 Hook，或用不同的键自己仲裁。

**坑 9：给流式加了 `getStreamingOutputFilters()`，首字延迟变高。** 因为框架必须缓冲整条 AssistantMessage 才能过滤（接口是 `UnaryOperator<AssistantMessage>`）。对延迟敏感的场景，改成 `StreamingModelInterceptor` 的 `onStreamChunk`。

**最佳实践：**

1. 自定义 Hook 只做一件小事，名字带业务前缀，`getOrder()` 显式写清楚；
2. 修改消息一律走 Messages 系列 + REPLACE；
3. 稳定的拦截器组合（retry → fallback → 业务增强 → sanitizer）封装成工厂方法，避免每个 Agent 各配一套；
4. 限额类 Hook 必须配，`recursionLimit` 默认是 `Integer.MAX_VALUE`；
5. 用 `enableLogging(true)` 观察一轮真实的节点序列，再决定 Hook 加在哪。

## 十一、小结与延伸阅读

本章要点：

1. **Hook 与 Interceptor 分工明确**：Hook 改图与状态（能跳转、能加拦截器、能加工具），Interceptor 改单次调用（能重试、能回退、能改请求响应）。
2. **位置与顺序**：四个 `HookPosition`，order 升序；`AFTER_MODEL` 反序链导致 `Integer.MIN_VALUE` 的 Hook 最后执行。
3. **消息安全**：要替换消息列表必须用 `Messages*Hook` + `UpdatePolicy.REPLACE`，否则 `MessageIdStrategy` 会把"新列表"当新增。
4. **拦截器链**：第一个最外层；流式的顺序相反；框架的 sanitizer 永远在最内层。
5. **内置件够用**：限额（ModelCallLimit / ToolCallLimit）、压缩（Summarization）、合规（PII）、韧性（ModelRetry / ModelFallback / ToolRetry）、成本（ToolSelection）、技能（Skills）。

第 09 章会把"上下文工程"这条线单独拉出来：`ContextWindowPolicy`、`CheckpointContextCompaction`、`ContextEditingInterceptor`、`LargeResultEvictionInterceptor`、`ToolResultArchive`——它们大多以本章的 Hook / Interceptor 形式存在，只是关注点从"控制流"换成了"上下文预算"。

**延伸阅读**

- Hook 源码目录：`spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/hook/`
- Interceptor 源码目录：`spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/interceptor/`
- 链组合：`.../agent/interceptor/InterceptorChain.java`
- 示例：`examples/documentation/src/main/java/com/alibaba/cloud/ai/examples/documentation/framework/tutorials/HooksExample.java`
- 工具选择示例：`examples/documentation/src/main/java/com/alibaba/cloud/ai/examples/documentation/framework/advanced/toolselection/ToolSelectionExample.java`

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第07章-ReactAgent核心机制/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第09章-上下文工程实践/" class="chapter-nav__next">下一章 →</a>
</div>
