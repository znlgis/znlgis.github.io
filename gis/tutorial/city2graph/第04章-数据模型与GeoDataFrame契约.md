---
layout: default
title: 第04章 数据模型与GeoDataFrame契约
---

# 第04章 数据模型与GeoDataFrame契约


> 本章导读：City2Graph 的所有函数都围绕一对 GeoDataFrame 展开，但"一对 GeoDataFrame"并不是随便两张表——节点表把索引当 ID，边表把两级 MultiIndex 当拓扑，几何列有方向语义，CRS 有单位约定。本章把这些隐形规则逐条写出来，并给出可运行的校验脚本。读完本章，你应该能独立判断一张表"能不能直接喂给 City2Graph"。

---

## 4.1 图对契约

### 4.1.1 契约的三个层次

"返回 `(nodes_gdf, edges_gdf)`"只是最外层的形状。完整的契约包含三个层次：

| 层次 | 内容 | 由谁保证 |
|------|------|---------|
| 形状层 | 两个位置参数，都是 GeoDataFrame（异构时是 dict） | 每个公开建图函数 |
| 结构层 | 节点表以索引为 ID，边表以两级 MultiIndex 为端点 | `base.py` 的校验与原语 |
| 语义层 | 几何类型、CRS 单位、方向性、属性列含义 | 各模块的文档与校验 |

三者缺一不可。只有形状对，转换会失败；结构对但语义错，结果会静默出错。

### 4.1.2 异构图的形态

同构时是两个 GeoDataFrame：

```python
nodes_gdf, edges_gdf = c2g.knn_graph(poi_gdf, k=5)
```

异构时是两个字典：

```python
nodes_dict, edges_dict = c2g.morphological_graph(buildings, segments, center, distance=500)

# nodes_dict 的键是节点类型名
print(list(nodes_dict))        # ['place', 'movement']

# edges_dict 的键是类型三元组
print(list(edges_dict))        # [('place', 'touched_to', 'place'), ...]
```

字典的键不是随意起的：节点类型名是一个字符串，边类型的键必须是三元组 `(源类型, 关系名, 目标类型)`。`validate_gdf` 会检查这两个约束，违反时抛 `TypeError`。

---

### 4.1.3 契约的历史演化

现在的契约不是一开始就定下来的，几个关键约束是逐步收紧的。

| 版本 | 变化 | 动机 |
|------|------|------|
| 0.2.0 | 加入 `keep_geom` 参数 | 让几何是否保留可选 |
| 0.4.0 | `gdf_to_pyg` 默认无向并开始校验边表 | 避免同一对端点出现两次 |
| 0.4.0 | 新增 `canonicalize_edges`、`symmetrize_edges` | 给用户处理双向边的手段 |
| 0.4.0 | 术语由 private/public 改为 place/movement | 与论文术语对齐 |
| 1.0.0 | `segments_to_graph` 默认 `multigraph=True` | 路段图天然存在平行边 |
| 1.0.0 | 移除旧的别名函数 | 稳定 API |
| 1.2.0 | 增加 `oneway_col` 与 `reversed` 列 | 支持有向路网 |

最值得注意的是 0.4.0 的"默认无向 + 校验"。在这之前，把 OSMnx 的双向边直接塞给 `gdf_to_pyg` 会生成一个每条边重复两次的图，训练时消息传递被重复计算，但不会报错。改成默认校验后，问题立刻暴露，代价是所有 OSMnx 用户都要多做一步。

1.0.0 的"默认多重图"是反向的取舍：宁可多一层索引，也不要在转换时静默丢掉合法的平行边。

### 4.1.4 契约的边界

契约只管"表与表之间的约定"，不管下面这些：

| 不管的事 | 由谁负责 |
|---------|---------|
| 数据本身的正确性 | 数据提供方 |
| 几何是否自相交 | `validate_gdf` 剔除，但不修复 |
| 属性列的语义 | 使用者 |
| 图的连通性 | 使用者（可用 `remove_isolated_components`） |
| 结果的统计显著性 | 分析者 |

理解这条边界很重要：校验通过只代表"结构合法"，不代表"数据合理"。一个完全断开的图、一堆随机坐标的点，都能通过 City2Graph 的校验。

---

## 4.2 节点表契约

### 4.2.1 索引即节点 ID

这是最基础也最容易出错的一条：**节点表的索引就是节点 ID**，没有单独的 `node_id` 列。

```python
import geopandas as gpd
from shapely.geometry import Point

# 正确：用索引表达 ID
nodes = gpd.GeoDataFrame(
    {"population": [100, 200]},
    geometry=[Point(0, 0), Point(100, 0)],
    index=gpd.pd.Index(["a", "b"], name="node_id"),
    crs="EPSG:3857",
)

# 错误：把 ID 放在普通列里
nodes_wrong = gpd.GeoDataFrame(
    {"node_id": ["a", "b"], "geometry": [Point(0, 0), Point(100, 0)]},
    crs="EPSG:3857",
)
```

第二种写法不会立刻报错，但转成 NetworkX 时节点 ID 会变成 `0`、`1`，`node_id` 只能作为普通属性保留。之后 `nx_to_gdf` 还原时，索引是 `0`、`1`，而不是 `a`、`b`。

### 4.2.2 索引名的作用

索引名不是装饰。`gdf_to_nx` 会把索引名写进元数据，`nx_to_gdf` 还原时再用它恢复。

```python
# 带名字的索引
nodes.index.name = "building_id"

G = c2g.gdf_to_nx(nodes, edges)
print(G.graph["node_index_names"])    # 记录索引名

back_nodes, back_edges = c2g.nx_to_gdf(G)
print(back_nodes.index.name)          # building_id
```

如果索引没有名字，还原时得到的索引名是 `None` 或被赋予默认名。对下游影响不大，但会让"往返一致"的断言失败。

### 4.2.3 多级索引

节点表也允许两级索引，用于表达"分层"的节点空间。`base.py` 提供了三个工具处理这种情况：

| 工具 | 作用 |
|------|------|
| `wrap_layer_ids(ids, layer)` | 把 ID 列表变成 `(layer, id)` 元组列表 |
| `wrap_layer_index(index, layer)` | 把 Index 变成两级 MultiIndex |
| `unwrap_layer_edge_index(index, names)` | 从边的 MultiIndex 中剥掉层标签 |

这套机制用于"同一批 ID 在不同图层里重复"的场景。比如街道路段和建筑可以使用相同的整数 ID，加了层标签之后两者就不会冲突。

```python
from city2graph.base import GeoDataProcessor

ids = [1, 2, 3]
wrapped = GeoDataProcessor.wrap_layer_ids(ids, "src")
print(wrapped)   # [('src', 1), ('src', 2), ('src', 3)]
```

### 4.2.4 几何语义

节点表的几何通常是点，但也允许其他类型：

