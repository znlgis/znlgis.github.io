---
layout: default
title: 第04章：模型接入与 DashScope 配置
---

# 第04章：模型接入与 DashScope 配置

## 本章导读

第 03 章把 Spring AI 的抽象层摊开看了一遍：`ChatModel`、`EmbeddingModel`、`ImageModel`、`ChatOptions`、`ChatClient`。抽象层只规定"能做什么"，不规定"怎么连到某个具体供应商"。到了真正写代码的阶段，第一个必须回答的问题就是：这些接口背后到底是谁在干活，配置键叫什么，参数怎么传，多个模型怎么在一套代码里共存。

Spring AI Alibaba 的模型接入分三层，很多人第一次会混在一起：

1. **Spring AI 抽象层**（`org.springframework.ai.*`）：`ChatModel`、`EmbeddingModel`、`ImageModel`、`ChatOptions`、`ChatClient`，由 Spring AI 2.1.0 提供。
2. **DashScope 扩展包**（`com.alibaba.cloud.ai.dashscope.*`）：`DashScopeApi`、`DashScopeChatModel`、`DashScopeChatOptions`、`DashScopeEmbeddingModel`、`DashScopeImageModel`，属于 spring-ai-alibaba-extensions 仓库，不在这本教程对应的主仓库里。这一点非常关键，后面会反复强调。
3. **框架层**（`com.alibaba.cloud.ai.graph.*`）：`ReactAgent`、`ModelRoutingPolicy`、`ModelFallbackInterceptor`，负责把模型塞进 Agent 运行时、按路由选模型、失败时切模型。

本章要解决的实际问题有五个：

1. 一份最小可运行的工程，pom 里到底需要哪几个依赖，哪个来自哪个 BOM；
2. `spring.ai.dashscope.*` 下真正会影响行为的配置键有哪些，哪些是示例里出现过的、哪些是我需要你去扩展仓库核对的；
3. `DashScopeChatOptions` 与 `ChatOptions` 的关系，运行时覆盖默认值的正确写法；
4. 多模型共存与运行时路由：`ModelRoutingPolicy` 与 `ModelFallbackInterceptor` 的确切签名与语义；
5. Embedding、Image、Audio 三类非对话模型在 DashScope 下分别怎么接，类名与配置键的边界在哪里。

> 版本说明：本章基于主仓库 `main` 分支（`2.1.0.2-SNAPSHOT`，已发布 2.1.0.1）的源码，底层 Spring AI 2.1.0、Spring Boot 4.2.0、JDK 17、DashScope SDK 2.23.7。凡标注"扩展仓"的类名与配置键，来自 spring-ai-alibaba-extensions 仓库，主仓库只在 `examples/` 中以 import 和使用的方式出现；凡标注"源码路径"的，均可直接在主仓库中打开核对。

## 一、三层结构：谁在真正发 HTTP 请求

### 1.1 一次 `chatModel.call()` 的调用链

把所有中间层都省掉，一次对话调用大致是这样走的：

```text
业务代码
  └── ChatClient.prompt().user(...).call()          org.springframework.ai.chat.client
        └── ChatModel.call(Prompt)                  org.springframework.ai.chat.model
              └── DashScopeChatModel.call(...)      com.alibaba.cloud.ai.dashscope.chat（扩展仓）
                    ├── 组装 DashScopeChatOptions → 请求体
                    └── DashScopeApi（HTTP 客户端，DashScope SDK 2.23.7）
                          └── https://dashscope.aliyuncs.com/...（OpenAI 兼容或原生端点）
```

这条链上有两个"配置生效点"，理解它们的分工能省掉大量排查时间：

| 配置生效点 | 落在哪一层 | 典型配置 |
| --- | --- | --- |
| Spring Boot 自动配置 | `spring.ai.dashscope.*` | API Key、默认模型名、是否走多模态端点 |
| 运行时 Options | `ChatOptions` / `DashScopeChatOptions` | temperature、topP、maxTokens、stop、toolCallbacks |

自动配置负责"这个应用默认用哪个模型、用什么凭证"，运行时 Options 负责"这一次请求想怎么调"。两者冲突时，运行时覆盖默认值，但合并规则由具体实现决定，不是所有字段都会覆盖，这一点在第三节会给出实测写法。

### 1.2 为什么 DashScope 的实现不在主仓库

主仓库的 `spring-boot-starters/` 下只有四个 starter：

```text
spring-ai-alibaba-starter-a2a-nacos
spring-ai-alibaba-starter-agentscope
spring-ai-alibaba-starter-builtin-nodes
spring-ai-alibaba-starter-config-nacos
spring-ai-alibaba-starter-graph-observation
```

而 `examples/documentation/pom.xml` 里出现的 DashScope 依赖，来自另一个 BOM：

```xml
<properties>
    <spring-ai.version>2.1.0</spring-ai.version>
    <spring-ai-alibaba.version>2.1.0.1</spring-ai-alibaba.version>
    <spring-ai-alibaba-extensions.version>2.1.0.1</spring-ai-alibaba-extensions.version>
</properties>
```

```xml
<dependency>
    <groupId>com.alibaba.cloud.ai</groupId>
    <artifactId>spring-ai-alibaba-starter-dashscope</artifactId>
</dependency>
<dependency>
    <groupId>com.alibaba.cloud.ai</groupId>
    <artifactId>spring-ai-alibaba-dashscope</artifactId>
</dependency>
```

这两个 artifact 由 `spring-ai-alibaba-extensions-bom` 管理版本，主仓库的 `spring-ai-alibaba-bom` 只管本仓库模块（graph-core、agent-framework、studio、sandbox、starter）。第 02 章已经把三个 BOM 的分工讲清楚了，这里只强调一个推论：**凡是 `com.alibaba.cloud.ai.dashscope.*` 包下的类，你在主仓库里是搜不到源码的**。本章提到这些类时，一律会标注"扩展仓"，你若要核对方法签名，需要去 spring-ai-alibaba-extensions 仓库看对应版本。

主仓库里能搜到的，只有它们的使用方式，比如 `examples/documentation/src/main/java/com/alibaba/cloud/ai/examples/documentation/framework/tutorials/ModelsExample.java`：

```java
import com.alibaba.cloud.ai.dashscope.api.DashScopeApi;
import com.alibaba.cloud.ai.dashscope.chat.DashScopeChatModel;
import com.alibaba.cloud.ai.dashscope.chat.DashScopeChatOptions;
```

这个文件的完整示例是本章代码的主要来源之一，路径在前，方便你逐行比对。

### 1.3 ChatModel 与 ChatClient 的分工

新手最常见的困惑是"这两个我该用哪个"。一句话：`ChatModel` 是模型本身，`ChatClient` 是围绕模型的一层便捷 API。

| 维度 | `ChatModel` | `ChatClient` |
| --- | --- | --- |
| 包路径 | `org.springframework.ai.chat.model` | `org.springframework.ai.chat.client` |
| 入参 | `String` 或 `Prompt` | Fluent API：`prompt().system().user().call()` |
| 返回值 | `String` / `ChatResponse` / `Flux<ChatResponse>` | `String` / `ChatResponse` / `ChatClientResponse` / `Flux<String>` |
| 默认 Advisor 链 | 无 | 有（会话记忆、RAG、日志等通过 Advisor 挂载） |
| 适合 | 框架内部、需要精确控制 Prompt 的场景 | 业务代码、需要组合 Advisor 的场景 |

两者能互相转换，但方向只有一个：`ChatModel` → `ChatClient`。

```java
ChatModel model = /* 注入或手工构造 */;

// 裸调：最少的中间层，适合调试
String raw = model.call("用一句话解释 RAG");

// 包装：加上默认 system prompt 和 Advisor
ChatClient client = ChatClient.builder(model)
        .defaultSystem("你是严谨的技术助手，回答不超过三句话。")
        .build();
String nice = client.prompt().user("用一句话解释 RAG").call().content();
```

Spring AI Alibaba 的 `ReactAgent` 内部用的就是 `ChatClient`——它需要 Advisor 链来织入工具调用、上下文预算、结构化输出协商这些能力。你在 `AgentLlmNode#buildChatClientRequestSpec` 里能看到 `this.chatClient.prompt()` 开头的整段装配代码（源码路径 `spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/node/AgentLlmNode.java`，约第 530 行起）。所以"用 ReactAgent 还是用 ChatClient"这个问题，本质是"要不要框架帮你管 ReAct 循环"，不是"用不用 ChatModel"——两条路底下都是同一个 `ChatModel`。

