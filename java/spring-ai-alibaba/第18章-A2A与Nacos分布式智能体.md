---
layout: default
title: 第18章：A2A 与 Nacos 分布式智能体
---

# 第18章：A2A 与 Nacos 分布式智能体

第16章把 `SequentialAgent`、`LlmRoutingAgent` 摆进同一张图，前提是它们跑在同一个 JVM 里、共用同一个 `ChatModel`、共享同一份状态。真实组织的切分方式往往不是这样：数据分析能力归数据团队，翻译能力归本地化团队，风控能力归风控团队，各自是独立的 Spring Boot 服务，各自有模型配额、发版节奏和权限边界。让它们互相调用，靠容器里的 Bean 注入是不行的，得有一个跨进程的约定。

**A2A（Agent-to-Agent）** 就是这个约定：智能体用一份 JSON 介绍自己（AgentCard），通过两个固定的 HTTP 端点收消息、给结果，请求体用 JSON-RPC 2.0 表达，长任务有 task 状态，流式结果走 SSE。**Nacos** 负责另一半问题——某个名字的智能体，此刻在哪台机器、哪个端口。

Spring AI Alibaba 把协议侧和注册侧都收进了 `spring-ai-alibaba-starter-a2a-nacos`：服务端自动把容器里的 `ReactAgent` 导出成 A2A 端点，客户端用 `A2aRemoteAgent` 把一个远程名字变成可以 `invoke` 的本地智能体对象。本章沿着“协议怎么走、卡片怎么写、服务怎么配、代码怎么调、坑在哪”这条线走一遍。

## 18.1 本章导读

| 你想做的事 | 主要组件 | 对应小节 |
|------------|----------|----------|
| 搞清 A2A 和 MCP 各自的边界 | 协议定位 | 18.2 |
| 知道对端会往哪个路径发什么 | `JsonRpcA2aRouterProvider`、JSON-RPC 方法集 | 18.3 |
| 让外部系统认出你的智能体 | `AgentCard`、`/.well-known/agent.json` | 18.4 |
| 把 starter 加进项目并配通 | `spring.ai.alibaba.a2a.*` | 18.5 |
| 弄清自动配置依次干了什么 | `A2aServer*AutoConfiguration`、`NacosA2a*AutoConfiguration` | 18.6 |
| 写一个能跑通的注册、发现、调用闭环 | `ReactAgent`、`AgentCardProvider`、`A2aRemoteAgent` | 18.7 |
| 把远程智能体塞进本地图 | `A2aRemoteAgent.asNode()` | 18.8 |
| 上线前查一遍配置项 | 参数对照表 | 18.9 |
| 处理鉴权与超时 | 网关、`AgentCard` 的 security 字段、HTTP 调用 | 18.10 |

一个前置提醒：本章的类名、配置键全部来自仓库 `main` 分支（`2.1.0.2-SNAPSHOT`）的源码，A2A SDK 版本是 `0.2.5`，Nacos 客户端是 `3.3.0`。A2A 协议本身还在快速演进，如果你换了 SDK 版本，`io.a2a.spec` 下的模型签名很可能不同，遇到编译不通过先核对 SDK 版本，而不是怀疑 starter。

## 18.2 MCP 与 A2A 的分工

第17章讲的 MCP 解决的是“智能体怎么用工具”，本章的 A2A 解决的是“智能体怎么用智能体”。两者都是对外协议，但被调用方的性质完全不同：

| 维度 | MCP | A2A |
|------|-----|-----|
| 被调用方 | 工具函数、资源、提示模板 | 一个有模型、有工具、有提示词的智能体 |
| 能力描述 | tool 的 JSON Schema | AgentCard（skills、capabilities、protocolVersion） |
| 状态模型 | 大多无状态，一问一答 | task + contextId + messageId，长任务可查询、可取消、可重订阅 |
| 传输 | stdio、SSE、streamable HTTP | JSON-RPC over HTTP，流式用 SSE |
| 发现方式 | 客户端配置里静态登记 | Nacos 等注册中心动态发现 |
| 谁写逻辑 | 工具作者写函数 | 智能体作者写提示词和工具集 |

换成一句话：**MCP 让智能体长出“手”，A2A 让智能体找到“同事”**。两者不冲突，一个通过 A2A 暴露出去的智能体，内部完全可以挂一堆 MCP 工具——第17章那个 MCP 服务端只要再加一个 Agent Bean，就能同时成为 A2A 的服务提供者。

那能不能只用 MCP 把别的智能体当工具用？技术上可以，但会丢掉几样东西：对方的 task 生命周期（跑到一半失败能不能续）、对方的多轮上下文（`contextId`）、对方的流式中间结果（SSE 帧）、以及对方自己的工具调用过程。A2A 把这些当成一等公民，代价是协议更重、对端要按规范实现。

## 18.3 协议层：JSON-RPC 与两个 HTTP 端点

### 18.3.1 端点只有两个

一个标准 A2A 服务端对外只暴露两个路径，默认值定义在 `JsonRpcA2aRouterProvider` 里：

| 方法 | 路径 | 作用 | 默认值来源 |
|------|------|------|------------|
| GET | `/.well-known/agent.json` | 返回 AgentCard，供发现与自描述 | `DEFAULT_WELL_KNOWN_URL` |
| POST | `/a2a` | 接收 JSON-RPC 请求，`message/stream` 时返回 `text/event-stream` | `DEFAULT_MESSAGE_URL` |

这两个路径可以改：`spring.ai.alibaba.a2a.server.agent-card-url` 和 `spring.ai.alibaba.a2a.server.message-url`。但要注意改 `message-url` 会连带改 AgentCard 里的 `url` 字段（服务端把 `http://地址:端口` 拼上 `message-url` 作为对外地址），所有已注册到 Nacos 的客户端拿到的地址都会跟着变——所以这是发版级别的变更，不是随手能调的小开关。

