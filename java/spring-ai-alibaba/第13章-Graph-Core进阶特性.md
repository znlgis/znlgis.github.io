---
layout: default
title: 第13章：Graph Core 进阶特性
---

# 第13章：Graph Core 进阶特性

第12章把 StateGraph 的骨架走通了一遍：加节点、连边、编译、执行。但真实智能体的流程很少是一条直线——审查不过要退回重写，几个候选方案要同时跑，一段处理逻辑要在多个流程里复用，一个任务还要按数据条数动态扇出。这些需求对应 Graph Core 的一组进阶特性，本章逐个拆开。

> 版本基准：仓库 `main` 分支 `2.1.0.2-SNAPSHOT`（已发布 `2.1.0.1`）。核心代码位于 `spring-ai-alibaba-graph-core/src/main/java/com/alibaba/cloud/ai/graph/`，可运行示例位于 `examples/documentation/src/main/java/com/alibaba/cloud/ai/examples/documentation/graph/examples/`。

## 13.1 本章导读

先把本章要解决的问题列清楚，读的时候可以对号入座。

| 问题 | 对应小节 |
|------|----------|
| 什么情况下用条件边，什么情况下用条件节点？ | 13.2 |
| 一个节点同时连出三条边，引擎怎么知道什么时候汇聚？ | 13.3 |
| 并行分支只要最快的一个结果，怎么写？ | 13.4 |
| 子图是编译前挂进去还是编译后挂进去？状态怎么共享？ | 13.5 |
| 想按列表条数动态派发任务，Send 和 MultiCommand 怎么配合？ | 13.6 |
| 循环回边会不会死循环？递归上限在哪里设？ | 13.7 |
| 单个节点超时、失败重试、阻塞调用隔离怎么做？ | 13.8 |
| 怎么把图导出成 Mermaid 或 PlantUML 给团队评审？ | 13.9 |

本章示例只依赖 `spring-ai-alibaba-graph-core` 一个模块，不需要模型、不需要 Spring Boot starter。把这些能力当成"编排层"，后面章节再把 LLM 节点接进来。

## 13.2 条件边与 Command：跳转决策交给运行时

普通边 `addEdge(sourceId, targetId)` 的目标在编译期就固定了。条件边把目标推迟到运行时，`StateGraph` 提供三个重载，区别只在条件动作的返回类型：

- `addConditionalEdges(String sourceId, AsyncEdgeAction condition, Map<String, String> mappings)`：条件返回一个字符串，即 `mappings` 的 key。
- `addConditionalEdges(String sourceId, AsyncCommandAction condition, Map<String, String> mappings)`：条件返回 `Command`，既有目标节点，也带状态更新。
- `addConditionalEdges(String sourceId, AsyncEdgeActionWithConfig condition, Map<String, String> mappings)`：需要读 `RunnableConfig`（线程号、自定义 metadata）时用这个重载。

三个重载最终都落到内部的 `EdgeCondition.single(...)`：条件动作只接受 `AsyncCommandAction` 或 `AsyncMultiCommandAction`，`mappings` 不能为空，同一个 `sourceId` 也不能重复声明条件边（抛 `duplicateConditionalEdgeError`）。最小可用写法如下：

```java
KeyStrategyFactory keyStrategyFactory = () -> {
    Map<String, KeyStrategy> strategies = new HashMap<>();
    strategies.put("draft", new ReplaceStrategy());
    strategies.put("verdict", new ReplaceStrategy());
    return strategies;
};

StateGraph workflow = new StateGraph(keyStrategyFactory)
        .addNode("draft", node_async(state -> Map.of("draft", "v1")))
        .addNode("review", node_async(state -> Map.of("verdict", "pass")))
        .addEdge(START, "draft")
        .addEdge("draft", "review")
        .addConditionalEdges("review",
                edge_async(state -> "pass".equals(state.value("verdict").orElse("")) ? "accept" : "revise"),
                Map.of("accept", END, "revise", "draft"));
```

`edge_async` 是 `AsyncEdgeAction` 的静态工厂，`node_async` 来自 `AsyncNodeAction`。如果分支还要顺手改状态，就换成 `AsyncCommandAction.node_async((state, config) -> new Command("revise", Map.of("attempt", n + 1)))`：目标节点和状态更新一次返回，省掉"先写状态再跳转"的两段式。`Command` 是 record，构造器校验 `gotoNode` 与 `update` 都不为 null，只跳转不改状态时可走单参构造器。

