---
layout: default
title: 第03章：Spring AI 核心抽象速览
---

# 第03章：Spring AI 核心抽象速览

## 本章导读

前两章解决了"框架是什么"和"工程怎么搭"。从这一章开始进入 API 层，但先不碰 Agent 和图——我们要把 Spring AI 提供的五个基础抽象弄透：`ChatModel`、`ChatClient`、`Message`、`Prompt`、`Advisor`。

为什么值得单独花一章？因为 Spring AI Alibaba 的所有高级能力都建立在这些抽象之上。`ReactAgent` 内部最终调的是 `ChatClient`；`ChatClient` 内部最终调的是 `ChatModel`；`ChatModel` 的入参出参是 `Prompt` 和 `ChatResponse`；跨调用共享上下文靠 `Advisor`；多轮历史靠 `Message` 列表。这五层关系没理顺，后面看 Hook、上下文压缩、记忆管理会一直隔着一层雾。

本章所有类名、方法名均取自本地源码的 import 语句与调用点（主要参考 `examples/documentation/src/main/java/com/alibaba/cloud/ai/examples/documentation/framework/tutorials/` 下的 ModelsExample、MessagesExample、ToolsExample、StructuredOutputExample、MemoryExample），文末给出速查表。

## 一、五个抽象的全景关系

先看调用链。一次最普通的模型请求，从你的代码到模型厂商服务，路径是这样的：

```text
你的代码
   |
   v
ChatClient  ---- 处理 system/user 文本、默认参数、Advisor 链、工具绑定、结构化输出
   |
   v
ChatModel   ---- 真正调用厂商 API，同步 call / 流式 stream
   |
   v
ChatResponse ---- 包含 Generation 列表 + 元数据（token 用量、finishReason 等）
   |
   v
AssistantMessage ---- 从 Generation 里取出，包含文本、工具调用意图、推理内容
```

五个抽象各自的定位：

| 抽象 | 包 | 一句话定位 | 关键类 |
| --- | --- | --- | --- |
| ChatModel | `org.springframework.ai.chat.model` | 模型能力的统一入口 | `ChatModel`、`ChatResponse`、`ChatResponseMetadata`、`Generation` |
| ChatClient | `org.springframework.ai.chat.client` | 面向应用的门面，链式 API | `ChatClient`、`ChatClient.Builder` |
| Message | `org.springframework.ai.chat.messages` | 对话的基本单元 | `SystemMessage`、`UserMessage`、`AssistantMessage`、`ToolResponseMessage` |
| Prompt | `org.springframework.ai.chat.prompt` | 一次请求的完整输入 | `Prompt`、`ChatOptions` |
| Advisor | `org.springframework.ai.chat.client.advisor` | 环绕请求的拦截链 | `Advisor`、`ToolCallingAdvisor`、`SessionAdvisors` |

这里要强调一个容易混淆的点：**Spring AI Alibaba 不重新定义这五个抽象**。你在本框架的代码里看到的 import 全部是 `org.springframework.ai.*`。框架新增的是 `com.alibaba.cloud.ai.*` 下的 Agent、Graph、Hook、Interceptor。所以本章内容对任何 Spring AI 2.1 项目都适用，不是本框架独有的知识。

## 二、ChatModel：模型能力的最小接口

### 2.1 两个核心方法

`ChatModel` 的接口非常克制，真正重要的是两个：

```java
ChatResponse call(Prompt prompt);

Flux<ChatResponse> stream(Prompt prompt);
```

一个同步，一个流式。所有厂商实现（DashScope、OpenAI、DeepSeek）都实现这两个方法。

此外还有几个便捷重载，源码里 `examples/documentation/.../tutorials/ModelsExample.java` 展示得比较全：

```java
// 1. 直接传字符串，返回字符串（最省事的写法）
String response = chatModel.call("介绍一下Spring框架");

// 2. 传 Prompt，拿完整 ChatResponse
ChatResponse response2 = chatModel.call(new Prompt(new UserMessage("解释什么是微服务架构")));
String answer = response2.getResult().getOutput().getText();

// 3. 流式
Flux<ChatResponse> responseStream = chatModel.stream(
        new Prompt("详细解释Spring Boot的自动配置原理"));
responseStream.subscribe(chatResponse ->
        System.out.print(chatResponse.getResult().getOutput().getText()));
```