### 1.4 一条容易被忽略的约定：一个 ChatModel 一个供应商

`ChatModel` 的实现类是绑定供应商的：`DashScopeChatModel` 只能说 DashScope 的协议，`OpenAiChatModel` 只能说 OpenAI 的协议。这不代表一个应用只能用一家，而是说"一家一个 Bean"。

主仓库的 `examples/documentation` 就是这样做的，它同时引了三个模型 starter：

```xml
<dependency>
    <groupId>com.alibaba.cloud.ai</groupId>
    <artifactId>spring-ai-alibaba-starter-dashscope</artifactId>
</dependency>
<dependency>
    <groupId>org.springframework.ai</groupId>
    <artifactId>spring-ai-starter-model-openai</artifactId>
</dependency>
<dependency>
    <groupId>org.springframework.ai</groupId>
    <artifactId>spring-ai-starter-model-deepseek</artifactId>
</dependency>
```

三个 starter 各自提供自动配置，容器里就会出现多个 `ChatModel` Bean。这时按类型注入必然失败，必须用 `@Qualifier` 或 `@Primary`——这正好解释了为什么 `ModelRoutingPolicy` 这种"按名字选模型"的 API 是有必要的：多模型是常态，不是特例。

### 1.3 ChatModel 与 ChatClient 的分工

新手最常见的困惑是"这两个我该用哪个"。一句话：`ChatModel` 是模型本身，`ChatClient` 是围绕模型的一层便捷 API。

| 维度 | `ChatModel` | `ChatClient` |
| --- | --- | --- |
| 包路径 | `org.springframework.ai.chat.model` | `org.springframework.ai.chat.client` |
| 入参 | `String` 或 `Prompt` | Fluent API：`prompt().system().user().call()` |
| 返回值 | `String` / `ChatResponse` / `Flux<ChatResponse>` | `String` / `ChatResponse` / `ChatClientResponse` / `Flux<String>` |
| 默认 Advisor 链 | 无 | 有（会话记忆、RAG、日志等通过 Advisor 挂载） |
| 适合 | 框架内部、需要精确控制 Prompt 的场景 | 业务代码、需要组合 Advisor 的场景 |

两者能互相转换，但方向只有一个：`ChatModel` → `ChatClient`。

```java
ChatModel model = /* 注入或手工构造 */;

// 裸调：最少的中间层，适合调试
String raw = model.call("用一句话解释 RAG");

// 包装：加上默认 system prompt 和 Advisor
ChatClient client = ChatClient.builder(model)
        .defaultSystem("你是严谨的技术助手，回答不超过三句话。")
        .build();
String nice = client.prompt().user("用一句话解释 RAG").call().content();
```

Spring AI Alibaba 的 `ReactAgent` 内部用的就是 `ChatClient`——它需要 Advisor 链来织入工具调用、上下文预算、结构化输出协商这些能力。你在 `AgentLlmNode#buildChatClientRequestSpec` 里能看到 `this.chatClient.prompt()` 开头的整段装配代码（源码路径 `spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/node/AgentLlmNode.java`）。所以"用 ReactAgent 还是用 ChatClient"这个问题，本质是"要不要框架帮你管 ReAct 循环"，不是"用不用 ChatModel"——两条路底下都是同一个 `ChatModel`。

### 1.4 一条容易被忽略的约定：一个 ChatModel 绑定一个供应商

`ChatModel` 的实现类绑定供应商：`DashScopeChatModel` 只能说 DashScope 的协议，`OpenAiChatModel` 只能说 OpenAI 的协议。这不代表一个应用只能用一家，而是说"一家一个 Bean"。

主仓库的 `examples/documentation` 就是这样做的，它同时引了三个模型 starter：

```xml
<dependency>
    <groupId>com.alibaba.cloud.ai</groupId>
    <artifactId>spring-ai-alibaba-starter-dashscope</artifactId>
</dependency>
<dependency>
    <groupId>org.springframework.ai</groupId>
    <artifactId>spring-ai-starter-model-openai</artifactId>
</dependency>
<dependency>
    <groupId>org.springframework.ai</groupId>
    <artifactId>spring-ai-starter-model-deepseek</artifactId>
</dependency>
```

三个 starter 各自提供自动配置，容器里就会出现多个 `ChatModel` Bean。这时按类型注入必然失败，必须用 `@Qualifier` 或 `@Primary`——这也解释了为什么 `ModelRoutingPolicy` 这种"按名字选模型"的 API 有存在必要：多模型是常态，不是特例。

## 二、最小可运行工程

### 2.1 pom.xml

下面这段可以单独跑起来。BOM 顺序有讲究：先 import Spring AI 的 BOM，再 import extensions BOM，最后 import 主仓库 BOM。三者管的东西不重叠，顺序其实不影响解析结果，但按这个顺序写，出问题时最容易定位是哪个 BOM 没生效。

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>saa-model-demo</artifactId>
    <version>1.0.0</version>

    <properties>
        <java.version>17</java.version>
        <spring-ai.version>2.1.0</spring-ai.version>
        <spring-ai-alibaba.version>2.1.0.1</spring-ai-alibaba.version>
        <spring-ai-alibaba-extensions.version>2.1.0.1</spring-ai-alibaba-extensions.version>
    </properties>

    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>org.springframework.ai</groupId>
                <artifactId>spring-ai-bom</artifactId>
                <version>${spring-ai.version}</version>
                <type>pom</type>
                <scope>import</scope>
            </dependency>
            <dependency>
                <groupId>com.alibaba.cloud.ai</groupId>
                <artifactId>spring-ai-alibaba-extensions-bom</artifactId>
                <version>${spring-ai-alibaba-extensions.version}</version>
                <type>pom</type>
                <scope>import</scope>
            </dependency>
            <dependency>
                <groupId>com.alibaba.cloud.ai</groupId>
                <artifactId>spring-ai-alibaba-bom</artifactId>
                <version>${spring-ai-alibaba.version}</version>
                <type>pom</type>
                <scope>import</scope>
            </dependency>
        </dependencies>
    </dependencyManagement>

    <dependencies>
        <!-- DashScope starter：自动配置 ChatModel / EmbeddingModel / ImageModel -->
        <dependency>
            <groupId>com.alibaba.cloud.ai</groupId>
            <artifactId>spring-ai-alibaba-starter-dashscope</artifactId>
        </dependency>
        <!-- DashScope 具体实现：DashScopeApi、DashScopeChatModel、DashScopeChatOptions -->
        <dependency>
            <groupId>com.alibaba.cloud.ai</groupId>
            <artifactId>spring-ai-alibaba-dashscope</artifactId>
        </dependency>
        <!-- Agent Framework：ReactAgent、ModelRoutingPolicy、ModelFallbackInterceptor -->
        <dependency>
            <groupId>com.alibaba.cloud.ai</groupId>
            <artifactId>spring-ai-alibaba-agent-framework</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-web</artifactId>
        </dependency>
    </dependencies>
</project>
```

依赖说明：

| 依赖 | 你能用它做什么 | 不引入会怎样 |
| --- | --- | --- |
| `spring-ai-alibaba-starter-dashscope` | 自动配置 `ChatModel` 等 Bean，读取 `spring.ai.dashscope.*` | 上下文里没有 `ChatModel`，注入直接失败 |
| `spring-ai-alibaba-dashscope` | 直接 new `DashScopeApi`、`DashScopeChatModel`，使用 `DashScopeChatOptions` | starter 传递依赖通常会带上它，但显式声明更稳 |
| `spring-ai-alibaba-agent-framework` | `ReactAgent`、模型路由、兜底 | 只能用裸 `ChatClient` |
| `spring-ai-bom` | `ChatModel`、`ChatClient`、`ChatOptions` 等版本对齐 | 编译期报版本缺失 |

### 2.2 application.yml

下面这份配置是从仓库里几个真实 yml 拼出来的，每一行都有出处：

```yaml
server:
  port: 8080

