---
layout: default
title: 第12章：Graph Core 快速入门
---

# 第12章：Graph Core 快速入门

## 本章导读

前面十一章，我们围绕单个智能体打交道：模型怎么接、提示词怎么写、工具怎么调、记忆怎么存、人在回路怎么打断。这些能力解决的是“一个 Agent 把一件事做完”。真实业务往往比这复杂：一封客户邮件要先分类，再决定是查文档、建缺陷单还是转人工；一份研究报告要先检索、再撰写、再自检，不合格就退回去重写；一条数据管道要拉取、清洗、校验、入库，每一步都可能失败或需要人工放行。

把这些步骤塞进一个提示词，或者塞进一个 while 循环，短期能跑，长期一定失控：流程不可见、状态不可查、失败不可重试、步骤之间无法并行，也没有地方插入人工审批。Graph Core 就是为这类“流程本身就是资产”的场景准备的。

本章只讲快速入门，目标是让你在一小时内完成四件事：

1. 理解 Graph Core 的五个核心概念：StateGraph、Node、Edge、OverAllState、CompiledGraph，以及贯穿其中的 KeyStrategyFactory。
2. 写出并跑通一个真正能运行的最小图：两个节点、三条直线边，一次 invoke 拿到结果。
3. 掌握 START / END 的语义、条件边的写法，以及 RunnableConfig 在调用链上的作用。
4. 分得清 invoke 与 stream 两种执行方式，知道什么场景该用哪个。

Graph 的并行分支、子图、Checkpoint 持久化、中断恢复、生命周期监听等进阶能力放在第13章与第14章；本章刻意不展开，避免第一次接触就被细节淹没。

## 为什么需要图，而不是又一个工作流引擎

先澄清一个常见误解：Graph Core 不是 BPMN，也不是把方法调用画成方框的流程图工具。它的定位在仓库 README.md 里写得很直接——Graph Core 是“为应用提供状态管理、Checkpoint 与流式能力的有状态图运行时”，Agent Framework 的 ReactAgent 本身就跑在它上面。

这句话有两个含义。第一，它是运行时，不是建模器：图在编译后变成一个可执行对象，由框架负责调度、驱动、记录状态。第二，它是有状态的：节点之间不靠方法参数传值，而是通过一份共享状态（OverAllState）读写，这份状态可以被序列化、被 Checkpoint 落盘、被恢复。

和“自己写一个 if-else 流程”相比，图带来的差异集中在四点：

| 维度 | 手写流程控制 | Graph Core |
| --- | --- | --- |
| 流程结构 | 藏在代码调用里，改流程等于改代码 | 显式声明为节点与边，流程即数据 |
| 跨步骤数据 | 局部变量或上下文对象，随方法栈消亡 | OverAllState 共享状态，按 key 策略合并 |
| 中途暂停 | 需要自己设计断点和恢复协议 | 原生支持中断、Checkpoint、恢复执行 |
| 执行可视化 | 靠日志或文档描述 | getGraph 可直接导出 Mermaid / PlantUML 图 |

和 LangGraph 的关系也值得说明：Spring AI Alibaba Graph 的 API 形态明显参考了 LangGraph（StateGraph、addNode、addEdge、addConditionalEdges、START、END、invoke、stream 这些名字几乎一一对应），但底层换成了 Java 的 CompletableFuture 加 Project Reactor，并且接入了 Spring AI 的 ChatClient、ChatModel、工具调用与可观测性生态。如果你看过 LangGraph 的教程，本章的大部分概念可以平移过来。

## 五个核心概念与一次执行的完整链路

在写代码之前，先用一张文字图把对象关系固定下来。Graph Core 的构建与执行分成两个阶段：声明阶段和运行阶段。

```text
声明阶段（构建期）

  KeyStrategyFactory ──┐
                       ├──> StateGraph ──addNode/addEdge──> StateGraph（完整声明）
  StateSerializer ─────┘                                        │
                                                                │ compile(CompileConfig)
                                                                ▼
                                                          CompiledGraph
                                                                │
运行阶段（执行期）                                               │
                                                                ▼
  Map<String,Object> inputs ──> OverAllState ──> Node 执行 ──> 状态合并 ──> 下一条边 ──> ... ──> END
                                                    │
                                                    └──> NodeOutput（每个节点执行后的输出）
```

逐个说清楚。

**StateGraph**：图的声明容器。它持有节点集合、边集合、一个 KeyStrategyFactory（决定每个状态 key 如何合并）和一个 StateSerializer（决定状态如何序列化，影响 Checkpoint）。它提供 addNode、addEdge、addConditionalEdges、compile 等方法，本身不执行任何东西。

**Node**：图的最小执行单元。对外表现为 addNode(id, action)，action 有两种常见形态——同步的 NodeAction（入参 OverAllState，返回 Map）和异步的 AsyncNodeAction（返回 CompletableFuture）。日常写代码时几乎不用直接 new Node，而是用 node_async(...) 把 lambda 包成异步节点。

**Edge**：路由规则。普通边 addEdge(source, target) 表达“A 之后必然执行 B”；条件边 addConditionalEdges(source, condition, mappings) 表达“A 之后按 A 的返回值决定去哪个节点”。边在内部用 Edge / EdgeValue / EdgeCondition 表示，EdgeValue 要么持有目标节点 id，要么持有条件对象。

**OverAllState**：跨节点共享的状态容器。它是一个 Map 的封装，附加了“每个 key 对应一个 KeyStrategy”的规则。节点不修改入参 state，而是返回一个 Map 表示“我要更新哪些 key”；框架拿到这个 Map 后，按 key 的策略把新值与旧值合并，生成新的状态。这就是为什么你会在节点里写 return Map.of("reply", "已处理") 而不是 state.put(...)。