这三种写法对应 `examples/documentation/src/main/java/com/alibaba/cloud/ai/examples/documentation/framework/tutorials/ModelsExample.java` 的示例 2、3、6。

### 2.2 ChatResponse 的结构

`ChatResponse` 不是简单的字符串包装，它的层次是：

```text
ChatResponse
├── getResult()          -> Generation（单次请求通常只有一个）
│     └── getOutput()    -> AssistantMessage
│            ├── getText()      文本内容
│            ├── getToolCalls() 工具调用意图
│            └── getMedia()     多模态输出
└── getMetadata()        -> ChatResponseMetadata
      ├── getUsage()     -> Usage（promptTokens / completionTokens / totalTokens）
      ├── getModel()     实际使用的模型名
      └── getRateLimit() 限流信息
```

取 token 用量的真实写法（出自 MessagesExample 示例 12）：

```java
ChatResponse response = chatModel.call(new Prompt("你好！"));
ChatResponseMetadata metadata = response.getMetadata();
if (metadata != null && metadata.getUsage() != null) {
    System.out.println("Input tokens: " + metadata.getUsage().getPromptTokens());
    System.out.println("Output tokens: " + metadata.getUsage().getCompletionTokens());
    System.out.println("Total tokens: " + metadata.getUsage().getTotalTokens());
}
```

计量 token 是成本控制的起点。`Usage` 对象在流式场景下可能只在最后一个 chunk 出现，或者完全不出现（取决于厂商实现），所以统计逻辑要对 null 做防御。

### 2.3 流式返回的坑

流式返回 `Flux<ChatResponse>`，每个元素的 `getResult().getOutput()` 是一个增量片段，累加才是完整回答。新手常犯的错是把每个 chunk 当成完整句子的替代，直接 `println`——结果文本里的换行和标点看起来会怪，且无法做后处理。

正确做法有两种：

1. 边接收边推给前端（SSE），由前端拼接。
2. 用 `StringBuilder` 在 Java 侧拼完再处理，或者用框架自带的聚合能力（示例中出现了 `MessageAggregator` 这个类）。

第 15 章会系统讲流式，本章只需要知道：**流式的元素不是最终结果**。

### 2.4 一个 ChatModel 实例管什么

`ChatModel` 实例本身通常是单例、线程安全的，可以放心注入。它携带两部分状态：

- **连接信息**：API Key、endpoint、超时、重试。
- **默认参数**：通过 `defaultOptions(...)` 设置的模型名、temperature、maxTokens 等。

但注意：有些实现（比如某些厂商的 SDK）内部持有非线程安全的 client，需要看具体实现的注释。本框架示例中 `DashScopeChatModel` 是作为 Bean 单例使用的。

## 三、Message：对话的基本单元

### 3.1 四种消息类型

| 类型 | 角色 | 用途 | 构造方式 |
| --- | --- | --- | --- |
| `SystemMessage` | system | 设定角色、规则、输出格式 | `new SystemMessage(text)` |
| `UserMessage` | user | 用户输入，可带图片/音频/视频 | `new UserMessage(text)` 或 builder |
| `AssistantMessage` | assistant | 模型回复，可带工具调用 | `new AssistantMessage(text)` 或 `response.getResult().getOutput()` |
| `ToolResponseMessage` | tool | 工具执行结果回灌给模型 | `ToolResponseMessage.builder().responses(...).build()` |

这四种类型在源码里都有直接使用。`MessagesExample.java` 的基础用法：

```java
SystemMessage systemMsg = new SystemMessage("你是一个有帮助的助手。");
UserMessage userMsg = new UserMessage("你好，你好吗？");

List<Message> messages = List.of(systemMsg, userMsg);
Prompt prompt = new Prompt(messages);
ChatResponse response = chatModel.call(prompt);
```

### 3.2 UserMessage 的多模态与元数据

`UserMessage` 支持 builder，可以挂媒体和元数据：