spring:
  application:
    name: saa-model-demo
  ai:
    dashscope:
      # 凭证：示例统一从环境变量读，不写死
      api-key: ${AI_DASHSCOPE_API_KEY:}
      chat:
        # 默认对话模型；examples/documentation 用 qwen-plus
        model: ${DASHSCOPE_MODEL:qwen-plus}
        # 走 DashScope 多模态生成端点（examples/multimodal 用它接 qwen4-max）
        multi-model: false
      image:
        # 图像模型开关与默认模型；examples/multimodal 如此配置
        enabled: true
        model: ${DASHSCOPE_ILLUSTRATION_MODEL:qwen-image-3.0-pro}
    model:
      # 声明图像模型默认使用哪个 provider
      image: dashscope

logging:
  level:
    root: INFO
    com.alibaba.cloud.ai: DEBUG
    org.springframework.ai: DEBUG
```

逐条对照出处：

| 配置键 | 出处 | 说明 |
| --- | --- | --- |
| `spring.ai.dashscope.api-key` | `examples/documentation/src/main/resources/application.yml` | 键名是 kebab-case，写成 `apiKey` 不生效 |
| `spring.ai.dashscope.chat.model` | 同上 | 默认对话模型名 |
| `spring.ai.dashscope.chat.multi-model` | `examples/multimodal/src/main/resources/application.yml` | 是否使用多模态生成端点 |
| `spring.ai.dashscope.chat.enable-thinking` | 同上 | 是否开启思考模式（按模型支持情况） |
| `spring.ai.dashscope.chat.parallel-tool-calls` | 同上 | 是否允许并行工具调用 |
| `spring.ai.dashscope.image.enabled` | 同上 | 是否启用图像模型自动配置 |
| `spring.ai.dashscope.image.model` | 同上 | 默认图像模型名 |
| `spring.ai.dashscope.audio.speech.model` | 同上 | 语音合成模型名 |
| `spring.ai.model.image` | 同上 | Spring AI 侧的"图像模型选哪个 provider" |

这里要提醒一句：**上表之外还有大量配置键，例如 embedding 相关的维度、批大小等，主仓库没有完整的示例覆盖。** 这些键由 extensions 仓库的 `DashScope*Properties` 类定义，写教程时不能凭空猜。需要用到时，请以你本地依赖的 `spring-ai-alibaba-dashscope` 版本 jar 里的 properties 类为唯一依据，或者去 extensions 仓库按版本查。

### 2.3 三种获取 `ChatModel` 的方式

方式一，依赖自动配置，直接注入。这是最推荐的写法：

```java
package com.example.saamodeldemo;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.stereotype.Service;

@Service
public class ChatService {

    private final ChatClient chatClient;

    // 容器里只有一个 ChatModel 时，按类型注入即可
    public ChatService(ChatModel chatModel) {
        this.chatClient = ChatClient.builder(chatModel).build();
    }

    public String ask(String question) {
        return chatClient.prompt().user(question).call().content();
    }
}
```

方式二，手工构造 `DashScopeApi` + `DashScopeChatModel`。适合多模型并存、或者要在同一进程里用两套凭证的场景。下面的写法来自 `ModelsExample#createChatModel`：

```java
import com.alibaba.cloud.ai.dashscope.api.DashScopeApi;
import com.alibaba.cloud.ai.dashscope.chat.DashScopeChatModel;
import org.springframework.ai.chat.model.ChatModel;

public ChatModel buildByHand() {
    DashScopeApi dashScopeApi = DashScopeApi.builder()
            .apiKey(System.getenv("AI_DASHSCOPE_API_KEY"))
            .build();

    return DashScopeChatModel.builder()
            .dashScopeApi(dashScopeApi)
            .build();
}
```

方式三，手工构造并指定默认 Options。适合把"模型名 + 一组固定参数"打包成一个 Bean：

```java
import com.alibaba.cloud.ai.dashscope.chat.DashScopeChatOptions;

ChatModel plusModel = DashScopeChatModel.builder()
        .dashScopeApi(dashScopeApi)
        .defaultOptions(DashScopeChatOptions.builder()
                .model("qwen-plus")
                .temperature(0.7)
                .topP(0.9)
                .maxCompletionTokens(2000)
                .build())
        .build();
```

注意方法名是 `maxCompletionTokens`，不是 `maxTokens`。这个差异来自 DashScope 扩展包自己的 Options 类，写错会直接编译失败。同一段里 `temperature`、`topP` 是标准字段，`model` 也是。

三种方式的取舍：

| 场景 | 推荐方式 | 原因 |
| --- | --- | --- |
| 单模型应用 | 自动配置 + 注入 `ChatModel` | 零配置，改 yml 即可换模型 |
| 同进程多模型（如快慢模型搭配） | 方式二，每个模型一个 Bean，用 `@Qualifier` 区分 | 明确可控，不依赖字段名约定 |
| 某个 Agent 专用参数集 | 方式三或给 `ChatClient` 传 `defaultOptions` | 参数与模型绑定，避免调用点重复 |
| 需要动态换 key / 多租户 | 方式二，按租户缓存 `ChatModel` | 自动配置是单例，做不到按请求切换凭证 |

## 三、ChatOptions：默认值与运行时覆盖

### 3.1 两个 Options 类的关系

Spring AI 里 `ChatOptions` 是个接口，各家实现提供自己的实现类。DashScope 这套的关系是：

```text
ChatOptions（接口，org.springframework.ai.chat.prompt）
  ├── ToolCallingChatOptions（接口，带工具回调能力）
  │     └── DashScopeChatOptions（扩展仓，com.alibaba.cloud.ai.dashscope.chat）
  └── ...
```

对你的代码来说，这意味着两件事：

1. 参数写 `ChatOptions` 的地方，可以传 `DashScopeChatOptions`（接口多态）；
2. 想用 DashScope 专属字段，变量声明必须是 `DashScopeChatOptions` 或它的 builder，不能声明成接口再调专属方法。

### 3.2 两个层面的覆盖

很多人第一次用会踩这个坑：把 `temperature` 写在 `defaultOptions` 里，又在 `Prompt` 里塞一份新的 Options，结果发现某些字段没按预期生效。原因是"合并"发生在 `ChatModel` 内部，具体规则由实现决定。

仓库里给出的两个示例，正好对应两种覆盖方式。

**方式一：构造 Prompt 时带 Options**（来自 `ModelsExample#runtimeOptionsOverride`）：

```java
import org.springframework.ai.chat.messages.UserMessage;
import org.springframework.ai.chat.prompt.Prompt;

DashScopeChatOptions runtimeOptions = DashScopeChatOptions.builder()
        .temperature(0.3)
        .maxCompletionTokens(500)
        .build();

Prompt prompt = new Prompt(
        new UserMessage("用一句话总结 Java 的特点"),
        runtimeOptions
);

ChatResponse response = chatModel.call(prompt);
String answer = response.getResult().getOutput().getText();
```

这种写法最直白：整个 Options 对象跟着这次 Prompt 走，模型默认值只作为兜底。

**方式二：ChatClient 的 `.options(...)`**（来自 `ModelsExample#requestOptions`）：

```java
public ChatResponse requestOptions(ChatClient client, String question) {
    return client.prompt(question)
            .options(DashScopeChatOptions.builder().temperature(0.2))
            .call()
            .chatResponse();
}
```

这里传的是 builder，不是构造好的 Options。ChatClient 会把它与模型默认值合并，然后交给 `ChatModel`。文件里的注释说得比较克制："The client accepts an options builder and merges it with the model defaults."——即"客户端接受一个 options builder，并与模型默认值合并"，具体合并策略不要想当然。

### 3.3 常见参数与适用场景

下面这张表只列已经在本仓库示例中出现过的字段，字段含义按 DashScope 文档的通用语义解释，不做扩展猜测：

| 字段 | 类型 | 典型值 | 什么时候调 |
| --- | --- | --- | --- |
| `model` | String | `qwen-turbo` / `qwen-plus` / `qwen-max` | 同一套代码里切模型档位 |
| `temperature` | Double | 0.1 ~ 1.5 | 抽取类任务调低，创意类调高 |
| `topP` | Double | 0.9 | 与 temperature 二选一调，别同时猛调 |
| `maxCompletionTokens` | Integer | 500 ~ 2000 | 控制输出长度与成本 |

`ModelsExample#temperatureEffect` 里给了三档温度的对照示例，思路很直接：同一个问题，分别用 0.1、0.7、1.5 调三次，观察输出的稳定性。这比背文档有用，建议你自己跑一遍。

