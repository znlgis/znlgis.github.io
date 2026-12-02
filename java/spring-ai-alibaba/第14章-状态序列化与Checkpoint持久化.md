---
layout: default
title: 第14章：状态序列化与 Checkpoint 持久化
---

# 第14章：状态序列化与 Checkpoint 持久化

## 本章导读

第13章讲清了 Graph 的节点、边、并行与子图，但有一个问题一直悬着：一次图执行结束后，状态放在哪里？中断之后重新调用，引擎凭什么知道"上次走到哪个节点、下一步该派发谁"？答案就是 checkpoint，而 checkpoint 能不能落盘、能不能跨版本读回，取决于状态序列化。

这一章处理三件事：

1. 序列化体系：`StateSerializer` 抽象与 `SpringAIJacksonStateSerializer` 的关系，为什么默认不用 JDK 序列化。
2. Saver 体系：`MemorySaver`、`FileSystemSaver`、`VersionedMemorySaver` 以及 Jdbc / MySQL / PostgreSQL / Redis / Mongo / Oracle 系列 Saver 的定位与构建方式。
3. 工程化细节：`CheckpointDelta` 与 blob 外置、`checkpoint-v1` 存储格式，以及滚动升级时的迁移路径。

读完你应当能回答：给定一个业务场景，该选哪个 Saver；checkpoint 里到底存了什么；升级到新版后老数据为什么还能读。

## 一、Checkpoint 里到底有什么

### 1.1 一个 Checkpoint 的字段

`Checkpoint` 位于 `spring-ai-alibaba-graph-core/src/main/java/com/alibaba/cloud/ai/graph/checkpoint/Checkpoint.java`，是一个不可变对象，构造后只能通过 `builder()` 或 `withRuntimeData(...)`、`withStoredState(...)` 这类方法派生新实例。它保存的核心字段有：

| 字段 | 含义 |
| --- | --- |
| `id` | checkpoint 唯一标识，UUID 字符串 |
| `state` | 状态快照，`Map<String, Object>`，即 `OverAllState` 的 data |
| `nodeId` | 产出该 checkpoint 的节点 |
| `nextNodeId` | 下一次从哪个节点继续，中断恢复就靠它 |
| `runtimeData` | 运行时元数据，例如并行任务的分支信息 |
| `externalValues` | 被外置到 blob store 的键引用表 |
| `externalFormat` | 该 checkpoint 是否写入了外置引用，只要 `externalValues` 非空就为真 |

还有个 `transient` 的 `storageRevision` 与 `blobReader`，不参与序列化，只在加载后由 Saver 回填，用于乐观并发与懒加载。`copyOf(Checkpoint)` 会重新生成 id 并深拷贝 state，同时沿用原来的 storage 元数据。

### 1.2 校验与格式标记

`Checkpoint` 内部维护两个常量：

- `STORAGE_FORMAT_KEY = "__spring_ai_alibaba_checkpoint_format__"`
- `STORAGE_FORMAT_V1 = "checkpoint-v1"`

这两个名字在测试里随处可见，例如 `JdbcManagedCheckpointContract` 与 `PostgresCheckpointOffloadTest` 都会断言某个状态里带着 `checkpoint-v1`。它们的意义是：数据库里同一张 checkpoint 表可能同时存在老版本的"裸状态"格式和新版本的 `checkpoint-v1` 格式，读方要靠这个标记决定走哪条解析路径。如果一条记录声明自己需要 `checkpoint-v1` 但当前 Saver 还停在兼容模式，代码会直接抛出 `IllegalStateException("This checkpoint requires checkpoint-v1. Complete the format cutover first.")`，而不是静默读错。

另外还有一个字节常量 `VERSIONED_STATE_PREFIX = 1`，注释写明"裸状态以 Java 对象流头 0xACED 开头"，加前缀是为了把有版本标记的状态和裸状态区分开。

### 1.3 状态是 Map，但值的类型不是任意

`state` 的类型看着宽松，实际上写进去的值必须能被序列化器round-trip。典型内容有：Spring AI 的 `UserMessage`、`AssistantMessage`、`ToolResponseMessage`、`Document`，业务自定义 POJO，以及 List/Map 容器。写进去一个无法反序列化的对象，当时不报错，恢复时才炸——这是 checkpoint 场景最常见的事故来源。

## 二、序列化体系

### 2.1 StateSerializer 抽象

`spring-ai-alibaba-graph-core/src/main/java/com/alibaba/cloud/ai/graph/serializer/StateSerializer.java` 定义了整条链路的基类。它本身实现了 `Serializer<OverAllState>`，把"状态对象"和"数据 Map"之间的转换收敛成两个模板方法：