```java
// 文本 + 图片（URL）
UserMessage imageMsg = UserMessage.builder()
        .text("描述这张图片的内容。")
        .media(Media.builder()
                .mimeType(MimeTypeUtils.IMAGE_JPEG)
                .data(new URL("https://example.com/image.jpg"))
                .build())
        .build();

// 文本 + 元数据（用于业务标识）
UserMessage withMeta = UserMessage.builder()
        .text("你好！")
        .metadata(Map.of(
                "user_id", "alice",
                "session_id", "sess_123"))
        .build();
```

（出处：MessagesExample 示例 7、8。`Media` 来自 `org.springframework.ai.content`。）

元数据不会直接变成 prompt 文本，它用于框架层做路由、审计、记忆检索。比如 `ReactAgent.call(UserMessage, RunnableConfig)` 就允许带元数据的用户消息。

### 3.3 AssistantMessage 与工具调用

模型想调工具时，返回的 `AssistantMessage` 里 `getToolCalls()` 非空：

```java
ChatResponse response = chatModel.call(new Prompt("北京的天气怎么样？"));
AssistantMessage aiMessage = response.getResult().getOutput();

if (aiMessage.hasToolCalls()) {
    for (AssistantMessage.ToolCall toolCall : aiMessage.getToolCalls()) {
        System.out.println("Tool: " + toolCall.name());
        System.out.println("Args: " + toolCall.arguments());
        System.out.println("ID: " + toolCall.id());
    }
}
```

`ToolCall` 是 record 风格的对象，`id()` 是这次调用的唯一标识（回灌结果时必须带上），`name()` 是工具名，`arguments()` 是 JSON 字符串（不是对象！需要自己反序列化）。

### 3.4 ToolResponseMessage 回灌

手工完成一次工具调用循环的完整流程是：

```java
// 1. 模型发起工具调用
AssistantMessage aiMessage = AssistantMessage.builder()
        .content("")
        .toolCalls(List.of(
                new AssistantMessage.ToolCall(
                        "call_123", "tool", "get_weather",
                        "{\"location\": \"San Francisco\"}")))
        .build();

// 2. 执行工具，拿到结果
String weatherResult = "晴朗，22°C";

// 3. 构造工具结果消息，id 必须与 ToolCall 的 id 一致
ToolResponseMessage toolMessage = ToolResponseMessage.builder()
        .responses(List.of(
                new ToolResponseMessage.ToolResponse(
                        "call_123", "get_weather", weatherResult)))
        .build();

// 4. 拼回对话，再次调用
List<Message> messages = List.of(
        new UserMessage("旧金山的天气怎么样？"),
        aiMessage,
        toolMessage);
ChatResponse response2 = chatModel.call(new Prompt(messages));
```

（出处：MessagesExample 示例 14。）这段代码很重要——它就是 `ReactAgent` 工具循环的"手工版"。理解了它，你就明白为什么 Agent 需要一个循环控制器：这段逻辑重复下去，就是 ReAct。

### 3.5 2.1 的 Message Parts

在 Spring AI 2.1 中，消息内容被进一步拆成"部件"（parts），`MessagesExample` 的 import 里出现了这些类：

```text
org.springframework.ai.chat.messages.part.TextPart
org.springframework.ai.chat.messages.part.ReasoningPart
org.springframework.ai.chat.messages.part.ToolCallPart
org.springframework.ai.chat.messages.part.ToolResultPart
org.springframework.ai.chat.messages.part.OpaquePayload
org.springframework.ai.chat.messages.part.StreamingParts
```

为什么要拆？因为在"带推理的模型"（例如支持 thinking 的模式）和混合内容场景下，一条消息里可能同时有：正文文本、推理过程、工具调用、工具结果、厂商私有字段。如果只有一个 `getText()`，这些信息会丢。

对应关系大致是：

| 部件 | 承载内容 | 典型来源 |
| --- | --- | --- |
| `TextPart` | 普通文本 | 用户输入、模型正文 |
| `ReasoningPart` | 推理/思考内容 | 支持 thinking 的模型（如 DashScope 的 enableThinking） |
| `ToolCallPart` | 工具调用意图 | 模型输出 |
| `ToolResultPart` | 工具结果 | 工具执行后 |
| `OpaquePayload` | 厂商私有、框架不解释的载荷 | 透传用 |
| `StreamingParts` | 流式片段容器 | 流式响应 |

