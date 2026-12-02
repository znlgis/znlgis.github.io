---
layout: default
title: 第19章：Studio、Admin 与可观测性
---

# 第19章：Studio、Admin 与可观测性

前十八章讲的都是“怎么把智能体写出来”。这一章讲“怎么把它看清楚”：跑起来之后，谁在调用、卡在哪一步、花了多少 token、回答为什么变差。Spring AI Alibaba 在这方面提供了三层设施——

- **Studio**：一个可以嵌进你应用里的调试 UI（`spring-ai-alibaba-studio`），开箱即用的对话面板、图可视化、线程管理。
- **Admin**：独立部署的一站式 Agent 平台（`spring-ai-alibaba-admin`），覆盖 Prompt 管理、数据集、评估器、实验、Trace 观测、模型配置。
- **可观测性底座**：基于 Micrometer Observation 的图 / 节点 / 边埋点，配合 `spring-ai-alibaba-starter-graph-observation` 一键接入 Prometheus、Langfuse 等后端。

## 19.1 本章导读

| 你想解决的问题 | 用什么 | 对应小节 |
|----------------|--------|----------|
| 想在浏览器里点着调试我的 Agent | Studio | 19.2 |
| 想看智能体执行时生成的图长什么样 | Studio 的 `/list-graphs` 与 representation 接口 | 19.3 |
| 想管理 Prompt 版本、跑评测实验 | Admin | 19.4 |
| 想把每次运行的 trace 接到现有 APM | graph-observation starter | 19.5 |
| 想在 Langfuse 里看 agent 调用链 | Observation 手工埋点 | 19.6 |
| 想暴露业务指标 | 自定义 MeterRegistry 指标 | 19.7 |

## 19.2 Studio：嵌进应用的调试面板

Studio 的定位是**开发期工具**，不是一个独立服务。它以一个 jar 的形式被你的应用依赖，启动时通过自动装配把一组 REST 端点和前端静态资源挂上来。

### 19.2.1 接入方式

```xml
<dependency>
    <groupId>com.alibaba.cloud.ai</groupId>
    <artifactId>spring-ai-alibaba-studio</artifactId>
</dependency>
```

引入后，只要上下文里存在 `ReactAgent`、`CompiledGraph` 之类的 Bean，Studio 就会通过 `AgentLoader` / `GraphLoader` 扫描出来，暴露成可调试的“应用”。

自动装配的入口是 `SaaStudioWebModuleAutoConfiguration`，它做的事情极简：

```java
@Configuration
@ComponentScan(basePackages = "com.alibaba.cloud.ai.agent.studio")
public class SaaStudioWebModuleAutoConfiguration {
    public SaaStudioWebModuleAutoConfiguration() {
        System.out.println("Spring AI Alibaba Studio module loaded!");
    }
}
```

注意这句话的含义：**Studio 只是扫描并注册 Controller**，真正的智能体还是你自己的 Bean。它不会替你创建模型、不会替你配 key。

如果只想在本地开发时启用、生产环境关掉，把依赖加到 `runtime` 或 `test` 范围，或者用 Maven profile 控制依赖引入（Maven profile + spring-boot-maven-plugin）。

### 19.2.2 端点一览

Studio 的 Controller 分成两组：面向“应用（app）”和面向“图（graph）”。核心端点：

| 端点 | 方法 | 作用 |
|------|------|------|
| `/list-apps` | GET | 列出上下文里扫描到的智能体应用名 |
| `/list-graphs` | GET | 列出扫描到的图 |
| `/graphs/{graphName}/representation` | GET | 返回图的表示（用于前端渲染结构图） |
| `/apps/{appName}/users/{userId}/threads` | GET / POST | 列出 / 创建线程 |
| `/apps/{appName}/users/{userId}/threads/{threadId}` | GET / POST / DELETE | 读取 / 追加 / 删除某个线程 |
| `/graphs/{graphName}/users/{userId}/threads/...` | GET / POST / DELETE | 图维度的线程管理（结构同上） |