多智能体模式下路径会多一层：`GET /.well-known/agent.json/{agentName}` 和 `POST /a2a/{agentName}`，由 `MultiAgentJsonRpcRouterProvider` 提供。也就是说单智能体模式的端点在外层，多智能体模式把 agent 名放进了路径。

### 18.3.2 JSON-RPC 信封与方法集

请求体的外形是 JSON-RPC 2.0 的四件套：`jsonrpc`、`id`、`method`、`params`。方法集来自 A2A 规范，服务端的 `JsonRpcA2aRequestHandler` 按方法分派：

| 方法 | 语义 | 响应形态 |
|------|------|----------|
| `message/send` | 发一条消息，等最终结果 | 一次性 JSON-RPC 响应 |
| `message/stream` | 发一条消息，订阅执行过程 | SSE，每帧一个 JSON-RPC 响应 |
| `tasks/get` | 按 taskId 查任务状态 | 一次性响应 |
| `tasks/cancel` | 请求取消任务 | 一次性响应 |
| `tasks/resubscribe` | 断线后重新订阅任务事件 | SSE |
| `tasks/pushNotificationConfig/set` | 设置回调地址 | 一次性响应 |
| `tasks/pushNotificationConfig/get` | 查回调配置 | 一次性响应 |
| `tasks/pushNotificationConfig/list` | 列回调配置 | 一次性响应 |
| `tasks/pushNotificationConfig/delete` | 删回调配置 | 一次性响应 |

服务端处理逻辑很薄：先用 Jackson 读一遍 `method`，是 `message/stream` 或 `tasks/resubscribe` 就走 Flux（最终转成 SSE），否则走一次性响应；遇到不认识的方法返回 `UnsupportedOperationError`。分派前它会往 `params.metadata` 里塞一个 `isStreaming` 标记，下游的 `GraphAgentExecutor` 靠这个标记决定用 `invoke` 还是流式执行。

一条 `message/send` 请求长这样（这也是 18.7 里用 curl 手工验证时可以直接粘贴的报文）：

```json
{
  "jsonrpc": "2.0",
  "id": "6f1c2a1e-4b3a-4c0e-9f5a-1b2c3d4e5f60",
  "method": "message/send",
  "params": {
    "message": {
      "kind": "message",
      "messageId": "9a8b7c6d5e4f",
      "role": "user",
      "parts": [
        { "kind": "text", "text": "请给出一条数据分析建议" }
      ]
    },
    "metadata": {
      "threadId": "thread-001",
      "userId": "u-1001"
    }
  }
}
```

响应体里 `result` 可能是 Task、Message、`status-update`、`artifact-update` 中的一种，具体取决于对端执行到哪一步。客户端不能假设 `result` 一定是纯文本——`A2aNodeActionWithConfig` 的 `extractResponseText` 就按 `artifacts`、`parts`、`message.parts` 的顺序依次尝试，最后才报错。

`metadata` 里的 `threadId` 和 `userId` 不是 A2A 规范的必填字段，而是 Spring AI Alibaba 客户端和服务端之间的约定：客户端从 `RunnableConfig` 取出线程号塞进去，服务端 `GraphAgentExecutor` 再把它还原成 `RunnableConfig` 的 `threadId`。同厂商互通没问题，跨厂商调用时别指望对方一定读得懂这两个键。

### 18.3.3 一条消息的旅程

把上面这些串起来，一次远程调用在两侧各自的路径是这样的：

```text
调用方（A2aRemoteAgent）
   |  buildSendMessageRequest(): 组装 JSON-RPC 报文
   v
POST {AgentCard.url}                      <-- 地址来自远端卡片
   |
   v
JsonRpcA2aRouterProvider / MessageHandler  <-- 服务端暴露的 RouterFunction
   |
   v
JsonRpcA2aRequestHandler                   <-- 读 method、注入 isStreaming
   |
   v
DefaultRequestHandler（a2a-java-sdk）       <-- 任务状态机、事件队列
   |
   v
GraphAgentExecutor                         <-- 把 parts 里的文本拼成 input
   |
   v
ReactAgent -> ChatModel / 工具             <-- 真正干活
   |
   v
EventQueue -> JSON-RPC 响应 或 SSE 帧
   |
   v
A2aNodeActionWithConfig.extractResponseText()  <-- 抽最后一段文本
```

这条链路里有两个地方容易断：一是 `AgentCard.url` 如果是内网 IP 或者容器映射后的错误端口，请求根本发不出去；二是远端返回的是中间态（`submitted`），客户端抽不到文本，看着像“调用成功但结果为空”。两件事都会在 18.11 展开。

## 18.4 AgentCard：分布式智能体的自我介绍

A2A 的设计里，客户端不需要任何先验知识。它只知道一个地址，`GET /.well-known/agent.json` 拿回一张卡片，卡片上有名字、描述、能力、消息地址、是否需要认证。整张卡片就是分布式场景下的“接口定义”。

卡片在配置里对应 `spring.ai.alibaba.a2a.server.card`，字段由 `A2aAgentCardProperties` 定义：