`StateGraph` 另有一个 `addNode(String id, AsyncCommandAction action, Map<String, String> mappings)`，内部就是"先加一个空动作节点、再挂条件边"的语法糖。只做路由、没有自身逻辑的节点，用这个更直白。

这组重载还有一个容易忽略的差别：`AsyncEdgeAction` 只返回路由键，本身不产生状态写入；返回的字符串必须正好是 `mappings` 的一个 key。如果 `mappings` 的 value 指向未声明的节点，图校验阶段就会失败，错误文案是 "edge mapping for sourceId: %s contains a not existent nodeId %s!"（`Errors.missingNodeInEdgeMapping`）。条件返回值也不会自动写进状态，想在状态里留下"上次为什么这么走"的痕迹，就用 `AsyncCommandAction` 返回 `Command` 时带上 `update`，或者在目标节点里自行记录。

还有两条边界值得记住：条件边的 `sourceId` 不能是 `END`（会抛 `invalidEdgeIdentifier`），但可以是 `START`——把第一个节点也交给运行时决定，示例里的 startcondition 就是这种图渲染出来的样子；映射表的校验发生在图校验阶段而不是调用条件动作时，所以节点名写错能在编译期就被发现，这一点比在运行时踩空安全得多。

## 13.3 并行分支：fan-out 与 fan-in

静态并行靠边声明：从同一个节点连出多条普通边，编译时引擎把它们收拢成一个内部 `ParallelNode`，节点 id 形如 `__PARALLEL__(A)`（常量 `ParallelNode.PARALLEL_PREFIX`）。各分支并行执行，等到汇聚节点被所有分支指向，引擎收集完结果再执行汇聚。

```java
StateGraph graph = new StateGraph(keyStrategyFactory)
        .addNode("A", node_async(state -> Map.of("plan", "fan out")))
        .addNode("A1", node_async(state -> Map.of("a1", "done")))
        .addNode("A2", node_async(state -> Map.of("a2", "done")))
        .addNode("A3", node_async(state -> Map.of("a3", "done")))
        .addNode("B", node_async(state -> Map.of("merged", List.of("a1", "a2", "a3"))))
        .addEdge(START, "A")
        .addEdge("A", "A1").addEdge("A", "A2").addEdge("A", "A3")
        .addEdge("A1", "B").addEdge("A2", "B").addEdge("A3", "B")
        .addEdge("B", END);
```

汇聚点是"推断"出来的：三个分支都指向 `B`，`B` 就是 join。如果各分支的后继互不相同、无法从边上推断，用 `addParallelJoin(forkId, joinId)` 显式声明；同一个 fork 重复声明成不同的 join 会抛 `IllegalArgumentException`。

`ParallelNode` 默认用一个进程级共享线程池：核心线程数 `min(max(2 * CPU, 4), 200)`，最大线程数 `min(4 * CPU, 200)`，队列容量 1000，线程是 daemon，并注册了 JVM 关闭钩子（最多等 60 秒优雅退出）。生产环境建议显式传执行器，避免和其他并行节点争抢：

```java
Executor executor = Executors.newFixedThreadPool(8);
RunnableConfig run = RunnableConfig.builder()
        .threadId("parallel-demo")
        .addParallelNodeExecutor("A", executor)
        .build();
```

`addParallelNodeExecutor(nodeId, executor)` 针对单个并行节点，`defaultParallelExecutor(executor)` 设全局默认值；查找顺序是先按节点找、再回落到默认。

分支之间的状态写入怎么合并，取决于键策略。用 `AppendStrategy` 的分支各自追加，互不覆盖；用 `ReplaceStrategy` 的键则是"后写覆盖先写"，而并行分支的完成顺序本就不确定——这类键要么改策略，要么让各分支写不同的键、在汇聚节点里统一整理。分支数超过线程池容量时任务会在队列里排队（默认容量 1000），再超出就会被拒绝；要主动限流就用 13.4 讲的并发上限键。

并行分支的异常处理也要提前想清楚。`ALL_OF` 下任意分支抛异常，整张图会失败并在该节点停下；如果希望"部分失败也继续"，就在分支动作内部捕获异常，把错误写进独立的状态键（例如 `errors` 用 `AppendStrategy`），汇聚节点据此决定降级还是重试。把异常直接抛给引擎，得到的是一个中断的运行，恢复与重试要靠 checkpoint（第14章），在编排层往往不如显式记录错误灵活。