| 节点来源 | 常见几何类型 | 说明 |
|---------|------------|------|
| POI | `Point` | 最典型 |
| 建筑 | `Polygon` | 用于面积计算 |
| 地块（镶嵌单元） | `Polygon` | 形态学图的 place 节点 |
| 街道段（作为节点时） | `LineString` | 对偶图的节点 |
| 交通站点 | `Point` | GTFS 图 |

转换到 NetworkX 时，点会用 `pos` 属性承载坐标；非点几何则用 `geometry` 属性保存原对象。`validate_nx` 要求每个节点至少有一个 `pos` 或 `geometry`，两者都没有就会报错。

### 4.2.5 属性列

节点表的非几何列会被当作普通属性带走。转换到 PyG 时，只有 `node_feature_cols` 指定的列会变成张量，其余列留在元数据里。

| 列类型 | 能否直接当 PyG 特征 | 处理方式 |
|--------|------------------|---------|
| 数值（int/float） | 能 | 直接转张量 |
| 布尔 | 能（转 0/1） | 建议显式转 int |
| 字符串 | 不能 | 独热编码或类别编码 |
| 日期时间 | 不能 | 拆成年月日或时间戳 |
| 几何 | 不能 | 由 `keep_geom` 单独处理 |
| 嵌套对象 | 不能 | 序列化或展开 |

### 4.2.6 用于构造空节点表

没有节点时，节点表也需要有正确的列结构。`base.py` 只提供了空**边**表的构造函数，节点表要自己建：

```python
import geopandas as gpd

empty_nodes = gpd.GeoDataFrame(
    {"node_type": []},
    geometry=[],
    crs="EPSG:3857",
)
```

注意 `crs` 必须给，否则后续与边表做 CRS 一致性校验时会失败（`validate_gdf` 会把空表排除在一致性检查之外，但转换过程仍需要 CRS）。

---

### 4.2.7 与外部主键的对齐

真实项目里，节点 ID 往往来自外部系统：建筑的 OSM ID、普查单元的行政区代码、站点的 GTFS `stop_id`。把这些值直接当索引有一个前提：**它们唯一且类型稳定**。

| 外部 ID 类型 | 适合当索引吗 | 注意事项 |
|-------------|------------|---------|
| 整数（如 OSM way id） | 适合 | 注意 int64 溢出，OSM 的 id 可能很大 |
| 字符串 UUID | 适合 | 大小写与前后空格要统一 |
| 行政区代码 | 适合 | 前导零必须保留为字符串，不能转 int |
| 复合编码（省+市+区） | 可以 | 建议拆成两级 MultiIndex |
| 浮点数 | 不适合 | 精度问题会导致匹配失败 |
| 递增序号 | 谨慎 | 数据更新后序号可能变，破坏可复现性 |

最常见的坑是"前导零"。行政区代码 `01001` 一旦被 pandas 读成整数就变成 `1001`，与另一份数据里的 `01001` 匹配不上。解决方式是读取时就指定 dtype：

```python
import pandas as pd

zones = pd.read_csv(
    "zones.csv",
    dtype={"zone_id": "string"},
).set_index("zone_id")
```

第二个坑是"同一实体多套 ID"。比如建筑既有 OSM id 又有 Overture id，两张表要连起来。推荐的模式是：以主键为索引，把另一套 ID 存成普通列，用列做连接。

```python
buildings = buildings.set_index("overture_id")
buildings["osm_id"] = buildings["osm_id"].astype("string")

joined = buildings.merge(osm_attrs, left_on="osm_id", right_index=True)
```

### 4.2.8 节点表的列顺序有意义吗

对 City2Graph 来说，列顺序只在两种情况下有意义：

| 场景 | 是否依赖列顺序 |
|------|--------------|
| 指定了 `node_feature_cols` | 是。张量列的顺序按这个列表 |
| 未指定特征列 | 否 |
| 转 NetworkX | 否，属性是字典 |
| 转 PyG 后重建 | 否，元数据记录列名 |

第一条在 GNN 里很关键：训练时的特征顺序必须与推理时一致，否则模型学到的权重对应错了列。所以 `node_feature_cols` 应该写成常量而不是临时列表。

```python
PLACE_FEATURES = ["area", "compactness", "floors"]
MOVE_FEATURES = ["length", "speed_kph"]

data = c2g.gdf_to_pyg(
    nodes_dict,
    edges_dict,
    node_feature_cols={"place": PLACE_FEATURES, "movement": MOVE_FEATURES},
)
```

把特征列表定义成模块级常量，训练脚本与推理脚本共用，就避免了顺序漂移。

---

## 4.3 边表契约

### 4.3.1 两级 MultiIndex

边表的核心约定：**索引的第一级是起点 ID，第二级是终点 ID。**

```python
import pandas as pd

index = pd.MultiIndex.from_tuples(
    [("a", "b"), ("b", "c")], names=["source", "target"]
)
```

为什么用索引而不是列？有三个原因：

1. **去重天然**。同一对端点只可能有一条边（多重图用第三级 key 扩展）。
2. **索引即拓扑**。转 NetworkX、转 PyG、做邻接矩阵，都直接读索引，不需要按列名查找。
3. **与 pandas 生态一致**。`edges.xs(node, level=0)` 能直接取出某节点的所有出边。

### 4.3.2 端点列的兼容识别

虽然索引是首选，库也兼容用列表达端点。`base.edge_endpoints` 按固定优先级依次尝试：

| 优先级 | 列名对 |
|--------|--------|
| 1 | `from_node_id` / `to_node_id` |
| 2 | `source_id` / `target_id` |
| 3 | `u` / `v` |
| 4 | `source` / `target` |

都没找到时，如果索引是至少两级的 MultiIndex，就取前两级；再不行则返回 `None`，表示"用几何推断端点"。

`identify_source_target_cols` 在此之上加了显式指定：

```python
from city2graph.base import identify_source_target_cols

u, v = identify_source_target_cols(edges, source_col="origin", target_col="dest")
```

显式指定时若列不存在，直接抛 `ValueError`，不会静默回退。这是推荐的做法：**生产代码显式指定，探索性代码才依赖自动推断**。

### 4.3.3 列与索引的优先级

`column_or_level` 的实现是"先看列，再看索引层级"：

```python
def column_or_level(df, name):
    if name in df.columns:
        return df[name].to_numpy()
    if isinstance(df.index, pd.MultiIndex) and name in df.index.names:
        return df.index.get_level_values(name)
    if df.index.name == name:
        return df.index.to_numpy()
    return None
```

因此如果边表既有 `source` 列又有名为 `source` 的索引层级，**列会胜出**。这种冲突很少见，但一旦出现，行为会与直觉不符。建议：不要把端点同时放在列和索引里。

### 4.3.4 三级索引与多重图

平行边用第三级索引表达：