| 字段 | 类型 | 说明 |
|------|------|------|
| `name` | String | 智能体名，也是注册到 Nacos 的键 |
| `description` | String | 一句话描述 |
| `url` | String | 消息端点绝对地址；不配则由服务端拼出来 |
| `provider` | AgentProvider | 提供方信息（organization、url） |
| `documentationUrl` | String | 文档地址 |
| `capabilities` | AgentCapabilities | 是否支持 streaming、pushNotifications 等 |
| `defaultInputModes` | List`<String>` | 默认输入模态，默认 `text/plain` |
| `defaultOutputModes` | List`<String>` | 默认输出模态，默认 `text/plain` |
| `skills` | List`<AgentSkill>` | 能力清单，供上层路由参考 |
| `supportsAuthenticatedExtendedCard` | boolean | 是否支持鉴权后拉取扩展卡片 |
| `securitySchemes` | Map | 安全方案声明 |
| `security` | List | 安全要求声明 |
| `iconUrl` | String | 图标 |
| `additionalInterfaces` | List | 额外接口列表（多实例、多传输） |

不配 `card` 也能启动，`A2aServerAgentCardAutoConfiguration` 会从根智能体和 `server` 段兜底拼出卡片。兜底规则值得逐条看，因为排错时多半卡在这里：

| 卡片字段 | 兜底来源 |
|----------|----------|
| `name` | `card.name`，未配则 `rootAgent.name()` |
| `description` | `card.description`，未配则 `rootAgent.name()`（源码确实回退到 name，不是 description） |
| `defaultInputModes` | `["text/plain"]` |
| `defaultOutputModes` | `["text/plain"]` |
| `capabilities` | `streaming(true)` |
| `version` | `spring.ai.alibaba.a2a.server.version`，默认 `1.0.0` |
| `protocolVersion` | 常量 `0.2.5`（`A2aConstants.DEFAULT_A2A_PROTOCOL_VERSION`） |
| `preferredTransport` | `spring.ai.alibaba.a2a.server.type`，默认 `JSONRPC` |
| `url` | `card.url`，未配则 `http://{address}:{port}{message-url}` |
| `additionalInterfaces` | `[(server.type, url)]` |

两处细节值得停一下。第一，`description` 兜底回退的是智能体名，所以不配 `card.description` 时，对外暴露的描述等于名字，客户端界面上会看到一串下划线命名。第二，`url` 是由 `server.address` + `server.port` + `message-url` 拼出来的绝对地址，而 `address` 优先取 `server.address`，取不到就取本机第一个非回环 IPv4。在 Docker 或 K8s 里，这个地址几乎必然是错的（容器网卡地址外部不可达），必须显式配 `card.url` 或者 `server.address`。

## 18.5 依赖与最小配置

依赖只有一条，版本交给 BOM 管：

```xml
<dependency>
    <groupId>com.alibaba.cloud.ai</groupId>
    <artifactId>spring-ai-alibaba-starter-a2a-nacos</artifactId>
</dependency>
```

这个 starter 自带 `spring-boot-starter-web`、`nacos-client`、`nacos-maintainer-client`，以及 A2A SDK 的 `a2a-java-reference-server` 和 `a2a-java-sdk-server-common`。换句话说，加完依赖、放一个 `ReactAgent` Bean，端点就有了，不需要自己写 Controller，也不需要手写 RouterFunction。

最小配置长这样：

```yaml
server:
  port: 8080

spring:
  ai:
    alibaba:
      a2a:
        server:
          version: 1.0.0
          message-url: /a2a
          card:
            name: data_analysis_agent
            description: 专门用于数据分析和统计计算的智能体
        nacos:
          server-addr: 127.0.0.1:8848
          namespace: public
          username: nacos
          password: nacos
          discovery:
            enabled: true
          registry:
            enabled: true
```

Nacos 段的配置键都能在 `NacosA2aProperties` 里找到对应字段：

| 配置键 | 默认值 | 说明 |
|--------|--------|------|
| `spring.ai.alibaba.a2a.nacos.server-addr` | `127.0.0.1:8848` | Nacos 地址，空则用 `DEFAULT_ADDRESS` |
| `...nacos.namespace` | `public` | 命名空间 |
| `...nacos.username` | 无 | 认证用户名 |
| `...nacos.password` | 无 | 认证密码 |
| `...nacos.access-key` | 无 | 阿里云 MSE 场景使用 |
| `...nacos.secret-key` | 无 | 阿里云 MSE 场景使用 |
| `...nacos.endpoint` | 无 | MSE 接入点，支持 `host:port` |
| `...nacos.discovery.enabled` | `true` | 是否启用发现（查别人的卡片） |
| `...nacos.registry.enabled` | `true` | 是否启用注册（发布自己的卡片） |
| `...nacos.registry.register-as-latest` | `true` | 同名卡片重复发布时是否以最新为准 |

`discovery.enabled` 和 `registry.enabled` 的默认值都是 `true`——两个自动配置类上的 `@ConditionalOnProperty` 都写了 `matchIfMissing = true`。这意味着只要 classpath 里有这个 starter，即使一行 Nacos 配置都不写，应用启动时也会尝试连 `127.0.0.1:8848`。本地没装 Nacos 的环境（单元测试、CI、离线演示）要把两个开关显式关掉，否则启动日志里会多出一串连接重试，严重时拖慢启动。`examples/documentation` 里的 `application-langfuse.yml` 就是这么做的，用来看单测或本地调试时怎么关。

再强调一次语义差别：`registry.enabled` 是“把我自己发布出去”，`discovery.enabled` 是“让我能查到别人”。一个服务可以只做提供者、只做消费者、或者两个都做。只做消费者时把 `registry` 关掉更干净：注册链路需要同时存在 `AgentCard` 与 `Agent` Bean 才会启用 `AgentRegistryService`，但开关本身仍会创建一份 `A2aService` 连接，多连一次没意义。

## 18.6 核心 API 与源码对照

### 18.6.1 服务端：自动配置依次做了什么

`AutoConfiguration.imports` 里列了八个类，它们之间有顺序和条件依赖。按启动顺序读一遍，比看任何文档都直观：

