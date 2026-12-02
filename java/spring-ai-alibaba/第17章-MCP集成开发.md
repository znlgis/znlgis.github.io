---
layout: default
title: 第17章：MCP 集成开发
---

# 第17章：MCP 集成开发

第16章讲的是"多个智能体怎么编排"。但真实系统里，能力往往不在你自己的进程里：查车次的接口、算地图路线的服务、连数据库的网关，可能由另一个团队、另一套语言、另一个进程提供。把这些能力一个个包成 `@Tool` 方法，意味着每接一个新服务就要改一次 Java 代码、发一次版本。

**MCP（Model Context Protocol）** 就是为了解决这件事：它把"工具"从代码里剥离出来，变成一种跨进程的协议。服务端只负责声明"我有哪些工具、每个工具要什么参数"，客户端负责把这些声明翻译成模型能理解的工具定义，并在模型决定调用时把参数转发过去。Spring AI 实现了这套协议的客户端与服务端，Spring AI Alibaba 则把它接到了 `ReactAgent`、`StateGraph` 与 Nacos 注册中心上。

本章的重点不是复述协议规范，而是回答三个工程问题：配置怎么写、工具怎么进到智能体里、出问题怎么查。

## 17.1 本章导读

先给一张全局图，后面每一节都在展开其中一块。

| 环节 | 载体 | 本章位置 |
|------|------|----------|
| 协议与传输 | `sse`、`streamable-http`、`stdio` | 17.2 |
| 依赖与 YAML | `spring-ai-starter-mcp-client`、`spring.ai.mcp.client` | 17.3 |
| 自动装配 | `ToolCallbackProvider`、`SyncMcpToolCallbackProvider` | 17.4.1 |
| 手工装配 | `McpClient.sync(...)`、`McpSyncClient`、`FunctionToolCallback` | 17.4.2 |
| 智能体接入 | `ReactAgent` 的 `toolCallbackProviders` / `tools` | 17.5 |
| 图接入 | `McpNode`、`NodeAction` + `ChatClient` | 17.6 |
| 服务端暴露 | `ToolCallbackProvider` 作为 MCP Server 的工具源 | 17.7 |
| 治理 | 超时、工具白名单、鉴权、失败降级 | 17.8 |

一句话选型：**能用配置文件解决就不要写代码**。只有当 MCP 服务器的连接信息来自数据库、来自租户配置、或者需要按请求动态挑选工具时，才退到 17.4.2 的手工模式。

## 17.2 概念与协议：MCP 到底约定了什么

### 17.2.1 三个角色

MCP 的模型很简单，只有三个角色：

- **Host**：最终面向用户的宿主程序，比如你的 Spring Boot 应用。它持有模型、持有会话。
- **Client**：Host 内部为**每一个** MCP Server 维护的连接对象，一对一，负责 JSON-RPC 收发与能力协商。
- **Server**：能力提供方，暴露 tools、resources、prompts 三类原语。Spring AI Alibaba 的教程与示例关心的基本只有 tools。

传输层是 JSON-RPC 2.0，语义层是"能力协商 + 请求/响应"。客户端连接时先 `initialize`，服务端返回自己的 `serverInfo` 与 `capabilities`，之后客户端才能 `listTools`、`callTool`。这也是为什么你在 17.4.2 会看到代码里必须先调 `initialize()` 再调 `listTools()`——顺序不是风格问题，是协议要求。

### 17.2.2 三种传输怎么选

| 传输 | 端点形态 | 有无状态 | 适用场景 | 本仓库示例 |
|------|----------|----------|----------|------------|
| stdio | 子进程的标准输入输出 | 有 | 本地工具、命令行程序包装、免网络的单机部署 | 未见示例，配置形态见 17.3 |
| SSE | 一个长连接收事件 + 一个 POST 发请求 | 有 | 老版本 MCP 服务端、已有 SSE 网关 | `12306-mcp` 示例 |
| Streamable HTTP | 单一 HTTP 端点，POST 请求 + 可选流式响应 | 有/无状态皆可 | 新项目首选，穿透代理与网关友好 | `amap-maps` 示例 |

选型上有两条经验：