**CompiledGraph**：编译产物，真正可执行的对象。compile() 会做图结构校验（必须有入口边、条件边的 mappings 不能为空、节点 id 合法等），然后把节点工厂、边、key 策略固化下来。执行入口 invoke、stream、streamEvents 都在这个类上。

**KeyStrategyFactory**：一个函数式接口，签名是 Map apply()，每次编译时被调用，产出“key 到合并策略”的映射。它决定了状态是“覆盖”还是“追加”。这一层设计容易被初学者忽略，但它是图能表达“消息列表累积”“步骤轨迹累积”的关键。

## 环境准备与依赖

Graph Core 是一个纯库模块，不强制依赖 Spring Boot Web，也不强制依赖任何模型。最小可运行示例只需要 spring-ai-alibaba-graph-core。用到 LLM 节点时再补 spring-ai-alibaba-starter-dashscope（或你实际使用的模型 starter）。

pom.xml 中引入 BOM 与依赖：

```xml
<properties>
    <java.version>17</java.version>
    <spring-ai-alibaba.version>2.1.0.1</spring-ai-alibaba.version>
</properties>

<dependencyManagement>
    <dependencies>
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
    <!-- Graph 运行时：StateGraph / CompiledGraph / OverAllState 等 -->
    <dependency>
        <groupId>com.alibaba.cloud.ai</groupId>
        <artifactId>spring-ai-alibaba-graph-core</artifactId>
    </dependency>

    <!-- 下面的依赖只在节点里调用模型时才需要 -->
    <dependency>
        <groupId>com.alibaba.cloud.ai</groupId>
        <artifactId>spring-ai-alibaba-starter-dashscope</artifactId>
    </dependency>
</dependencies>
```

版本说明：教程对应仓库 main 分支为 2.1.0.2-SNAPSHOT，已发布版本为 2.1.0.1，spring-ai-alibaba-bom 中 spring-ai-alibaba-graph-core 的版本统一由 project.version 管理。如果你拉的是本地源码，改成对应 SNAPSHOT 版本即可。

application.yml 中只需要配置模型（LLM 节点示例用得上），Graph Core 本身没有必须的配置项：

```yaml
spring:
  ai:
    dashscope:
      api-key: ${DASHSCOPE_API_KEY:your-api-key}
      chat:
        model: ${DASHSCOPE_MODEL:qwen-plus}
```

## 最小可运行图：从 START 到 END

先不碰模型，用一个纯计算的图把骨架跑通。需求很简单：输入一个名字，节点 A 生成问候语，节点 B 把它转成大写，输出结果。

```java
import com.alibaba.cloud.ai.graph.CompiledGraph;
import com.alibaba.cloud.ai.graph.OverAllState;
import com.alibaba.cloud.ai.graph.StateGraph;
import com.alibaba.cloud.ai.graph.exception.GraphStateException;
import com.alibaba.cloud.ai.graph.state.strategy.AppendStrategy;
import com.alibaba.cloud.ai.graph.state.strategy.ReplaceStrategy;

import java.util.List;
import java.util.Map;

import static com.alibaba.cloud.ai.graph.StateGraph.END;
import static com.alibaba.cloud.ai.graph.StateGraph.START;
import static com.alibaba.cloud.ai.graph.action.AsyncNodeAction.node_async;

public class MinimalGraphDemo {

    public static CompiledGraph buildGraph() throws GraphStateException {
        return new StateGraph(() -> Map.of(
                        "input", new ReplaceStrategy(),
                        "greeting", new ReplaceStrategy(),
                        "result", new ReplaceStrategy(),
                        "steps", new AppendStrategy()))
                // 节点 A：读取输入，产出问候语
                .addNode("greet", node_async(state -> {
                    String input = state.value("input", String.class).orElse("world");
                    return Map.of(
                            "greeting", "Hello, " + input,
                            "steps", List.of("greet"));
                }))
                // 节点 B：把问候语转大写
                .addNode("shout", node_async(state -> {
                    String greeting = state.value("greeting", String.class).orElseThrow();
                    return Map.of(
                            "result", greeting.toUpperCase(),
                            "steps", List.of("shout"));
                }))
                .addEdge(START, "greet")
                .addEdge("greet", "shout")
                .addEdge("shout", END)
                .compile();
    }

    public static void main(String[] args) throws GraphStateException {
        CompiledGraph graph = buildGraph();
        OverAllState state = graph.invoke(Map.of("input", "graph")).orElseThrow();

        System.out.println("result = " + state.value("result", String.class).orElseThrow());
        System.out.println("steps  = " + state.value("steps", List.class).orElseThrow());
    }
}
```

预期输出：

```text
result = HELLO, GRAPH
steps  = [greet, shout]
```

这段代码虽然短，但已经把 Graph Core 的主要元素都用到了，值得逐行拆开看。

**new StateGraph(() -> Map.of(...))**：构造器的参数是 KeyStrategyFactory（函数式接口，可以写成 lambda）。这里声明了四个 key：input、greeting、result 用 ReplaceStrategy（新值覆盖旧值），steps 用 AppendStrategy（新值追加到列表末尾）。注意 input 其实可以不写——OverAllState 构造时会自动为默认 key input 注册 ReplaceStrategy（常量 OverAllState.DEFAULT_INPUT_KEY）——但显式写出来更清楚。

**node_async(state -> ...)**：把 NodeAction 包成 AsyncNodeAction。返回值必须是 Map，表示“要更新的状态片段”，而不是完整状态。这里返回了 greeting 和 steps 两个 key。

**addEdge(START, "greet")**：声明入口。START 是 StateGraph 的静态常量，值是字符串 __START__；它不是一个真实节点，只是“图的起点”这个虚拟位置。同理 END 的值是 __END__，表示“到此结束”。编译时框架会校验必须存在从 START 出发的边，缺失会抛 GraphStateException（错误信息 missing Entry Point）。