| 自动配置类 | 生效条件 | 产出 |
|------------|----------|------|
| `A2aServerMultiAgentAutoConfiguration` | 存在 `spring.ai.alibaba.a2a.server.agents.*` 属性 | `MultiAgentRequestRouter`、每个智能体的 `AgentCard` 与 handler |
| `A2aServerAgentCardAutoConfiguration` | 无 `AgentCard`、无 `MultiAgentRequestRouter` Bean，且有 `Agent` Bean | 单个 `AgentCard` |
| `A2aServerHandlerAutoConfiguration` | 有 `AgentCard` 与 `Agent`，且非多智能体 | `AgentExecutor`、`RequestHandler`、`JSONRPCHandler`、`JsonRpcA2aRequestHandler`，以及内存版 `TaskStore`、`QueueManager` |
| `A2aServerAutoConfiguration` | 有 `JsonRpcA2aRequestHandler`，且非多智能体 | `RouterFunction`（GET 卡片、POST 消息） |
| `A2aServerRegistryAutoConfiguration` | 有 `AgentCard` 与 `AgentRegistry` | `AgentRegistryService` |
| `NacosA2aRegistryAutoConfiguration` | `registry.enabled` | `A2aService`、`NacosA2aOperationService`、`NacosAgentRegistry` |
| `NacosA2aDiscoveryAutoConfiguration` | `discovery.enabled` | `A2aService`、`NacosAgentCardProvider` |
| `A2aClientAgentCardProviderAutoConfiguration` | 配了 `client.card.well-known-url` 或 `client.card.name` | `RemoteAgentCardProvider` 或静态 `AgentCardProvider` |

两个细节决定排错方向。`A2aServerHandlerAutoConfiguration` 对根智能体做了类型检查，只接受 `ReactAgent` 和 `A2aRemoteAgent`，其它类型直接抛 `IllegalArgumentException`，并附带一句“其它类型后续支持”。所以别指望把 `SequentialAgent` 或 `ParallelAgent` 直接当 A2A 服务端根节点，想暴露编排能力，外面得再包一个 `ReactAgent`。

第二个细节：注册动作由 `AgentRegistryService` 用 `@EventListener(ApplicationReadyEvent.class)` 触发，也就是容器完全就绪之后才发注册请求。启动日志里看到 `Auto register agent ... into Registry Nacos[...] ... successfully` 才算注册成功；只看到 Tomcat 起来了不代表注册成功。注册失败不会让应用启动失败（异常被 catch 并记 error 日志），这是刻意的设计，但也意味着“注册失败”很容易被忽略。

### 18.6.2 注册到 Nacos 到底写了什么

`NacosA2aOperationService.registerAgent` 做两件事：先把 `io.a2a.spec.AgentCard` 转成 Nacos 自己的 `AgentCard` 模型，调 `a2aService.releaseAgentCard(...)` 发布卡片；再用 `A2aServerProperties` 里的 `address`、`port`、`messageUrl` 组成 `AgentEndpoint`，调 `registerAgentEndpoint(...)` 登记地址。

所以 Nacos 里存的是“卡片 + 地址”两样东西，不是一份配置文件。这也解释了为什么改 `server.address` 或 `message-url` 之后必须重新发版：旧端点还在 Nacos 里，客户端拿到的还是旧地址。`register-as-latest` 默认 `true`，同名卡片重复发布会覆盖；想保留历史版本做灰度，要把它关掉并配合 Nacos 侧的版本策略，这一层的能力在 Nacos，starter 只做透传。

还有一个容易误解的点：Nacos 控制台里的服务名不是你配置的 `name`，而是 Nacos A2A 服务自己的编码规则（README 里给出的例子形如 `____:data_095analysis_095agent::1.0.0`）。用 `curl` 查 Nacos 的 REST API 验证注册时，要照控制台里显示的服务名复制，别自己拼。

### 18.6.3 客户端：AgentCardProvider 与 A2aRemoteAgent

客户端侧只有两个角色：`AgentCardProvider` 负责“名字到卡片”，`A2aRemoteAgent` 负责“卡片到可调用的 Agent”。接口本身在 `spring-ai-alibaba-agent-framework` 里，只有三个方法：`getAgentCard()`、`getAgentCard(String agentName)`、`supportGetAgentCardByName()`，后两个都有默认实现（默认抛 `UnsupportedOperationException`、返回 `false`）。

两个实现分布在两侧：

| 实现 | 所在模块 | 取卡方式 | 是否按名取卡 |
|------|----------|----------|--------------|
| `NacosAgentCardProvider` | starter | `a2aService.getAgentCard(name)`，并订阅卡片变更 | 是 |
| `RemoteAgentCardProvider` | agent-framework | `A2A.getAgentCard(wellKnownUrl)` | 否 |

`NacosAgentCardProvider` 拿到卡片后会调 `subscribeAgentCard` 订阅变更，卡片更新时回调里就地替换。这个包装类型是 `NacosAgentCardWrapper`，它覆写了 `url()`：当卡片里有多个同 transport 的 `additionalInterfaces`（多实例注册的场景），每次调用会在这些地址之间轮询，起点还是随机的。这是 starter 内置的客户端负载均衡，粒度是“每次调用”，不需要额外引负载均衡组件。

`A2aRemoteAgent` 的构建器参数不多，但每一个都有语义：