## 13.4 聚合策略 NodeAggregationStrategy

等全部分支完成是默认行为，对应枚举 `NodeAggregationStrategy.ALL_OF`；另一个取值 `ANY_OF` 表示"第一个成功的分支完成（包括它的流消费结束）就继续"，并且只发布获胜分支的结果与流事件。竞速场景（同时问两家供应商、取最快的一家）适合用它；需要完整汇总时不能用，因为落败分支的写入不会进入状态。

策略写在运行时配置而不是图上，按汇聚节点 id 生效：

```java
RunnableConfig anyOf = RunnableConfig.builder()
        .addParallelNodeAggregationStrategy("B", NodeAggregationStrategy.ANY_OF)
        .build();
// 也可以用 defaultParallelAggregationStrategy 设全局默认
```

查找顺序与执行器一致：先看 `ParallelNode.formatTargetNodeId(targetNodeId)` 对应的键，再回落到 `RunnableConfig.DEFAULT_PARALLEL_AGGREGATION_STRATEGY_KEY`，都没有则取 `ALL_OF`。

同一套 metadata 里还有并发上限键 `__MAX_CONCURRENCY__`（`ParallelNode.MAX_CONCURRENCY_KEY`），用 `ParallelNode.formatMaxConcurrencyKey(nodeId)` 拼出完整键名写入。`ParallelNode.schedule()` 会校验这个值，非正数直接抛 "requires positive max concurrency"。`spring-ai-alibaba-agent-framework` 里 `ParallelAgent.maxConcurrency(n)` 底层写的就是这个键，图 API 与 Agent 层在这一点上共用同一套机制。

选择 `ANY_OF` 要接受一个前提：后继节点只能看到获胜分支的写入，不能假设所有分支的键都已就位。稳妥的写法是让每个分支自己捕获异常、把结果或错误标记写进状态，再由汇聚节点判断整体成败；把异常留给引擎，落败分支的失败信息可能根本不会出现在最终状态里。

## 13.5 子图：SubGraphNode 家族

把一段流程复用成子图，是拆解大图的主要手段。图 API 里所有"子图节点"都实现同一个接口 `com.alibaba.cloud.ai.graph.SubGraphNode`：`id()` 返回节点 id，`subGraph()` 返回子图定义，`keyStrategies()` 返回子图用到的状态键策略，`formatId(nodeId)` 负责拼接内部 id。拼接规则是常量 `PREFIX_FORMAT = "%s-%s"`，父图里名为 `child` 的子图，其内部节点在引擎里会被记成 `child-processor` 这样的形式——这样父子图即使有同名节点也不会撞车，日志和可视化里也能一眼看出归属。

两个实现类的差别在于"子图在哪一步编译"：

- `SubStateGraphNode` 对应 `addNode(String id, StateGraph subGraph)`。子图在父图编译时才一并编译，父子共享同一份状态与键策略（`keyStrategies()` 直接取子图 `KeyStrategyFactory` 的结果）。适合边写边调、子图还不太稳定的阶段。
- `SubCompiledGraphNode` 对应 `addNode(String id, CompiledGraph subGraph)`。子图事先独立编译，可以单独测试、单独出图，再挂到父图里。

后者还能声明状态边界，共三种挂法，按需要选：

```java
// 1. 共享同名状态键（最常见）
parent.addNode("child", compiledChild);

// 2. 只放行指定键：启动时从父状态复制 inputKeys，结束时把子图对 outputKeys 的写入
//    用父图的 KeyStrategy 应用回父状态；空集合表示该方向不传
parent.addNode("child", compiledChild, Set.of("childInput"), Set.of("childOutput"));

// 3. 自定义映射：入参从父状态算，出参做转换；输出映射器也会作用到每次提交的写入
parent.addNode("child", compiledChild,
        state -> Map.of("childInput", state.value("parentData").orElse("")),
        outputs -> Map.of("result", outputs.get("childOutput")));
```

边界语义值得强调：第二、三种挂法让子图拥有独立的键空间，父图只关心输入与输出那几个键，内部键不会污染父状态。第三种挂法的输出映射器必须能接受"部分更新"——检查点提交时可能只带部分键，映射器不能假设所有键都齐。