至于 `topK`、`seed`、`stop`、`enableThinking` 这类字段，是否存在于当前版本的 `DashScopeChatOptions` 取决于扩展包版本。本仓库示例中未出现，我不在这里给结论。验证方法很笨但很可靠：在 IDE 里对 `DashScopeChatOptions.builder()` 敲一个点，看提示列表；或者 `javap` 一下 jar 里的 builder 类。

```bash
# 找到本地 jar，列出 builder 的公开方法
javap -classpath ~/.m2/repository/com/alibaba/cloud/ai/spring-ai-alibaba-dashscope/2.1.0.1/spring-ai-alibaba-dashscope-2.1.0.1.jar \
      'com.alibaba.cloud.ai.dashscope.chat.DashScopeChatOptions$DashscopeChatOptionsBuilder'
```

### 3.4 三档模型共存的写法

`ModelsExample#differentModelsUsage` 展示了一个很实用的模式：同一个 `DashScopeApi`，构造三个 `ChatModel`，各自带默认模型名。

```java
DashScopeApi api = DashScopeApi.builder()
        .apiKey(System.getenv("AI_DASHSCOPE_API_KEY"))
        .build();

ChatModel turbo = DashScopeChatModel.builder()
        .dashScopeApi(api)
        .defaultOptions(DashScopeChatOptions.builder().model("qwen-turbo").build())
        .build();

ChatModel plus = DashScopeChatModel.builder()
        .dashScopeApi(api)
        .defaultOptions(DashScopeChatOptions.builder().model("qwen-plus").build())
        .build();

ChatModel max = DashScopeChatModel.builder()
        .dashScopeApi(api)
        .defaultOptions(DashScopeChatOptions.builder().model("qwen-max").build())
        .build();

String question = "什么是人工智能？";
System.out.println(turbo.call(question));
System.out.println(plus.call(question));
System.out.println(max.call(question));
```

这个模式在 Spring 里更好的落地方式是注册成 Bean：

```java
@Configuration
public class ModelConfig {

    @Bean
    public DashScopeApi dashScopeApi(@Value("${spring.ai.dashscope.api-key}") String apiKey) {
        return DashScopeApi.builder().apiKey(apiKey).build();
    }

    @Bean("fastModel")
    public ChatModel fastModel(DashScopeApi api) {
        return DashScopeChatModel.builder()
                .dashScopeApi(api)
                .defaultOptions(DashScopeChatOptions.builder().model("qwen-turbo").build())
                .build();
    }

    @Bean("strongModel")
    public ChatModel strongModel(DashScopeApi api) {
        return DashScopeChatModel.builder()
                .dashScopeApi(api)
                .defaultOptions(DashScopeChatOptions.builder().model("qwen-max").build())
                .build();
    }
}
```

使用处按名字注入：

```java
@Service
public class MultiModelService {

    private final ChatClient fast;
    private final ChatClient strong;

    public MultiModelService(@Qualifier("fastModel") ChatModel fastModel,
                             @Qualifier("strongModel") ChatModel strongModel) {
        this.fast = ChatClient.builder(fastModel).build();
        this.strong = ChatClient.builder(strongModel).build();
    }

    public String triage(String question) {
        return fast.prompt().user(question).call().content();
    }

    public String deepDive(String question) {
        return strong.prompt().user(question).call().content();
    }
}
```

这种"两个 Bean"的写法最大的问题是调用点写死。要按请求内容动态选，就得用下一节的 `ModelRoutingPolicy`，那是框架层的能力，比手写 if-else 更划算。

## 四、多模型路由：ModelRoutingPolicy

### 4.1 它解决什么问题

一个 Agent 在执行过程中可能调用很多轮模型。如果第一轮用了 `qwen-max`，第二轮因为"上下文太长"想换 `qwen-turbo`，第三轮又想切回来，手工在业务代码里 if-else 是很难维护的。更麻烦的是，模型选择结果还要跟着 Checkpoint 持久化，否则恢复执行时会用错模型。

`ModelRoutingPolicy` 就是为这件事设计的。源码位置：

```text
spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/model/ModelRoutingPolicy.java
spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/model/ModelTarget.java
```

类的 Javadoc 一句话说清了语义："Selects a named model once per graph execution."——每次图执行选一次，并把结果持久化，便于恢复。

### 4.2 结构

```text
ModelRoutingPolicy
  ├── defaultRoute : String            默认路由名
  ├── routes       : Map<String, ModelTarget>
  └── selector     : Function<ModelRequest, String>
```

`ModelTarget` 是个 record：

```java
public record ModelTarget(ChatModel model, ContextWindowPolicy contextWindowPolicy) {
    public ModelTarget(ChatModel model) {
        this(model, null);
    }
}
```

也就是说，每个路由名对应"一个模型 + 一个可选的上下文窗口策略"。只给模型时，上下文预算继承 Agent 的配置。

`select` 方法有个细节值得记：选择器返回 null 或空白时，退回默认路由。

```java
public String select(ModelRequest request) {
    String name = this.selector.apply(request);
    return StringUtils.hasText(name) ? name : this.defaultRoute;
}
```

而 `target(name)` 在名字不存在时直接抛异常：

```java
throw new IllegalArgumentException("Unknown model route: " + name);
```

这两条加在一起，意味着：选择器可以放心返回 null 表示"不决定"，但绝不能返回一个拼错的路由名——那会直接把执行打断。

### 4.3 完整写法

下面这段改自 `examples/documentation/src/main/java/com/alibaba/cloud/ai/examples/documentation/framework/advanced/ContextManagementRecipes.java` 的路由示例结构：

```java
import com.alibaba.cloud.ai.graph.agent.ReactAgent;
import com.alibaba.cloud.ai.graph.agent.context.ContextWindowPolicy;
import com.alibaba.cloud.ai.graph.agent.model.ModelRoutingPolicy;
import com.alibaba.cloud.ai.graph.agent.model.ModelTarget;

ChatModel generalModel = /* qwen-plus */;
ChatModel longContextModel = /* 支持长上下文的模型 */;

ModelRoutingPolicy routes = ModelRoutingPolicy.builder("general")
        // 路由名必须唯一，重复注册直接抛 IllegalArgumentException
        .route("general", new ModelTarget(generalModel))
        .route("long", new ModelTarget(longContextModel,
                ContextWindowPolicy.builder(96_000).build()))
        // 选择器：按请求内容决定走哪条路由
        .selector(request -> {
            String system = request.getSystemMessage() == null
                    ? "" : request.getSystemMessage().getText();
            return system.contains("长文档") ? "long" : "general";
        })
        .build();

ReactAgent agent = ReactAgent.builder()
        .name("capacity_recipe")
        .modelRouting(routes)
        .build();
```

几个必须注意的点：

1. `builder(String defaultRoute)` 的参数不能是空白字符串，构造时就校验；
2. `route(name, target)` 用 `putIfAbsent` 语义，重名抛异常，不会静默覆盖；
3. `selector` 接收 `ModelRequest`，能拿到 `systemMessage`、`messages`、`options`、`context`、`tools` 等；`ModelRequest` 的源码在 `spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/interceptor/ModelRequest.java`；
4. 选择器会被调用一次，选中的路由名会写进状态。恢复执行时不会重跑选择器，这点可从 `AgentLlmNode#route` 的实现看出来：

```java
private ModelRequest route(ModelRequest request, OverAllState state, Map<String, Object> updates) {
    if (this.modelRoutingPolicy == null) {
        return request;
    }
    // ... 从 state 里读已保存的路由名，没有才调 select
    name = this.modelRoutingPolicy.select(request);
    return ModelRequest.builder(request).modelTarget(this.modelRoutingPolicy.target(name)).build();
}
```

（上面这段是节选，完整实现见 `AgentLlmNode.java` 第 399 行附近。）

### 4.4 模型兜底：ModelFallbackInterceptor

路由解决"选哪个"，兜底解决"选中的挂了怎么办"。`ModelFallbackInterceptor` 是个 `ModelInterceptor`，按顺序尝试备用模型：

```text
spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/interceptor/modelfallback/ModelFallbackInterceptor.java
```

类注释里的示例就是标准用法：

```java
ModelFallbackInterceptor interceptor = ModelFallbackInterceptor.builder()
        .addFallbackModel(gpt4oMiniModel)
        .addFallbackModel(claude35SonnetModel)
        .build();

ReactAgent agent = ReactAgent.builder()
        .name("resilient_agent")
        .model(primaryModel)
        .interceptors(interceptor)
        .build();
```