1. **新接入的服务一律优先 Streamable HTTP**。SSE 需要服务端维持长连接，在 Nginx、API 网关、Serverless 环境里都容易踩坑：缓冲区不刷新、连接被空闲超时切断、多副本负载不均。Streamable HTTP 是普通 HTTP 请求，天然能过这些中间件。
2. **stdio 只适合"工具就在本机"的场景**。它由客户端 fork 子进程，优点是零网络、零鉴权；缺点是生命周期跟着 JVM 走，容器化部署时子进程与主进程的资源配额要单独考虑。

需要说明的是，仓库根 `pom.xml` 里通过 `mcp-bom` 统一管理 MCP Java SDK 版本（`mcp.sdk.version` 为 2.2.0），examples 模块用的是 Spring AI 2.1.0 的 `spring-ai-starter-mcp-client`。传输层的具体类名来自 MCP Java SDK：`HttpClientSseClientTransport`、`HttpClientStreamableHttpTransport`，以及 SSE 场景下常见的一对 `McpClient` / `McpSyncClient`。

### 17.2.3 一次工具调用的完整时序

把协议开销看清楚，后面排查超时才有的放矢。一次"MCP 工具被模型调用"大致经过这些环节：

```text
应用启动
  └─ 建 transport（HTTP 客户端 / 子进程）
       └─ initialize()            握手：交换协议版本与 capabilities
            └─ listTools()        拉取工具声明，转成 ToolCallback

用户提问
  └─ 模型返回 tool_calls
       └─ ToolCallback.call(args)
            └─ callTool(request)  JSON-RPC → HTTP POST /mcp
                 └─ 服务端执行
                      └─ 返回 content 列表
                           └─ 适配层拼成字符串
                                └─ 作为 tool 消息回灌给模型
                                     └─ 模型继续生成
```

这条链上有四个可能超时的地方：建连、握手、单次 `callTool`、以及模型自身。它们的超时配置分散在三个不同的地方（HTTP 客户端、MCP 客户端、模型客户端），所以"调用很慢"这类问题必须先定位究竟是哪一段慢，而不是一味调大 `requestTimeout`。一个实用的做法是：在适配层的 `Function` 里对 `callTool` 单独计时并打日志，把 MCP 耗时和模型耗时分开统计。

另一个时序上的事实：`listTools()` 通常在启动期调用一次就够了，工具声明不会每轮变化。但如果你要支持服务端热更新工具集，就需要周期性重新拉取，此时要注意——模型上下文里已经带着旧工具定义了，重新拉取只影响下一轮对话，不会追溯修改历史消息。

## 17.3 依赖与配置

### 17.3.1 Maven 依赖

客户端只需要一个 starter。它由 Spring AI 提供，通过 `spring-ai-bom` 管理版本，所以不必写 `<version>`：

```xml
<dependency>
    <groupId>org.springframework.ai</groupId>
    <artifactId>spring-ai-starter-mcp-client</artifactId>
</dependency>
```

对应仓库路径：`examples/documentation/pom.xml` 第 102 至 105 行、`examples/deepresearch/pom.xml` 第 85 至 88 行，以及 `spring-ai-alibaba-studio/pom.xml` 第 49 至 52 行，三处引用的都是这个坐标。

如果你还要在 `StateGraph` 里用现成的 MCP 节点，额外引入 Spring AI Alibaba 的内置节点模块：

```xml
<dependency>
    <groupId>com.alibaba.cloud.ai</groupId>
    <artifactId>spring-ai-alibaba-starter-builtin-nodes</artifactId>
</dependency>
```

`com.alibaba.cloud.ai.graph.node.McpNode` 就在这个模块里（源码路径 `spring-boot-starters/spring-ai-alibaba-starter-builtin-nodes/src/main/java/com/alibaba/cloud/ai/graph/node/McpNode.java`）。注意它依赖 Spring AI 的 `spring-ai-mcp` 模块，也就是说它走的是 MCP Java SDK 的原生客户端，而不是 starter 自动装配出来的那套 Bean。

### 17.3.2 最小可用的 YAML

仓库里 `examples/documentation/src/main/resources/application.yml` 给了一份可直接对照的配置，含四种关键写法：

```yaml
spring:
  ai:
    mcp:
      client:
        enabled: true
        name: saa-mcp-client
        toolcallback:
          enabled: true
        type: async
        streamable-http:
          connections:
            amap-maps:
              url: ${MODEL_SCOPE_AMAP_BASE_URL}
              endpoint: mcp
        sse:
          connections:
            12306-mcp:
              url: ${MODEL_SCOPE_12306_BASE_URL}
              sse-endpoint: sse
```