| 方法 | 默认值 | 说明 |
|------|--------|------|
| `name(String)` | 必填 | 智能体名，同时是去注册中心查卡片的键 |
| `description(String)` | 必填 | 本地描述，不会发给远端 |
| `instruction(String)` | 无 | 发给远端的文本模板，支持 `{input}` 占位；为空时要求共享状态 |
| `agentCard(AgentCard)` | 无 | 直接给卡片，跳过发现 |
| `agentCardProvider(AgentCardProvider)` | 无 | 给 provider，在 `build()` 时取卡片 |
| `outputKey(String)` | `output` | 结果写回状态的键 |
| `shareState(boolean)` | `true` | 是否复用父图的 threadId |
| `streaming(boolean)` | `false` | 期望流式；最终值会被卡片覆盖 |
| `includeContents(boolean)` | `true` | 是否把子图内容带回父状态 |
| `compileConfig(CompileConfig)` | 无 | 编译配置 |

`build()` 里有三处行为值得记住。`name` 或 `description` 为空直接抛 `IllegalArgumentException`；既没给 `agentCard` 也没给 `agentCardProvider` 也直接抛；最后一句 `this.streaming = agentCard.capabilities().streaming()` 会无条件覆盖你设置的 `streaming()`——远端卡片说支持流式，本地就走 SSE 分支，你在本地说了不算。这条规则的副作用是：如果远端卡片缺 `capabilities` 字段，构建时就会 NPE，而不是回退到非流式。

另外 `A2aRemoteAgent.schedule(...)` 直接抛 `UnsupportedOperationException`，远程智能体不支持本地调度，要定时跑得在调用方用 Spring 的 `@Scheduled` 之类自己包。

### 18.6.4 请求体与响应解析的真实细节

`A2aNodeActionWithConfig` 是把状态翻译成 JSON-RPC 报文的地方。非流式走 `buildSendMessageRequest`，流式走 `buildSendStreamingMessageRequest`，两者结构相同，只有 `method` 一个是 `message/send`、一个是 `message/stream`。参数取值规则是：文本取 `instruction` 渲染后的结果（`PromptTemplate` 用当前状态渲染 `{input}` 这类占位符），`messageId` 是去掉横线的 UUID，`metadata.threadId` 取 `RunnableConfig.threadId()`，`metadata.userId` 取 `RunnableConfig.metadata("userId")`。源码里 `userId` 那一行挂着 FIXME，注释是“这个键应该可配置”，说明这块还没定型，别把它当稳定契约。

发送端用 Apache HttpClient 5 的 `HttpClients.createDefault()`，只设了 `Content-Type: application/json`，流式再加一个 `Accept: text/event-stream`。没有 `Authorization` 头，也没有超时配置——这两点是 18.10 的主题。

响应解析分两条路。非流式走 `autoDetectAndParseResponse`，再把 `result` 交给 `extractResponseText`：先找 `artifacts` 里最后一个 part 的 text，再找顶层 `parts`，最后找 `message.parts`；如果 `result` 是 `status-update` 且状态是 `submitted`、`canceled` 这类中间态，它返回空字符串而不是抛错。流式则逐帧读 `data:` 行，跳过 `[DONE]`，把每帧的文本追加进 `StringBuilder`，最后以 `outputKey` 为键写回。

## 18.7 完整可运行示例：两个服务，一次调用

下面搭一个最小可用场景：`agent-server`（8080）暴露一个数据分析智能体，`agent-client`（8081）不定义任何智能体，只做消费者，通过 Nacos 找到服务端并调用。两个服务连同一个 Nacos。

### 18.7.1 服务端

依赖就是 18.5 那一条，配置就是 18.5 那份 yml，另外补一个 `ReactAgent` Bean：

```java
package com.example.a2a.server;

import com.alibaba.cloud.ai.graph.agent.ReactAgent;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class AgentConfig {

    @Bean
    public ReactAgent dataAnalysisAgent(@Qualifier("dashScopeChatModel") ChatModel chatModel) {
        return ReactAgent.builder()
                .name("data_analysis_agent")
                .model(chatModel)
                .description("专门用于数据分析和统计计算的智能体")
                .instruction("你是数据分析专家，擅长统计与趋势分析。请用简洁的中文回答，不要编造数据。")
                .outputKey("messages")
                .build();
    }
}
```

到这里服务端就写完了：没有 Controller，没有路由注册。启动后 `A2aServerAgentCardAutoConfiguration` 会用这个 Bean 生成卡片，`A2aServerHandlerAutoConfiguration` 建好 `GraphAgentExecutor` 和 `JSONRPCHandler`，`A2aServerAutoConfiguration` 注册 RouterFunction，`AgentRegistryService` 在容器就绪后把卡片发到 Nacos。

有一点必须提前说清：单智能体模式下，自动配置是直接按类型注入 `Agent` 的（方法签名上就是一个 `Agent rootAgent` 参数）。容器里如果存在两个以上 `Agent` Bean，注入就会因为歧义失败，应用起不来。一个服务只暴露一个智能体，或者走 18.7.4 的多智能体配置，这两条路选一条。

### 18.7.2 客户端

客户端不需要模型、不需要 `ChatModel` Bean，也就不需要 DashScope Key——它只负责转发。配置里把注册关掉，只留发现：

```yaml
server:
  port: 8081

spring:
  ai:
    alibaba:
      a2a:
        nacos:
          server-addr: 127.0.0.1:8848
          username: nacos
          password: nacos
          discovery:
            enabled: true
          registry:
            enabled: false
```

调用代码只需要一个 `AgentCardProvider` 和一个 `A2aRemoteAgent`：