它有两个重载：`addFallbackModel(ChatModel)` 和 `addFallbackModel(ChatModel, ContextWindowPolicy)`。后者给备用模型单独设上下文预算，适合"主模型上下文大、备用模型上下文小"的场景。

内部逻辑有几条容易忽略的跳过规则：

1. 如果失败异常的来源正是当前备选模型本身，跳过（避免自己兜自己）；
2. 如果是 `ContextWindowExceededException`，而该备选模型没配 `ContextWindowPolicy`，跳过（换了也没用）；
3. 如果是 `CancellationException`，直接停止兜底，不再往下试。

还有一点：注册了 `ModelFallbackInterceptor` 之后，模型异常不再被节点吞掉，会向上传播。源码里有一段布尔判断：

```java
boolean propagateModelErrors = this.structuredOutput != null
        || this.contextWindowPolicy != null
        || this.modelRoutingPolicy != null
        || this.modelInterceptors.stream().anyMatch(ModelFallbackInterceptor.class::isInstance);
```

含义是：只有这几种情况才把模型错误抛给拦截器处理，否则按普通节点失败处理。这解释了为什么"我加了兜底但没生效"——如果你把拦截器加在了别的位置，或者用的是 `hints` 而不是 `interceptors`，链路是不一样的。

### 4.5 路由 + 兜底 + 上下文预算的组合

这三者经常一起出现，标准组合是：

```java
ContextWindowPolicy budget = ContextWindowPolicy.builder(64_000).build();

ModelRoutingPolicy routing = ModelRoutingPolicy.builder("general")
        .route("general", new ModelTarget(generalModel, budget))
        .route("cheap", new ModelTarget(cheapModel, budget))
        .selector(request -> request.getMessages().size() > 20 ? "cheap" : "general")
        .build();

ModelFallbackInterceptor fallback = ModelFallbackInterceptor.builder()
        .addFallbackModel(generalModel, budget)
        .build();

ReactAgent agent = ReactAgent.builder()
        .name("router_with_fallback")
        .modelRouting(routing)
        .interceptors(fallback)
        .build();
```

顺带说一句 `ContextWindowPolicy` 的构造：`builder(int maxInputTokens)` 或 `builder(ModelCapacity capacity)`。它的 Javadoc 写得很明确："The configured input limit already accounts for reserved output tokens."——配置的输入上限已经把输出预留算进去了，不要自己再减。

## 五、Embedding 接入：从 RAG 视角看

### 5.1 Embedding 在 DashScope 下的类名

对话模型之外，用得最多的就是向量化。Spring AI 的抽象是 `EmbeddingModel`，DashScope 的实现类在扩展仓，包名在示例的注释代码里出现过：

```text
com.alibaba.cloud.ai.dashscope.embedding.DashScopeEmbeddingModel
com.alibaba.cloud.ai.dashscope.embedding.DashScopeEmbeddingOptions
```

出处是 `spring-boot-starters/spring-ai-alibaba-starter-builtin-nodes/src/test/java/com/alibaba/cloud/ai/graph/node/KnowledgeRetrievalNodeTest.java` 里被注释掉的参考代码：

```java
// EmbeddingModel embeddingModel = new DashScopeEmbeddingModel(dashScopeApi, MetadataMode.EMBED,
//         DashScopeEmbeddingOptions.builder().withModel("text-embedding-v2").build());
```

这段代码被注释了，说明当前测试走的是 mock 而不是真实调用。它的价值在于告诉你构造参数顺序：**API 实例、MetadataMode、Options**。这是扩展仓的类，主仓库里没有对应源码，我不把它写成"确定签名"——你使用时以 IDE 提示为准。

### 5.2 维度是很实际的问题

Embedding 模型最常踩的坑不是调用，而是维度对不上。主仓库里有一份维度表可以作为参考：

```text
spring-ai-alibaba-admin/spring-ai-alibaba-admin-server-core/src/main/resources/embedding/embedding-model-dimensions.properties
```

其中与 DashScope 相关的几行：

```properties
text-embedding-v1=1536
text-embedding-v2=1536
text-embedding-v3=1024
```

这张表是 admin 模块用来做向量库建表/校验的，不是 Spring AI 的配置键。但它说明一件事：**v1、v2 是 1536 维，v3 是 1024 维，换模型必须重建向量表。** 我见过太多"RAG 上线后检索全乱"的案例，根因就是把 v2 换成了 v3，表还是 1536 维，剩下的列全是零。

### 5.3 一个不依赖自动配置的 Ban 写法

如果你只是想确认"EmbeddingModel 能不能用"，最省事的是注入接口然后打一个向量维度：

```java
import org.springframework.ai.embedding.EmbeddingModel;
import org.springframework.ai.embedding.EmbeddingResponse;
import org.springframework.ai.document.Document;
import org.springframework.stereotype.Service;

import java.util.List;

@Service
public class EmbeddingProbe {

    private final EmbeddingModel embeddingModel;

    public EmbeddingProbe(EmbeddingModel embeddingModel) {
        this.embeddingModel = embeddingModel;
    }

    public int probeDimension() {
        // embed(String) 返回 float[]，长度即维度
        float[] vector = embeddingModel.embed("维度探针");
        return vector.length;
    }
}
```

前提是容器里确实有且只有一个 `EmbeddingModel` Bean。如果你的工程里同时引了 OpenAI 和 DashScope 两套模型 starter，按类型注入会因为候选 bean 多个而失败，这时需要 `@Qualifier` 或 `@Primary`。

### 5.4 关于 embedding 配置键的边界

我在主仓库里把 `application*.yml`、`*.md` 全搜了一遍，**没有找到 `spring.ai.dashscope.embedding.*` 的真实用例**。这意味着本教程不能给你"背下来就能用"的键名清单。可行的做法只有两条：

1. 打开你本地 `~/.m2` 里 `spring-ai-alibaba-starter-dashscope` 对应的 jar，看里边的 `*Properties` 类（`javap -p` 或 IDE 反编译），字段名按 Spring Boot 的 kebab-case 规则映射成配置键；
2. 去 spring-ai-alibaba-extensions 仓库对应 tag 的 `spring-ai-alibaba-dashscope` 模块下找 `*Properties`。

这两条路都是"以源码为准"，比在博客里抄一份可能过期的键表可靠。本章后面所有涉及扩展仓配置的地方，都遵循同样的原则。

## 六、Image 与 Audio：非对话模型

### 6.1 Image：三种对象别搞混

图像这块有三个容易混的概念：

| 概念 | 接口/类 | 作用 |
| --- | --- | --- |
| 图像生成模型 | `ImageModel`（Spring AI） / `DashScopeImageModel`（扩展仓） | 文生图 |
| 图像参数 | `ImageOptions` / `DashScopeImageOptions` | 模型名、张数、返回格式 |
| 视觉理解 | 还是 `ChatModel`，只是消息里带图片 | 图生文，不是 ImageModel |

第三个最容易误解。让模型"看图说话"用的一直是 `ChatModel` + 多模态消息，不是 `ImageModel`。`ImageModel` 只负责生成。

`examples/multimodal/src/main/java/com/alibaba/cloud/ai/examples/multimodal/image/ImageConfig.java` 里给出了图像相关 Bean 的装配方式，其中静态导入很能说明问题：

```java
import com.alibaba.cloud.ai.dashscope.api.DashScopeImageApi;
import com.alibaba.cloud.ai.dashscope.image.DashScopeImageModel;
import com.alibaba.cloud.ai.dashscope.image.DashScopeImageOptions;
import static com.alibaba.cloud.ai.dashscope.common.DashScopeApiConstants.DEFAULT_BASE_URL;
```

而真正生成图像时传的参数，在 `examples/multimodal/src/main/java/com/alibaba/cloud/ai/examples/multimodal/workflow/ImageWorkflow.java` 第 82 行：

```java
this.imageOptions = DashScopeImageOptions.builder()
        .model(imageModelName)
        .n(1)
        .responseFormat("b64_json")
        .build();
```

三个字段的含义：模型名、生成张数、返回格式。`b64_json` 表示直接返回 base64 而不是 URL——对"拿图之后立刻要落盘或内联到 HTML"的场景更省事，代价是响应体更大。

配置侧则对应 `application.yml` 里的：