本章不展开 parts 的完整 API（它是 2.1 新增且偏底层），你只要建立一个判断：**当你的代码需要区分"正文"和"推理"，或者需要把厂商特有字段透传时，看 parts，而不是死磕 getText()。**

## 四、Prompt：一次请求的完整输入

### 4.1 Prompt 的三种构造方式

`Prompt` 是 `ChatModel.call` 的入参，本质是"消息列表 + 可选参数"。

```java
// 1. 纯字符串（内部包装成一条 UserMessage）
Prompt p1 = new Prompt("写一首关于春天的俳句");

// 2. 单条消息
Prompt p2 = new Prompt(new UserMessage("解释什么是微服务架构"));

// 3. 消息列表（多轮对话的标准写法）
Prompt p3 = new Prompt(List.of(
        new SystemMessage("你是一个 Java 专家"),
        new UserMessage("什么是 Spring Boot?"),
        new AssistantMessage("Spring Boot 是..."),
        new UserMessage("它有什么优势?")));

// 4. 消息 + 运行时参数
DashScopeChatOptions runtimeOptions = DashScopeChatOptions.builder()
        .temperature(0.3)
        .maxCompletionTokens(500)
        .build();
Prompt p4 = new Prompt(new UserMessage("用一句话总结Java的特点"), runtimeOptions);
```

四种写法分别对应 ModelsExample 的示例 3、5 与 MessagesExample 的示例 2。第 4 种最关键：`Prompt` 的第二个参数是 `ChatOptions`，它只对**这一次请求**生效，优先级高于 `ChatModel` 或 `ChatClient` 上设置的默认值。这套"默认值 + 运行时覆盖"的两级参数模型，是 Spring AI 设计的核心约定之一。

### 4.2 ChatOptions 的作用域

三层参数，优先级从低到高：

| 层级 | 设置位置 | 生命周期 | 典型用途 |
| --- | --- | --- | --- |
| 模型默认 | `ChatModel` 的 `defaultOptions` | 全局 | 模型名、基础 temperature |
| 客户端默认 | `ChatClient.Builder.defaultOptions(...)` | 一个 ChatClient | 面向某类业务场景的预设 |
| 单次请求 | `Prompt` 构造参数 / `.options(...)` | 一次调用 | 覆盖 temperature、限制 token 数 |

示例中 `ModelsExample.java` 的示例 5 演示的正是"运行时覆盖"：模型上不设默认，直接给 `Prompt` 塞一个 `DashScopeChatOptions`。

这里有一个实践建议：**模型名这类"基础设施参数"放在配置里，temperature 这类"业务参数"放在代码里**。原因很实际——模型名会随成本策略调整，不该改代码；而某段逻辑需要低温度保证确定性，属于业务特性，写死在代码里更安全。

### 4.3 常用 ChatOptions 字段

以 `DashScopeChatOptions` 为例，示例中出现过的字段：

| 方法 | 含义 | 建议值 |
| --- | --- | --- |
| `.model(String)` | 模型名，如 `qwen-plus`、`qwen-max`、`qwen-turbo` | 按场景选 |
| `.temperature(double)` | 采样温度，0~2 | 抽取/分类 0~0.3，创作 0.7~1.0 |
| `.maxCompletionTokens(Integer)` | 最大输出 token | 按场景，别设太大 |
| `.topP(double)` | 核采样 | 一般 0.8~0.9，与 temperature 二选一调 |
| `.enableThinking(boolean)` | 是否开启思考模式 | 复杂推理开，简单任务关 |

这几个方法在 `ModelsExample` 的示例 4、10 中都出现过。注意 `enableThinking` 只在支持的模型上有效，且开启后推理内容通常走 `ReasoningPart` 而非 `TextPart`，取值时要区分。

## 五、ChatClient：面向应用的链式门面

### 5.1 为什么需要它

直接用 `ChatModel` 已经能跑，为什么还要 `ChatClient`？因为生产代码里有大量重复劳动：