逐项拆开：

| 配置键 | 作用 | 仓库中的值 |
|--------|------|------------|
| `spring.ai.mcp.client.enabled` | 是否启用 MCP 客户端自动配置 | `true` |
| `spring.ai.mcp.client.name` | 客户端实例名，出现在服务端日志与兼容性校验里 | `saa-mcp-client` |
| `spring.ai.mcp.client.type` | `SYNC` 或 `ASYNC`；同一应用内不能混用 | `async` |
| `spring.ai.mcp.client.toolcallback.enabled` | 是否把 MCP 工具自动注册进 Spring AI 工具框架 | `true` |
| `spring.ai.mcp.client.request-timeout` | 单次请求超时 | `60000`（deepresearch 示例） |
| `...streamable-http.connections.<名>.url` | 服务基地址，不含端点路径 | 环境变量 |
| `...streamable-http.connections.<名>.endpoint` | 端点路径，如 `mcp` | `mcp` |
| `...sse.connections.<名>.url` | 同上 | 环境变量 |
| `...sse.connections.<名>.sse-endpoint` | SSE 端点路径，如 `sse` | `sse` |

两个容易忽略的点：

第一，`url` 与 `endpoint` 是分开的。仓库注释写得很直白——从魔搭社区拿到的地址要**去掉尾部 endpoint**，只保留基地址；端点由 `endpoint`（Streamable HTTP）或 `sse-endpoint`（SSE）单独声明。把完整地址塞进 `url` 会导致拼接出 `/mcp/mcp` 这类错误路径。

第二，`toolcallback.enabled` 默认为 `true`，只有当你希望"自己接管工具注册"时才需要显式关掉。`examples/documentation/src/main/resources/application-langfuse.yml` 里就有一处 `enabled: false`，用于只跑对话链路、不连 MCP 的跟踪演示。

`type` 的取值要留意大小写宽容度：配置里写的是小写 `async`，而枚举本身是 `SYNC`/`ASYNC`。Spring Boot 的宽松绑定会把 `async` 映射到 `ASYNC`，但如果你在代码里直接读这个枚举，请按大写处理。

## 17.4 核心 API 与源码对照

这一节把"工具怎么进来"的两条路走完：自动装配和手工装配。两条路最终都产出同一种东西——`ToolCallback` 数组。

### 17.4.1 自动装配：ToolCallbackProvider 从哪来

只要 `spring.ai.mcp.client.enabled=true` 且 `toolcallback.enabled=true`，starter 就会为每个配置好的 connection 创建一个 MCP 客户端，并把它们的工具汇总成一个 `ToolCallbackProvider` Bean。你在业务代码里注入的，永远是这个接口，而不是具体的实现类：

```java
@Service
public class RemoteMcpToolsExample {

    private final ToolCallbackProvider toolCallbackProvider;

    public RemoteMcpToolsExample(ToolCallbackProvider toolCallbackProvider) {
        this.toolCallbackProvider = toolCallbackProvider;
    }

    public void listAll() {
        ToolCallback[] toolCallbacks = toolCallbackProvider.getToolCallbacks();
        for (ToolCallback cb : toolCallbacks) {
            System.out.println(cb.getToolDefinition().name());
        }
    }
}
```

这段来自 `examples/documentation/.../framework/tutorials/mcp/RemoteMcpToolsExample.java` 第 62 至 68 行，是本章最需要记住的一行 API：`getToolCallbacks()` 返回数组，`ToolCallback` 的 `getToolDefinition()` 里有 `name()`、`description()`、`inputSchema()`。

为什么强调"注入接口"？因为自动装配的实现类会随 starter 版本变化（同步、异步、WebFlux、Streamable HTTP 各有不同实现），但 `ToolCallbackProvider` 是 Spring AI 工具框架的稳定契约。你的代码只依赖契约，升级时就不用改。

一个实际影响：**工具名冲突**。多个 MCP Server 可能都提供叫 `search` 的工具，汇总成一个数组后名字重复会导致模型端工具定义冲突。稳妥做法是让每个 Server 在 `connections` 里用能区分的前缀命名，或者在 17.4.2 手工装配时给工具名加前缀。