**compile()**：无参版本会使用默认的 CompileConfig，内部会注册一个 MemorySaver 作为 Checkpoint 存储，然后返回 CompiledGraph。这一步会真正建立节点表、边表、key 策略表。

**graph.invoke(Map.of("input", "graph"))**：执行入口。返回类型是 Optional，图可能因为没有产出而被判为空；取 orElseThrow() 拿到最终状态，再用 state.value("result", String.class) 读值。value 有一个重载 value(key, Class) 返回 Optional，还有一个 value(key, defaultValue) 直接返回值，两者在 lambda 中混用时注意区分。

这就是最小闭环。把它当成模板：以后每加一个业务步骤，就是加一个节点、加一条边、在 KeyStrategyFactory 里补一个 key。

## StateGraph 的构建 API 全景

上一节的例子只是冰山一角。StateGraph 上真正会用到的构建方法，按用途归成下面几类。

### 节点注册

| 方法签名 | 用途 | 备注 |
| --- | --- | --- |
| addNode(String id, AsyncNodeAction action) | 注册异步节点 | 最常用，配合 node_async 使用 |
| addNode(String id, AsyncNodeActionWithConfig action) | 注册能拿到 RunnableConfig 的节点 | 需要读 threadId、metadata 时用 |
| addNode(String id, AsyncCommandAction action, Map mappings) | 注册条件节点 | 内部等价于空节点加条件边 |
| addNode(String id, CompiledGraph subGraph) | 挂载已编译子图 | 进阶内容，第13章展开 |
| addNode(String id, StateGraph subGraph) | 挂载未编译子图 | 编译父图时一并编译 |

节点 id 有几条硬规则（来自 Node.validate() 与 addNode 的校验）：不能是 END；不能为空串；不能以双下划线开头（双下划线是框架内部保留前缀，__START__、__END__、__ERROR__ 都在此列）；同一个 id 不允许重复注册。

### 边注册

| 方法签名 | 语义 |
| --- | --- |
| addEdge(String sourceId, String targetId) | 直线边：source 执行完去 target |
| addEdge(List sourceIds, String targetId) | 多对一：任一 source 完成都去 target |
| addEdge(String sourceId, List targetIds) | 一对多：并行分支 |
| addConditionalEdges(String sourceId, AsyncEdgeAction condition, Map mappings) | 条件边：按 condition 的返回值查 mappings |
| addConditionalEdges(String sourceId, AsyncEdgeActionWithConfig condition, Map mappings) | 带 config 的条件边 |
| addParallelJoin(String forkId, String joinId) | 显式声明并行汇聚点 |

条件边是初学阶段最容易出错的地方，第 6 节单独讲。

### 编译与图导出

```java
// 简单场景：默认配置
CompiledGraph graph = stateGraph.compile();

// 需要调整递归上限、Checkpoint、中断点时
CompiledGraph graph = stateGraph.compile(
        CompileConfig.builder()
                .recursionLimit(50)
                .build());
```

getGraph 可以导出图的文本表示，方便贴到文档里做评审：

```java
import com.alibaba.cloud.ai.graph.GraphRepresentation;

GraphRepresentation mermaid =
        stateGraph.getGraph(GraphRepresentation.Type.MERMAID, "最小示例图");
System.out.println(mermaid.content());
```

GraphRepresentation.Type 目前有两个枚举值：MERMAID 与 PLANTUML。导出的内容是图描述文本，不参与运行，也不影响执行顺序。

## 状态、KeyStrategy 与 KeyStrategyFactory

OverAllState 是 Graph 里的“共享内存”。它的行为由两部分决定：数据本身（一个 Map）和每个 key 的更新策略（KeyStrategy）。理解后者，才算真正入门。

### KeyStrategy 是什么

KeyStrategy 是一个函数式接口，继承自 BiFunction（入参旧值、新值，返回合并结果）：

```java
public interface KeyStrategy extends BiFunction<Object, Object, Object> {
    KeyStrategy REPLACE = new ReplaceStrategy();
    KeyStrategy APPEND  = new AppendStrategy();
    KeyStrategy MERGE   = new MergeStrategy();
}
```

apply(oldValue, newValue) 返回合并后的值。框架在节点返回更新 Map 后，逐个 key 调用对应策略完成合并。内置实现有四个：

| 策略 | 行为 | 典型用途 |
| --- | --- | --- |
| ReplaceStrategy | 直接用新值替换旧值 | 单值字段：intent、summary、nextNode |
| AppendStrategy | 把新值追加成列表；支持传入 List 批量追加 | 消息列表、步骤轨迹、检索片段 |
| MergeStrategy | Map 合并、同类型对象字段合并，类型不兼容时抛异常 | 结构化配置、指标字典 |
| MessageIdStrategy | 继承 AppendStrategy，按 messageId 元数据去重 | 对话历史增量更新 |

AppendStrategy 有几个细节值得记住：构造函数 AppendStrategy(boolean allowDuplicate) 可以关掉重复值追加；传入空集合不会改变旧值；传入 RemoveByHash.of(...) 这类删除指令时会从列表中移除对应元素，而不是追加。这些能力在第13章做上下文裁剪时很有用。

### KeyStrategyFactory 的两种写法

写法一，最简 lambda：

```java
KeyStrategyFactory factory = () -> Map.of(
        "messages", new AppendStrategy(),
        "answer", new ReplaceStrategy());
```

写法二，显式建 Map，便于增删：

```java
KeyStrategyFactory factory = () -> {
    Map<String, KeyStrategy> strategies = new HashMap<>();
    strategies.put("messages", new AppendStrategy());
    strategies.put("query", new ReplaceStrategy());
    strategies.put("documents", new AppendStrategy());
    strategies.put("answer", new ReplaceStrategy());
    strategies.put("steps", new AppendStrategy());
    return strategies;
};
```