还有第四种做法：不进图结构，在节点动作里直接调子图。

```java
.addNode("call_child", node_async(state -> {
    OverAllState childResult = compiledChild
            .invoke(Map.of("childInput", state.value("parentData").orElse("")),
                    RunnableConfig.builder().build())
            .orElseThrow();
    return Map.of("result", childResult.value("childOutput").orElse(""));
}))
```

这种方式父子状态完全隔离，入参出参全靠手工搬运，适合两套键空间毫不相干的场景。代价是子图退化成普通节点：父图只能按节点粒度做检查点与中断，子图内部的状态与执行进度不会进入父图的状态。

补充一个边界细节：`SubCompiledGraphNode` 的动作实现位于 `internal/node` 包（`SubCompiledGraphNodeAction` 与 `ResumableSubGraphAction`），子图恢复时通过 `outputKeyToParent(id)` 生成的键把子图结果映射回父图。所以用编译后子图挂载时，父图状态的键名与子图输出键名不必相同，但边界映射一旦写错，症状是父状态里"看不到子图结果"而不是报错，排查时先核对这里。

两种挂法的编译时机不同，排查思路也不同。`addNode(id, StateGraph)` 会在编译父图时先调用子图的 `validateGraph()`，子图的边或入口有问题会在这里直接暴露；`SubCompiledGraphNode` 的子图已经编译过，父图编译时只校验节点 id 是否重复，子图内部的问题要在子图自己的测试里发现。团队协作时这往往决定了"谁来负责修"：共享的子图先独立编译并单测，父图只关心边界键。

## 13.6 Send 与 MultiCommand：数据驱动的动态并行

静态并行的分支数在写代码时就定了。如果分支数取决于运行时的数据（比如"对列表里每条记录各跑一次"），需要 `Send` 和 `MultiCommand`。

`Send` 是一个 record：`Send(String node, Map<String, Object> input)`，语义是"给某个节点投递一次执行，并叠加这份输入"；单参构造器 `Send(String node)` 表示只投递不叠加。`MultiCommand` 则是 `(List<String> gotoNodes, Map<String, Object> update, List<Send> sends)` 三段：`gotoNodes` 是静态多目标；`update` 对所有派发任务可见，并最终提交到图状态；`sends` 每个带独立的输入叠加。构造器校验「`gotoNodes` 与 `sends` 至少一个非空」，静态工厂 `MultiCommand.dispatch(sends, update)` 就是 `gotoNodes` 为空的写法。单目标场景可用 `isSingleNode()` 判断后 `toCommand()` 转回普通 `Command`。

挂载入口有两个，第二个是语法糖：

- `addNode(String id, AsyncMultiCommandAction action, Map<String, String> mappings)`
- `addParallelConditionalEdges(String sourceId, AsyncMultiCommandAction condition, Map<String, String> mappings)`

引擎内部为它生成 `ConditionalParallelNode`：先取条件动作返回的 `MultiCommand`，把 `gotoNodes` 和 `sends` 都摊平成 `ParallelNode.Branch`，再交给与静态并行完全相同的执行器与聚合逻辑。也就是说，13.3 与 13.4 讲的执行器、并发上限、`NodeAggregationStrategy` 对动态分支同样生效。

```java
StateGraph graph = new StateGraph(() -> Map.of("results", new AppendStrategy()))
        .addNode("dispatch", node_async((state, config) -> {
            List<?> items = state.value("items", List.class).orElseThrow();
            List<Send> sends = items.stream()
                    .map(item -> new Send("worker", Map.of("item", item)))
                    .toList();
            return MultiCommand.dispatch(sends, Map.of());
        }), Map.of("worker", "worker"))
        .addNode("worker", node_async(state -> {
            String item = state.value("item", String.class).orElseThrow();
            return Map.of("results", List.of(item + " done"));
        }))
        .addEdge(START, "dispatch")
        .addEdge("worker", END);
```

这里的 `mappings` 少写不行：条件动作返回的节点名要先经过映射表翻译成真实节点。另外有一条硬约束——`mappings` 里引用的所有节点都必须有出边指向同一个直接汇聚节点；如果各分支后继不同，就得用 `addParallelJoin(forkId, joinId)` 显式声明汇聚点。