```yaml
spring:
  ai:
    model:
      image: dashscope
    dashscope:
      image:
        enabled: true
        model: ${DASHSCOPE_ILLUSTRATION_MODEL:qwen-image-3.0-pro}
```

`spring.ai.model.image` 是 Spring AI 侧的"选哪个 provider"，`spring.ai.dashscope.image.*` 是 provider 自己的参数。两个都要写，只写后者不会让 `ImageModel` 自动装配生效。

### 6.2 Audio：TTS 走的是 TextToSpeechModel

语音合成没有走 `ChatModel`，而是 Spring AI 的 `TextToSpeechModel` 体系。`examples/multimodal/src/main/java/com/alibaba/cloud/ai/examples/multimodal/audio/AudioService.java` 给出了完整写法：

```java
import com.alibaba.cloud.ai.dashscope.audio.tts.DashScopeAudioSpeechModel;
import com.alibaba.cloud.ai.dashscope.audio.tts.DashScopeAudioSpeechOptions;
import org.springframework.ai.audio.tts.TextToSpeechPrompt;
import org.springframework.ai.audio.tts.TextToSpeechResponse;

private byte[] getAudioBytes(String text, String voice) throws Exception {
    var options = DashScopeAudioSpeechOptions.builder()
            .format("mp3")
            .voice(voice != null && !voice.isBlank() ? voice : null)
            .build();
    var prompt = new TextToSpeechPrompt(text, options);
    try {
        TextToSpeechResponse response = speechModel.call(prompt);
        return response.getResult().getOutput();
    }
    catch (IllegalArgumentException e) {
        // 某些模型只支持流式，退回 stream 再拼字节
        return collectStreamBytes(speechModel.stream(prompt));
    }
}
```

两个细节值得注意：

1. `voice` 传 null 是合法的，表示用模型默认音色。示例里就是这样处理的，没有硬编码一个音色名。
2. `call` 抛 `IllegalArgumentException` 时降级到 `stream`。这是一个很实用的兜底，因为不同 TTS 模型对同步/流式的支持不一致。

注入这个 Bean 时用的是名字：

```java
public AudioService(@Qualifier("dashScopeSpeechSynthesisModel") DashScopeAudioSpeechModel speechModel) {
    this.speechModel = speechModel;
}
```

`dashScopeSpeechSynthesisModel` 是自动配置给出的 Bean 名。这个名字不是随便写的，写错了会在启动时报 `NoSuchBeanDefinitionException`，报错信息里通常会把可用的候选 bean 名都列出来。

配置侧：

```yaml
spring:
  ai:
    dashscope:
      audio:
        speech:
          model: ${DASHSCOPE_TTS_MODEL:qwen-audio-3.1-tts-plus}
```

### 6.3 多模态对话与 ImageModel 的配合

`examples/multimodal` 这个示例把三者串起来了：视觉理解用 `ChatModel`（配置里 `spring.ai.dashscope.chat.multi-model: true`），图像生成用 `ImageModel`，语音合成用 `TextToSpeechModel`。它的 README 配置表写得很清楚：

```text
| spring.ai.dashscope.api-key          | ${AI_DASHSCOPE_API_KEY} | DashScope API key |
| spring.ai.dashscope.chat.multi-model | true                    | Use the DashScope multimodal generation endpoint |
```

`multi-model` 这个键的语义是"切换到多模态生成端点"。开着它调纯文本当然也能跑，但端点和计费口径可能不同，生产环境建议按需开。

## 七、端点、超时与重试

### 8.1 端点不等于模型

DashScope 有两类端点，混用会得到莫名其妙的 400：

| 端点形态 | 典型 URL | 用途 |
| --- | --- | --- |
| 兼容模式 | `https://dashscope.aliyuncs.com/compatible-mode` | 按 OpenAI 协议说话，Spring AI 的 OpenAI starter 也能指过来 |
| 原生模式 | 扩展包内置的默认地址，见 `DashScopeApiConstants.DEFAULT_BASE_URL` | `DashScopeChatModel` 自己的协议，支持更多 DashScope 专属参数 |

主仓库的 admin 模块里有一份平台侧的模型配置样例，可以直接看到这两种世界怎么共存：

```yaml
# spring-ai-alibaba-admin/spring-ai-alibaba-admin-server-start/model-config-dashscope.yaml
models:
  - id: 1
    name: qwen-plus
    provider: dashscope
    modelName: qwen-plus
    baseUrl: https://dashscope.aliyuncs.com/compatible-mode
    apiKey: ${DASHSCOPE_API_KEY}
    status: 1
    defaultParameters:
      temperature: 0.7
      maxTokens: 4096
    supportedParameters:
      - name: temperature
        type: number
        minValue: 0
        maxValue: 2
        defaultValue: 0.7
        required: false
        description: 采样温度
      - name: maxTokens
        type: number
        minValue: 1
        maxValue: 4096
        defaultValue: 1024
        required: false
        description: 最大输出 token
```

**注意：这是 admin 平台自己的模型注册格式，不是 Spring AI 的 `spring.ai.*` 配置键。** 放到本章里，是因为它能说明两件事：第一，baseUrl 在平台侧是可配的；第二，参数区间（temperature 0~2、maxTokens 1~4096）是平台侧的限制，不等于模型的真实上限。你自己写代码时，这两个值要按官方模型文档来，别照抄。

如果你确实需要让 Spring AI 走兼容模式端点，标准做法是改用 OpenAI starter 并指定 base-url：

```yaml
spring:
  ai:
    openai:
      api-key: ${AI_DASHSCOPE_API_KEY:}
      base-url: https://dashscope.aliyuncs.com/compatible-mode
      chat:
        options:
          model: qwen-plus
```

这条路的优点是协议通用、迁移成本低；缺点是 DashScope 的专属能力（比如 `enable-thinking`、多模态端点）用不上。选哪条路，取决于你要不要让模型"多说话"。

### 8.2 调用超时与重试

Spring AI 的模型调用底层是 HTTP，超时与重试在两个层面可配：

| 层面 | 手段 | 生效范围 |
| --- | --- | --- |
| HTTP 客户端 | `RestClient` / `WebClient` 的超时设置 | 单次请求 |
| Spring AI 重试 | `RetryTemplate` 相关配置 | 可重试异常（5xx、网络抖动） |

主仓库示例里出现过 `org.springframework.ai.retry.RetryUtils` 的 import，见 `examples/multimodal/src/main/java/com/alibaba/cloud/ai/examples/multimodal/image/ImageConfig.java`。但那个文件里它出现在 import 区，实际未在示例 Bean 中使用。这说明框架给出了重试工具，具体怎么接进 `DashScopeChatModel` 的 builder，取决于扩展包的 builder 方法——主仓库没有对应源码，按老规矩，去扩展仓核对，别猜方法名。

实践上，我建议先定三条策略，再动手：

1. **超时分层**。连接超时短（3~5 秒），读超时长（60~120 秒，因为大模型响应慢），别用一个 `Duration` 打天下。
2. **重试只看幂等**。对话请求本身是否幂等取决于业务语义。纯问答可以重试；带副作用的调用（比如模型返回后要写库）要自己做幂等键。
3. **兜底优先于重试**。同样的钱，换一个模型往往比原地重试三次成功率更高。这就是 `ModelFallbackInterceptor` 的价值。

### 8.3 可观测性：先把日志打开

排查模型问题，第一步永远是看请求和响应。最省事的方式是调日志级别：

```yaml
logging:
  level:
    com.alibaba.cloud.ai: DEBUG
    org.springframework.ai: DEBUG
    # 需要看 HTTP 报文时打开这个（输出会很大，只在排查时开）
    # org.springframework.web.client: DEBUG
```

第二条建议是接 Micrometer。`ReactAgent` 的 Builder 有 `observationRegistry(ObservationRegistry)` 和 `customObservationConvention(...)` 两个方法（见 `Builder.java`），可以把 Agent 的每次模型调用、每次工具执行都变成可观测的 span。这部分细节放在第 19 章讲，这里只需要知道入口在哪。

## 八、综合示例：路由 + 兜底 + 上下文预算

把本章前面所有零件拼成一个能跑的最小工程。这个例子的思路来自 `examples/documentation/.../advanced/ContextManagementRecipes.java` 的 `routeWithCapacity()`，我做了简化，去掉了测试替身，换成真实模型。

### 9.1 场景