- 每次都 `new Prompt(List.of(new SystemMessage(...), new UserMessage(...)))` 太啰嗦；
- 想把默认 system prompt 固定下来；
- 想挂 Advisor（记忆、日志、RAG）；
- 想直接拿结构化对象而不是自己解析 JSON；
- 想统一配置默认参数。

`ChatClient` 把这些都收敛成链式调用。

### 5.2 两种创建方式

```java
// 方式一：一次性创建（适合简单场景）
ChatClient client = ChatClient.create(chatModel);

// 方式二：builder（可挂默认配置，推荐）
ChatClient client = ChatClient.builder(chatModel)
        .defaultOptions(DashScopeChatOptions.builder()
                .temperature(0.3)
                .maxCompletionTokens(512)
                .build())
        .defaultAdvisors(...)
        .defaultTools(...)
        .build();
```

`ChatClient.create(chatModel)` 的用法见 `ModelsExample.java` 第 236 行；`ChatClient.builder(model)...build()` 的用法见 MemoryExample 第 293 到 302 行、ToolsExample 第 593 到 597 行。

一个工程里通常只需要少数几个 `ChatClient` 实例，建议做成 `@Bean` 注入，而不是每次调用都 `create`。

### 5.3 请求侧链式 API

```java
String answer = client.prompt()
        .system("你是一名资深 Java 工程师，回答要简洁并给代码示例")
        .user("如何用 CompletableFuture 做超时控制？")
        .call()
        .content();
```

链路的每一段都有对应方法：

| 方法 | 作用 | 说明 |
| --- | --- | --- |
| `prompt()` | 开始一个请求 | 返回请求规格对象 |
| `prompt(String)` | 等价于 `prompt().user(text)` | 快捷方式 |
| `.system(String)` | 设置 system 消息 | 见 RAGExample 第 354 到 356 行 |
| `.user(String)` | 设置用户消息 | 同上 |
| `.messages(Message...)` | 直接塞消息列表 | 见 LLMNodeSection 用法 |
| `.advisors(...)` | 为本次请求挂 Advisor | 见下节 |
| `.tools(Object...)` | 绑定工具回调 | 见 ToolsExample 第 601 行 |
| `.options(...)` | 覆盖本次参数 | 见 ModelsExample 第 409 行 |
| `.call()` | 执行，返回响应规格 | 非阻塞是 `.stream()` |

响应侧：

| 方法 | 返回 | 用途 |
| --- | --- | --- |
| `.content()` | `String` | 只要文本 |
| `.chatResponse()` | `ChatResponse` | 要元数据、要完整结构 |
| `.entity(Class)` | 反序列化的对象 | 结构化输出 |
| `.entity(Class, Consumer<Spec>)` | 带校验的真实例 | 见 StructuredOutputExample 第 60 到 63 行 |

结构化输出的实际写法（StructuredOutputExample 第 60 行）：

```java
ContactInfo info = client.prompt().user(input).call()
        .entity(ContactInfo.class, spec -> spec.validateSchema());
```

第二个参数 `spec -> spec.validateSchema()` 打开了 Schema 校验；`spec -> spec.useProviderStructuredOutput().validateSchema()` 则要求厂商原生结构化输出（第 66 到 68 行）。这两种模式的区别：前者是"让模型输出 JSON 再校验"，后者是"用厂商的 JSON Schema 能力约束输出"。前者兼容性好，后者成功率高。

### 5.4 流式调用

```java
Flux<ChatResponse> flux = chatClient.prompt()
        .user("讲一个长故事")
        .stream()
        .chatResponse();

flux.map(r -> r.getResult().getOutput().getText())
        .filter(Objects::nonNull)
        .subscribe(System.out::print);
```

在 `LlmStreamingSpringAiExample` 与 `StreamingExample` 里都能看到 `chatClient.prompt()...stream()` 的链路。注意 `.stream()` 返回的是 `StreamResponseSpec`，需要再调 `.chatResponse()` 或 `.content()` 才真正发起请求。

### 5.5 常见误用