动态派发还牵扯到恢复。`ParallelNode.RESTORED_DISPATCH_KEY` 就是为此准备的：检查点恢复时把原始 `MultiCommand` 存到 metadata 里，重放时不再重新执行 dispatch 动作（避免按已变化的数据再派发一遍），而是直接按记录下来的 `Send` 重建分支。`executor` 包里的 `ParallelStepJournal` 负责把这些派发任务写进检查点，具体机制留到第14章展开。

静态并行与动态派发的区别可以这样记：静态并行的分支节点在编译期就固定存在于图中，有几个分支是代码写死的；动态派发的目标节点在图中只声明一次，运行时按 `Send` 的数量复制执行。因此 `Send` 的目标必须是图中已存在的节点，引擎要靠节点 id 找到动作工厂来构造分支；条件动作返回的节点名还要再经过 mappings 翻译一次，两层名字都对上才会真正派发。另外，`update` 对所有派发任务可见并最终提交到图状态，而单个 `Send` 的 `input` 只对那一次执行可见，两者不要混用。

一个常被忽略的点：`MultiCommand` 里的 `gotoNodes` 用来"点名要跑哪几个节点"，`sends` 用来"投递几份带不同输入的执行"。前者不复制执行，即使同一个节点名写了两次，也只会被当成一次目标；后者每一条 `Send` 都会产生一次独立执行，状态的写入按各分支的键策略合并。所以"广播给多个节点"和"同一节点跑多份数据"是两种语义，用错了要么少跑分支，要么数据串在一起。

并发度也要一起考虑。`Send` 的数量在运行时才知道，几十条还好，上千条时默认线程池与队列就会成为瓶颈；`ParallelNode` 的并发上限键与 `addParallelNodeExecutor` 在动态派发里同样有效，后者是给 fork 节点配置执行器，前者限制在途分支数。大批量数据场景更稳的做法是先分片，再对每片 dispatch 一次。

## 13.7 循环回边与递归上限

图里做循环有三种写法，差别很大：

1. 普通边回指：`addEdge("review", "draft")` 直接成环。没有条件分支时它只能靠 `recursionLimit` 停下来，基本不可用。
2. 条件边回边（推荐）：条件动作返回 `Command`，需要重做就指回前驱，结束就指向 `END`。
3. 节点内 while 循环：这不属于图循环，引擎看不见，无法中断、无法检查点、也无法对循环过程流式输出。

仓库里的 `ReviewLoopExample` 就是第 2 种的完整样子：

```java
StateGraph graph = new StateGraph(keyStrategyFactory)
        .addNode("draft", node_async(state -> {
            int version = state.value("version", Integer.class).orElse(0) + 1;
            return Map.of("version", version, "draft", "Release note v" + version);
        }))
        .addNode("review", node_async(state -> {
            int version = state.value("version", Integer.class).orElseThrow();
            return Map.of("accepted", version >= 2);
        }))
        .addEdge(START, "draft")
        .addEdge("draft", "review")
        .addConditionalEdges("review", AsyncCommandAction.node_async((state, config) -> {
            if (state.value("accepted", Boolean.class).orElse(false)) {
                return new Command("finish", Map.of("status", "approved"));
            }
            int budget = state.value("reviewBudget", Integer.class).orElseThrow();
            if (state.value("version", Integer.class).orElseThrow() >= budget) {
                return new Command("finish", Map.of("status", "manual_review"));
            }
            return new Command("revise", Map.of("reviews", List.of("revision_requested")));
        }), Map.of("revise", "draft", "finish", END))
        .compile(CompileConfig.builder().recursionLimit(12).build());
```

`CompileConfig.recursionLimit` 默认 100，必须大于 0（否则抛 `IllegalArgumentException("recursionLimit must be > 0!")`），编译时被转成 `CompiledGraph` 的 `maxIterations`。超限时执行会报错，并行分支走到上限时的报错文案是 "Parallel branch reached the graph recursion limit"。

实践上，`recursionLimit` 只是兜底，业务退出条件必须自己写。示例里的 `reviewBudget` 就是这种设计：审查次数用尽就转人工，而不是让引擎抛异常。反过来，把 `recursionLimit` 设得很大而不写业务条件，等于把死循环风险留给运行时。