```python
index = pd.MultiIndex.from_tuples(
    [("a", "b", 0), ("a", "b", 1)], names=["source", "target", "key"]
)
```

约定如下：

| 索引层级 | 含义 | 何时需要 |
|---------|------|---------|
| 2 级 | 单边 | 默认 |
| 3 级 | 多重边，第三级是 key | `multigraph=True` 或输入自带 key |

1.0.0 起 `segments_to_graph` 默认 `multigraph=True`，返回三级索引。理由是路段图里同一对交叉口之间可能有两条物理路段（比如平行的两条车道或主辅路），用两级索引会丢信息。

### 4.3.5 几何语义与方向

边的几何有一条容易忽略的约定：**几何的起点应当对应索引的起点。**

```python
edges = gpd.GeoDataFrame(
    {"weight": [1.0]},
    geometry=[LineString([(0, 0), (100, 0)])],   # 起点 (0,0) 对应 source
    index=pd.MultiIndex.from_tuples([("a", "b")], names=["source", "target"]),
    crs="EPSG:3857",
)
```

为什么重要？因为 `symmetrize_edges` 在补反向边时会把几何反转：

```python
from city2graph.utils import symmetrize_edges

sym = symmetrize_edges(edges)
print(sym.index.tolist())          # [('a', 'b'), ('b', 'a')]
print(sym.geometry.tolist())       # 第二条几何被 reverse
```

如果原始几何的起点与索引对不上，反转后的几何就指向错误的方向。

### 4.3.6 CRS 约定

边表与节点表必须同 CRS。`validate_gdf` 会调用 `ensure_crs_consistency` 检查，不一致时抛 `ValueError("All GeoDataFrames must have the same CRS")`。

空表被排除在一致性检查之外：

```python
non_empty_gdfs = [gdf for gdf in gdfs if gdf is not None and not gdf.empty]
if not non_empty_gdfs:
    return gdfs
```

这意味着"节点表有 CRS、边表是空表且无 CRS"是允许的，但"两张非空表的 CRS 不同"会失败。

---

### 4.3.7 边权重的命名约定

City2Graph 不强制边权重的列名，但不同模块有各自的默认习惯：

| 模块 | 默认权重列 | 说明 |
|------|-----------|------|
| 邻近图（KNN、Waxman 等） | `weight` | 距离值 |
| 形态学图 | `length` 或按关系而定 | `faced_to` 用垂直距离 |
| 交通图 | `travel_time_sec` | 服务加权平均时间 |
| OD 图 | 按 `weight_cols` 命名 | 用户可以传多个流量列 |

这种不一致不是设计缺陷——不同语义的权重本来就该有不同的名字。但它带来一个实际问题：**把多张图拼在一起时，权重列名对不上**。

三种处理方式：

```python
# 方式一：转换时显式指定权重列
G = c2g.gdf_to_nx(nodes, edges)
import networkx as nx
nx.shortest_path_length(G, source="a", target="b", weight="length")

# 方式二：统一改名为 weight
edges = edges.rename(columns={"travel_time_sec": "weight"})

# 方式三：保留原名，另加一列统一名
edges["weight"] = edges["travel_time_sec"]
```

方式二最简单，但会丢失语义。方式三不丢语义但多一列冗余。对教程与示例，推荐方式二；对生产代码，推荐方式一——显式传参最不容易出错。

还要注意单位。`weight` 是米还是秒，只能从上下文推断。跨模块拼接时建议在列名里带单位后缀（`length_m`、`time_s`），避免"把秒数当米数"这类错误。

### 4.3.8 空边表的正确构造

当没有任何边时，边表仍要有正确的列结构。`base.py` 提供了专门的构造函数：

```python
from city2graph.base import GeoDataProcessor

empty_edges = GeoDataProcessor.create_empty_edges_gdf(
    crs="EPSG:3857",
    from_col="from_node_id",
    to_col="to_node_id",
    extra_cols=["weight"],
)
print(list(empty_edges.columns))
```

文档给出的列顺序是 `[from_col, to_col, *extra_cols, 'geometry']`。注意它是**普通列**而不是 MultiIndex——这是空表的特殊形态，因为空 MultiIndex 无法表达层级名。

这带来一个不对称：非空边表用 MultiIndex 表达端点，空边表用列表达。下游代码如果要统一处理，需要判断：

```python
def endpoints(edges):
    if isinstance(edges.index, pd.MultiIndex) and edges.index.nlevels >= 2:
        return edges.index.get_level_values(0), edges.index.get_level_values(1)
    return edges.iloc[:, 0], edges.iloc[:, 1]
```

`base.edge_endpoints` 做的正是这件事，直接调用它比自己写判断更稳。

---

## 4.4 方向性与对称化

### 4.4.1 三种方向状态

一张边表在方向上可能处于三种状态：

| 状态 | 索引形态 | 语义 |
|------|---------|------|
| 有向 | 每行一个方向 | `(u, v)` 与 `(v, u)` 是两条独立的边 |
| 无向（规范） | 每个无序对恰好一行 | 只有 `(u, v)`，没有 `(v, u)` |
| 无向（对称） | 每个无序对两行 | `(u, v)` 与 `(v, u)` 同时存在 |

三种状态在不同环节被要求不同，这就是 `canonicalize_edges` 与 `symmetrize_edges` 存在的原因。

### 4.4.2 canonicalize_edges：折叠互反边

作用：把 `(u, v)` 与 `(v, u)` 折叠成同一个无序键。

```python
import geopandas as gpd
import pandas as pd
from shapely.geometry import LineString
from city2graph.utils import canonicalize_edges

index = pd.MultiIndex.from_tuples([(0, 1), (1, 0)], names=["u", "v"])
edges = gpd.GeoDataFrame(
    {"name": ["ab", "ba"]},
    geometry=[LineString([(0, 0), (1, 1)]), LineString([(1, 1), (0, 0)])],
    index=index,
    crs="EPSG:32633",
)

print(canonicalize_edges(edges).index.tolist())
print(canonicalize_edges(edges, duplicates="key").index.tolist())
```

文档给出的输出是 `[(0, 1)]` 与 `[(0, 1, 0), (0, 1, 1)]`。

`duplicates` 三种取值的差别：

| 取值 | 行为 | 结果 |
|------|------|------|
| `"first"`（默认） | 保留第一次出现的行，其余丢弃 | 每个无序对一行 |
| `"key"` | 全部保留，重新生成整数 key 层 | 三级索引的多重图 |
| `"error"` | 有重复就抛 `ValueError` | 强制调用方处理 |

几个细节：

- 只改索引值，**不改几何**。文档明确写了"geometries are NOT reversed"。
- 自环（`u == v`）原样返回。
- 索引层级名按位置保留：第 0 级即使值被交换过，名字也不变。
- 节点 ID 类型不可比较时（比如混用整数与字符串），退化为按首次出现顺序编码，结果确定但依赖输入顺序。