### 17.4.2 手工装配：自己的 MCP 客户端

配置文件的限制在于它是静态的。如果连接地址来自数据库、来自租户配置、或者你想在运行时按用户权限挑选服务器，就得自己建客户端。仓库里的 `RemoteMcpToolsExample` 给了完整流程，可以拆成五步。

**第一步，选传输并建 transport。** SSE 与 Streamable HTTP 的 builder 方法名不同，这是最容易写错的地方：

```java
// Streamable HTTP：基地址 + 端点 + JSON 映射器
McpClientTransport streamable = HttpClientStreamableHttpTransport
        .builder(baseUrl)
        .endpoint("mcp")
        .clientBuilder(HttpClient.newBuilder())
        .jsonMapper(new JacksonMcpJsonMapper(JsonMapper.shared()))
        .build();

// SSE：基地址 + sse 端点
McpClientTransport sse = HttpClientSseClientTransport.builder(baseUrl)
        .clientBuilder(httpBuilder)
        .sseEndpoint("sse")
        .build();
```

**第二步，建同步客户端。** 注意 `McpClient.sync(...)` 返回的是 builder，不是客户端：

```java
McpSyncClient mcpClient = McpClient.sync(transport)
        .requestTimeout(Duration.ofSeconds(60))
        .initializationTimeout(Duration.ofSeconds(60))
        .capabilities(McpSchema.ClientCapabilities.builder().roots(true).build())
        .build();
```

这里两个超时要区分：`initializationTimeout` 管 `initialize()` 握手，`requestTimeout` 管之后每一次 `listTools()`、`callTool()`。握手超时通常要比请求超时更短，因为握手只是一次往返；仓库示例把两者都设成 60 秒，属于宽松配置。

`capabilities(...roots(true))` 声明的是"客户端支持 roots 能力"，不是必需项；如果你的服务端不查询 roots，可以省略。

**第三步，显式初始化。** 协议要求：

```java
McpSchema.InitializeResult initResult = mcpClient.initialize();
log.info("serverInfo={}, capabilities={}",
        initResult.serverInfo(), initResult.capabilities());
```

**第四步，拉工具列表并转成 ToolCallback。** 这是整章的核心转换，示例里写得很直白：

```java
McpSchema.ListToolsResult toolsResult = mcpClient.listTools();
for (McpSchema.Tool mcpTool : toolsResult.tools()) {
    ToolCallback cb = FunctionToolCallback.builder(
                    mcpTool.name(),
                    (Map<String, Object> args) -> {
                        McpSchema.CallToolRequest req =
                                new McpSchema.CallToolRequest(mcpTool.name(), args);
                        McpSchema.CallToolResult res = mcpClient.callTool(req);
                        StringBuilder sb = new StringBuilder();
                        for (McpSchema.Content content : res.content()) {
                            if (content instanceof McpSchema.TextContent text) {
                                sb.append(text.text());
                            }
                        }
                        return sb.toString();
                    })
            .description(mcpTool.description())
            .inputType(Map.class)
            .build();
    toolCallbacks.add(cb);
}
```

三个细节值得停下来看：

- `FunctionToolCallback.builder(name, function)` 的第二个参数是 `java.util.function.Function`，输入类型声明为 `Map<String, Object>`，与 `inputType(Map.class)` 对应。如果你传的是自定义 POJO，这里就要换成对应类型，否则参数反序列化会失败。
- 返回值的拼装只处理了 `TextContent`。MCP 的 `content()` 是一个联合类型列表，还可能包含 image、resource 等。对文本类工具够用，对返回二进制或多模态结果的工具需要额外分支，否则会返回空字符串。
- 异常被包成 `{"error": "..."}` 字符串返回，而不是抛出去。这是有意的：工具异常抛到模型侧会中断整轮对话，返回结构化错误能让模型自行决定重试或换策略。这是写 MCP 工具适配层时的通用建议。

**第五步，关闭客户端。** MCP 客户端持有 HTTP 连接与 SSE 长连接，不关会泄漏。示例用 `List<McpSyncClient> clientsToClose` 收集，在 `finally` 里逐个 `close()`：

```java
finally {
    for (McpSyncClient client : clientsToClose) {
        if (client != null) {
            client.close();
        }
    }
}
```