```java
public abstract class StateSerializer implements Serializer<OverAllState> {
    private final AgentStateFactory<OverAllState> stateFactory;

    // 由子类实现的真正编解码点
    public abstract void writeData(Map<String, Object> data, ObjectOutput out) throws IOException;

    public abstract Map<String, Object> readData(ObjectInput in) throws IOException, ClassNotFoundException;

    // 模板方法：写状态即写 data，读状态即读 data 再交给工厂重建
    public final void write(OverAllState object, ObjectOutput out) throws IOException {
        writeData(object.data(), out);
    }

    public final OverAllState read(ObjectInput in) throws IOException, ClassNotFoundException {
        return stateFactory().apply(readData(in));
    }

    // 便捷的字节数组入口，Saver 落库时用的就是这一对
    public final byte[] dataToBytes(Map<String, Object> data) throws IOException { /* ... */ }
    public final Map<String, Object> dataFromBytes(byte[] bytes) throws IOException, ClassNotFoundException { /* ... */ }
}
```

注意 `stateFactory` 的作用：反序列化只还原出 Map，最终要变回 `OverAllState` 需要工厂。`StateGraph.DEFAULT_JACKSON_SERIALIZER` 用的就是 `new SpringAIJacksonStateSerializer(OverAllState::new, new ObjectMapper())`，所以默认行为是"JSON + 你自己 new 一个 OverAllState"。

### 2.2 三条继承线

`serializer` 包下的类分成三支，选择哪一支直接决定存储格式：

| 分支 | 代表类 | 底层格式 | 适用场景 |
| --- | --- | --- | --- |
| 标准对象流 | `ObjectStreamStateSerializer`、`SpringAIStateSerializer` | Java 原生序列化 + 自定义 Message 处理 | 仅内存或可信内网，跨版本兼容性差 |
| 纯文本 | `PlainTextStateSerializer` | 文本 | 需要人眼可读、可 diff 的调试场景 |
| Jackson | `JacksonStateSerializer`、`SpringAIJacksonStateSerializer` | JSON 字符串 | 生产默认，跨语言、跨进程、跨版本 |

`SpringAIStateSerializer` 继承自 `ObjectStreamStateSerializer`，注册了 `MessageSerializer` 等处理器来对付 Spring AI 消息类型；`SpringAIJacksonStateSerializer` 则继承 `JacksonStateSerializer`，也就是 `PlainTextStateSerializer` 的子类。命名上两者都带 SpringAI 前缀，容易混，务必看父类。

### 2.3 SpringAIJacksonStateSerializer 做了什么

这个类位于 `spring-ai-alibaba-graph-core/src/main/java/com/alibaba/cloud/ai/graph/serializer/plain_text/jackson/SpringAIJacksonStateSerializer.java`，构造函数接收 `AgentStateFactory<OverAllState>` 和可选 `ObjectMapper`，然后完成四件事：

1. 注册 `TypeMapper`：把 `ToolResponseMessage`、`SystemMessage`、`UserMessage`、`AssistantMessage`、`Document`、`AgentInstructionMessage` 分别映射到 `TOOL`、`SYSTEM`、`USER`、`ASSISTANT`、`DOCUMENT`、`TEMPLATED_USER` 这些短名字。
2. 按类是否存在于 classpath 动态注册：`DeepSeekAssistantMessage` 在时注册 `DEEPSEEK_ASSISTANT`，智谱 `ZhiPuAiAssistantMessage` 在时注册 `ZHI_PU_AI_ASSISTANT`。这让 graph-core 不必硬依赖这些厂商包。
3. 注册一整套 `SimpleModule` 处理器：`registerMessageHandlers(module)` 把消息的序列化与反序列化注册进去，并且这个方法是 `public static` 的，注释说明目的是"让其它组件（比如 CheckpointSaver）复用同一套序列化逻辑"。
4. 设置默认类型信息：`DefaultTyping.NON_FINAL`，类型属性名 `@class`，但对 Map、Collection、数组以及非静态内部类、局部类、匿名类显式跳过。跳过内部类是必要的——这类类没有外部实例无法反序列化，加上 `@class` 反而会写进去一个读不回来的标记。