### 4.4.3 symmetrize_edges：补出反向边

作用与 `canonicalize_edges` 相反：为每条非自环边补一条反向行。

```python
from city2graph.utils import symmetrize_edges

sym = symmetrize_edges(edges)
print(sym.index.tolist())
```

行为要点：

| 要点 | 说明 |
|------|------|
| 只补缺失的反向 | 若 `(v, u)` 已存在则不重复添加 |
| 自环跳过 | 自环的反向就是自身 |
| 几何反转 | 反向行的几何是反转后的 |
| 幂等 | 连续调用两次结果相同 |
| 三级索引 | 反向行沿用原始行的 key |

第三条解释了 4.3.5 的几何约定：只有原始几何的起点与索引对得上，反转后的几何才有意义。

### 4.4.4 与 PyG 转换的关系

这两个函数最重要的用途是**满足 `gdf_to_pyg` 的无向校验**。

`gdf_to_pyg` 在 `directed=False`（默认）时要求：每条边 `(u, v)` 只能出现一次，不能同时有 `(u, v)` 与 `(v, u)`。违反时抛 `ValueError`，消息里会报告影响的无序对数量并提示两种解法。

```python
# 从 OSMnx 导出的边表通常同时有双向行
# 解法一：折叠成无向
clean = c2g.canonicalize_edges(osmnx_edges)

# 解法二：声明为有向
data = c2g.gdf_to_pyg(nodes, osmx_edges, directed=True)
```

而 `symmetrize_edges` 用于相反的场合：需要保证"从任意节点出发都能查到邻居"时。文档举的例子是 `edges.xs(node, level=0)`，它只查第一级，所以无向边必须对称化才能查到全部邻居。

| 你想要的 | 用哪个 | 之后能做什么 |
|---------|-------|------------|
| 无向 PyG 转换 | `canonicalize_edges` | `gdf_to_pyg(directed=False)` |
| 完整的邻居查询 | `symmetrize_edges` | `edges.xs(...)`、邻接遍历 |
| 保留双向语义 | 都不做 | `gdf_to_pyg(directed=True)` |

### 4.4.5 segments_to_graph 的 reversed 列

有向路网里还有一个额外机制：`segments_to_graph(directed=True, oneway_col="oneway")` 会把物理路段展开成有向边，并加一列 `reversed`。

| 列值 | 含义 |
|------|------|
| `False` | 这条边沿原始几何方向 |
| `True` | 这条边沿反方向，几何已被反转 |

它记录的是"这条有向边相对于源数据的方向"。做可视化或调试时按这一列区分，能立刻看出哪些边是展开出来的。

---

## 4.5 GeoDataFrame 与 NetworkX 的映射

### 4.5.1 节点映射

| GeoDataFrame | NetworkX 节点属性 | 说明 |
|-------------|-----------------|------|
| 索引值 | `_original_index` | 原 ID 保存在这里 |
| 节点编号 | 节点 ID 本身 | 被重排为 `0..n-1` |
| `geometry` | `geometry` | 原始几何对象 |
| 点坐标 | `pos` | `(x, y)` 元组 |
| 索引名 | `node_index_names`（图级） | 用于还原 |
| — | `node_type`（仅异构） | 节点类型 |

关键点：NetworkX 的节点 ID 不是原索引，而是重新编号后的整数。原索引在 `_original_index` 里。

### 4.5.2 边映射

| GeoDataFrame | NetworkX 边属性 | 说明 |
|-------------|---------------|------|
| 索引前两级 | 边的 `(u, v)` | 端点关系 |
| 索引第三级 | MultiGraph 的 key | 多重图 |
| 原索引 | `_original_edge_index` | 还原用 |
| `geometry` | `geometry` | 原始几何 |
| 其余列 | 同名属性 | 原样保留 |
| — | `edge_type`（仅异构） | 类型三元组 |

### 4.5.3 还原时的优先级

`nx_to_gdf` 重建边表时，优先用属性里的 `_original_edge_index`；没有则用 `(u, v)` 或 `(u, v, k)` 作为默认索引。

```python
# 摘自 _create_edge_records
original_indices.append(attrs.get("_original_edge_index", default_idx))
```

这解释了 3.3.6 提到的反模式：手工往图里加节点或边，新元素没有 `_original_index`，还原时索引会变成临时的 `(u, v)`，与原始 ID 体系脱节。

### 4.5.4 异构图的类型键

异构图的节点与边多两个属性：

| 属性 | 出现位置 | 取值 |
|------|---------|------|
| `node_type` | 节点属性 | 节点类型名字符串 |
| `edge_type` | 边属性 | `(源类型, 关系名, 目标类型)` 元组 |

还原时先按这两个属性分组，再对每组单独重建。这就是 `validate_nx` 强制检查它们的原因——缺了就无法分组。

### 4.5.5 几何缺失时的回退

如果边的属性里没有 `geometry`，但两个端点都有 `pos`，会构造一条直线：

```python
geom = attrs.get("geometry")
if geom is None and "pos" in graph.nodes[u] and "pos" in graph.nodes[v]:
    geom = LineString([graph.nodes[u]["pos"], graph.nodes[v]["pos"]])
```

这意味着 `keep_geom=False` 时，边不会丢，只是几何退化成直线。对于只需要拓扑的分析，这是可接受的代价。

---

### 4.5.6 一次 NetworkX 往返的列级对比

要真正理解映射，最好做一次逐列对比实验。

```python
import geopandas as gpd
import pandas as pd
from shapely.geometry import Point, LineString
import city2graph as c2g

nodes = gpd.GeoDataFrame(
    {"name": ["A", "B"], "pop": [10, 20]},
    geometry=[Point(0, 0), Point(100, 0)],
    index=pd.Index([101, 102], name="node_id"),
    crs="EPSG:3857",
)
edges = gpd.GeoDataFrame(
    {"weight": [1.5], "kind": ["road"]},
    geometry=[LineString([(0, 0), (100, 0)])],
    index=pd.MultiIndex.from_tuples([(101, 102)], names=["source", "target"]),
    crs="EPSG:3857",
)

G = c2g.gdf_to_nx(nodes, edges)
print("节点属性:", G.nodes(data=True))
print("边属性:", G.edges(data=True))
print("图元数据:", G.graph)

back_nodes, back_edges = c2g.nx_to_gdf(G)
print("节点索引:", back_nodes.index.tolist(), back_nodes.index.name)
print("节点列:", list(back_nodes.columns))
print("边索引:", back_edges.index.tolist(), back_edges.index.names)
print("边列:", list(back_edges.columns))
```

对照观察四个地方：

| 观察对象 | 去程 | 回程 | 结论 |
|---------|------|------|------|
| 节点 ID | 101/102 → 0/1 | 0/1 → 101/102 | 靠 `_original_index` 还原 |
| 节点属性 | `name`、`pop` | 同名保留 | 属性原样带走 |
| 边索引 | `(101, 102)` | `(101, 102)` | 靠 `_original_edge_index` |
| 边属性 | `weight`、`kind` | 同名保留 | 附加 `geometry` |