如果这些客户端要长期复用（比如做成单例 Bean），就不能在方法里关，而应交给 Spring 容器的 `@PreDestroy` 或 `DisposableBean` 统一管理。手工模式下**生命周期完全由你负责**，这是它比自动装配更容易出事的地方。

## 17.5 在 ReactAgent 中使用 MCP 工具

`ReactAgent` 的 `Builder` 提供了两条接入通道，签名在 `spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/Builder.java`：

```java
public Builder tools(List<ToolCallback> tools)
public Builder tools(ToolCallback... tools)
public Builder toolCallbackProviders(ToolCallbackProvider... toolCallbackProviders)
```

于是有两种写法：

```java
// 写法一：直接把 Provider 交给 Agent，Agent 在构建时展开
ReactAgent agent = ReactAgent.builder()
        .name("travel_planning_assistant")
        .model(chatModel)
        .instruction("你是行程规划助手")
        .toolCallbackProviders(toolCallbackProvider)
        .saver(new MemorySaver())
        .build();

// 写法二：手工模式产出的 ToolCallback 数组
ReactAgent agent2 = ReactAgent.builder()
        .name("travel_planning_assistant")
        .model(chatModel)
        .instruction("你是行程规划助手")
        .tools(toolCallbacks.toArray(new ToolCallback[0]))
        .saver(new MemorySaver())
        .build();
```

两条通道在 `DefaultBuilder.gatherLocalTools()` 里汇合，收集顺序是：`tools` 直接传入的 → `toolCallbackProviders` 展开的 → `toolNames` 经 `resolver` 解析的 → `resolver` 提取的 → 拦截器提供的 → Hook 提供的。这个顺序在排查"工具没生效"时有直接用处：如果同名工具出现在多个来源，先被加入的那份通常胜出，你看到的定义可能不是你以为的那份。

调用方式与普通 Agent 没有区别，`stream` 之后观察节点名即可：

```java
Flux<NodeOutput> stream = agent.stream(message,
        RunnableConfig.builder().threadId("travel_planning_session").build());
```

示例里通过 `output.node()` 判断 `_AGENT_MODEL_` 与 `_AGENT_TOOL_`，分别取模型增量文本和工具调用记录。这两个节点名是 `ReactAgent` 内部图结构的固定标识，做日志与前端展示时可以直接用。

还有一个不太显眼但好用的入口：`Builder.toolNames(String...)`。它允许你只按名字挑工具，配合 `resolver` 在运行时解析。适合"配置里列了二十个工具，但某个租户只允许用其中三个"的场景——工具定义不必提前全部实例化。

## 17.6 在 StateGraph 中使用 MCP 工具

图里有两种用法，粒度和适用场景完全不同。

### 17.6.1 节点内自己建 ChatClient

仓库的 `graph/examples/McpNodeExample.java` 是这种思路：图节点不关心 MCP 协议，它只管拿一批 `ToolCallback` 建一个带工具的 `ChatClient`，然后执行。好处是彻底解耦，测试时换成假工具即可。

```java
public static CompiledGraph createGraph(ChatClient.Builder builder,
        ToolCallbackProvider provider, Set<String> allowedTools) throws GraphStateException {
    var tools = Arrays.stream(provider.getToolCallbacks())
            .filter(t -> allowedTools.contains(t.getToolDefinition().name()))
            .collect(Collectors.toUnmodifiableSet());
    return new StateGraph()
            .addNode("mcp", node_async(new McpNode(builder.clone(), tools)))
            .addEdge(START, "mcp")
            .addEdge("mcp", END)
            .compile();
}
```

节点实现只有三步：从状态里取 `query`、调 `ChatClient`、把结果写回 `mcpcontent`：

```java
public Map<String, Object> apply(OverAllState state) {
    String query = state.value("query", String.class).orElseThrow();
    String result = chatClient.prompt(query).call().content();
    return Map.of("mcpcontent", result);
}
```

这段代码里真正值得学的是**白名单校验**：

```java
var selectedNames = tools.stream()
        .map(t -> t.getToolDefinition().name()).collect(Collectors.toSet());
if (!selectedNames.equals(allowedTools) || tools.isEmpty()) {
    throw new IllegalArgumentException("Check the allowed MCP tool names");
}
```