```java
package com.example.a2a.client;

import com.alibaba.cloud.ai.graph.agent.a2a.A2aRemoteAgent;
import com.alibaba.cloud.ai.graph.agent.a2a.AgentCardProvider;
import com.alibaba.cloud.ai.graph.exception.GraphRunnerException;

import org.springframework.stereotype.Service;

@Service
public class RemoteAnalysisService {

    private final A2aRemoteAgent remoteAgent;

    public RemoteAnalysisService(AgentCardProvider agentCardProvider) {
        this.remoteAgent = A2aRemoteAgent.builder()
                .name("data_analysis_agent")
                .description("数据分析远程代理")
                .agentCardProvider(agentCardProvider)
                .instruction("{input}")
                .outputKey("analysis_result")
                .build();
    }

    public String analyze(String question) throws GraphRunnerException {
        return remoteAgent.invoke(question)
                .flatMap(state -> state.value("analysis_result"))
                .map(Object::toString)
                .orElse("");
    }
}
```

`invoke(String)` 内部会把入参包装成状态里的 `messages` 与 `input` 两个保留键（`Agent` 上的注释写明了这两个键的语义），所以 `instruction("{input}")` 能拿到原始问题。`outputKey("analysis_result")` 决定结果写回哪个键，`analyze` 里就是按这个键取的。

再补一个 HTTP 入口方便用浏览器验证：

```java
@RestController
@RequestMapping("/api/analysis")
public class AnalysisController {

    private final RemoteAnalysisService service;

    public AnalysisController(RemoteAnalysisService service) {
        this.service = service;
    }

    @GetMapping("/remote")
    public Map<String, Object> remote(@RequestParam String question) throws GraphRunnerException {
        return Map.of("result", service.analyze(question));
    }
}
```

### 18.7.3 验证顺序

先把 Nacos 起起来（单机模式足够），再依次验证四件事，顺序不能乱：

```bash
# 1. 服务端卡片能拿到，且 url 指向真实可达地址
curl http://localhost:8080/.well-known/agent.json

# 2. 直接打 JSON-RPC 端点，绕开 Nacos 先确认服务端自己能干活
curl --request POST http://localhost:8080/a2a \
  --header "Content-Type: application/json" \
  --data "{\"jsonrpc\":\"2.0\",\"id\":\"demo-1\",\"method\":\"message/send\",\"params\":{\"message\":{\"kind\":\"message\",\"messageId\":\"m-1\",\"role\":\"user\",\"parts\":[{\"kind\":\"text\",\"text\":\"给一条数据分析建议\"}]}}}"

# 3. Nacos 控制台确认注册（Agent 管理页面能看到服务名）
open http://localhost:8848/nacos

# 4. 走发现链路，由客户端调用服务端
curl "http://localhost:8081/api/analysis/remote?question=分析上月销售趋势"
```

第 2 步失败时不要去看 Nacos，问题一定在服务端；第 4 步失败但第 2 步成功，问题一定在注册或发现。这个分界线能省掉大半排查时间。

如果第 2 步返回 404，先看日志里 `JsonRpcA2aRequestHandler` 的 Bean 有没有创建——它受 `spring.ai.alibaba.a2a.server.type` 的条件控制，18.11 第 1 条说的就是这个坑。

### 18.7.4 一个服务暴露多个智能体

只要出现任何以 `spring.ai.alibaba.a2a.server.agents.` 开头的属性，`OnMultiAgentModeCondition` 就判定为多智能体模式，单智能体的那一套自动配置（卡片、handler、路由）会整体让位：

```yaml
spring:
  ai:
    alibaba:
      a2a:
        server:
          agents:
            weather-agent:
              name: weather_agent
              description: 天气查询智能体
            translate-agent:
              name: translate_agent
              description: 多语言翻译智能体
```

对应的端点是 `/a2a/weather-agent`、`/a2a/translate-agent`，卡片在 `/.well-known/agent.json/weather-agent`。注意 URL 里用的是配置的 key（`weather-agent`），不是 `name`；卡片里的 `name` 才是 `weather_agent`。

智能体 Bean 和配置 key 的匹配顺序有三层：先按 Bean 名等于 key 找，再按 `card.name` 等于 `Agent.name()` 找，最后按 key 等于 `Agent.name()` 找。三层都没命中时它只打一条 warn 日志然后跳过——也就是配置写了、端点却没有，先去日志里搜 `No agent bean found for configuration key`。

## 18.8 把远程智能体当图节点

`A2aRemoteAgent` 继承自 `BaseAgent`，所以它和其它智能体一样有 `asNode(...)`。`asNode(true, false)` 返回一个 `Node`，可以直接喂给 `StateGraph.addNode(String, Node)`，和本地节点、本地智能体混编在同一张图里：

```java
A2aRemoteAgent remoteAnalysis = A2aRemoteAgent.builder()
        .name("data_analysis_agent")
        .description("数据分析远程代理")
        .agentCardProvider(agentCardProvider)
        .instruction("请分析以下数据并给出结论：{input}")
        .outputKey("analysis_result")
        .build();

StateGraph graph = new StateGraph("report-workflow", keyStrategyFactory);
graph.addNode("local_prepare", AsyncNodeActionWithConfig.node_async((state, config) -> {
    // 本地预处理：清洗、补字段
    return Map.of("input", buildPrompt(state));
}));
graph.addNode("remote_analysis", remoteAnalysis.asNode(true, false));
graph.addNode("local_polish", AsyncNodeActionWithConfig.node_async((state, config) -> {
    // 本地收尾：格式化、落库
    return Map.of("final_report", polish(state));
}));

graph.addEdge(StateGraph.START, "local_prepare");
graph.addEdge("local_prepare", "remote_analysis");
graph.addEdge("remote_analysis", "local_polish");
graph.addEdge("local_polish", StateGraph.END);

CompiledGraph compiled = graph.compile();
```

图节点的写法本身不新鲜，第16章已经用过。真正需要理解的是跨进程的“状态共享”语义，它由 `shareState` 两个取值决定：