如果回程的索引名变成 `None`，说明元数据里没记录索引名——通常是输入索引本来就没名字。

### 4.5.7 多重图的 key 层

多重图的往返多一层 key：

```python
edges_multi = edges.copy()
edges_multi.index = pd.MultiIndex.from_tuples(
    [(101, 102, 0)], names=["source", "target", "key"]
)

G_multi = c2g.gdf_to_nx(nodes, edges_multi, multigraph=True)
print(type(G_multi).__name__)
print(G_multi.number_of_edges())

back_nodes, back_edges = c2g.nx_to_gdf(G_multi)
print(back_edges.index.nlevels)
```

要点：

| 项目 | 行为 |
|------|------|
| 图类型 | `multigraph=True` 时返回 `MultiGraph` |
| key 层 | 由第三级索引提供；没提供时自动生成 |
| 还原 | 保留三级索引 |
| 简单图误用 | 传了三级索引但 `multigraph=False`，会丢平行边 |

最后一行是实务中的常见错误：数据结构是多重图，但转换时忘了开 `multigraph`，结果平行边被合并，且没有任何警告。

---

### 4.5.8 异构图的往返

异构图的往返比同构复杂，因为要多一层类型分组。

```python
import geopandas as gpd
import pandas as pd
from shapely.geometry import Point, LineString
import city2graph as c2g

buildings = gpd.GeoDataFrame(
    {"height": [12.0]},
    geometry=[Point(0, 0)],
    index=pd.Index(["b1"], name="building_id"),
    crs="EPSG:3857",
)
streets = gpd.GeoDataFrame(
    {"length": [50.0]},
    geometry=[Point(100, 0)],
    index=pd.Index(["s1"], name="street_id"),
    crs="EPSG:3857",
)
links = gpd.GeoDataFrame(
    geometry=[LineString([(0, 0), (100, 0)])],
    index=pd.MultiIndex.from_tuples([("b1", "s1")], names=["building_id", "street_id"]),
    crs="EPSG:3857",
)

nodes_dict = {"building": buildings, "street": streets}
edges_dict = {("building", "connects_to", "street"): links}

H = c2g.gdf_to_nx(nodes_dict, edges_dict)
print(H.nodes(data=True))
print(H.edges(data=True))

back_nodes, back_edges = c2g.nx_to_gdf(H)
print(list(back_nodes), list(back_edges))
```

文档给出的输出显示：两个来自不同类型的节点被编成 `0` 与 `1`，各自带 `node_type` 与 `_original_index`；边带 `edge_type` 三元组。

往返时按 `node_type` 与 `edge_type` 分组，每组单独还原。这意味着：

| 观察点 | 期望 |
|--------|------|
| 节点字典键 | 与输入相同 |
| 边字典键 | 与输入相同 |
| 各类型内的索引名 | 与输入相同 |
| 各类型内的属性列 | 与输入相同 |

如果还原后少了一个类型，通常是该类型没有任何节点或边——空类型在转换时会被跳过。

### 4.5.9 与外部图的互操作

把外部库建的图交给 City2Graph 时，有两种路径：

| 来源 | 推荐路径 | 说明 |
|------|---------|------|
| OSMnx `MultiDiGraph` | `nx_to_gdf` | 先转图对，再交给形态学函数 |
| 手工构建的 NetworkX 图 | `nx_to_gdf` | 需要满足 `validate_nx` 的检查 |
| PyG 的 `Data` | `pyg_to_gdf` | 需要元数据完整 |
| 其他库的图对象 | 先转 NetworkX | 没有直接适配层 |

以 OSMnx 为例，转换前要注意两件事：

1. OSMnx 的节点属性是 `x`、`y` 而不是 `pos`。`validate_nx` 会自动补 `pos`，但只补有 `x` 与 `y` 的节点。
2. OSMnx 的 `MultiDiGraph` 通常每条路有两个方向，转成图对后是双向边表，直接送 `gdf_to_pyg` 会触发校验。

```python
import osmnx as ox
import city2graph as c2g

G = ox.graph_from_place("Liverpool, UK", network_type="walk")
nodes_gdf, edges_gdf = c2g.nx_to_gdf(G)

# 先折叠成无向，再转 PyG
clean = c2g.canonicalize_edges(edges_gdf)
data = c2g.gdf_to_pyg(nodes_gdf, clean)
```

注意 `osmnx` 不在 City2Graph 的运行时依赖里（1.0.0 起移到 `dev` 组），用之前需要自己装。

---

## 4.6 GeoDataFrame 与 PyG 的映射

### 4.6.1 节点与索引

PyG 的节点索引固定为 `0..n-1`，与 GeoDataFrame 索引的对应关系存在元数据里：

| GeoDataFrame | PyG | 元数据 |
|-------------|-----|--------|
| 索引 | `x` 的行序 | `node_mappings` 记录 `原 ID -> 新索引` |
| 特征列 | `x` 张量 | `node_feature_cols` 记录列名与顺序 |
| 标签列 | `y` 张量 | `node_label_cols` |
| 几何 | 不直接进张量 | `node_geometries` 存 WKB |

`node_mappings` 是还原的关键。没有它，`pyg_to_gdf` 无法知道第 0 行对应哪个原始 ID。

### 4.6.2 边索引与方向

| 状态 | `edge_index` 形状 | 含义 |
|------|------------------|------|
| 有向 | `[2, E]` | 每条边一行 |
| 无向（默认） | `[2, 2E]` | 补了反向边 |

无向模式下 `edge_index` 会翻倍。做自定义边特征时要注意 `edge_attr` 也要同步翻倍，否则形状对不上。

### 4.6.3 几何的两条路径

`keep_geom` 决定了几何怎么走：

| `keep_geom` | 转换时 | 重建时 |
|------------|-------|--------|
| `True`（默认） | 几何序列化为 WKB 存元数据 | 用原始几何还原 |
| `False` | 不存几何 | 用节点坐标构造直线 |

代价与收益：

| 选项 | 内存 | 精度 | 适用 |
|------|------|------|------|
| `True` | 高（几何占大头） | 完全一致 | 需要制图、需要精确距离 |
| `False` | 低 | 直线近似 | 只做 GNN 训练、不关心几何 |

超过一定规模后，`keep_geom=True` 的内存开销会非常可观。1.0.0 的变更日志提到把几何序列化改为向量化操作，就是为了缓解这一点。

### 4.6.4 特征列的选择

`node_feature_cols` 支持两种写法：

```python
# 同构：直接给列名列表
data = c2g.gdf_to_pyg(nodes, edges, node_feature_cols=["area", "height"])

# 异构：按节点类型分别给
data = c2g.gdf_to_pyg(
    nodes_dict,
    edges_dict,
    node_feature_cols={"place": ["area"], "movement": ["length"]},
)
```