还要注意 `recursionLimit` 约束的是图级迭代轮数（编译时转成 `CompiledGraph.maxIterations`），不是某个节点的循环次数。回边每走一轮就推进一次迭代计数，带并行分支或子图的图，这个上限要留出更多余量，这个上限要比"凭感觉的循环次数"留出更多余量，再靠业务条件保证最终一定会退出。

回边的退出条件要可判定。示例里用 `accepted` 与 `version` 比较，两者都来自状态、都能在每一轮重新计算；如果写成闭包里的局部变量计数，重试、恢复之后计数会丢，循环就永远出不来。用 `RunnableConfig` 里的线程号或 metadata 做条件依据同样要小心——它们不随状态一起持久化，跨进程恢复时读不到。

## 13.8 NodeExecutionPolicy：超时、重试与阻塞隔离

单个节点出问题，不应该拖垮整张图。`NodeExecutionPolicy` 是 record，五个分量分别是：单次尝试的超时 `timeout`（null 表示不限）、最大尝试次数 `maxAttempts`（含首次）、重试间隔 `retryDelay`、判断哪些异常可重试的 `retryOn`、以及是否隔离到工作线程的 `blocking`。构造器做了四项校验：超时必须为正、尝试次数至少 1、重试间隔不能为负、`retryOn` 不能为 null。

它的语义有几处容易理解错，源码注释写得很明确：

- `timeout` 覆盖的不只是动作执行，还包括**消费动作返回的 Publisher**，所以流式节点也受它约束。
- 重试只覆盖「动作返回结果之前」的失败。结果一旦产出并发布出去，超时或异常都不会重放已发布的分片。
- 有外部副作用的动作，用 `RunnableConfig.taskId()` 当幂等键；重试之间 `taskId` 不变，只是 `taskAttempt()` 递增。
- `blocking=true` 时，动作调用与流订阅会被放到有界工作线程池，避免阻塞 Reactor 的非阻塞线程。官方测试里直接断言了动作内 `Schedulers.isInNonBlockingThread()` 为 false。

策略挂在 `CompileConfig` 上，按节点 id 生效，同时可以挂生命周期监听器：

```java
CompiledGraph graph = workflow.compile(CompileConfig.builder()
        .nodePolicy("write", new NodeExecutionPolicy(
                Duration.ofSeconds(5),                   // 单次尝试超时
                2,                                       // 最多两次（含首次）
                Duration.ZERO,                           // 重试间隔
                IllegalStateException.class::isInstance, // 只重试这类异常
                true))                                   // 阻塞动作隔离执行
        .withLifecycleListener(new GraphLifecycleListener() {
            @Override
            public void onTaskAttempt(TaskAttemptEvent event, RunnableConfig config) {
                log.info("task={} attempt={} phase={}", event.taskId(), event.attempt(), event.phase());
            }
        })
        .build());
```

重试时状态是"干净"的：同一个 `taskId`、`attempt` 从 1 走起，上一次尝试里没提交的写入不会保留。`NodeExecutionPolicyTest` 里用一个会修改内存列表的动作验证过——重试两次后父状态里的 `values` 仍然是 `List.of("input")`。这条性质很重要，它意味着节点动作可以放心地先改本地副本、最后一次性返回写入。

什么时候该配？调用外部工具、HTTP 接口、数据库的节点值得配超时与有限重试；纯计算节点配了也只是多一层开销。`onTaskAttempt` 事件里带 `STARTED`、`FAILED`、`RESULT_READY` 三种 phase，接上日志或指标就是节点级的重试观测。

策略是按节点 id 挂到 `CompileConfig` 上的，引擎在派发该节点时读取，所以同一张图里可以为不同节点配置完全不同的策略：模型调用节点重超时、重试少；纯本地节点不配；有阻塞 IO 的节点配 `blocking=true`。需要提醒的是，"重试 + 外部副作用"必须配合幂等设计，否则第二次尝试会把第一次已经生效的写操作再做一遍。

超时设置还有一个容易踩的坑：`timeout` 覆盖的是"动作 + 消费它返回的 Publisher"的全过程，流式节点如果在超时后才慢慢消费完分片，会以超时失败收场。给流式节点配超时，要么按上游最慢的节奏留足时间，要么把长流拆成几段、每段单独一个节点，用状态传递中间结果。另一个取舍是 `blocking`：它会占用有界工作线程池的线程，节点很多且都配了阻塞执行时，线程池规模要相应调大，否则请求在池里排队而不是在 Reactor 里等。