仓库里的 KeyStrategyFactoryBuilder 还提供了链式写法，例如 KeyStrategy.builder().addStrategy(...).addPatternStrategy(...).defaultStrategy(...)，适合 key 很多、需要按正则批量匹配的场景。初学阶段用不上，知道它存在即可。

### 没注册策略的 key 会怎样

这是新手最常问的问题。答案是：不会报错，走默认覆盖语义。OverAllState.updateState(Map) 的实现里，对每个 key 先查策略，查不到就退化为 KeyStrategy.REPLACE：

```java
public Map<String, Object> updateState(Map<String, Object> partialState) {
    Map<String, KeyStrategy> keyStrategies = keyStrategies();
    partialState.keySet().forEach(key -> {
        KeyStrategy strategy = keyStrategies != null ? keyStrategies.get(key) : null;
        // If no specific strategy is found, use the default REPLACE strategy
        if (strategy == null) {
            strategy = KeyStrategy.REPLACE;
        }
        applyUpdate(data, key, partialState, strategy, true);
    });
    return data();
}
```

所以忘记注册 AppendStrategy 时的症状是：节点里返回的列表被越写越短，最后只剩最后一个节点写的值。排查这类问题时，第一件事就是看 KeyStrategyFactory 里有没有这个 key。

另外，初始输入（invoke 的 Map）会经过 OverAllState.updateState 的静态版本写入初始状态，同样按策略处理（CompiledGraph.getInitialState 内部就是这么做的）。也就是说，如果某个 key 配了 AppendStrategy，而初始输入里给它的是单个对象，框架会把它当第一个元素放进列表里，节点后续读到的是 List 而不是原始对象——类型转换要按列表处理。

## Node 与 Edge 的进阶写法

### 用类实现节点，而不是到处写 lambda

节点逻辑一长，lambda 就不合适了。推荐用类实现 NodeAction：

```java
public class ClassifyNode implements NodeAction {

    @Override
    public Map<String, Object> apply(OverAllState state) {
        String request = state.value("request", String.class)
                .orElseThrow(() -> new IllegalStateException("缺少 request"));

        boolean refund = request.contains("退款");
        return Map.of(
                "intent", refund ? "billing" : "support",
                "steps", List.of("classify"));
    }
}
```

注册时用 node_async(new ClassifyNode()) 即可。NodeAction 的签名允许 throws Exception，所以节点内可以直接抛异常，异常会沿着 Reactor 流向上传播，最终由 invoke 的调用方（或 stream 的 doOnError）捕获。

### 需要读取 RunnableConfig 时

NodeActionWithConfig 的签名多一个参数：

```java
public class AuditedNode implements NodeActionWithConfig {

    @Override
    public Map<String, Object> apply(OverAllState state, RunnableConfig config) {
        String threadId = config.threadId().orElse("$default");
        Object tenant = config.metadata("tenant").orElse("unknown");
        return Map.of("audit", threadId + "/" + tenant);
    }
}
```

注册方式一样：addNode("audit", AsyncNodeActionWithConfig.node_async(new AuditedNode()))。注意这里的静态方法来自 AsyncNodeActionWithConfig，不是 AsyncNodeAction，两个 node_async 同名但接受的参数类型不同，import 时别写错。

### 条件边：写对 mappings 是关键

条件边的签名是：

```java
StateGraph addConditionalEdges(String sourceId,
        AsyncEdgeAction condition,
        Map<String, String> mappings) throws GraphStateException;
```

语义：source 节点执行完后，运行 condition，它返回一个字符串作为 route；框架用 mappings.get(route) 得到目标节点 id。所以 mappings 的 key 是条件返回值，value 是节点 id。写成“key 是节点 id、value 是条件”是最常见的错误。

```java
.addConditionalEdges("classify",
        edge_async(state -> state.value("intent", String.class).orElse("support")),
        Map.of("billing", "billing", "support", "support"))
```

这里 Map.of("billing", "billing", ...) 看起来冗余，但它是必要的：如果条件返回的字符串在 mappings 里查不到，框架找不到目标节点，运行时会报错。无法预判所有返回值时，务必让 condition 自己保证只返回有限的几个值，或在 mappings 里给每个可能值都配好目标。

edge_async 来自 AsyncEdgeAction 的静态方法，作用是把同步的 EdgeAction（入参 OverAllState，返回 String）包成异步。如果条件需要读 RunnableConfig，用 AsyncEdgeActionWithConfig.edge_async(...)。

另外，同一个 source 节点只能添加一条条件边，重复添加会抛 conditional edge already exist 错误。如果确实需要“多条规则”，把它们合并到一个 condition 里用分支判断即可。

## 完整示例：客服工单路由图

把上面的零件拼成一个有业务意义的图：输入一条客户请求，先分类，退款的走账单分支，其余走支持分支，最后都汇到 END，并记录走过的步骤。