不指定的列不会进张量，但会以属性的形式保留在元数据里，重建时能还原。

---

### 4.6.5 特征预处理的责任边界

City2Graph 不做特征工程。`gdf_to_pyg` 只负责"把数值列搬进张量"，归一化、编码、缺失值填充都要自己做。

| 预处理 | 谁做 | 典型做法 |
|--------|------|---------|
| 数值归一化 | 用户 | z-score 或 min-max |
| 类别编码 | 用户 | `astype("category").cat.codes` |
| 缺失值填充 | 用户 | 中位数、0 或掩码列 |
| 几何特征提取 | 用户 | 面积、周长、紧凑度 |
| 拓扑特征 | 用户 | 度、聚类系数（在建图之后算） |
| 张量化 | City2Graph | `gdf_to_pyg` |

缺失值是最容易出问题的一项。`gdf_to_pyg` 遇到 `NaN` 会原样写进张量，不会报错，但后续模型训练时梯度会变成 `NaN`，排查起来很费时间。

```python
import numpy as np

cols = ["area", "floors"]
print(nodes[cols].isna().sum())

nodes["floors"] = nodes["floors"].fillna(nodes["floors"].median())
```

建议在转换前固定跑一遍检查：

```python
def assert_no_nan(gdf, cols):
    bad = gdf[cols].isna().sum()
    bad = bad[bad > 0]
    if len(bad):
        raise ValueError(f"特征列存在缺失值: {bad.to_dict()}")
```

### 4.6.6 张量精度与设备

三处与精度、设备相关：

| 参数 | 取值 | 影响 |
|------|------|------|
| `dtype` | `torch.float32` / `float64` | 特征与标签的精度 |
| `device` | `"cpu"` / `"cuda"` / `torch.device` | 张量放在哪 |
| `keep_geom` | `True` / `False` | 几何是否序列化进元数据 |

`dtype` 默认值由 PyG 的惯例决定（`float32`）。如果坐标数值很大（比如 Web 墨卡托的百万级坐标），`float32` 的精度可能不够，建议先把坐标平移到局部原点或归一化。

`device` 不指定时自动选 CUDA（若可用），这在多卡机器上可能不是你想要的卡。生产代码建议显式指定。

`keep_geom` 与精度无关，但会显著影响内存。一个粗略的数量级：百万级节点的图，几何序列化可能占几百 MB 到数 GB，而纯张量只要几十 MB。

---

### 4.6.7 边特征的映射

节点特征讲得多，边特征容易被忽略。`edge_feature_cols` 的规则与节点一致，但有几个额外注意点。

```python
data = c2g.gdf_to_pyg(
    nodes,
    edges,
    node_feature_cols=["pop"],
    edge_feature_cols=["weight", "length"],
)
```

| 注意点 | 说明 |
|--------|------|
| 列必须存在 | 缺列时报错（1.1.0 修复过对齐问题） |
| 必须数值 | 字符串列会失败 |
| 顺序固定 | 按列表顺序进张量 |
| 与 `edge_index` 对齐 | 无向模式下边数翻倍，边特征也要对应 |

最后一条最隐蔽。`directed=False` 时 `edge_index` 是 `[2, 2E]`，如果 `edge_attr` 还是 `[E, F]`，形状就对不上。库在内部会处理这个问题，但你自己构造边特征时要注意。

```python
if is_torch_available():
    data = c2g.gdf_to_pyg(nodes, edges, edge_feature_cols=["weight"])
    print(data.edge_index.shape)   # [2, 2E]
    print(data.edge_attr.shape)    # [2E, 1]
```

### 4.6.8 标签与监督学习

`node_label_cols` 用于监督学习，输出到 `y`：

```python
data = c2g.gdf_to_pyg(
    nodes,
    edges,
    node_feature_cols=["pop"],
    node_label_cols=["class_id"],
)
print(data.y)
```

注意：

| 项目 | 说明 |
|------|------|
| 标签必须是数值 | 类别需要先编码成整数 |
| 训练/测试划分 | 库不提供，需自己按索引划分 |
| 掩码 | 库不生成 `train_mask` / `test_mask`，需要自己加 |

如果要做节点分类，标准做法是转换后按原始索引生成掩码：

```python
import numpy as np

n = data.num_nodes
perm = np.random.default_rng(0).permutation(n)
train_idx = perm[: int(0.8 * n)]
test_idx = perm[int(0.8 * n) :]

data.train_mask = np.zeros(n, dtype=bool)
data.train_mask[train_idx] = True
data.test_mask = np.zeros(n, dtype=bool)
data.test_mask[test_idx] = True
```

注意掩码是按 PyG 的节点序号（`0..n-1`）而不是原始索引，这与 4.6.1 的映射一致。

---

## 4.7 校验规则汇总

### 4.7.1 输入校验

| 校验项 | 触发条件 | 结果 |
|--------|---------|------|
| 类型必须匹配 | 节点是 GeoDataFrame 但边是 dict | `TypeError` |
| 边索引至少两级 | 边表只有单层索引 | 端点识别失败或转换报错 |
| 节点类型键必须是字符串 | 异构节点字典键不是 str | `TypeError` |
| 边类型键必须是三元组 | 异构边字典键不是 3 元组 | `TypeError` |
| CRS 必须一致 | 两张非空表 CRS 不同 | `ValueError` |
| 几何必须有效 | 自相交、空几何 | 行被剔除 + 日志警告 |

### 4.7.2 NetworkX 校验

| 校验项 | 触发条件 | 结果 |
|--------|---------|------|
| 是 NetworkX 图 | 传了别的对象 | `TypeError` |
| 有节点 | 空图 | `ValueError` |
| 有边 | 无边图 | `ValueError` |
| 有元数据字典 | `graph.graph` 不是 dict | `ValueError` |
| 有 `is_hetero` 与 `crs` | 缺键 | `ValueError` |
| 节点有 `pos` 或 `geometry` | 都没有 | `ValueError` |
| 异构节点有 `node_type` | 缺属性 | `ValueError` |
| 异构边有 `edge_type` | 缺属性 | `ValueError` |

### 4.7.3 一张自检清单

把本章内容压缩成可以照着做的检查项：

| 序号 | 检查 | 命令或写法 |
|------|------|-----------|
| 1 | 节点表索引有名字 | `nodes.index.name` |
| 2 | 节点表与边表 CRS 相同 | `nodes.crs == edges.crs` |
| 3 | 边表索引是两级以上 MultiIndex | `edges.index.nlevels >= 2` |
| 4 | 边表索引层级有语义名 | `edges.index.names` |
| 5 | 几何起点与索引起点一致 | 抽查前几行 |
| 6 | 无自环（除非有意为之） | `(edges.index.get_level_values(0) != edges.index.get_level_values(1)).all()` |
| 7 | 无重复无序对 | `canonicalize_edges(edges, duplicates="error")` |
| 8 | 几何类型符合预期 | `edges.geometry.type.value_counts()` |
| 9 | 特征列全为数值 | `nodes[cols].dtypes` |
| 10 | 空表保留列结构 | 用 `create_empty_edges_gdf` |