它把"配置里写的工具名"和"服务端实际提供的工具名"做了一次全等比较，不一致就快速失败。MCP 服务端的工具集合是会变的（升级、灰度、下线），这种启动期校验能把"运行时才发现工具没了"提前到启动期。生产上建议保留这个模式。

### 17.6.2 用内置的 McpNode

如果你不想在节点里绕一层 `ChatClient`，Spring AI Alibaba 提供了一个直接调用 MCP 工具的节点：`com.alibaba.cloud.ai.graph.node.McpNode`，位于 `spring-ai-alibaba-starter-builtin-nodes` 模块。它的用法是构建器风格：

```java
NodeAction mcpNode = McpNode.builder()
        .protocol(McpNode.Protocol.STREAMABLE)
        .url("https://mcp.example.com")
        .tool("search_trains")
        .header("Authorization", "Bearer " + token)
        .param("from", "${departure}")
        .param("to", "${arrival}")
        .inputParamKeys(List.of("travel_date"))
        .outputKey("train_result")
        .build();
```

它的行为在源码里写得很清楚（`spring-boot-starters/spring-ai-alibaba-starter-builtin-nodes/src/main/java/com/alibaba/cloud/ai/graph/node/McpNode.java`）：

- `param(...)` 的值支持 `${stateKey}` 形式的占位符，节点执行时从 `OverAllState` 取值替换；替换逻辑用正则 `\$\{(.+?)\}` 匹配。
- `inputParamKeys(...)` 会先把状态里这些键的值整体塞进参数表，**再用 `param` 覆盖**。所以同名时 `param` 优先。
- 结果同时写入 `messages` 与 `outputKey`。写 `outputKey` 时取第一个 `TextContent` 的 `text`，没有就退化为整个 content 对象。

`Protocol` 枚举有三个值：`SSE`、`STREAMABLE`、`MODERN`。前两个对应 17.2.2 里的两种传输；`MODERN` 走的是 MCP Java SDK 的新式传输 `HttpClientMcpTransport`，配合 `McpSchemaConverter` 做结果转换，对应 MCP 协议较新的无状态版本。默认值是 `SSE`，也就是说如果你只写 `url` 和 `tool`，它会按 SSE 去连——这是个容易踩的默认值，连 Streamable HTTP 服务端时必须显式指定。

另外注意它内部对路径的处理：`url` 的 path 为空或 `/` 时，`MODERN` 与 `STREAMABLE` 都会补 `/mcp`；SSE 分支则会把 path 规整成以 `/sse` 结尾。所以这个节点对"基地址"是宽容的，但对"基地址里已经带了别的端点"不宽容。

## 17.7 MCP Server 侧的暴露思路

前面一直在讲怎么当客户端。反过来，怎么把自己的能力暴露成 MCP 服务端？

本仓库**没有**内置 MCP Server 的示例工程，服务端能力由 Spring AI 的 `spring-ai-starter-mcp-server` 提供。它的基本思路是：把现有的 `@Tool` 方法或 `ToolCallback` 集合交给服务端，由服务端负责协议编解码与传输。

从 Spring AI Alibaba 已有代码能反推出两件事。

**第一，工具定义与 ToolCallback 是可以互相转换的。** `NacosMcpGatewayToolCallback`（`spring-boot-starters/spring-ai-alibaba-starter-config-nacos/src/main/java/com/alibaba/cloud/ai/agent/nacos/tools/NacosMcpGatewayToolCallback.java`）就是一个手工实现的 `ToolCallback`：它自己提供 `ToolDefinition`，在 `call` 时通过 HTTP 去调远端 MCP 服务。反过来，服务端要做的就是把一个个 `ToolCallback` 包装成 MCP 的 tool 声明。理解了这一点，"服务端怎么暴露"就不再神秘——它和你 17.4.2 里做的转换是同一件事的两个方向。

**第二，注册与发现是独立的关注点。** 仓库里 `spring-ai-alibaba-mcp-registry` 出现在 `spring-ai-alibaba-starter-config-nacos` 的依赖里，用于把 MCP 服务注册到 Nacos 并从 Nacos 发现。`NacosMcpToolsInjector` 从 Nacos 配置中心读 `mcp-servers.json`（dataId 为 `mcp-servers.json`，group 为 `ai-agent-<agentName>`），解析成 `McpServersVO`，再交给 `NacosMcpGatewayToolsInitializer` 生成 `ToolCallback` 列表。