由此可以理解为什么 `Message` 体系要专门处理：Spring AI 的 `AssistantMessage` 带 `toolCalls`、`media` 等泛型成员，纯靠默认 Jackson 多态会丢掉具体类型，恢复后变成一个 Map 或 `LinkedHashMap`，下游节点调用 `message.getText()` 就抛 `ClassCastException`。处理器把类型信息和字段结构一起写死，才能保证 `messages` 这类列表在重启后仍然是一串真正的消息对象。

### 2.4 什么时候需要自定义

三种情况你会动序列化器：

- 状态里放了自己写的强类型对象，且用到了 Jackson 无法自动处理的构造方式（无默认构造、字段是接口）。
- 需要和人共享 checkpoint 文件做排查，希望 JSON 可读、键名稳定。
- 迁移历史数据：老版本用 `SpringAIStateSerializer`（Java 序列化）写过盘，新版本想换成 JSON。

自定义的最小做法是继承 `SpringAIJacksonStateSerializer`，在构造后往自己的 `ObjectMapper` 里补 `SimpleModule`：

```java
ObjectMapper mapper = new ObjectMapper();
SimpleModule module = new SimpleModule();
module.addSerializer(MyOrder.class, new MyOrderSerializer());
module.addDeserializer(MyOrder.class, new MyOrderDeserializer());
mapper.registerModule(module);

StateSerializer serializer = new SpringAIJacksonStateSerializer(OverAllState::new, mapper);
StateGraph graph = new StateGraph("order-flow", keyStrategyFactory, serializer);
```

把同一个实例同时交给 `StateGraph` 和 Saver，是保证"写进去什么、读出来还是什么"的前提。`MemorySaver.builder()` 若没有显式传 `stateSerializer`，会退回 `StateGraph.DEFAULT_JACKSON_SERIALIZER`；而 `new MemorySaver()` 走的是 builder 默认路径，同样使用默认序列化器。换句话说，图用自定义序列化器、Saver 用默认序列化器，是能跑但会在恢复时出错的组合。

### 2.5 序列化器的取舍对照

| 维度 | `SpringAIJacksonStateSerializer` | `SpringAIStateSerializer` |
| --- | --- | --- |
| 落盘形态 | JSON 文本 | Java 对象流二进制 |
| 可读性 | 能直接看、能 diff | 不可读 |
| 类演进容忍度 | 新增字段宽松，删改字段需配兼容注解 | `serialVersionUID` 一变即废 |
| 体积 | 较大，字段名重复 | 较小 |
| 跨语言 | 任何语言都能解析 | 只有 Java 能读 |
| 厂商消息覆盖 | 内置 `TypeMapper` 与全套处理器 | 依赖 `SerializerMapper` 注册 |

结论很直接：新项目一律 Jackson；只有接手了历史 Java 序列化数据、且短期无法重放时，才保留 `SpringAIStateSerializer` 当读方兼容层。

## 三、Saver 体系

### 3.1 接口分层与装配位置

Saver 的接口在 `checkpoint` 包下分成三层：

- `BaseCheckpointSaver`：最小契约，`list(config)` 取全量历史、`get(config)` 取最新、`put(config, checkpoint)` 追加、`release(config, tag)` 收尾并返回 `Tag`。
- `ManagedCheckpointSaver`：在上一层的技术上增加托管能力，`managedCheckpointsEnabled()`、`checkpointStorage(blobStore)`、`checkpointBlobStore(namespace)`，以及执行租约 `acquireExecutionLease(config)`——同一 threadId 上并发执行会在这里被挡住。
- `HasVersions`：可选能力，提供 `versionsByThreadId`、`lastVersionByThreadId`，供时间旅行使用。

Saver 通过 `SaverConfig` 注册进编译配置，而不是直接塞进 `CompileConfig`：

```java
SaverConfig saverConfig = SaverConfig.builder()
        .register(FileSystemSaver.builder()
                .targetFolder(Path.of("./data/checkpoints"))
                .stateSerializer(serializer)
                .build())
        .build();

CompiledGraph graph = new StateGraph("order-flow", keyStrategyFactory, serializer)
        .addNode("prepare", node_async(this::prepare))
        .addEdge(StateGraph.START, "prepare")
        .addEdge("prepare", StateGraph.END)
        .compile(CompileConfig.builder().saverConfig(saverConfig).build());
```

`CompileConfig` 里 `private SaverConfig saverConfig = new SaverConfig().register(MemorySaver.builder().build());`——不配置时默认就是一个内存 Saver，所以单元测试不写 Saver 也不会 NPE。`CompileConfig.checkpointSaver()` 返回 `Optional<BaseCheckpointSaver>`。`SaverConfig.get()` 在注册了多个 Saver 时会抛 `IllegalStateException("Multiple savers configured, but no specific one requested.")`，多 Saver 场景要用 `getAll()` 自己按条件挑。