可以看出 Studio 的一个核心抽象是 **thread（线程）**：多轮对话按 `appName + userId + threadId` 三元组隔离。这个设计和第10章讲的 Saver / `threadId` 是一一对应的——Studio 的 thread 就是 `RunnableConfig.threadId` 在 UI 上的投影。

`/list-apps` 对应 `AgentController`：

```java
@RestController
public class AgentController {

    private final AgentLoader agentProvider;

    public AgentController(AgentLoader agentProvider) {
        this.agentProvider = agentProvider;
    }

    @GetMapping("/list-apps")
    public List<String> listApps() {
        return agentProvider.listAgents();
    }
}
```

### 19.2.3 SSE 端点

第15章提到的三个类型化事件端点就挂在 Studio 里：`/run_sse/v2`、`/resume_sse/v2`、`/graph_run_sse/v2`。它们由 `RunEventSse` 这个类组装响应，接受与普通 run 端点相同的请求体，并支持：

| 查询参数 | 作用 |
|----------|------|
| `reasoning=true` | 返回推理载荷 |
| `toolPayload=true` | 返回工具调用的完整参数与结果 |
| `stateKey=xxx`（可重复） | 只返回指定状态键 |

事件 ID 由“runId + 投递序号”拼成，断线重连时可用标准的 `Last-Event-ID` 语义对齐。

## 19.3 图的表示：把执行结构画出来

图工作流最难排查的问题不是“报错”，而是“为什么走了这条边”。`GraphRepresentation` 与 `MermaidGenerator`、`PlantUMLGenerator`（第13章）可以把 `StateGraph` 的结构导成文本图，Studio 的 `/graphs/{graphName}/representation` 就是把这个能力暴露给前端。

在代码里导出：

```java
CompiledGraph graph = stateGraph.compile();
GraphRepresentation rep = graph.getGraph(GraphRepresentation.Type.MERMAID);
System.out.println(rep.content());
```

把它和运行时的 `RunEvent` 对照看，就能回答“结构上应该走 A→B，实际为什么走了 A→C”：结构图给静态预期，事件流给动态事实。

## 19.4 Admin：一站式 Agent 平台

Studio 解决“我这个应用怎么调”，Admin 解决“我们团队的 Agent 资产怎么管”。它是独立部署的一套系统（`spring-ai-alibaba-admin` 目录下有 `frontend`、`deploy`、`docker` 与若干 server 模块），核心能力从 README 里可以归纳为五块：

| 能力 | 具体内容 |
|------|----------|
| Prompt 管理 | 模板 CRUD、版本管理、在线调试、会话管理 |
| 数据集管理 | 多格式导入、版本管理、条目 CRUD、从 trace 反建数据集 |
| 评估器管理 | 评估器配置、模板系统、在线调试、版本与发布 |
| 实验管理 | 批量执行、结果分析、启停控制、批次对比 |
| 可观测性 | OpenTelemetry trace 追踪、服务概览、Span 分析 |
| 模型配置 | OpenAI / DashScope / DeepSeek 多模型统一配置与运行时切换 |

部署形态是 Docker Compose。README 给出的前置条件是 Docker 20+、Compose 2.0+，源码运行需要 JDK 17+ 与 Maven 3.8+。关键配置文件是 `spring-ai-alibaba-admin-server-start/model-config.yaml`，仓库里还提供了 `model-config-dashscope.yaml`、`model-config-deepseek.yaml`、`model-config-openai.yaml` 三个模板。

**它和框架的关系**：Admin 是“上层的平台产品”，你的应用仍然用 Agent Framework / Graph Core 写；Admin 通过 OpenTelemetry 接收你应用的 trace，通过统一的模型配置下发参数。换句话说，**不接 Admin 也能跑，接 Admin 是为了团队协作与资产沉淀**。

## 19.5 可观测性底座：Observation 与指标

Spring AI Alibaba 的图运行时内置了一套基于 **Micrometer Observation** 的埋点，位置在 `spring-ai-alibaba-graph-core` 的 `observation` 包：