- **把 ChatClient 当成线程级的临时对象**：它设计为可复用，内部持有默认配置，反复 new 会丢失这些配置带来的好处。
- **在 `.system()` 里拼超长字符串**：system prompt 会占用 token，且过长会被模型忽略重点，建议控制在 500 字以内，长文档走检索。
- **忘记 `.call()`**：链式 API 是惰性的，不调 `.call()` / `.stream()` 不会发请求。

## 六、Advisor：环绕请求的拦截链

### 6.1 Advisor 是什么

`Advisor` 是 `ChatClient` 层的拦截器。它可以在请求发出前后做文章：

- **请求前**：往消息列表里注入历史对话、检索到的文档、当前时间等上下文。
- **响应后**：记录日志、统计 token、脱敏、追加 traceId。

核心接口是 `org.springframework.ai.chat.client.advisor.Advisor`。在源码里能看到它的两种使用形态：

```java
// 形态一：在 Builder 上设置默认 Advisor
ChatClient client = ChatClient.builder(model)
        .defaultAdvisors(myAdvisor)
        .build();

// 形态二：针对单次请求追加
client.prompt(userText)
        .advisors(advisorSpec -> advisorSpec.param("key", "value"))
        .call()
        .chatResponse();
```

（形态二见 `spring-ai-alibaba-agent-framework/.../node/AgentLlmNode.java` 第 563 到 567 行；注意 `.advisors(...)` 既接受 Advisor 实例的 varargs，也接受 `Consumer<AdvisorSpec>` 形式的定制。）

### 6.2 框架里真实存在的 Advisor

| Advisor | 位置 | 作用 |
| --- | --- | --- |
| `ContextWindowAdvisor` | `agent-framework/.../agent/node/` | 控制进入模型上下文的窗口大小，超出时裁剪或压缩 |
| `StructuredOutputAdvisor` | 同上 | 在请求中注入结构化输出约束，并处理重试 |
| `ToolCallingAdvisor` | `org.springframework.ai.chat.client.advisor` | 承担工具调用循环（Spring AI 提供） |
| `KnowledgeBaseRetrievalAdvisor` | `admin-server-core/.../rag/advisor/` | 知识库检索增强 |
| `TraceIdEnrichAdvisor` | `admin-server-start/.../service/advisors/` | 给请求补充 traceId |

前两个是 Agent 内部使用的，你通常不会手写；但在读 `ReactAgent` 源码时会遇到，知道它们的职责能少绕路。

`ToolCallingAdvisor` 值得单独提一句。在 Spring AI 2.1 里，工具循环被装进 Advisor 是一种显式的做法，ToolsExample 第 593 到 597 行就是：

```java
ChatClient client = ChatClient.builder(model)
        .defaultAdvisors(ToolCallingAdvisor.builder()
                .toolCallingManager(manager)
                .build())
        .build();
```

然后请求时绑定工具：

```java
ChatResponse response = client.prompt(question)
        .tools((Object[]) callbacks)
        .call()
        .chatResponse();
```

这段代码说明了很关键的一点：**Advisor 不只做"日志/记忆"这类旁路功能，它也能承担控制流**。工具调用的多轮往返，本质上就是一个 Advisor 在拦截响应、执行工具、再发起请求。

### 6.3 会话记忆：SessionAdvisors

Spring AI 提供了 `spring-ai-session-advisor` 模块（本仓库 examples 与 `spring-ai-alibaba-starter-builtin-nodes` 都依赖它），本框架的示例直接使用其中的会话能力：

```java
ChatClient client = ChatClient.builder(model)
        .defaultAdvisors(SessionAdvisors.builder(sessions)
                .compaction(new TurnCountTrigger(20),
                        WindowCompactionStrategy.builder().lastTurns(10).build())
                .sessionIdInToolContext(true)
                .build())
        .defaultTools(SessionRecallTools.builder(sessions).build())
        .build();

ChatResponse response = client.prompt(userText)
        .advisors(SessionAdvisors.session(sessionId))
        .call()
        .chatResponse();
```

（出处：MemoryExample.java 第 293 到 309 行。）

这段配置信息量很大：