值得单独说一句 `SaverConfig.latestCheckpointCacheEnabled(boolean)`：它会把开关下发给实现了 `LatestCheckpointCacheConfigurable` 的 Saver，控制"最新 checkpoint 是否常驻内存"。`LatestCheckpointCache` 的语义是 `maxCachedThreads` 条线程的最新快照，传 0 表示关闭缓存，每次都打底层存储。

### 3.2 MemorySaver 与 VersionedMemorySaver

`MemorySaver` 内部是 `Map<String, LinkedList<Checkpoint>> _checkpointsByThread` 加一把 `ReentrantLock`，按 threadId 分链，链表尾部即最新。两个容易忽略的设计点：

第一，它实现了 `ManagedCheckpointSaver`。构造时若 `managedCheckpoints` 为真（builder 默认值就是 `true`），会创建 `LocalCheckpointSupport` + `MemoryCheckpointDatabase`，同时获得 blob 外置与事务能力；显式传 `managedCheckpoints(false)` 则退回纯内存老行为，此时调用 `checkpointStorage()` 会抛 `IllegalStateException("Enable managed checkpoints on MemorySaver first")`。

第二，`requiresExecutionLease(config)` 只有在 `config.threadId()` 存在时才返回 true。源码注释解释了原因：匿名进程内调用（包括嵌套子图）共用默认内存线程，要保持历史行为不变。反过来说，如果你从不设置 threadId，所有会话在内存 Saver 里会落到同一个 `THREAD_ID_DEFAULT` 线程，数据互相污染——这在多用户服务里是事故。

`VersionedMemorySaver` 是标注了 "Experimental" 的旁支：它用 `Map<String, TreeMap<Integer, Tag>>` 按线程保存版本历史，内部还嵌了一个 `MemorySaver noVersionSaver` 处理不支持版本的调用。它适合做"回到第 N 步重跑"的实验，不建议进生产。

### 3.3 FileSystemSaver

类文档写得很清楚：每个 `RunnableConfig` 对应目标目录下的一个文件，有 threadId 时命名 `thread-<threadId>.saver`，没有则 `thread-$default.saver`，扩展名常量是 `FileSystemSaver.EXTENSION = ".saver"`。行为上有三个关键点：

1. 历史全量落文件，读取时按需整体加载；内存里只留一个有界的最新 checkpoint 缓存（builder 默认 `maxCachedThreads = 1024`，传 0 关闭）。
2. 执行租约用文件锁实现：对 `xxx.saver` 旁边的 `xxx.saver.lock` 做 `FileChannel.tryLock()`，抢不到直接抛 busy，避免两个进程同时改同一个线程的检查点。
3. 目录模式带迁移逻辑：构造时探测是否已有 `.managed-checkpoints` 子目录，结合 `CheckpointCutover` 决定进入托管模式还是兼容模式，并把模式快照存进 `legacySnapshot`。已有历史数据时它会调 `rememberCompatibility` 保持兼容，不会强行升级。

选它的情况：单机、可接受本地磁盘、想要零外部依赖的持久化。多实例部署不要用，文件锁在共享存储上不可靠。

### 3.4 关系型数据库一族

JDBC 这一支的骨架是 `AbstractJdbcCheckpointSaver` 与 `JdbcManagedCheckpointSaver`，方言隔离在 `JdbcCheckpointDialect`，blob 落在 `JdbcCheckpointBlobStore`，租约是 `JdbcExecutionLease`。四个实现类的构建参数如下：

| Saver | 关键构建参数 |
| --- | --- |
| `MysqlSaver` | `dataSource`、`createOption`（默认 `CREATE_IF_NOT_EXISTS`）、`stateSerializer`、`maxCachedThreads`、`managedCheckpoints` |
| `PostgresSaver` | `host`/`port`/`user`/`password`/`database` 或 `datasource`、`createOption`、`createTables`、`dropTablesFirst`、`stateSerializer`、`maxCachedThreads` |
| `OracleSaver` | `createOption`、`stateSerializer` 等，DDL 由 `OracleCheckpointSchema` 提供 |
| `H2Saver` | `database`、`createOption`、`stateSerializer` |