| `shareState` | threadId 处理 | 远端能看到什么 | 适用场景 |
|--------------|---------------|----------------|----------|
| `true`（默认） | 直接沿用父图的 threadId | 远端如果也开了 checkpoint，能读到同一线程的历史 | 连续追问、需要上下文延续 |
| `false` | 拼成 `{threadId}_subgraph_{agentName}` | 远端是全新会话 | 单次委派、互不污染 |

`shareState=false` 时有一个附加约束：`instruction` 不能为空。源码里的判断是“instruction 为空且 shareState 为 false”就抛 `IllegalStateException`，因为它既没有模板可以渲染，也没有共享状态可以兜底，发的就是空消息。

还有一个容易忽略的点：`A2aRemoteAgent` 节点内部只有一个节点（`A2aNode`），`addEdge(START, A2aNode)`、`addEdge(A2aNode, END)` 就是它的全部拓扑。所以它在父图里表现为一个“叶子节点”——不会产生中间的手工核准点，长耗时任务只会在该节点上卡住。要在图里做超时或降级，得在父图这一层用条件边或并行分支兜，而不是指望远端自己超时。

## 18.9 参数对照表

把本章出现的配置项汇总成一张表，按前缀排序，方便上线前逐项核：

| 配置键 | 默认值 | 作用 |
|--------|--------|------|
| `spring.ai.alibaba.a2a.server.type` | `JSONRPC` | 传输类型，写进卡片的 `preferredTransport` |
| `spring.ai.alibaba.a2a.server.agent-card-url` | `/.well-known/agent.json` | 卡片端点 |
| `spring.ai.alibaba.a2a.server.message-url` | `/a2a` | 消息端点，同时参与拼卡片 `url` |
| `spring.ai.alibaba.a2a.server.address` | 本机非回环 IPv4 | 卡片地址主机部分 |
| `spring.ai.alibaba.a2a.server.port` | `server.port` | 卡片地址端口部分 |
| `spring.ai.alibaba.a2a.server.version` | `1.0.0` | 卡片 `version` |
| `spring.ai.alibaba.a2a.server.card.name` | `Agent.name()` | 卡片名，也是 Nacos 注册键 |
| `spring.ai.alibaba.a2a.server.card.description` | `Agent.name()` | 卡片描述 |
| `spring.ai.alibaba.a2a.server.card.url` | 自动拼 | 卡片消息地址，容器场景建议显式配 |
| `spring.ai.alibaba.a2a.server.card.capabilities` | `streaming(true)` | 能力声明 |
| `spring.ai.alibaba.a2a.server.card.supports-authenticated-extended-card` | `false` | 是否支持扩展卡片 |
| `spring.ai.alibaba.a2a.server.card.security` | 无 | 安全要求声明（仅声明） |
| `spring.ai.alibaba.a2a.server.card.security-schemes` | 无 | 安全方案声明（仅声明） |
| `spring.ai.alibaba.a2a.server.agents.<key>` | 无 | 出现即切多智能体模式 |
| `spring.ai.alibaba.a2a.nacos.server-addr` | `127.0.0.1:8848` | Nacos 地址 |
| `spring.ai.alibaba.a2a.nacos.namespace` | `public` | 命名空间 |
| `spring.ai.alibaba.a2a.nacos.discovery.enabled` | `true` | 发现开关 |
| `spring.ai.alibaba.a2a.nacos.registry.enabled` | `true` | 注册开关 |
| `spring.ai.alibaba.a2a.nacos.registry.register-as-latest` | `true` | 同名卡片覆盖策略 |
| `spring.ai.alibaba.a2a.client.card.well-known-url` | 无 | 配了才创建 `RemoteAgentCardProvider` |
| `spring.ai.alibaba.a2a.client.card.name` | 无 | 配了才创建静态 `AgentCardProvider` |

一个提醒：`server.type` 的字段默认值是大写 `JSONRPC`，而 `A2aServerHandlerAutoConfiguration` 上的 `@ConditionalOnProperty` 要求的取值是小写 `jsonrpc`，只是靠 `matchIfMissing = true` 才在“不配置”的情况下生效。这就是 18.11 第 1 条那个坑的根源。

第二个提醒：`skills`、`capabilities`、`securitySchemes` 这几个字段的类型来自 A2A SDK 的不可变模型，用 YAML 绑定未必能成功（它们不是普通的 POJO）。需要精细控制卡片时，直接在 Java 里定义 `AgentCard` Bean 更可靠——`A2aServerAgentCardAutoConfiguration` 的 `agentCard` 方法上有 `@ConditionalOnMissingBean`，你自己声明的 Bean 会覆盖自动拼装的那一份。

## 18.10 跨服务鉴权与超时

这两件事框架给的比你想的少，必须自己补。先把现状说清楚，再说怎么补。

**鉴权现状**。服务端的请求处理入口签名是 `onHandler(String body, ServerRequest.Headers headers)`，签名收了 headers，但实现里没有拿它做任何校验，直接按 body 分派。卡片上的 `security` 与 `securitySchemes` 只是声明，starter 不会据此拦截请求。客户端侧，`A2aNodeActionWithConfig` 只设 `Content-Type`（流式多一个 `Accept`），不发认证头；`RemoteAgentCardProvider` 在拉扩展卡片时用的是硬编码的 `Authorization: Bearer dummy-token-for-extended-card`，属于占位实现。结论是：**端点默认裸奔，卡片字段只用于描述**。

**超时现状**。`A2aNodeActionWithConfig` 用 `HttpClients.createDefault()`，没有 `RequestConfig`，也没有任何暴露出来的超时配置；SSE 分支用 `ServerResponse.sse(..., Duration.ZERO)`，零表示不设超时，`onTimeout` 回调只打一行 debug 日志。`@Bean` 里的 `TaskStore` 和 `QueueManager` 都是内存实现，重启即丢。也就是说，远端不发数据，调用线程就一直挂着。