```java
import com.alibaba.cloud.ai.graph.CompiledGraph;
import com.alibaba.cloud.ai.graph.KeyStrategy;
import com.alibaba.cloud.ai.graph.KeyStrategyFactory;
import com.alibaba.cloud.ai.graph.OverAllState;
import com.alibaba.cloud.ai.graph.RunnableConfig;
import com.alibaba.cloud.ai.graph.StateGraph;
import com.alibaba.cloud.ai.graph.exception.GraphStateException;
import com.alibaba.cloud.ai.graph.state.strategy.AppendStrategy;
import com.alibaba.cloud.ai.graph.state.strategy.ReplaceStrategy;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static com.alibaba.cloud.ai.graph.StateGraph.END;
import static com.alibaba.cloud.ai.graph.StateGraph.START;
import static com.alibaba.cloud.ai.graph.action.AsyncEdgeAction.edge_async;
import static com.alibaba.cloud.ai.graph.action.AsyncNodeAction.node_async;

public class TicketGraphDemo {

    public static KeyStrategyFactory keyStrategies() {
        return () -> {
            Map<String, KeyStrategy> strategies = new HashMap<>();
            strategies.put("request", new ReplaceStrategy());
            strategies.put("intent", new ReplaceStrategy());
            strategies.put("reply", new ReplaceStrategy());
            strategies.put("steps", new AppendStrategy());
            return strategies;
        };
    }

    public static CompiledGraph build() throws GraphStateException {
        return new StateGraph(keyStrategies())
                .addNode("classify", node_async(state -> {
                    String request = state.value("request", String.class).orElseThrow();
                    String intent = request.contains("退款") ? "billing" : "support";
                    return Map.of("intent", intent, "steps", List.of("classify"));
                }))
                .addNode("billing", node_async(state -> Map.of(
                        "reply", "已转账单专员处理，预计 1 个工作日内联系您",
                        "steps", List.of("billing"))))
                .addNode("support", node_async(state -> Map.of(
                        "reply", "已记录您的问题，请查看帮助中心或等待人工回复",
                        "steps", List.of("support"))))
                .addEdge(START, "classify")
                .addConditionalEdges("classify",
                        edge_async(state -> state.value("intent", String.class).orElse("support")),
                        Map.of("billing", "billing", "support", "support"))
                .addEdge("billing", END)
                .addEdge("support", END)
                .compile();
    }

    public static void main(String[] args) throws GraphStateException {
        CompiledGraph graph = build();

        for (String request : List.of("我要退款", "登录不上")) {
            RunnableConfig config = RunnableConfig.builder()
                    .threadId("ticket-" + Math.abs(request.hashCode()))
                    .addMetadata("tenant", "acme")
                    .build();

            OverAllState state = graph.invoke(Map.of("request", request), config).orElseThrow();
            System.out.printf("intent=%s, steps=%s, reply=%s%n",
                    state.value("intent", String.class).orElse("-"),
                    state.value("steps", List.class).orElse(List.of()),
                    state.value("reply", String.class).orElse("-"));
        }
    }
}
```

预期输出：

```text
intent=billing, steps=[classify, billing], reply=已转账单专员处理，预计 1 个工作日内联系您
intent=support, steps=[classify, support], reply=已记录您的问题，请查看帮助中心或等待人工回复
```

注意 steps 在两个分支节点里都被写入，但因为注册的是 AppendStrategy，最终值是 [classify, billing] 而不是被覆盖成 [billing]。这就是 KeyStrategy 的作用。

示例里给每次请求生成了独立的 threadId，原因在于 Checkpoint 的恢复语义：compile() 默认带 MemorySaver，invoke 在能读到该 threadId 的 Checkpoint 时，会把历史状态与新输入按 key 策略合并后作为初始状态（见 CompiledGraph.getInitialState 的实现）。若两次调用共用 threadId 且 steps 使用 AppendStrategy，第二次的 steps 会带着第一次的值继续累积。要“每次都从零开始”，就给不同 threadId；要“接着上次继续”，就复用 threadId 并配好恢复参数。完整语义在第14章详谈。

## RunnableConfig：一次调用的控制面

invoke 和 stream 都可以只传输入，也可以额外传一个 RunnableConfig。这个对象承载“这次执行怎么跑”的所有开关，构造方式是 builder：

```java
RunnableConfig config = RunnableConfig.builder()
        .threadId("session-42")                       // 会话标识，Checkpoint 按它隔离
        .addMetadata("tenant", "acme")                // 自定义元数据，节点里可读
        .checkPointId("cp-001")                       // 从指定 Checkpoint 恢复
        .streamMode(CompiledGraph.StreamMode.VALUES)  // 流式模式
        .build();
```

常用字段与用途：

| 字段 / 方法 | 作用 | 什么时候需要 |
| --- | --- | --- |
| threadId(String) | 线程标识，默认 $default | 多会话隔离、Checkpoint 分流 |
| checkPointId(String) | 指定从哪个 Checkpoint 恢复 | 精确恢复 |
| resume() | 不指定 id 的前提下从最新 Checkpoint 继续 | 中断后继续跑 |
| nextNode(String) | 强制从某个节点开始 | 调试与重放 |
| streamMode(...) | VALUES 或 SNAPSHOTS | 控制 stream 产出粒度 |
| addMetadata(k, v) | 挂自定义元数据 | 租户、链路、审计信息 |
| context() | 可变上下文 Map | 在同一次执行内传运行期参数 |
| store(Store) | 注入长期记忆 Store | 需要跨会话记忆时 |

两个容易混的点：

第一，metadata 是只读约定的键值（builder 上 addMetadata，节点里用 config.metadata 读）；context 是一个可以被节点修改的 ConcurrentMap，适合放“本次执行内的临时共享变量”，例如 token 计数、临时缓存。两者都不进 OverAllState，不参与序列化。

第二，threadId 不等于“并行线程”。它是逻辑会话 id，主要用于 Checkpoint 的隔离与检索。真正决定节点在哪个线程池里跑的是 Reactor 的调度器（以及并行分支配置的 Executor）。

## invoke 与 stream：两种执行方式

CompiledGraph 上的执行入口有多个，初学阶段只需要记住三个：invoke、stream、streamEvents。

### invoke：一次性拿最终状态

```java
Optional<OverAllState> result = graph.invoke(Map.of("request", "我要退款"), config);
OverAllState state = result.orElseThrow();
```

内部实现非常直白：

```java
public Optional<OverAllState> invoke(Map<String, Object> inputs, RunnableConfig config) {
    return Optional.ofNullable(stream(inputs, config).last().map(NodeOutput::state).block());
}
```