## 13.9 图的可视化：Mermaid 与 PlantUML

图的价值一半在运行，一半在评审。框架自带两个图生成器：`com.alibaba.cloud.ai.graph.diagram.MermaidGenerator` 与 `PlantUMLGenerator`，都继承自 `DiagramGenerator`。对外统一用 `GraphRepresentation` 这个 record（字段 `type` 与 `content`）拿结果：

```java
GraphRepresentation mermaid = compiled.getGraph(GraphRepresentation.Type.MERMAID, "Review Loop");
System.out.println(mermaid.content());

GraphRepresentation plantuml = compiled.getGraph(GraphRepresentation.Type.PLANTUML, "Review Loop", true);
```

`getGraph` 有三个重载：只给类型；给类型与标题；给类型、标题与 `printConditionalEdges`。默认标题是 "Graph Diagram"，默认打印条件边的条件文本。`StateGraph` 上也有同样的三个重载，所以图还没编译就能先出一版看结构。

两种产物的风格不同：Mermaid 输出 `flowchart TD` 流程图，起止节点是圆角 `start`/`stop`，子图渲染成 `subgraph` 块；PlantUML 输出 `@startuml`/`@enduml`，普通节点是 `usecase ... <<Node>>`，条件起点画成 `hexagon ... <<Condition>>`，条件边用 `.down.>` 虚线、普通边用 `-down->` 实线，页脚固定写着 "powered by spring-ai-alibaba"。`DiagramGenerator` 在遍历节点时会识别 `SubGraphNode` 并递归生成子图块，所以子图在两种产物里都是嵌套结构，内部节点 id 带父前缀。

实用做法有两个：一是把 Mermaid 产物贴进 MR/Issue，评审图结构比看 Java 代码快；二是把产物纳入回归，图结构一旦变化，文本 diff 会直接暴露新增/删除的边。

两种产物都是纯文本，落盘后可以随代码一起进版本管理；需要图片时，Mermaid 交给支持渲染的编辑器或文档平台，PlantUML 交给官方渲染服务即可。注意导出的是结构而不是执行轨迹，条件边只会画出可能的目标，不会告诉你这次实际走了哪条。

条件边具体画成什么样也值得了解：Mermaid 里会插入一个 `condition1` 这样的菱形节点，文案是 "check state"，条件边用 `-.->|cond|` 虚线并带映射名，普通边与并行 fan-out 用 `-->`；PlantUML 里对应的是 `hexagon` 与 `.down.>`。把 `printConditionalEdges` 传成 `false`，这些条件行会被注释掉（Mermaid 用 `%%`），图只保留节点与连线，适合贴给不看条件细节的读者。

最后提醒一下这些产物的定位：它们是结构快照，不是执行记录。同一张图在带 `SubGraphNode` 时，生成器会递归进入子图并为子图单独起一个 `subgraph` 块（PlantUML 是 `package`），所以图很大时导出的文本也会很长——评审时截取变更相关的子图比贴全图更有效。

## 13.10 组合示例：并行检索 + 条件复审

把前面几节的零件拼成一张小图：检索节点并行跑两路，汇合后由复审节点决定通过还是重来，重试与超时由节点策略兜底。

```java
KeyStrategyFactory strategies = () -> Map.of(
        "attempt", new ReplaceStrategy(),
        "query", new ReplaceStrategy(),
        "docs", new AppendStrategy(),
        "accepted", new ReplaceStrategy());

StateGraph graph = new StateGraph(strategies)
        .addNode("plan", node_async(state -> {
            int attempt = state.value("attempt", Integer.class).orElse(0) + 1;
            return Map.of("attempt", attempt, "query", "graph core");
        }))
        .addNode("search_a", node_async(state -> Map.of("docs", List.of("a: overview"))))
        .addNode("search_b", node_async(state -> Map.of("docs", List.of("b: internals"))))
        .addNode("merge", node_async(state -> {
            int attempt = state.value("attempt", Integer.class).orElseThrow();
            return Map.of("accepted", attempt >= 2);
        }))
        .addEdge(START, "plan")
        .addEdge("plan", "search_a").addEdge("plan", "search_b")
        .addEdge("search_a", "merge").addEdge("search_b", "merge")
        .addConditionalEdges("merge",
                edge_async(state -> state.value("accepted", Boolean.class).orElse(false) ? "done" : "again"),
                Map.of("done", END, "again", "plan"))
        .compile(CompileConfig.builder()
                .recursionLimit(20)
                .nodePolicy("search_b", new NodeExecutionPolicy(
                        Duration.ofSeconds(8), 2, Duration.ofMillis(200),
                        IOException.class::isInstance, true))
                .build());
```