`CreateOption` 在每个子包里各有一份同名枚举，取值统一是 `CREATE_NONE`、`CREATE_IF_NOT_EXISTS`、`CREATE_OR_REPLACE`。生产环境第一次启动用 `CREATE_IF_NOT_EXISTS` 让应用建表，之后换成 `CREATE_NONE` 收回 DDL 权限；`CREATE_OR_REPLACE` 会重建表，属于"清库"级别操作，只在测试环境用。MysqlSaver 的类注释里给的标准写法就是：

```java
var saver = MysqlSaver.builder()
        .stateSerializer(serializer)
        .createOption(CreateOption.CREATE_OR_REPLACE)
        .dataSource(dataSource)
        .build();
```

### 3.5 KeyValue、Redis 与 Mongo

本地键值这一支由 `CheckpointKeyValueDatabase` 抽象，`MemoryCheckpointDatabase`（内存）与 `FileCheckpointDatabase`（文件）两个实现，配合 `KeyValueCheckpointStorage`、`LocalCheckpointBlobStore` 和 `CheckpointCutover` 完成"同一份代码既能跑内存也能跑文件"的抽象。FileSystemSaver 的托管模式就是这套东西的直接使用方。

`RedisSaver` 构建只需要 `redisson`，另有 `stateSerializer`、`ttl(ttl, ttlUnit)`、`managedCheckpoints`。它自己管理 key 结构（实现了 `KeyValueCheckpointStorage.Owner`），并在写入时加 5 字节魔数 `{ 'S', 'A', 'A', 'C', 1 }`（`CHECKPOINT_FORMAT_MAGIC`）做版本识别，读取时先校验长度与魔数再解 payload。这解释了为什么升级 Redis Saver 后老 key 仍能识别——魔数第一段是稳定前缀，末位才是格式版本。

`MongoSaver` 用 `databaseName` 指定库，内部固定两个集合 `thread_meta` 与 `checkpoint_collection`，另有 `checkpoint_write_format` 记录写入模式（常量 `BRIDGE_MODE_ID = "checkpoint-v1"`），承担与 Postgres 类似的格式切换职责。

### 3.7 完整示例：从内存切到文件再切到数据库

下面这段把三种 Saver 用同一张图跑一遍，重点看"图定义不变、只换 Saver"这件事：

```java
public class SaverSwitchDemo {

    private static final StateSerializer SERIALIZER =
            new SpringAIJacksonStateSerializer(OverAllState::new, new ObjectMapper());

    private static CompiledGraph buildGraph(BaseCheckpointSaver saver) {
        SaverConfig saverConfig = SaverConfig.builder().register(saver).build();
        return new StateGraph("demo", () -> Map.of("messages", new AppendStrategy()), SERIALIZER)
                .addNode("draft", node_async(state -> Map.of("messages", List.of("draft"))))
                .addNode("review", node_async(state -> Map.of("messages", List.of("review"))))
                .addEdge(StateGraph.START, "draft")
                .addEdge("draft", "review")
                .addEdge("review", StateGraph.END)
                .compile(CompileConfig.builder()
                        .saverConfig(saverConfig)
                        .interruptBefore("review")
                        .build());
    }

    public static void main(String[] args) throws Exception {
        RunnableConfig thread = RunnableConfig.builder().threadId("demo-1").build();

        // 1) 内存
        CompiledGraph memoryGraph = buildGraph(MemorySaver.builder().stateSerializer(SERIALIZER).build());
        memoryGraph.stream(Map.of(), thread).blockLast();

        // 2) 文件：进程重启后仍能接着跑
        CompiledGraph fileGraph = buildGraph(FileSystemSaver.builder()
                .targetFolder(Path.of("./data/ckpt"))
                .stateSerializer(SERIALIZER)
                .maxCachedThreads(256)
                .build());
        fileGraph.stream(Map.of(), thread).blockLast();
        System.out.println("next node = " + fileGraph.getState(thread).node());

        // 3) 数据库：换 Saver 不换图
        CompiledGraph dbGraph = buildGraph(MysqlSaver.builder()
                .dataSource(dataSource)
                .createOption(CreateOption.CREATE_IF_NOT_EXISTS)
                .stateSerializer(SERIALIZER)
                .managedCheckpoints(true)
                .build());
        System.out.println("resume = " + dbGraph.invoke(Map.of(), thread.withResume()).orElseThrow().value("messages"));
    }
}
```

几个必须对齐的点：`SERIALIZER` 是同一个实例；`interruptBefore("review")` 让 draft 之后停下来，恢复时靠 `nextNodeId` 找到 review；`thread.withResume()` 表示"从上次 checkpoint 接着跑"，而不是拿历史状态从 START 重来。`CompiledGraph.getState(config)` 返回 `StateSnapshot`，`node()` 是当前停在哪，`next()` 是下一步去哪。要回看历史用 `getStateHistory(config)`，PostgreSQL 这种海量历史建议用分页版 `getStateHistoryPage(config, beforeSequence, pageSize)`，按返回的 `nextBeforeSequence` 继续翻，直到游标为 null。