```python
def check_graph_pair(nodes, edges) -> list[str]:
    """Return a list of contract violations."""
    problems = []
    if nodes.crs is None or edges.crs is None:
        problems.append("缺少 CRS")
    elif nodes.crs != edges.crs:
        problems.append(f"CRS 不一致: {nodes.crs} vs {edges.crs}")
    if edges.index.nlevels < 2:
        problems.append("边表索引少于两级")
    if any(name is None for name in edges.index.names):
        problems.append("边表索引存在未命名层级")
    if len(edges) and (
        edges.index.get_level_values(0) == edges.index.get_level_values(1)
    ).any():
        problems.append("存在自环")
    return problems


print(check_graph_pair(nodes, edges))
```

把这段函数放进项目的测试里，能提前拦住绝大部分转换失败。

---

### 4.7.4 契约如何影响下游分析

本章的规则看起来琐碎，但它们直接决定下游分析对不对。举三个具体例子。

**例子一：CRS 影响距离度量。**

```python
# 用 4326 直接算 KNN，距离单位是"度"
nodes_deg, edges_deg = c2g.knn_graph(poi_gdf_4326, k=5)
print(edges_deg["weight"].describe())

# 投影后再算，单位是米
poi_m = poi_gdf_4326.to_crs(3857)
nodes_m, edges_m = c2g.knn_graph(poi_m, k=5)
print(edges_m["weight"].describe())
```

更隐蔽的是：KNN 的**邻居选择**在两种 CRS 下可能不同。经纬度在高纬度地区会被压扁，导致选出的邻居与真实距离不符。

**例子二：方向性影响可达性。**

用 `symmetrize_edges` 补过反向边的图，做最短路时两个方向长度相同；没补过的图，从 B 到 A 可能无路可走。

```python
import networkx as nx

G = c2g.gdf_to_nx(nodes, edges, directed=True)
print(nx.has_path(G, "a", "b"), nx.has_path(G, "b", "a"))
```

**例子三：索引缺失影响还原。**

如果边表的两级索引没有名字，`gdf_to_nx` 记录的是 `[None, None]`，还原后索引名仍是 `None`。之后你想 `edges.index.get_level_values("source")` 就会报错。

这三个例子说明：契约不是形式主义，它是下游所有分析的前提。

### 4.7.5 契约在团队协作中的价值

多人项目里，契约的最大价值是让"接口"明确。

| 场景 | 没有契约 | 有契约 |
|------|---------|--------|
| A 把图交给 B 做分析 | B 要读 A 的代码才知道列含义 | 按本章清单检查即可 |
| 换一个人接手 | 需要重新摸清数据形态 | 跑自检脚本 |
| 数据源更换 | 静默出错 | 校验阶段失败 |
| 复现旧结果 | 依赖当时的环境与数据 | 契约加锁文件保证一致 |

建议把 4.7.3 的自检函数放进项目的 `conftest.py` 或测试工具模块，在所有涉及图对的测试里调用。

---

### 4.7.6 与 GTFS 表结构的差异

GTFS 是另一套契约，与图对完全不同，混用时容易混淆。

| 维度 | 图对（GeoDataFrame） | GTFS（DuckDB 表） |
|------|--------------------|------------------|
| 节点 ID | 索引 | `stop_id` 列 |
| 边 | 两级 MultiIndex | `stop_times` 表的相邻行 |
| 几何 | `geometry` 列 | 由 `stop_lat`/`stop_lon` 生成 |
| 方向 | 索引顺序 | `trip_id` + `stop_sequence` |
| 时间 | 无 | `arrival_time`、`departure_time` |
| 容器 | 内存 GeoDataFrame | 内存 DuckDB 连接 |

转换发生在 `travel_summary_graph`：它读 GTFS 表，输出图对。也就是说，**GTFS 的契约在进入图对之前必须被翻译一次**。

```python
con = c2g.load_gtfs("feed.zip")
nodes, edges = c2g.travel_summary_graph(con)

print(nodes.index.name)          # 站点索引
print(edges.index.nlevels)       # 2
print("travel_time_sec" in edges.columns)
```

翻译过程中会丢弃一些 GTFS 信息：

| 丢弃的信息 | 原因 |
|-----------|------|
| 逐站时刻表 | 图对只保留聚合值 |
| `trip_id` | 边是站点对，不是具体班次 |
| 服务日历 | 已被 `calendar_start`/`calendar_end` 过滤 |
| 线路信息 | 需要时另表连接 |

理解这一点能避免一个常见误解：**站点图不是时刻表**。它只告诉你"两个站之间平均要多久、有多少班次"，不告诉你"下一班几点"。

### 4.7.7 契约与文件格式

图对最终要落盘。三种格式的兼容性：

| 格式 | 能存 MultiIndex 吗 | 推荐度 |
|------|-----------------|--------|
| GeoJSON | 不能，索引会丢失 | 低（只适合临时检查） |
| GeoPackage | 能存列，索引会变成普通列 | 中 |
| GeoParquet | 能存索引与几何 | 高 |

GeoParquet 是推荐的持久化格式，但它仍有坑：

```python
# 写入
nodes.to_parquet("nodes.parquet")
edges.to_parquet("edges.parquet")

# 读回
nodes2 = gpd.read_parquet("nodes.parquet")
edges2 = gpd.read_parquet("edges.parquet")
print(edges2.index.nlevels)
```

如果读回的索引层级数不对，说明写入时 MultiIndex 被展开成了列。修复办法是读回后显式重建：

```python
edges2 = edges2.set_index(["source", "target"])
```

这也是为什么建议在项目里定义一对 `save_graph_pair` / `load_graph_pair` 函数，把索引重建逻辑封装起来。

---

## 4.8 常见错误对照

| 错误写法 | 现象 | 修正 |
|---------|------|------|
| 把 ID 放普通列 | 转换后节点 ID 变成 0..n-1 | 用 `set_index` 设成索引 |
| 边表单层索引 + 无端点列 | `Could not identify source and target...` | 构造两级 MultiIndex |
| 端点同时在列与索引 | 取的列而非索引，结果与预期不符 | 只保留一种表达 |
| 双向边直接转 PyG | `ValueError` 提示重复无序对 | `canonicalize_edges` 或 `directed=True` |
| 手工加节点到转换后的图 | 还原时索引错位 | 不要手工改转换结果 |
| 几何起点与索引对不上 | 反向边的几何方向错 | 构造时保证一致 |
| 用 4326 算长度 | 长度数值极小 | 先 `to_crs` 到米制 |
| 特征列含字符串 | 张量构造报错 | 先编码成数值 |