| 类 | 作用 |
|----|------|
| `GraphObservationLifecycleListener` | 监听图生命周期，创建 / 结束 Observation |
| `GraphObservationHandler` / `GraphNodeObservationHandler` / `GraphEdgeObservationHandler` | 分别处理图、节点、边三个层级的 observation |
| `GraphMetricsGenerator` | 生成指标 |
| `SpringAiAlibabaKind` | 观测类型：`graph`、`graph_node`、`graph_edge` |
| `SpringAiAlibabaObservationMetricNames` | 指标名：`spring.ai.alibaba.graph`、`spring.ai.alibaba.graph.node`、`spring.ai.alibaba.graph.edge` |

这些是底层能力；对使用者来说，一键接入靠的是 starter：

```xml
<dependency>
    <groupId>com.alibaba.cloud.ai</groupId>
    <artifactId>spring-ai-alibaba-starter-graph-observation</artifactId>
</dependency>
```

它的自动装配类 `GraphObservationAutoConfiguration` 做了几件事：

1. 注册 `GraphObservationLifecycleListener`；
2. 在类路径存在时注册三个 ObservationHandler；
3. 提供一个默认带 observation 的 `CompileConfig`；
4. **关键的一步**：把 `ObservationThreadLocalAccessor` 注册进 `ContextRegistry` 并调用 `Hooks.enableAutomaticContextPropagation()`，让 Observation 上下文能跨 Reactor 异步边界传播。

第 4 点值得单独说明。Reactor 的异步切换会丢 `ThreadLocal`，如果没开自动上下文传播，工具调用里起的 observation 会挂到错误的父 span 上，trace 就断了。auto-config 里的日志原文是：

```text
Successfully registered ObservationThreadLocalAccessor for Reactor context propagation
Successfully enabled Reactor automatic context propagation for observations
```

如果你在自己的配置里手工建了 `ObservationRegistry` 又发现 trace 断裂，先回来看这两行日志有没有打出来。

开关配置只有一个键：

```yaml
spring:
  ai:
    alibaba:
      graph:
        observation:
          enabled: true   # 默认就是 true
```

对应 `GraphObservationProperties`，前缀常量是 `spring.ai.alibaba.graph.observation`。

### 19.5.1 接到 Prometheus

因为走的是 Micrometer，只要项目里有 Actuator + Prometheus registry，指标自动出现在 `/actuator/prometheus`：

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-actuator</artifactId>
</dependency>
<dependency>
    <groupId>io.micrometer</groupId>
    <artifactId>micrometer-registry-prometheus</artifactId>
</dependency>
```

```yaml
management:
  endpoints:
    web:
      exposure:
        include: health,info,prometheus,metrics
  metrics:
    tags:
      application: my-agent-app
```

能看到的指标名以 `spring.ai.alibaba.graph` 开头，按节点 / 边维度拆分，适合做“哪个节点最慢”“哪条边触发最多”的看板。

## 19.6 接 Langfuse：手工埋点的正确姿势

Langfuse 是 LLM 应用常用的观测后端，它的 Java SDK 兼容 OpenTelemetry，所以思路是“把 Observation 接到 OTel 上”。仓库里的 `LangfuseObservabilityExample` 演示了最小闭环，关键导入是：

```java
import io.micrometer.observation.Observation;
import io.micrometer.observation.ObservationRegistry;
```

典型写法：

```java
@Bean
CommandLineRunner demo(ObservationRegistry registry, ChatModel chatModel) {
    return args -> {
        Observation observation = Observation.createNotStarted("agent.run", registry)
                .lowCardinalityKeyValue("agent.name", "demo-agent")
                .highCardinalityKeyValue("thread.id", UUID.randomUUID().toString());

        observation.observe(() -> {
            ReactAgent agent = ReactAgent.builder()
                    .name("demo-agent")
                    .model(chatModel)
                    .build();
            agent.invoke("你好");
        });
    };
}
```

要点：

- `lowCardinalityKeyValue` 用于可聚合的标签（如 agent 名），`highCardinalityKeyValue` 用于 ID 类字段（如 threadId、runId）。把高基数字段塞进低基数标签会让后端索引爆炸。
- 如果只想观测图执行，不需要手工包 `observe`，starter 已经埋好了；手工埋点是给“既有业务方法又想进同一条 trace”的场景用。
- Langfuse 侧要配好 OTLP endpoint 与鉴权头，通常在 `application.yml` 的 `management.otlp.tracing.*` 下。

## 19.7 自定义业务指标

框架指标回答“跑得快不快”，业务指标回答“跑得对不对”。两者都该有。建议至少埋这三个：

| 指标 | 类型 | 标签 |
|------|------|------|
| `agent.runs` | Counter | `agent.name`、`outcome`（success / failed / paused） |
| `agent.tokens` | Counter | `agent.name`、`model` |
| `agent.run.duration` | Timer | `agent.name` |

```java
@Component
public class AgentMetrics {