也就是说，invoke 是“跑完整个流，取最后一个 NodeOutput 的 state”。它是阻塞调用（内部 .block()），适合脚本、批处理、单元测试。在 Web 请求线程里做长耗时图执行时要注意，它会占住调用线程。

另外还有 invokeAndGetOutput(...)，返回的是最后一个 NodeOutput（包含节点名、state、token 用量），需要知道“最后执行的是哪个节点”或统计 token 时用它。

### stream：逐个节点输出

```java
Flux<NodeOutput> flux = graph.stream(Map.of("request", "我要退款"), config);

flux.doOnNext(output -> {
            System.out.printf("node=%s, stateKeys=%s%n",
                    output.node(), output.state().data().keySet());
        })
        .blockLast();
```

stream 返回 Flux，每个节点执行完成会产出一个 NodeOutput。NodeOutput 提供 node()（节点 id）、state()（该时刻的状态）、tokenUsage()（模型用量，非模型节点为空用量）、isSTART() / isEND() 等判断方法。

stream 有三种重载：

| 重载 | 说明 |
| --- | --- |
| stream(Map inputs, RunnableConfig config) | 完整形态，最常用 |
| stream(Map inputs) | 等价于传一个空的默认 config |
| stream() | 空输入，等价于 stream(Map.of()) |

如果需要每个节点后的状态快照而不是增量值，用 streamSnapshots(inputs, config)，它本质上是把 streamMode 切成 SNAPSHOTS：

```java
Flux<NodeOutput> snapshots = graph.streamSnapshots(Map.of("request", "我要退款"), config);
```

### 模型流式输出：StreamingOutput

当节点返回的是 Flux<ChatResponse> 这类流式数据时，stream 会把模型吐出的每个 chunk 包成 StreamingOutput 发出来，而不是等节点整体结束再发一次：

```java
graph.stream(Map.of("query", "请用一句话介绍 Spring AI"), config)
        .doOnNext(output -> {
            if (output instanceof StreamingOutput<?> token) {
                String chunk = token.chunk();
                if (chunk != null && !chunk.isEmpty()) {
                    System.out.print(chunk);
                }
            } else {
                System.out.println();
                System.out.println("节点 " + output.node() + " 执行完成");
            }
        })
        .blockLast();
```

StreamingOutput 继承 NodeOutput，额外提供 chunk() 取文本增量。注意 chunk() 在当前版本上标注了 @Deprecated，新代码更推荐从 message() 或 originData() 拿 ChatResponse 再做解析；本章为保持与官方示例一致仍展示 chunk() 写法，你在生产代码里可以换成新 API。

### 事件流：streamEvents

streamEvents 是更细粒度的事件通道，返回 Flux<RunEvent>，覆盖 RUN_STARTED、RUN_FAILED、RUN_CANCELLED 以及节点级事件等，适合对接 SSE、前端进度条、链路追踪。本章不展开，第15章会系统讲事件模型。

### 什么时候用哪个

| 场景 | 推荐 | 原因 |
| --- | --- | --- |
| 脚本、批处理、单测 | invoke | 代码最简单，直接拿最终状态 |
| 要在每个节点后落库或打日志 | stream | 能拿到中间节点输出 |
| 前端需要逐字显示模型输出 | stream 加 StreamingOutput | 有 token 级增量 |
| 要看状态快照历史 | streamSnapshots | 每个节点后的完整状态 |
| 要接可观测性或前端进度 | streamEvents | 事件语义最完整 |

## CompileConfig 常用项

compile() 用默认配置，compile(CompileConfig) 定制。入门阶段会碰到的字段如下（其余如 Checkpoint 外部化、blob store、并行策略留到后续章节）：

| Builder 方法 | 默认值 | 作用 |
| --- | --- | --- |
| recursionLimit(int) | 100 | 图执行的最大轮次，防止死循环 |
| saverConfig(SaverConfig) | 内置 MemorySaver | Checkpoint 存储方式 |
| interruptBefore(String...) | 空 | 指定节点执行前中断 |
| interruptAfter(String...) | 空 | 指定节点执行后中断 |
| interruptBeforeEdge(boolean) | false | 是否在评估条件边之前中断 |
| withLifecycleListener(...) | 空队列 | 注册生命周期监听器 |
| store(Store) | 无 | 注入长期记忆 |
| observationRegistry(...) | NOOP | 接入 Micrometer 观测 |

其中 recursionLimit 需要特别注意：它限制的是“图执行轮次”，不是节点数。条件边构成的循环如果忘记设置退出条件，会在到达上限后抛异常。调试图执行时先把这个值调小（比如 10），能让问题更快暴露。

## 与 LangGraph 的 API 对照

前面说过 Graph Core 的 API 形态参考了 LangGraph，这里给一张对照表，方便你两边查文档时互相印证。需要说明的是，两个框架的内部实现完全独立，对照只到概念与方法名层面，语义细节以各自源码为准。

| 概念 | LangGraph（Python） | Spring AI Alibaba Graph（Java） |
| --- | --- | --- |
| 图定义 | StateGraph(State) | new StateGraph(KeyStrategyFactory) |
| 添加节点 | add_node(name, fn) | addNode(id, AsyncNodeAction) |
| 添加边 | add_edge(a, b) | addEdge(a, b) |
| 条件边 | add_conditional_edges(a, fn, mapping) | addConditionalEdges(a, edge_async(fn), Map) |
| 入口与出口 | START / END | START / END（值分别为 __START__、__END__） |
| 共享状态 | TypedDict 或 Pydantic 模型 | OverAllState（Map 封装） |
| 状态合并规则 | Annotated 加 reducer | KeyStrategy（Replace / Append / Merge） |
| 编译 | graph.compile(checkpointer=...) | graph.compile(CompileConfig) |
| 同步执行 | graph.invoke(inputs, config) | graph.invoke(Map, RunnableConfig) |
| 流式执行 | graph.stream(inputs, stream_mode=...) | graph.stream(Map, RunnableConfig) |
| 线程与会话 | thread_id | threadId |
| 断点 | checkpointer 加 interrupt | CompileConfig.interruptBefore 加 Checkpoint |