---

### 4.8.1 更完整的错误对照表

| 错误写法 | 现象 | 根因 | 修正 |
|---------|------|------|------|
| 索引是浮点数 | 匹配不上、去重异常 | 浮点精度 | 转成字符串或整数 |
| 索引有重复值 | 节点数比预期少 | 索引不唯一 | `reset_index` 后查重 |
| 边表索引顺序反了 | 有向图方向全错 | 构造时 `(v, u)` 写反 | 检查 `MultiIndex.from_tuples` |
| 几何与索引不同源 | 反转边后方向乱 | 几何来自另一份数据 | 用同一份数据的坐标构造 |
| CRS 设为 `None` | 距离计算报错或静默出错 | 缺 CRS | 显式 `set_crs` |
| 用 `set_crs` 代替 `to_crs` | 坐标数值没变但 CRS 变了 | 误用 API | 需要重投影时用 `to_crs` |
| 特征列含 `NaN` | 训练时梯度为 NaN | 未处理缺失 | 填充或加掩码 |
| 张量列顺序不稳定 | 模型效果忽好忽坏 | 特征列表每次重建 | 定义模块级常量 |
| 空边表用 MultiIndex | 下游判断分支出错 | 空表形态特殊 | 用 `create_empty_edges_gdf` |
| 手工加节点 | 还原后索引错位 | 缺 `_original_index` | 重建图而不是补节点 |

### 4.8.2 调试建议

遇到"转换结果不对"时，按下面的顺序排查，命中率最高：

1. **打印输入**：`type`、`index.nlevels`、`index.names`、`crs`、`geometry.type.value_counts()`。
2. **打印中间结果**：`gdf_to_nx` 之后看 `G.graph` 与几个节点的属性。
3. **打印还原结果**：`nx_to_gdf` 之后对比索引与列。
4. **定位差异**：用 `assert_frame_equal` 找出第一处不同。

```python
import pandas as pd

pd.testing.assert_frame_equal(
    nodes.sort_index(),
    back_nodes.sort_index(),
    check_like=True,
)
```

`check_like=True` 忽略列顺序，适合跨表示比较。第一次失败时，pandas 会打印出具体哪一列、哪一行不同，通常一眼就能看出问题。

---

## 4.9 本章小结

- 图对契约分三层：形状、结构、语义。只有形状对不足以保证可用。
- 节点表以索引为 ID，索引名会随元数据往返。
- 边表以两级 MultiIndex 为拓扑，第三级表示多重图的 key。
- 端点也可以放在列里，识别优先级是 `from/to` → `source/target` → `u/v` → `source/target`；列优先于索引。
- 边的几何起点应与索引起点一致，否则对称化后方向会错。
- `canonicalize_edges` 折叠互反边，`symmetrize_edges` 补出反向边，二者互为逆操作。
- `gdf_to_pyg(directed=False)` 要求无向边已规范化；从 OSMnx 来的数据几乎都需要先处理。
- 转换到 NetworkX 会重排节点编号，原 ID 存在 `_original_index`；不要手工往转换后的图里加元素。
- `keep_geom` 控制几何是否进元数据，是内存与精度的取舍开关。
- 4.7.3 的自检脚本建议直接放进项目测试。
- 契约的边界是"结构合法"，不保证"数据合理"；连通性、几何质量、属性语义都要使用者自己把关。
- 持久化优先用 GeoParquet，GeoJSON 会丢索引；读回后要显式校验索引层级是否完整。
- 与合作方交换图数据时，最省事的做法是同时给出本章速查表与一份样例 GeoDataFrame。
- 后续章节的示例都默认输入已满足本章契约；若你自己的数据不满足，先按 4.7.3 修正，再进入建图。
- 本章的规则不是 City2Graph 独创，而是 GeoPandas、NetworkX、PyG 三者交汇处的公共约定；理解它们之后，脱离这个库写代码也不会踩同样的坑。

---

### 4.9.1 一页速查

把本章内容压缩成一页，方便写代码时对着看。

```text
节点表
  索引            = 节点 ID（唯一、类型稳定）
  索引名          = 会被元数据记住，建议显式命名
  geometry        = Point / Polygon / LineString 均可
  CRS             = 与边表一致；距离计算前投影到米制
  属性列          = 数值列可作 PyG 特征，其余保留

边表
  索引前两级      = (source, target)
  索引第三级      = key（多重图）
  索引层级名      = 语义名，建议 source/target
  geometry        = 起点对应 source
  权重列          = 各模块不同（weight / length / travel_time_sec）
  CRS             = 与节点表一致

方向性
  有向            = (u,v) 与 (v,u) 都是独立边
  无向规范        = 每个无序对一行  ← canonicalize_edges
  无向对称        = 每个无序对两行  ← symmetrize_edges
  PyG 默认        = 要求无向规范

往返
  gdf → nx        = 节点重编号 0..n-1，原 ID 存 _original_index
  nx  → gdf       = 优先用 _original_index 还原
  gdf → pyg       = 节点重编号，原 ID 存 node_mappings
  pyg → gdf       = keep_geom 决定几何精度

校验
  validate_gdf    = 剔无效几何、检查 CRS 一致
  validate_nx     = 检查节点/边/元数据/类型属性
```

这张速查可以直接放在项目 README 里。团队里每个人按它构造数据，能省掉大量"为什么转换失败"的沟通。

### 4.9.2 三个必须记住的结论

如果本章只能记住三句话，应该是这三句：

1. **索引就是 ID，MultiIndex 就是拓扑。** 所有转换的秘密都在这里。
2. **无向边在进 PyG 之前必须先规范化。** 默认 `directed=False` 会校验，OSMnx 数据几乎都要过一遍 `canonicalize_edges`。
3. **几何起点要与索引起点一致。** 否则对称化与有向展开都会出错。

其余细节都可以查文档，但这三条错了会让结果静默失真。

---

## 4.10 延伸阅读

- 下一章：[第05章 数据获取与Overture Maps](https://znlgis.github.io/gis/tutorial/city2graph/第05章-数据获取与OvertureMaps/)，讲如何把这些表从真实数据源里造出来。
- 源码：`city2graph/base.py` 的 `GeoDataProcessor` 与 `GraphMetadata`
- 源码：`city2graph/utils/conversion.py` 的 `gdf_to_nx`、`nx_to_gdf`
- 源码：`city2graph/utils/topology.py` 的 `canonicalize_edges`、`symmetrize_edges`
- 官方 API：[Graph conversion](https://city2graph.net/latest/api/graph.html)、[Utils](https://city2graph.net/latest/api/utils.html)

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第03章-核心架构与设计理念/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第05章-数据获取与OvertureMaps/" class="chapter-nav__next">下一章 →</a>
</div>