    private final MeterRegistry registry;

    public AgentMetrics(MeterRegistry registry) {
        this.registry = registry;
    }

    public void record(String agentName, String outcome, long nanos) {
        registry.counter("agent.runs", "agent", agentName, "outcome", outcome).increment();
        registry.timer("agent.run.duration", "agent", agentName)
                .record(java.time.Duration.ofNanos(nanos));
    }
}
```

## 19.8 排障动线：从现象到证据

把上面的工具串成一条排查动线，比单独会用某个工具更有价值：

| 现象 | 第一步 | 第二步 | 第三步 |
|------|--------|--------|--------|
| 回答不对 | Studio 里复现，看线程历史 | 打开 `reasoning=true` 看模型推理 | 对照 Prompt 版本（Admin） |
| 卡住不动 | Studio 的 SSE 面板看最后一条事件类型 | 若是 `RUN_PAUSED`，去查人机协同中断（第11章） | 若是无事件，查网关超时 |
| 慢 | Prometheus 看 `spring.ai.alibaba.graph.node` 指标 | 定位到具体节点 | 该节点若是模型调用，看 token 数与模型侧延迟 |
| 偶发失败 | 查 trace 里的 error span | 看 `RUN_FAILED` 的 `Failure` 载荷 | 结合重试拦截器（第8章）看第几次尝试 |
| 走了意外的分支 | 对照图结构表示 | 看 `STATE_UPDATE` 事件里的状态变化 | 检查条件边的判定输入 |

## 19.9 常见坑与最佳实践

1. **Studio 不要带到生产**。它会把所有智能体、所有线程暴露成 HTTP 端点，且默认没有鉴权。用 Maven profile 控制依赖，或在网关层拦截 `/list-apps`、`/list-graphs`、`*_sse` 路径。
2. **Admin 不是必须的**。团队只有一两个人、没有评测需求时，Studio + Prometheus 足够；等需要 Prompt 版本管理与数据集评估再上 Admin。
3. **先开 observation 再调优**。没有 trace 的性能优化是猜。starter 是零代码接入，成本极低。
4. **标签基数要控制**。`threadId`、`runId`、用户输入都不要进 metric 标签，它们进 trace 属性。
5. **trace 与事件流互补**。trace 回答“慢在哪”，事件流回答“做了什么”；两者都要能按 runId 关联。

## 19.10 小结

本章的三个对象各司其职：**Studio** 是开发期的放大镜（对话面板、图可视化、线程管理、SSE 调试），**Admin** 是团队级的资产与评测平台（Prompt 版本、数据集、评估器、实验、trace、模型配置），**Observation** 是贯穿两者的观测底座（`spring.ai.alibaba.graph.*` 指标、Micrometer 埋点、Reactor 上下文传播）。

记住那个开关：`spring.ai.alibaba.graph.observation.enabled`。以及那两行日志：上下文传播注册成功意味着你的 trace 不会在异步边界断掉。

下一章进入工程化收尾：沙箱隔离、安全边界与生产部署。

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第18章-A2A与Nacos分布式智能体/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第20章-沙箱安全与生产实践/" class="chapter-nav__next">下一章 →</a>
</div>