- `SessionAdvisors.builder(sessions)` 需要注入 `SessionService`，示例里用 `DefaultSessionService` + `InMemorySessionRepository` 构建内存版（第 289 到 291 行）。
- `.compaction(new TurnCountTrigger(20), WindowCompactionStrategy...)` 配置的是"上下文压缩"：超过 20 轮触发，保留最近 10 轮。
- `.sessionIdInToolContext(true)` 让工具上下文也能拿到 sessionId，方便工具按会话取数据。
- 请求时用 `.advisors(SessionAdvisors.session(sessionId))` 指定本次属于哪个会话。

这就把"记忆"从"开发者自己维护 List<Message>"降级成了"配置一个 Advisor"。第 10 章会专门讲记忆。

### 6.4 自己写一个 Advisor

虽然本章不要求你写，但知道结构有助于理解。一个最小 Advisor 需要实现 `Advisor` 接口，核心是拿到 `ChatClientRequest`、调用后续链、处理 `ChatClientResponse`。关键约定：

1. **链式传递**：必须调用 `chain.next(request)`，否则请求不会继续。
2. **顺序**：多个 Advisor 按注册顺序形成链，靠前的先执行。
3. **幂等性**：同一请求可能被重试，Advisor 里的副作用要能承受重复。

写自定义 Advisor 的最佳实践是"只读优先"——先做日志、统计、审计这类不影响结果的，等确认稳定再改成能修改请求的形态。

## 七、与 ReactAgent 的边界

学完五个抽象，一个重要的问题是：什么时候用 `ChatClient`，什么时候用 `ReactAgent`？

| 维度 | ChatClient | ReactAgent |
| --- | --- | --- |
| 一次调用 | 一次请求-响应 | 一个循环，可能多次请求 |
| 工具调用 | 需要自己写循环，或挂 ToolCallingAdvisor | 内置 ReAct 循环，自动执行工具并回灌 |
| 状态 | 无 | 有，可检查点、可恢复 |
| 中断/恢复 | 不支持 | 支持（`interrupt`、`RunnableConfig`） |
| 结构化输出 | `.entity(Class)` | `.outputType(Class)` + `callStructured` |
| 适用场景 | 单轮问答、摘要、抽取、分类 | 需要多步工具调用的任务 |

两者不是替代关系。`ReactAgent` 内部就是用 `ChatClient` 完成单次模型调用的（`DefaultBuilder.build()` 里 `ChatClient.builder(effectiveModel, ...)`），`AgentLlmNode` 里也是 `this.chatClient.prompt()`。

因此一个实用的判断标准是：**如果你能画出"先调模型 → 看它要什么 → 执行 → 再调模型"的循环，就用 ReactAgent；如果一次请求就够，用 ChatClient。** 不要在只需要一次调用时引入 Agent，也不要为了省事在需要循环时硬写 while。

## 八、速查表

### 8.1 五抽象速查

| 抽象 | 创建 | 核心方法 | 返回值 |
| --- | --- | --- | --- |
| ChatModel | 由 starter 自动装配成 Bean | `call(Prompt)`、`stream(Prompt)` | `ChatResponse` / `Flux<ChatResponse>` |
| ChatClient | `ChatClient.create(model)`、`ChatClient.builder(model).build()` | `prompt()` → `.call()` / `.stream()` | 规格对象 |
| Message | `new XxxMessage(...)` 或 `.builder()` | `getText()`、`getToolCalls()` | - |
| Prompt | `new Prompt(...)` | `getInstructions()`、`getOptions()` | - |
| Advisor | 实现接口 / 用框架提供 | 由 Advisor 链统一调度，具体方法签名以所用版本的 `Advisor` 接口为准 | 链式响应 |

### 8.2 常用调用模板

```java
// 模板 1：单轮文本
String s = client.prompt().user(q).call().content();

// 模板 2：带 system 的多轮
ChatResponse r = client.prompt()
        .system(sys)
        .user(q)
        .call()
        .chatResponse();
String text = r.getResult().getOutput().getText();

// 模板 3：结构化输出
ContactInfo info = client.prompt().user(q).call().entity(ContactInfo.class);

// 模板 4：流式
client.prompt().user(q).stream().content()
        .subscribe(chunk -> System.out.print(chunk));

// 模板 5：直接拿 ChatModel 做底层调用
ChatResponse raw = chatModel.call(new Prompt(List.of(
        new SystemMessage(sys), new UserMessage(q))));
```