这条链路里有两个治理点值得借鉴：

- **协议白名单**：`NacosMcpGatewayToolsInitializer` 只接受 `http`、`https`、`mcp-sse` 与 streamable 这几类协议，其余直接记 error 日志跳过。
- **工具白名单**：`McpServersVO.McpServerVO` 带 `whiteTools` 字段，不在白名单里的工具 `continue` 掉。

这两条正是 MCP 集成最容易缺失、出事最严重的两处防护。

## 17.8 参数与配置对照表

### 17.8.1 客户端 YAML 参数

| 参数 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `spring.ai.mcp.client.enabled` | boolean | `true` | 总开关 |
| `spring.ai.mcp.client.name` | String | — | 客户端实例名，兼容性校验用 |
| `spring.ai.mcp.client.type` | SYNC / ASYNC | `SYNC` | 同一应用内不可混用 |
| `spring.ai.mcp.client.toolcallback.enabled` | boolean | `true` | 是否自动注册工具 |
| `spring.ai.mcp.client.request-timeout` | Duration | 视版本 | 单次请求超时，可写 `60s` 或毫秒数 |
| `...streamable-http.connections.<名>.url` | String | — | 基地址，不含端点 |
| `...streamable-http.connections.<名>.endpoint` | String | — | 端点路径 |
| `...sse.connections.<名>.url` | String | — | 基地址 |
| `...sse.connections.<名>.sse-endpoint` | String | — | SSE 端点路径 |

`stdio` 类连接在 starter 里同样是 `connections` 下的一个命名条目，通常需要给出启动命令、参数与环境变量。仓库内没有 stdio 的示例配置，具体键名请以所用 starter 版本的属性类为准——不同版本对 `stdio` 子项的命名有过调整，照抄别处的 YAML 不一定能绑定成功。

### 17.8.2 手工客户端的三个超时

| 方法 | 影响范围 | 建议 |
|------|----------|------|
| `initializationTimeout(Duration)` | `initialize()` 握手 | 5～15 秒，只做一次往返 |
| `requestTimeout(Duration)` | `listTools()`、`callTool()` | 按工具最慢耗时设，通常 30～120 秒 |
| HTTP 层 `connectTimeout` | TCP 建连 | 5～10 秒，与上面两者独立 |

三者是叠加关系，不是覆盖关系。一个请求可能先卡在建连、再卡在请求超时，排查时要把三段时间分别打点。

### 17.8.3 McpNode 构建参数

| 方法 | 必填 | 说明 |
|------|------|------|
| `url(String)` | 是 | 服务地址，path 为空时自动补 `/mcp` 或 `/sse` |
| `tool(String)` | 是 | 工具名，支持 `${stateKey}` 占位 |
| `protocol(Protocol)` | 否 | `SSE` / `STREAMABLE` / `MODERN`，默认 `SSE` |
| `header(name, value)` | 否 | 自定义请求头，鉴权常用 |
| `param(name, value)` | 否 | 工具入参，支持 `${stateKey}` 占位 |
| `inputParamKeys(List<String>)` | 否 | 从状态批量取入参，优先级低于 `param` |
| `outputKey(String)` | 否 | 结果写入状态的键名；不写只进 `messages` |

### 17.8.4 安全与超时治理清单

MCP 把工具搬到了进程外，等于把攻击面和故障面也搬了出去。下面这张清单按"上线前必须做"和"建议做"分开。

| 项目 | 级别 | 做法 |
|------|------|------|
| 传输加密 | 必须 | 生产环境只用 HTTPS；`http://` 仅限本机调试 |
| 凭据不落配置 | 必须 | `header` 里的 token 走环境变量或配置中心，别写进 `application.yml` |
| 工具白名单 | 必须 | 启动期比对 `getToolCallbacks()` 与允许列表，不一致就快速失败（17.6.1） |
| 服务端鉴权 | 必须 | 自建 MCP Server 时校验 `Authorization`；`McpNode.header(...)` 就是给这个用的 |
| 三段超时 | 必须 | 建连、握手、单次请求分别配置，别只设 `requestTimeout` |
| 失败降级 | 必须 | 工具异常转结构化错误返回，不抛穿到对话层（17.4.2） |
| 结果长度截断 | 建议 | 远端返回可能很大，进上下文前按字符数截断并标注 |
| 调用审计 | 建议 | 记录工具名、参数摘要、耗时、结果大小；参数里的敏感字段要脱敏 |
| 连接复用 | 建议 | 长期客户端做成 Bean，避免每次请求新建 |
| 协议白名单 | 建议 | 只允许预期的传输类型，拒绝配置里出现的意外协议 |