### 3.6 选型速查

| 场景 | 推荐 |
| --- | --- |
| 单测、演示 | `MemorySaver`（默认即是） |
| 单机有状态服务、要重启恢复 | `FileSystemSaver` |
| 多实例 + 已有 MySQL / PG / Oracle | 对应 Jdbc Saver |
| 已有 Redis、可接受 key 过期 | `RedisSaver` + TTL |
| 文档型存储、需要写入模式标记 | `MongoSaver` |
| 需要回放历史版本 | `VersionedMemorySaver` 或支持版本查询的持久化 Saver |

## 四、CheckpointDelta 与 blob 外置

### 4.1 为什么要把状态"搬出去"

对话类应用的状态里，`messages` 往往占体积的绝大部分，而且每轮只追加几条。如果每次 checkpoint 都把整段消息列表重写一遍，数据库单行会迅速膨胀，写放大严重。blob 外置就是把这些大值从 checkpoint 行里搬到一个按内容寻址的存储，checkpoint 里只留引用。

`CheckpointBlobStore` 接口只有三个方法，语义很克制：

```java
public interface CheckpointBlobStore {
    String namespace();                       // 命名空间，必须跨 worker 稳定
    default boolean requiresManagedSaver() { return false; }
    void putIfAbsent(String version, byte[] body);  // 幂等，重复写安全
    byte[] get(String version);               // 读不到就抛
}
```

`namespace()` 的注释写着"同一 namespace 与 version 必须在所有使用该 store 的 worker 上解析到相同字节"，实际约束是：不同集群千万别共用 namespace，同一集群千万别换 namespace，否则引用的 body 找不到。

### 4.2 CheckpointDelta 与编码器

`CheckpointBlobs` 是外置的落地实现，内部维护三种编码标记：`RAW_BYTES = "bytes-v1"`（整值字节）、`APPEND_CODEC = "list-append-v1:"`（追加增量）、`DELTA_CODEC = "reducer-delta-v1:"`（归约增量），并限制 `MAX_APPEND_PARTS = 8`，版本号必须匹配 64 位十六进制 `[0-9a-f]{64}`——也就是内容哈希。核心数据结构是：

```java
public record StoredValues(Map<String, Object> inline,
                           Map<String, Map<String, String>> references) { }
public record Reference(String namespace, String version) implements Comparable<Reference> { }
```

写入侧 `writer().capture(values)` 把选中的键抽成 `StoredValues`，inline 里留占位，references 里记 `键 -> {namespace, version}`；读取侧 `restore(inline, references, ...)` 反向还原。`Checkpoint` 的 `externalValues` 字段存的就是这张引用表，`externalFormat` 一旦为真就表示该 checkpoint 必须能访问到 blob store 才能完整读出。

`CheckpointDelta`（包级可见，`final class`）负责算增量：把上一次的值和这次的值按 `KeyStrategy` 的 `apply` 语义对齐，识别出"纯追加"的部分，用 `ReducerId(name, version)` 标记合并算法，用 `Pending(writes, bytes)` 累计待写段。注释里的设计目标是：重放原始有序输入后必须得到等价结果、行为确定、无外部副作用。

### 4.3 开关与压平阈值

外置与增量都是按"顶层键"显式开启的，在 `CompileConfig.Builder` 上有四个入口：

- `externalizeCheckpointKeys(String... keys)`：把这些顶层键搬到 blob store。
- `checkpointAppendDeltaKeys(String... keys)`：仅对 `AppendStrategy` 的字符串列表键试跑"追加段"模式。
- `checkpointDeltaKeys(String... keys)`：对指定键启用 reducer 增量，支持 `AppendStrategy`、`MessageIdStrategy` 和自定义 `CheckpointDeltaReducer`。
- `untrackedCheckpointKeys(String... keys)`：完全不进 checkpoint 的运行时键，恢复时由调用方重新提供。

压平规则写死在实现里：追加段超过 8 段、或总量超过 1 MiB，就退化成整值快照；键值不再是"对已保存前缀的延伸"时同样重写 base。这就是"增量只是优化，不是语义"的体现——读方永远按正常状态 API 读，看不到分片细节。