一个内容审核 Agent：日常问题走便宜模型，遇到"长文档审核"走上下文更大的模型；如果选中的模型挂了，自动切到备用模型。

### 9.2 代码

```java
package com.example.saamodeldemo;

import com.alibaba.cloud.ai.dashscope.api.DashScopeApi;
import com.alibaba.cloud.ai.dashscope.chat.DashScopeChatModel;
import com.alibaba.cloud.ai.dashscope.chat.DashScopeChatOptions;
import com.alibaba.cloud.ai.graph.RunnableConfig;
import com.alibaba.cloud.ai.graph.agent.ReactAgent;
import com.alibaba.cloud.ai.graph.agent.context.ContextWindowPolicy;
import com.alibaba.cloud.ai.graph.agent.interceptor.modelfallback.ModelFallbackInterceptor;
import com.alibaba.cloud.ai.graph.agent.model.ModelRoutingPolicy;
import com.alibaba.cloud.ai.graph.agent.model.ModelTarget;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class AuditAgentConfig {

    /** 日常审核用的便宜模型。 */
    @Bean("compactModel")
    public ChatModel compactModel(DashScopeApi api) {
        return DashScopeChatModel.builder()
                .dashScopeApi(api)
                .defaultOptions(DashScopeChatOptions.builder()
                        .model("qwen-turbo")
                        .temperature(0.2)
                        .maxCompletionTokens(1024)
                        .build())
                .build();
    }

    /** 长文档审核用的宽上下文模型。 */
    @Bean("wideModel")
    public ChatModel wideModel(DashScopeApi api) {
        return DashScopeChatModel.builder()
                .dashScopeApi(api)
                .defaultOptions(DashScopeChatOptions.builder()
                        .model("qwen-plus")
                        .temperature(0.2)
                        .maxCompletionTokens(2048)
                        .build())
                .build();
    }

    @Bean
    public ReactAgent auditAgent(@org.springframework.beans.factory.annotation.Qualifier("compactModel") ChatModel compact,
                                 @org.springframework.beans.factory.annotation.Qualifier("wideModel") ChatModel wide) {

        // 小预算：给便宜模型
        ContextWindowPolicy compactBudget = ContextWindowPolicy.builder(32_000).build();
        // 大预算：给宽上下文模型
        ContextWindowPolicy wideBudget = ContextWindowPolicy.builder(96_000).build();

        ModelRoutingPolicy routing = ModelRoutingPolicy.builder("general")
                .route("general", new ModelTarget(compact, compactBudget))
                .route("long", new ModelTarget(wide, wideBudget))
                // 关键：按 RunnableConfig 里传入的 metadata 选路由
                .selector(request -> "long".equals(request.getContext().get("task")))
                .build();

        ModelFallbackInterceptor fallback = ModelFallbackInterceptor.builder()
                // 备用模型也带预算，否则上下文超限时会被跳过
                .addFallbackModel(wide, wideBudget)
                .build();

        return ReactAgent.builder()
                .name("audit_agent")
                .systemPrompt("你是内容审核员。判断内容是否合规，并给出简短理由。")
                .modelRouting(routing)
                .interceptors(fallback)
                .build();
    }
}
```

调用侧：

```java
import com.alibaba.cloud.ai.graph.RunnableConfig;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class AuditController {

    private final ReactAgent auditAgent;

    public AuditController(ReactAgent auditAgent) {
        this.auditAgent = auditAgent;
    }

    @PostMapping("/audit")
    public String audit(@RequestBody AuditRequest request) {
        // metadata 会进入 ModelRequest.context，供 selector 读取
        RunnableConfig config = RunnableConfig.builder()
                .threadId("audit-" + request.id())
                .addMetadata("task", request.longDocument() ? "long" : "short")
                .build();
        return auditAgent.call(request.content(), config).getText();
    }

    public record AuditRequest(String id, String content, boolean longDocument) {
    }
}
```

### 9.3 这段代码里的三个易错点

**第一，metadata 的键。** `selector` 里读的是 `request.getContext()`，而不是"某个专门的 metadata 方法"。`AgentLlmNode` 在构造 `ModelRequest` 时，会把 `state.data()` 和 `config.metadata()` 合并进 context：

```java
Map<String, Object> contextMap = new HashMap<>(state.data());
Map<String, Object> metadata = config.metadata().orElse(new HashMap<>());
if (!metadata.isEmpty()) {
    contextMap.putAll(metadata);
}
```

所以 `addMetadata("task", "long")` 之后，selector 里 `request.getContext().get("task")` 就能拿到 `"long"`。这条链在源码里是连着的，不是巧合。

**第二，`.route()` 的顺序。** `LinkedHashMap` 保序，但选择只按名字命中，顺序不影响结果。真正需要注意的是重名会抛异常，所以路由名要唯一。

**第三，兜底模型必须有预算。** 前面说过 `ModelFallbackInterceptor` 的跳过规则：上下文溢出时，没有 `ContextWindowPolicy` 的备选模型会被直接跳过。这个设计很合理（换了也没用），但如果你忘了给备用模型配预算，表现就是"配了兜底但从不生效"。

### 9.4 跑起来之前的检查清单

```text
[ ] AI_DASHSCOPE_API_KEY 已设置，且不带引号
[ ] pom 里三个 BOM 都 import 了
[ ] spring.ai.dashscope.api-key 与项目里的环境变量名一致
[ ] Agent 的 name 唯一（多 Agent 场景下会作为状态键的一部分）
[ ] 路由名与 selector 返回值完全一致（大小写敏感）
[ ] 兜底模型与主模型不是同一个实例
```

### 6.4 多模态对话：仍然走 ChatModel

前面说过视觉理解用的是 `ChatModel`，具体做法是把图片作为 `Media` 塞进消息。`examples/multimodal` 的 `ImageWorkflow` 里有这样一段：

```java
UserMessage request = request(question, image);
var config = RunnableConfig.builder().threadId(UUID.randomUUID().toString()).build();
return new WorkflowResult(requireText(visionAgent.call(request, config).getText()), List.of());
```

`request(question, image)` 是一个把 `Media` 拼进 `UserMessage` 的私有方法。这条路径的关键前提是配置里开了多模态端点：

```yaml
spring:
  ai:
    dashscope:
      chat:
        model: ${DASHSCOPE_VISION_MODEL:qwen4-max}
        multi-model: true
```

README 里对模型选型有一句提示很值得抄下来："The Agent workflow requires image input and tool calling."——这个示例选 `qwen4-max` 不是因为它最大，而是因为它同时支持图片输入与工具调用。选多模态模型时，别只看"能不能读图"，还要看这条链路是否需要工具调用、是否需要结构化输出，能力缺一个就跑不通。

### 6.5 多模态工具的返回值不是图片

这一点很多人在"生成图片后回传给模型"时会踩。`examples/multimodal/README.md` 写得比较细：

- 工具返回值会被 `ToolCallResultConverter` 转成文本；
- 该示例用 `ToolMultimodalResult` + `MultimodalToolCallResultConverter` 返回结构化 JSON；
- `ToolMultimodalResult` 复用 `org.springframework.ai.content.Media`，支持三种形态：URL/URI、原始字节、URL + base64。

结果大致长这样：

```json
{"text":"...","media":[{"type":"image","url":"..."}]}
```

README 里还有一个关键提醒："DashScope tool responses carry text. To inspect an image produced by a tool, make a separate multimodal request that attaches the actual image as `Media`."——工具返回的是文本描述，模型并不能"看见"那张图。想让它看图，得另发一次带 `Media` 的多模态请求。这个坑我见过不止一次，现象是"工具明明生成了图，模型却说没看到"。

## 九、参数与配置对照表

把本章出现的所有配置项集中成一张表，方便查阅。**"证据强度"这一列请务必看**：标"源码"的可以在主仓库直接核对，标"扩展仓"的只能去扩展仓库确认。