读这张表时请注意一处关键差异：Java 侧没有 TypedDict 那样的“状态类型定义”，状态被统一收敛成 Map，key 的合并行为由 KeyStrategyFactory 声明。好处是灵活，任何节点都能往状态里写新 key；代价是编译器不会帮你检查 key 名字，拼写错误只能在运行期发现。用 IDEA 这类 IDE 时，建议把状态 key 抽成常量类，避免到处写字面量。

## 源码结构：graph-core 里都有什么

本章反复提到“源码路径”，如果你打算深入读实现，下面这张目录地图能省不少时间。所有路径都相对于 spring-ai-alibaba-graph-core/src/main/java/com/alibaba/cloud/ai/graph/。

| 包或目录 | 主要内容 | 本章涉及度 |
| --- | --- | --- |
| 根包 | StateGraph、CompiledGraph、OverAllState、RunnableConfig、KeyStrategy、CompileConfig、NodeOutput | 全部核心概念都在这里 |
| action/ | NodeAction、AsyncNodeAction、EdgeAction、AsyncEdgeAction、Command、InterruptableAction | node_async 与 edge_async 的来源 |
| internal/node/ | Node、SubCompiledGraphNode、ParallelNode | addNode 的底层实现 |
| internal/edge/ | Edge、EdgeValue、EdgeCondition | addEdge 与 addConditionalEdges 的底层结构 |
| state/ | StateSnapshot、AppenderChannel、RemoveByHash、RemoveMessage | 状态快照与列表裁剪 |
| state/strategy/ | ReplaceStrategy、AppendStrategy、MergeStrategy、MessageIdStrategy | KeyStrategy 的四个内置实现 |
| checkpoint/ | BaseCheckpointSaver、Checkpoint、savers 下的 MemorySaver 等 | 第14章主题，本章只用到默认 MemorySaver |
| streaming/ | StreamingOutput、RunEvent、StreamOptions、GraphFlux | 第15章主题，本章只用到 StreamingOutput |
| executor/ | GraphRunner、MainGraphExecutor、NodeExecutor、ParallelStepJournal | 执行引擎，排查执行顺序时看这里 |
| diagram/ | MermaidGenerator、PlantUMLGenerator | getGraph 的实现 |
| exception/ | GraphStateException、Errors、RunnableErrors | 编译期与运行期错误 |
| serializer/ | StateSerializer、PlainTextStateSerializer、SpringAIJacksonStateSerializer | 状态序列化，影响 Checkpoint |

一个实用技巧：遇到“这个 API 到底怎么用”时，先看 examples/documentation/src/main/java/com/alibaba/cloud/ai/examples/documentation/graph/ 目录。仓库维护者把每个特性都写成了可运行的示例类，graph/QuickStartExample.java 与 graph/core/CoreLibraryExample.java 是本章两个示例的原始出处，比翻文档快得多。

## 一次 invoke 内部发生了什么

理解执行链路，能在出问题时知道该看哪一层日志。以 invoke 为例，调用链大致如下（类名与方法名均可在源码中检索到）：

1. CompiledGraph.invoke 把输入交给 stateCreate，构造出初始 OverAllState：key 策略来自编译后的 keyStrategyMap，数据来自输入 Map 以及（如果命中 Checkpoint）历史状态。
2. CompiledGraph.stream 内部创建 GraphRunner，把 state 与 RunnableConfig 交给它。
3. GraphRunner.run 根据 config 里有没有事件上下文，决定走普通路径还是事件包装路径，最后都进入 runConfigured。
4. MainGraphExecutor 负责主循环：从 START 出发，找出当前可执行节点，交给 NodeExecutor。
5. NodeExecutor 取出节点对应的 action 工厂，构造 AsyncNodeActionWithConfig 并执行，拿到返回的 Map；随后按 key 策略把这个 Map 合并进状态，并产出 NodeOutput。
6. 主循环根据边的定义计算下一个节点：直线边直接取目标，条件边调用 condition 得到 route 再查 mappings。
7. 到达 END 时结束，Flux 完成；invoke 取最后一个 NodeOutput 的 state 返回。

这条链路解释了三个常见现象。第一，节点异常会直接中断整个 Flux，所以 invoke 会抛异常而不是返回部分结果。第二，NodeOutput 里的 state 是“合并后”的状态快照，不是节点返回的增量 Map。第三，如果图跑出死循环，触发的是 recursionLimit 检查，抛异常的位置在 executor 层，堆栈里会看到轮次信息。

## 在节点里调用大模型

前面的示例都是纯计算。真实场景里最常见的节点是“调一次模型”。写法与普通 Spring AI 调用没有区别，只是把结果塞回状态 Map：

```java
import org.springframework.ai.chat.client.ChatClient;

public class AnswerNode implements NodeAction {

    private final ChatClient chatClient;

    public AnswerNode(ChatClient.Builder builder) {
        this.chatClient = builder.build();
    }

    @Override
    public Map<String, Object> apply(OverAllState state) {
        String question = state.value("question", String.class).orElseThrow();
        String answer = chatClient.prompt()
                .user(question)
                .call()
                .content();
        return Map.of("answer", answer);
    }
}
```

把它注册进图，key 策略补上 answer（ReplaceStrategy）即可。注意三个问题：