`untrackedCheckpointKeys` 与 `externalizeCheckpointKeys` 是互斥的，`CompileConfig` 的构造校验里有一句 `config.untrackedCheckpointKeys.stream().anyMatch(config.externalCheckpointKeys::contains)`，同时选中同一个键会在编译期就直接失败，属于"早上失败好过线上失败"。

### 4.4 垃圾回收

blob 是有生命周期的，但删除必须谨慎。PostgreSQL 的运维文档给的标准流程是：先用 `blobStore.scheduleGarbageCollection(interval, grace, batchSize)` 起周期任务，并妥善 dispose 返回的句柄；回收默认处于"观察模式"，只统计候选数量、字节数与最老候选年龄，指标前缀是 `spring.ai.alibaba.checkpoint.blob.gc.*`；观察一段时间确认无误后再 `setDeletionEnabled(true)` 才真正物理删除。引用关系与读租约会保护 grace 期内的 body，老的懒加载快照过期后需要重新获取。

### 4.5 容量估算与参数速查

外置是否划算可以粗算：设单条消息平均 400 字节，一个会话 100 轮、每轮 4 条消息，整值快照约 160 KB；一百个会话就是 16 MB 的 checkpoint 行。改成外置后每轮只写新增的 1.6 KB，同样会话量压到 2 MB 以内，数据库单行也不再膨胀。经验阈值：单键超过 64 KB、且每轮变化幅度小于该键总体积的三分之一时，外置收益明显。

| 参数 | 作用 | 建议值 |
| --- | --- | --- |
| `maxCachedThreads` | 最新快照缓存条数 | 0 关闭；通常 256～1024 |
| `checkpointsNumRetained` | 非归档线程保留的历史条数 | 按审计要求，10～50 |
| blob gc `grace` | 引用保护期 | 大于最长恢复耗时，常用 24h |
| `checkpointAppendDeltaKeys` | 追加试点键 | 只放纯追加的字符串列表 |
| `ttl` | Redis key 过期 | 短会话 7d，长会话按业务定 |

## 五、checkpoint-v1 与滚动升级

### 5.1 为什么存储格式要打版本

Saver 的实现会演进：字段会增加、状态可能被外置、增量编码会引入。如果读方只认一种布局，灰度期间新旧实例同时读写同一张表必然读到一半就炸。`checkpoint-v1` 就是那根分界线：

- 老格式是"裸状态"，以 Java 对象流头 `0xACED` 开头；
- 新格式以 `VERSIONED_STATE_PREFIX = 1` 打头，状态体内带 `__spring_ai_alibaba_checkpoint_format__ = "checkpoint-v1"` 标记，并可携带 `externalValues` 引用表与 `runtimeData`。

读方据此分流：标记为 v1 但 Saver 还在兼容模式，直接抛异常而不是误解码；反之 v1 读方可以读老的裸 checkpoint，这是升级可行性的基础。

### 5.2 迁移路径

`PostgresSaver` 提供了显式的切换开关 `activateCheckpointV1Writes()`，注释说明它会"把该 schema 下所有已升级实例切到 checkpoint-v1，并隔离旧写入方"。结合运维文档，一次安全的滚动升级是四步：

1. 用新版 Saver 先初始化 schema（建表、补序列），这一步要在新版本写方上线之前完成；如果 schema 由 DBA 单独准备，应用实例改用 `CREATE_NONE`。
2. 老版本 schema 进入兼容模式，新实例先按"裸状态"格式写，先把新代码铺开。此阶段不要开外置、增量、任务 checkpoint 这些依赖 v1 的特性。
3. 把老读写方全部升级或排空，调用一次 `activateCheckpointV1Writes()`，数据库排空在途写入并置位栅栏，此后旧写方的写入被拒绝。
4. 打开外置与增量等需要 v1 的特性。全新安装默认就写 v1，此时调用激活只是为了加栅栏防旧客户端。

回退方向被刻意堵死：源码里有一句 `Cannot enter legacy mode after checkpoint-v1 writes or while blob deletion is enabled`——一旦写过 v1 或开了 blob 删除，就不能退回老格式，只能向前修。这条约束值得在发布流程里单独告诉值班同学。

`FileSystemSaver` 与 `MongoSaver` 的切换不是调方法，而是靠 `CheckpointCutover` 的标记：`PREFIX + "checkpoint-v1:legacy-source"`。目录里已有数据时它选择兼容，不会默默改写；要迁移就得显式准备新目录/新库再切流量。

### 5.3 与执行租约的关系