这张图覆盖了本章大部分概念。`plan` 到 `search_a`/`search_b` 是静态 fan-out，两个分支都指向 `merge` 形成 fan-in；`merge` 的条件边回到 `plan` 构成循环，退出条件设在第 2 轮之后；`search_b` 单独配了超时与一次重试，并隔离到工作线程执行。读这段代码时留意 `docs` 用了 `AppendStrategy`：如果误用 `ReplaceStrategy`，两路检索的结果会互相覆盖，最终列表里只剩一份。

还有两处细节：条件边映射里 `again` 指回 `plan` 时，`plan` 会重新执行并累加 `attempt`，所以循环的退出条件要写在可以被重新计算的位置，不能依赖只执行一次的节点；`nodePolicy` 只挂在 `search_b` 上，说明策略是逐节点生效的，不必为整图统一配置。

## 13.11 常见坑与最佳实践

| 现象 | 原因 | 做法 |
|------|------|------|
| 条件边映射到不存在的节点 | `mappings` 的 value 没先声明 | 先 `addNode`，或用 `END`；`mappings` 为空直接抛异常 |
| 同一 source 报重复条件边 | 对同一 `sourceId` 调了两次 `addConditionalEdges` | 合并成一个条件动作，分支在动作内部判断 |
| 三个分支只跑了一个 | 分支后继没有汇聚到同一节点 | 三个分支都连到同一个 join，或 `addParallelJoin` |
| 汇总结果少了两份 | 用了 `ANY_OF` | 要完整结果就用 `ALL_OF`（默认） |
| 并行任务排队变慢 | 默认线程池被占满 | 传自定义 `Executor`，并用并发上限键限流 |
| 循环跑满后抛异常 | 只有 `recursionLimit` 兜底 | 业务退出条件（budget、accepted）要先写 |
| 子图写回父状态失败 | 键策略不一致或边界键写错 | 父图 `KeyStrategyFactory` 覆盖目标键；边界用 inputKeys/outputKeys |
| 重试导致外部副作用重复 | 节点动作非幂等 | 用 `taskId` 做幂等键，或只对幂等动作开重试 |
| 阻塞调用拖慢整张图 | 在 Reactor 线程里做同步 IO | 给该节点配 `blocking=true` 的 `NodeExecutionPolicy` |

## 13.12 本章小结

本章把 Graph Core 的进阶能力过了一遍：

- **条件边**把路由从编译期推迟到运行时，`AsyncEdgeAction` 返回字符串走映射表，`AsyncCommandAction` 返回 `Command` 顺带改状态。
- **并行分支**由"同源多边"声明，引擎生成内部 `ParallelNode` 管理 fan-out/fan-in；执行器与并发上限通过 `RunnableConfig` metadata 注入，聚合策略 `ALL_OF` 与 `ANY_OF` 决定等谁。
- **子图**通过 `SubGraphNode` 接口统一，"编译前挂"用 `SubStateGraphNode`，"编译后挂"用 `SubCompiledGraphNode`，后者还能用 `inputKeys`/`outputKeys` 或自定义映射声明状态边界。
- **`Send` 与 `MultiCommand`** 让分支数由数据决定，`addParallelConditionalEdges` 复用同一套执行与聚合逻辑，恢复时依赖 `RESTORED_DISPATCH_KEY` 避免重复派发。
- **循环回边**配合业务退出条件与 `recursionLimit` 使用；**`NodeExecutionPolicy`** 提供超时、有限重试与阻塞隔离，重试之间状态干净、`taskId` 可作为幂等键；**Mermaid/PlantUML** 让图结构可评审、可回归。

下一章要回答一个更底层的问题：这些节点、分支与循环在中断之后怎么接着跑？答案在状态序列化与 checkpoint 持久化。

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第12章-Graph-Core快速入门/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第14章-状态序列化与Checkpoint持久化/" class="chapter-nav__next">下一章 →</a>
</div>