| 配置键 | 默认/示例值 | 作用 | 证据强度 |
| --- | --- | --- | --- |
| `spring.ai.dashscope.api-key` | 无（必填） | DashScope API Key | 源码（多个 application.yml） |
| `spring.ai.dashscope.chat.model` | `qwen-plus` | 默认对话模型 | 源码 |
| `spring.ai.dashscope.chat.multi-model` | `true`（multimodal 示例） | 是否走多模态端点 | 源码 |
| `spring.ai.dashscope.chat.enable-thinking` | `false` | 是否开思考模式 | 源码 |
| `spring.ai.dashscope.chat.parallel-tool-calls` | `false` | 是否允许并行工具调用 | 源码 |
| `spring.ai.dashscope.image.enabled` | `true` | 是否启用图像模型自动配置 | 源码 |
| `spring.ai.dashscope.image.model` | `qwen-image-3.0-pro` | 默认图像模型 | 源码 |
| `spring.ai.dashscope.audio.speech.model` | `qwen-audio-3.1-tts-plus` | 语音合成模型 | 源码 |
| `spring.ai.model.image` | `dashscope` | 图像 provider 选择 | 源码 |
| `spring.ai.dashscope.embedding.*` | 无示例 | 向量化参数 | 扩展仓，需自行核对 |

运行时参数的对照表（`DashScopeChatOptions`，证据来自 `ModelsExample.java`）：

| Builder 方法 | 类型 | 示例值 | 说明 |
| --- | --- | --- | --- |
| `model(String)` | String | `qwen-plus` | 模型名 |
| `temperature(Double)` | Double | `0.7` | 采样温度 |
| `topP(Double)` | Double | `0.9` | 核采样 |
| `maxCompletionTokens(Integer)` | Integer | `2000` | 最大生成 token 数 |

框架层参数（证据来自 `Builder.java`、`ModelRoutingPolicy.java`、`ModelFallbackInterceptor.java`）：

| API | 签名 | 作用 |
| --- | --- | --- |
| `ReactAgent.builder().model(ChatModel)` | 单模型 | 最简单的一种接法 |
| `ReactAgent.builder().modelRouting(ModelRoutingPolicy)` | 路由 | 按选择器选模型，结果可持久化 |
| `ReactAgent.builder().chatOptions(ChatOptions)` | 默认 Options | 作用于该 Agent 的所有调用 |
| `ModelRoutingPolicy.builder(String)` | 默认路由名，不能空白 | 构造入口 |
| `.route(String, ModelTarget)` | 路由名 + 目标 | 重名抛异常 |
| `.selector(Function<ModelRequest,String>)` | 选择器 | 返回 null/空白则用默认路由 |
| `ModelTarget(ChatModel)` | 只给模型 | 上下文预算继承 Agent 配置 |
| `ModelTarget(ChatModel, ContextWindowPolicy)` | 模型 + 预算 | 单独设上下文窗口 |
| `ModelFallbackInterceptor.builder()` | 无参 | 构造兜底拦截器 |
| `.addFallbackModel(ChatModel)` | 模型 | 按注册顺序尝试 |
| `.addFallbackModel(ChatModel, ContextWindowPolicy)` | 模型 + 预算 | 备用模型独立预算 |

## 十、常见坑与最佳实践

### 8.1 坑一：把 `apiKey` 写成驼峰

Spring Boot 的松散绑定对 `@ConfigurationProperties` 的字段名和 yml 键之间的匹配有规则，但 DashScope 这套配置在示例里一律是 kebab-case。写 `apiKey` 时，有些版本能绑上（因为松散绑定允许），有些不行，表现是"启动不报错，调用报 401 或提示 api key 为空"。统一写 `api-key`，别赌。

### 8.2 坑二：三个 BOM 少 import 一个

症状分两种：

```text
'dependencies.dependency.version' for com.alibaba.cloud.ai:spring-ai-alibaba-dashscope:jar is missing
```

说明漏了 `spring-ai-alibaba-extensions-bom`。

```text
Could not find artifact com.alibaba.cloud.ai:spring-ai-alibaba-agent-framework:jar:2.1.0.1
```

说明用错了 BOM（用了 extensions-bom 去管主仓库模块，或者反过来）。

### 8.3 坑三：运行时 Options 覆盖不生效

排查顺序：

1. 确认传的是 builder 而不是"构造了一半的对象"。`client.prompt(q).options(DashScopeChatOptions.builder().temperature(0.2))` 这种写法里，`.options()` 接受的是 builder，不要提前 `.build()` 再传（虽然多数情况下也能编译通过，但合并语义可能不同）。
2. 确认没有在 `defaultOptions` 里也写了同一个字段然后被别处覆盖。
3. 打开 `org.springframework.ai: DEBUG` 日志，看实际发出的请求体。

```yaml
logging:
  level:
    org.springframework.ai: DEBUG
```

### 8.4 坑四：多模型注入冲突

容器里有两个以上 `ChatModel` 时，按类型注入 `ChatModel` 会报 `NoUniqueBeanDefinitionException`。三种解法：

```java
// 1. 用 Bean 名
public MyService(@Qualifier("fastModel") ChatModel model) { }

// 2. 给其中一个加 @Primary
@Bean
@Primary
public ChatModel primaryModel() { }

// 3. 不按类型注入，注入 ObjectProvider 自己挑
public MyService(ObjectProvider<ChatModel> models) {
    this.model = models.getIfUnique();
}
```

### 8.5 坑五：路由名拼错

`ModelRoutingPolicy.target(name)` 对未知名字直接抛 `IllegalArgumentException: Unknown model route: xxx`。这个异常在深层调用栈里抛出，日志可能只显示"Agent 执行失败"。建议把路由名定义成常量：

```java
public final class ModelRoutes {
    public static final String GENERAL = "general";
    public static final String LONG_CONTEXT = "long";

    private ModelRoutes() {
    }
}
```

### 8.6 最佳实践清单

1. **凭证只从环境变量读**。仓库里所有示例都是 `${AI_DASHSCOPE_API_KEY:}` 这种写法，没有一处硬编码 key。
2. **默认模型写在 yml，不要写在代码里**。每个 `DashScopeChatModel.builder().defaultOptions(...)` 都是一处硬编码，除非这个 Bean 的语义就是"固定用某模型"。
3. **模型名集中管理**。`qwen-plus` 这类字符串在业务代码里散布超过三处，就该抽成配置或常量。
4. **给 `maxCompletionTokens` 设上限**。不设的话，长输出场景很容易在月度账单上看到惊喜。
5. **路由选择器保持纯函数**。源码 Javadoc 明确说 `ToolPermissionPolicy` 这类策略"may be called more than once per call and concurrently"，路由选择器同理，别在里面做有副作用的操作（写库、发消息）。
6. **扩展仓的类名不要凭记忆写**。本章所有 `com.alibaba.cloud.ai.dashscope.*` 的类名都标了出处，你如果要写新代码，先在 IDE 里补全验证。

## 十一、小结

这一章的主线是三件事：

第一，**分层要清楚**。Spring AI 抽象层、DashScope 扩展包、Agent Framework 框架层，三层各管各的。分层清楚了，遇到"这个类为什么搜不到源码"就不会慌——大概率它就在扩展仓。

第二，**配置与代码的分工要清楚**。`spring.ai.dashscope.*` 管默认值与凭证，`ChatOptions` 管单次请求参数。两者都能设 temperature，但生效顺序和合并规则要按实现来，不要想当然。

第三，**多模型要有策略**。三个 `ChatModel` Bean 是最朴素的方案，`ModelRoutingPolicy` 是框架给的正式方案，`ModelFallbackInterceptor` 负责可用性兜底。三者可以叠加。

下一章进入提示词工程与结构化输出。有了这一章的模型接入基础，你会看到提示词如何被分层渲染、结构化输出如何被校验与重试——这两块恰好都发生在 `ChatModel` 调用之前和之后。

## 延伸阅读

- 主仓库 `examples/documentation/src/main/java/com/alibaba/cloud/ai/examples/documentation/framework/tutorials/ModelsExample.java`：本章对话模型示例的主要来源
- 主仓库 `examples/multimodal/`：图像、语音、多模态三合一的完整示例
- 主仓库 `spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/model/`：路由策略源码
- 主仓库 `spring-ai-alibaba-agent-framework/src/main/java/com/alibaba/cloud/ai/graph/agent/interceptor/modelfallback/ModelFallbackInterceptor.java`：兜底拦截器源码
- [Spring AI 官方文档 · Chat Client](https://docs.spring.io/spring-ai/reference/api/chatclient.html)
- [阿里云百炼 · 模型列表与计费](https://help.aliyun.com/zh/model-studio/models)
- [官方站点 java2ai.com](https://java2ai.com)

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第03章-Spring-AI核心抽象速览/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第05章-提示词工程与结构化输出/" class="chapter-nav__next">下一章 →</a>
</div>