升级期间还有个细节：新版 PostgreSQL 实例即使特性开关不同，也会共享按线程的执行租约，同一线程的重叠执行会在加载状态、跑节点之前就失败。而在"裸状态写入"阶段，老二进制不获取这把租约，所以必须保证同一 threadId 在任意时刻只路由到一个版本的写方，否则两个实例会各自按自己的格式追加，后续解析必错。

### 5.4 读路径与恢复语义

写进去只是第一步，读回来时的语义同样需要约定：

- `getState(config)` 返回当前线程最新的 `StateSnapshot`，其中 `node()` 是最后执行完的节点，`next()` 是待派发的节点。
- `invoke(input, config.withResume())` 不重新从 START 跑，而是从 checkpoint 的 `nextNodeId` 继续；给 `resume` 传了值还会作为恢复输入合并进状态。
- `getStateHistory(config)` 拿到整条历史链；带 `HasVersions` 的 Saver 还能用 `versionsByThreadId`、`lastVersionByThreadId` 做时间旅行。
- 外置键的行为差异：只读元数据、列键、或恢复时不碰外置键，body 就不会被打开，这是外置能省 IO 的根本原因。一旦某段逻辑真的读了该键，`blobReader` 才按引用去 store 取字节并还原。
- 懒加载快照有租期。漂移很久的 `StateSnapshot` 若租约过期，再次读取可能失败，需要重新 `getState` 取一份新快照，而不是把旧快照长期挂在内存里。

还有一条容易被忽略：`Checkpoint.copyOf` 会生成新 id 并深拷贝状态，但沿用原 storage 元数据。分支、fork 这类操作在内部会用它派生子线程，此时父线程的历史不会被改动，两个线程各自持有独立的引用表，blob 只要未被 GC 就仍是共享的。

## 六、常见坑与最佳实践

1. 图与 Saver 用了不同的序列化器。现象是重启后 `messages` 变成 `LinkedHashMap`。做法：`StateSerializer` 实例只建一次，同时传给 `StateGraph` 和 Saver。
2. 忘了设 threadId。内存 Saver 下所有请求挤在默认线程；文件/数据库 Saver 下虽然分文件，但执行租约也失效。生产入口处就给每个会话一个稳定 threadId。
3. 状态里放不可反序列化的对象（非静态内部类、匿名类、无默认构造的类）。`SpringAIJacksonStateSerializer` 已经主动跳过这三类的类型标记，说明它们本来就读不回来，别硬塞。
4. checkpoint 无上限增长。用 `RunnableConfig.Builder.checkpointsNumRetained(...)` 设保留数，归档则按 `pruneArchivedThreads(retention, batchSize)` 定时清理。
5. 打开外置后换了 namespace。旧 checkpoint 的引用立刻失效，且无法修复，只能回滚配置。
6. 观察期没做就开 blob 删除。删掉之后 grace 期外的引用点会读不到 body。
7. 用 `CREATE_OR_REPLACE` 上线。它会重建表，等同于清空所有历史会话。
8. 序列化器升级不做灰度。新旧格式混写会让恢复随机失败，先让新代码能读旧格式，再切写入格式。
9. 多个 Saver 时直接调 `SaverConfig.get()`。它会抛 `Multiple savers configured`，应按业务条件从 `getAll()` 里选，或干脆一个场景只注册一个。
10. 把 `untrackedCheckpointKeys` 当缓存用。它的语义是"不持久化"，恢复后必须由调用方重新提供，否则节点拿到的是 null。


## 七、小结

状态序列化解决"怎么写进去、怎么读回来"，Checkpoint 持久化解决"写到哪里、怎么续跑"，而 `checkpoint-v1` 解决"版本迭代期间新旧实例怎么共存"。三者的边界很清楚：

- 序列化交给 `StateSerializer` 家族，生产默认 `SpringAIJacksonStateSerializer`，自定义时只扩展它的 `ObjectMapper`。
- Saver 按部署形态选：单机文件、多实例数据库、缓存场景 Redis、文档场景 Mongo，测试用内存。
- 大状态用 `externalizeCheckpointKeys` 外置、用增量键压写放大，但增量是优化不是语义，读方永远看完整状态。
- 升级按"初始化 schema → 铺新代码 → 激活 v1 → 开高级特性"四步走，激活后不可回退。

下一章进入流式响应与事件模型，届时这些 checkpoint 会在中断与恢复之间以事件形式暴露出来。

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第13章-Graph-Core进阶特性/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/java/spring-ai-alibaba/第15章-流式响应与事件模型/" class="chapter-nav__next">下一章 →</a>
</div>