## 九、常见坑与最佳实践

### 9.1 坑位清单

1. **`getText()` 返回 null**。工具调用轮次里，`AssistantMessage` 的文本可能为空，内容全在 `getToolCalls()` 里。判断是否为空再取值。
2. **`arguments()` 是 JSON 字符串**。不是对象，也不是 Map。要拿到结构化参数，自己用 `ObjectMapper` 反序列化。
3. **ToolCall 的 id 必须原样回传**。`ToolResponse` 的第一个参数是 `toolCallId`，与发起时的 `id()` 不一致会导致模型认为工具结果缺失。
4. **流式响应的第一个元素可能是空的**。不要假设 `flux` 的第一个元素有内容。
5. **`ChatOptions` 用了 `.build()` 后的对象 vs builder**。2.1 的 `.options()` 接受 builder 形式（ModelsExample 第 409 行），但为兼容性建议用 `.build()` 后的实例。
6. **Advisor 顺序错了**。日志类 Advisor 应放外层（先注册），上下文注入类应放内层；顺序反了会看到"日志里的请求缺少注入内容"。
7. **在 `.system()` 里写了用户的输入**。system 是规则，user 是数据。把用户输入混进 system 会带来 prompt 注入风险。
8. **多模型 Bean 冲突**。同时引入 DashScope 与 OpenAI 时，注入 `ChatModel` 是不明确的，用 `@Qualifier` 或按 Bean 名注入。

### 9.2 最佳实践

- **把 ChatClient 做成 Bean**：集中管理默认参数与 Advisor，业务代码只关心 prompt。
- **system prompt 与业务代码分离**：放到 `resources/prompts/` 下，便于复用和版本管理（注意别用模板引擎语法，Spring AI 的 `TemplateRenderer` 可配置分隔符）。
- **参数分层**：模型名走配置，temperature 走代码，单次覆盖走 `.options()`。
- **结构化输出优先 `.entity(Class)`**：比自己 `parse` JSON 稳定得多，配合 `validateSchema()` 还能自动纠错。
- **token 用量要统计**：`getMetadata().getUsage()` 一定要读，否则成本失控时毫无感知。
- **异常处理要区分类型**：网络超时、限流（429）、内容过滤（`GuardrailRefusalException`）、JSON 解析失败，处理策略完全不同。

## 十、小结

本章的五个抽象可以串成一条线：

```text
Prompt(Message 列表 + ChatOptions)
        |
        v
ChatModel.call / stream  ->  ChatResponse(Generation + Metadata)
        |
        v
ChatClient 把这条线包装成链式 API，并可挂 Advisor
```

记住四个判断：

1. 只需要一次模型调用 → `ChatClient`；需要多步工具循环 → `ReactAgent`。
2. 参数有优先级：单次 `Prompt` > `ChatClient` 默认 > `ChatModel` 默认。
3. 工具调用靠三个东西串起来：`AssistantMessage.getToolCalls()`、`ToolResponseMessage`、`toolCallId`。
4. Advisor 不只是日志，它可以是控制流（工具循环、上下文压缩、记忆）。

下一章进入模型接入：DashScope 的完整配置项、多模型切换、OpenAI 兼容模式，以及如何用一个 `ChatClient` 同时对接多个厂商。

### 延伸阅读

- 源码目录：`examples/documentation/src/main/java/com/alibaba/cloud/ai/examples/documentation/framework/tutorials/` 下的 ModelsExample、MessagesExample、ToolsExample、StructuredOutputExample、MemoryExample。
- 本章引用的类所在包：`org.springframework.ai.chat.model`、`org.springframework.ai.chat.client`、`org.springframework.ai.chat.messages`、`org.springframework.ai.chat.prompt`。
- 官方文档：java2ai.com 的 Spring AI 概念章节，可与本章对照。

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第02章-环境搭建与依赖管理/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第04章-模型接入与DashScope配置/" class="chapter-nav__next">下一章 →</a>
</div>