第一，节点是同步阻塞的。chatClient.call() 会阻塞当前线程。图本身在 Reactor 线程池上调度，单节点阻塞不会破坏语义，但并发量高时要把节点跑在受控的线程池上，或者改用异步节点配合 stream。

第二，流式输出要返回 Flux。想让模型逐字吐字并让图的 stream 透传，节点应返回 Flux<ChatResponse>，写法与仓库 examples/documentation 下 graph/examples/LlmStreamingSpringAiExample.java 一致：

```java
public class StreamingAnswerNode implements NodeAction {

    private final ChatClient chatClient;

    public StreamingAnswerNode(ChatClient.Builder builder) {
        this.chatClient = builder.build();
    }

    @Override
    public Map<String, Object> apply(OverAllState state) {
        String question = state.value("question", String.class).orElse("Hello");
        var responses = chatClient.prompt()
                .user(question)
                .stream()
                .chatResponse();
        return Map.of("messages", responses);
    }
}
```

这里返回的是 Flux 对象本身，图的 stream 会把它展开成一个个 StreamingOutput 事件；如果改用 invoke，则会在流结束时取最后一个状态，你就拿不到逐字增量的过程了。

第三，token 用量与可观测性。模型节点的 NodeOutput 会带 tokenUsage，配合 CompileConfig 的 observationRegistry 可以接进 Micrometer。本章为了聚焦入门没有展开，第19章会专门讲观测与 Studio 集成。

## 图结构校验规则清单

compile 之前框架会做一轮结构校验（StateGraph.validateGraph），把下面这些规则记在脑子里，能省掉大量“编译报错但不知道错在哪”的时间：

| 校验项 | 触发条件 | 错误信息 |
| --- | --- | --- |
| 入口边存在 | 没有任何从 START 出发的边 | missing Entry Point |
| 节点 id 合法 | id 为 END、空串、或以双下划线开头 | END is not a valid node id! 等 |
| 节点不重复 | 同一 id 调用两次 addNode | node with id: xxx already exist! |
| 边引用存在 | 边的 source 或 target 指向未注册节点 | edge sourceId xxx refers to undefined node! |
| 条件边 mappings 非空 | mappings 传 null 或空 Map | edge mapping is empty! |
| 条件边不重复 | 同一 source 添加两条条件边 | conditional edge from xxx already exist! |
| 中断点存在 | interruptBefore 或 interruptAfter 指定了不存在的节点 | node xxx configured as interruption does not exist! |

这些错误全部是 GraphStateException，且发生在 compile 阶段而不是运行阶段，也就是说图一旦编译通过，结构层面就不会再有“节点找不到”这类问题（条件边运行期返回了未映射的 route 除外）。把编译当作一次静态检查，尽量在启动时就 compile 一次，而不是每次请求都重新构图。

## 常见坑与排查清单

**坑一：忘记 addEdge(START, xxx)。** 编译时会抛 GraphStateException，信息是 missing Entry Point。图必须有唯一入口，且入口边只能从 START 出发。

**坑二：mappings 的 key 与 value 写反。** 症状是永远走同一个分支，或运行时报找不到目标节点。记住 key 是条件返回值、value 是节点 id。

**坑三：mappings 为空。** addConditionalEdges 会直接抛 edge mapping is empty!。即使条件只有一个可能返回值，也要显式写上 Map.of("only", "target")。

**坑四：节点里直接 state.data().put(...)。** data() 返回的是只读视图，写入会抛 UnsupportedOperationException。节点只能通过返回值更新状态。

**坑五：以为节点返回值会整体覆盖状态。** 节点返回的 Map 是“增量”，框架按 key 策略逐 key 合并。返回 Map.of() 表示“本节点不改状态”，完全合法。

**坑六：AppendStrategy 忘了注册，列表越写越短。** 见第 5 节。排查时打印 state.keyStrategies() 确认实际生效的策略表。

**坑七：value(key, 默认值) 与 value(key, Class) 混淆。** 前者是“带默认值”重载，后者是“带类型”重载且返回 Optional。混用会导致重载解析成意外版本，或者拿到 Optional 却按普通对象用。

**坑八：在 Web 请求线程里直接 invoke 长图。** invoke 内部阻塞，应放到 @Async 线程池，或改用 stream 把 Flux 交给上层。

**坑九：节点 id 使用双下划线前缀。** 框架保留了该前缀，Node.validate() 会直接拒绝。

**坑十：状态里塞了不可序列化的对象。** 默认使用 SpringAIJacksonStateSerializer，配置 Checkpoint 后状态需要能被序列化。塞进 InputStream、数据库连接、线程池这类对象，会在落 Checkpoint 时报错。状态里只放数据，不放资源。

## 本章小结

这一章把 Graph Core 的第一层外壳拆开了：

- StateGraph 负责声明，CompiledGraph 负责执行，两者之间隔着一次 compile 校验。
- Node 是执行单元，用 node_async 包一个返回 Map 的 lambda 就能注册。
- Edge 分直线边与条件边，START / END 是虚拟的起止位置，不是真实节点。
- OverAllState 是跨节点共享状态，节点只返回增量，合并规则由 KeyStrategyFactory 决定。
- RunnableConfig 控制“这次执行怎么跑”，invoke 与 stream 是两种消费方式。

一个建议：把你手上某个真实的 if-else 流程，改写成三到五个节点的图，跑通 invoke，再用 getGraph 导出 Mermaid 看一眼结构。做完这一步，Graph 就不再是抽象概念，而是你能随手用的工具。

下一章进入 Graph Core 的进阶特性：并行分支与汇聚、子图、循环与递归控制、生命周期监听与图导出细节。这些能力决定了图能不能承载真正复杂的业务编排。

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第11章-人机协同与工具权限/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第13章-Graph-Core进阶特性/" class="chapter-nav__next">下一章 →</a>
</div>