其中"工具白名单"和"三段超时"这两条，在仓库的 `NacosMcpGatewayToolsInitializer` 与 `McpNode` 里都能找到对应实现，可以直接借鉴而不是从零设计。

超时值的确定方法也值得说清楚：不要拍脑袋写 60 秒。正确顺序是——先在不设超时的情况下跑一批真实请求，统计 P99；再把 `requestTimeout` 设成 P99 的 1.5 到 2 倍；最后确认这个值小于模型侧的整体超时，否则模型先放弃了，MCP 还在等。三者是包含关系，外层必须比内层长。

## 17.9 常见坑

**坑一：把完整端点地址填进 `url`。** 配置里 `url` 是基地址，端点靠 `endpoint` 单独给。两者都填端点路径，最终会拼出重复路径，表现为 404 或 "Session not found"。仓库 YAML 的注释专门提醒了这点。

**坑二：`type` 写了 `async` 却按同步方式用。** `ASYNC` 模式下自动装配产出的是异步客户端相关的 Bean，返回类型与同步模式不同。同一应用里混用同步与异步客户端会直接启动失败，这是 starter 明确禁止的。

**坑三：手工客户端忘了 `initialize()`。** 直接 `listTools()` 可能拿不到工具或抛出状态错误。协议要求的顺序不能省，`McpNode` 内部也是在 `callTool` 之前先 `client.initialize()`。

**坑四：工具名跨服务冲突。** 多个 Server 汇总到一个数组时，重名工具不会自动改名。表现为模型调 A 服务的工具却打到了 B 服务。解决方式是给 `connections` 里的工具加统一前缀，或在手工装配时重命名。

**坑五：只处理 `TextContent`。** 这是最常见的适配层缺陷。返回值里只要有非文本内容就被静默丢弃，模型收到空字符串，然后胡编一个答案。要么完整处理各类 content，要么在检测到非文本时明确返回"该工具返回了非文本结果"。

**坑六：客户端不关。** 手工模式下的 `McpSyncClient` 持有连接池与潜在的长连接。方法级创建、方法级不关，短时间内就能把连接打满。长期复用的客户端应做成 Bean 并托管生命周期。

**坑七：超时只设了一处。** 握手超时、请求超时、建连超时是三个不同的地方。只设 `requestTimeout` 时，握手阶段卡住会表现为"启动后第一次调用很久没响应"，很容易误判成模型慢。

**坑八：把 MCP 工具当成"一定可用"。** 远程服务会挂、会限流、会改接口。生产环境至少要有：启动期工具白名单校验（17.6.1 的写法）、调用失败的结构化错误返回（17.4.2 的写法）、以及降级时不把异常抛穿到对话层的兜底。

## 17.10 小结

MCP 把工具从代码里搬到协议里，代价是多了一层网络与生命周期管理，收益是接入新能力不再需要改智能体代码。本章的落点可以压缩成四句话：

1. 传输优先选 Streamable HTTP，stdio 只在工具与主进程同机时用，SSE 留给存量服务。
2. 能用 YAML 就用 YAML：`spring.ai.mcp.client` 下的 `enabled`、`type`、`toolcallback.enabled` 加两类 `connections`，五分钟就能接上一个远程工具。
3. 需要动态连接时，按"建 transport → 建 client → initialize → listTools → 转 ToolCallback → 关 client"六步手工装配，异常转结构化返回，生命周期交给容器。
4. 接入 `ReactAgent` 用 `toolCallbackProviders` 或 `tools`，接入 `StateGraph` 用节点内 `ChatClient` 或内置 `McpNode`；服务端暴露与客户端消费是同一套工具定义的两种方向。

下一章转向分布式：当智能体不再是一个进程里的对象，而是跨机器、跨框架的服务时，A2A 协议与 Nacos 注册中心会接手第16章留下的"编排"问题。

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第16章-多智能体编排模式/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第18章-A2A与Nacos分布式智能体/" class="chapter-nav__next">下一章 →</a>
</div>