补法按层次来，从上往下优先级递减：

| 层次 | 做法 | 覆盖的问题 |
|------|------|------------|
| 网络 | A2A 服务只在内网，对外只暴露网关 | 未授权访问、扫描 |
| 网关 | 对 `/a2a/**` 校验令牌，`/.well-known/**` 放行匿名读 | 鉴权、限流、审计 |
| 应用 | Spring Security 保护 `/a2a/**`；卡片里的 `url` 指向网关地址 | 兜底、地址收敛 |
| 调用方 | 把 `invoke` 放进有界线程池，用 `CompletableFuture.get(timeout)` 卡超时 | 无内置超时 |
| 长任务 | 改用 `message/stream`，客户端按“空闲多久没帧”判超时；或先拿 taskId 再 `tasks/get` 轮询 | 长耗时、防挂死 |

把 `AgentCard.url` 指向网关是这套方案里最省事的一步：客户端只认卡片上的地址，服务端把 `server.card.url` 显式配成网关地址，之后所有调用天然走网关，认证、限流、超时、灰度全都落在网关上，业务代码一行不用改。反过来，如果卡片 `url` 是容器内网地址，客户端拿到的就是不可达地址，加多少网关策略都没用。

## 18.11 常见坑与最佳实践

1. **`server.type` 显式配成 `JSONRPC` 会导致端点 404**。条件取值是 `jsonrpc`（小写），配置文件里写大写会命中不了条件，`JsonRpcA2aRequestHandler` 不创建，RouterFunction 也就不注册。要么别配，要么配小写。
2. **`card.name`、`A2aRemoteAgent.name`、Nacos 注册键必须是同一个字符串**。注册用的是卡片名，查卡片用的是 `A2aRemoteAgent.name`，两者不一致时 `getAgentCard(name)` 直接查不到。名字里带下划线和连字符本身没问题，但 `weather-agent` 与 `weather_agent` 是两个不同的键。
3. **单智能体模式下容器里只能有一个 `Agent` Bean**。自动配置按类型注入，多了就歧义启动失败；要暴露多个就用 `server.agents` 配置。
4. **不配 Nacos 也会去连 Nacos**。两个开关默认 `true`，`server-addr` 默认 `127.0.0.1:8848`；测试环境、CI 环境显式关掉，别让它悄悄重试。
5. **`AgentCardProvider` 可能有两个实现**。只要同时配了 `client.card.well-known-url` 和 `discovery.enabled`，容器里就有 `RemoteAgentCardProvider` 和 `NacosAgentCardProvider` 两个 Bean，按类型注入会歧义；要么只留一端，要么用 `@Qualifier` 点名。
6. **非流式可能抽到空字符串**。远端先返回 `submitted` 状态时 `extractResponseText` 返回空串而不是报错，业务上表现为“调用成功但没结果”。要结果就用 `message/stream`，要确认状态就先拿 taskId 查 `tasks/get`。
7. **`shareState=false` 时 `instruction` 不能为空**，否则抛 `Instruction is empty and shareState is false`。单次委派的场景记得给模板。
8. **容器地址别指望自动拼对**。`server.address` 取的是本机第一个非回环 IPv4，Docker、K8s 下基本不可达；显式配 `server.card.url` 或 `server.address`。
9. **远端抖动没有重试**。非 200 直接抛 `IllegalStateException`，不重试也不降级；要么在父图用并行分支加兜底，要么自己包一层带退避的调用。
10. **请求体可能被打印到标准输出**。`sendMessageToServer` 里有 `System.out.println(baseUrl)` 和请求体打印，生产环境这些内容会混进 stdout；涉及敏感数据时要么收敛日志配置，要么别用这个非流式路径。
11. **注册成功与否要看日志，不要看健康检查**。注册发生在 `ApplicationReadyEvent` 之后，且失败不影响启动；没有 `Auto register agent ... successfully` 这一行就说明没注册上。
## 18.12 小结

本章把 A2A 从协议到落地走了一遍。协议侧只有两个端点：`GET /.well-known/agent.json` 给卡片，`POST /a2a` 收 JSON-RPC 请求；方法集以 `message/send` 和 `message/stream` 为主，长任务用 `tasks/*` 系列追踪。卡片是分布式场景下的接口定义，服务端能自动拼出大部分字段，但 `url` 和 `name` 这两个字段必须手工确认。

注册与发现交给 Nacos：`registry.enabled` 负责发布，`discovery.enabled` 负责查询，两者默认都开，`server-addr` 默认本机。客户端侧只有两个角色：`AgentCardProvider` 把名字变成卡片，`A2aRemoteAgent` 把卡片变成可调用对象；卡片里有多实例地址时，`NacosAgentCardWrapper` 会在每次调用时轮询。

工程上要额外补三块：鉴权（端点默认不做，卡片字段只是声明）、超时（HTTP 调用没设超时，SSE 也不设）、地址（容器场景必须显式配 `card.url`）。这三块都能上移到网关统一解决，前提是卡片上的地址指向网关。

到这里，单个智能体已经能跨进程协作了。但一个分布式系统光“能调通”不够，还要能看、能管、能排障：谁在调用谁、一次请求经过哪些节点、token 花在哪、失败堆在哪个环节。下一章进入 Studio、Admin 与可观测性，把这些运行时信息变成可用的界面和指标。

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第17章-MCP集成开发/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第19章-Studio-Admin与可观测性/" class="chapter-nav__next">下一章 →</a>
</div>
