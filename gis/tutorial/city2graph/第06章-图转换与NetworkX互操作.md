---
layout: default
title: 第06章 图转换与NetworkX互操作
---

# 第06章 图转换与NetworkX互操作

> 本章导读：City2Graph 的一切分析都建立在「节点表 + 边表」这一对 GeoDataFrame 之上，而真正的图算法运行在 NetworkX、rustworkx 或 PyTorch Geometric 的对象里。转换层（conversion）负责把表变成图、把图变回表，并在 `graph.graph` 中写入足够的元数据，使往返尽可能无损。理解这一层的存储约定，是后面所有建图函数（形态学图、邻近图、街道网络图）能正确落地的前提。本章以 `city2graph/utils/conversion.py` 与 `city2graph/base.py` 的实现为准，逐条说明参数、返回值与内部约定。

---

## 6.1 转换层在整体架构中的位置

### 6.1.1 表是唯一真相，图对象是视图

City2Graph 的所有建图函数（`morphological_graph`、`knn_graph`、`segments_to_graph` 等）都返回同一种结构：一个节点字典和一个边字典，值是 GeoDataFrame。这样做的好处是几何、属性、CRS、索引全都留在 pandas/GeoPandas 生态里，便于检查、过滤、落盘。但图算法需要的不是表，而是邻接结构。转换层就是这两者之间的桥。

| 模块 | 文件 | 主要入口 | 目标对象 |
| --- | --- | --- | --- |
| NetworkX 转换 | `city2graph/utils/conversion.py` | `gdf_to_nx`、`nx_to_gdf` | `nx.Graph` / `nx.DiGraph` / `nx.MultiGraph` / `nx.MultiDiGraph` |
| rustworkx 转换 | `city2graph/utils/conversion.py` | `nx_to_rx`、`rx_to_nx` | `rx.PyGraph` / `rx.PyDiGraph` |
| PyG 转换 | `city2graph/graph.py` | `gdf_to_pyg`、`pyg_to_gdf`、`pyg_to_nx`、`nx_to_pyg` | `torch_geometric.data.Data` / `HeteroData` |

这三组转换共享同一套「表契约」和同一套元数据类 `GraphMetadata`（定义在 `city2graph/base.py`），因此可以链式组合：GeoDataFrame → NetworkX → PyG → GeoDataFrame，或者 NetworkX → rustworkx → NetworkX。

### 6.1.2 版本与依赖前提

`city2graph` 1.2.0 的依赖声明中，NetworkX 要求 `>=2.8`，rustworkx 要求 `>=0.17.1`，PyTorch Geometric 属于可选依赖（`cpu` / `cu126` / `cu128` / `cu130` / `cu132` 等 extras）。也就是说 NetworkX 和 rustworkx 是必装项，PyG 只有显式安装后 `graph.py` 的转换函数才可用。第 7 章会详细讨论 PyG 的安装与可用性检测。

### 6.1.3 本章覆盖范围

本章只讨论 NetworkX 与 rustworkx 这一侧；PyG 的 `gdf_to_pyg` 系列留到第 7 章。但两章共享的元数据字段（`node_mappings`、`edge_index_names` 等）在本章会先给出总表，第 7 章再展开它们的张量语义。

---

## 6.2 输入契约：节点表与边表长什么样

转换函数不是「什么都能吃」的宽松接口，它有明确的形状要求。理解这些要求，比记住参数名更重要。

### 6.2.1 节点表（nodes GeoDataFrame）

| 要求 | 说明 | 违反后的行为 |
| --- | --- | --- |
| 必须是 `GeoDataFrame` | 传普通 `DataFrame` 会被拒绝 | `TypeError: Input must be a GeoDataFrame` |
| 索引即节点 ID | 索引值写入 `_original_index`，用于反转换时还原 | 无索引名时元数据记录为 `index` |
| 几何列必须存在且有效 | 空几何、无效几何会被 `validate_gdf` 过滤掉并打 warning | 行数可能变少 |
| 几何类型不限制 | Point 当然可以；Polygon / LineString 也行，节点位置取**质心** | 多边形节点的 `pos` 是质心而非某顶点 |
| 允许 `MultiIndex` | 多级索引会被记录成 `node_index_names`，反转换时重建 | 无 |
| 允许为空 | `allow_empty=True`，空表会得到 0 个节点的图 | 无 |

节点表的属性列会被原样搬进图节点属性。数值列、字符串列、布尔列都保留原类型（NetworkX 属性是 Python 对象，不做 dtype 转换）。

### 6.2.2 边表（edges GeoDataFrame）

边表最关键的是索引：它必须（最好）是一个两级或三级的 `MultiIndex`。

| 索引形态 | 含义 | 转换结果 |
| --- | --- | --- |
| `(source, target)` 两级 | 普通边；每对节点最多一条 | 简单图 / 有向简单图 |
| `(source, target, key)` 三级 | 多重边；key 区分平行边 | `MultiGraph` / `MultiDiGraph`，key 被保留 |
| 单一 `Index`（非 MultiIndex） | 没有显式端点信息 | 同构转换退回按坐标匹配端点；异构转换直接报警告并丢边 |

几何方面，边表通常是 `LineString`，但 `gdf_to_nx` 对「没有几何」的边表有专门处理路径（详见 6.5 节）：只要索引是两级 `MultiIndex`，就能按索引连边。

### 6.2.3 异构图的双字典结构

异构图的输入是两个字典：

```python
nodes = {"building": buildings_gdf, "street": streets_gdf}
edges = {("building", "adjacent_to", "street"): adjacency_gdf}
```

| 结构 | 键类型 | 值 | 约束 |
| --- | --- | --- | --- |
| 节点字典 | `str`（节点类型名） | `GeoDataFrame` | 键必须是字符串，否则 `TypeError` |
| 边字典 | `tuple[str, str, str]` | `GeoDataFrame` | 必须正好三元组，且三个元素都是字符串 |

边字典的键语义是 `(源类型, 关系名, 目标类型)`，不是 `(源类型, 目标类型, 关系名)`，这一点在第一次使用时最容易写反。

### 6.2.4 一致性校验

`validate_gdf` 是输入校验的统一入口，它同时完成三件事：类型检测（同构 / 异构）、几何清理、CRS 一致性检查。

| 检查项 | 规则 | 抛出的异常 / 行为 |
| --- | --- | --- |
| nodes 与 edges 的形态必须一致 | nodes 是 dict 时 edges 也必须是 dict 或 `None`；反之亦然 | `TypeError` |
| 节点类型键 | 必须全部是 `str` | `TypeError: Node type keys must be strings` |
| 边类型键 | 必须是长度 3 的 `tuple`，元素全为 `str` | `TypeError` |
| CRS 一致性 | 所有非空 GeoDataFrame 的 CRS 必须相同 | `ValueError: All GeoDataFrames must have the same CRS` |
| 几何有效性 | 移除 `NaN`、空几何、`is_valid=False` 的行 | 打 `logger.warning` 并减少行数 |

注意 CRS 检查的一个细节：空 GeoDataFrame 会被跳过。所以「一个空节点表 + 一个 EPSG:4326 的边表」不会因为 CRS 不一致报错，这在构造测试数据时很有用。

---

## 6.3 gdf_to_nx：参数、返回值与四象限

### 6.3.1 函数签名

```python
from city2graph import gdf_to_nx

G = gdf_to_nx(
    nodes=None,
    edges=None,
    keep_geom=True,
    multigraph=False,
    directed=False,
)
```

### 6.3.2 参数全表

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `nodes` | `GeoDataFrame` / `dict[str, GeoDataFrame]` / `None` | `None` | 节点表；传字典即触发异构模式 |
| `edges` | `GeoDataFrame` / `dict[tuple[str,str,str], GeoDataFrame]` / `None` | `None` | 边表；形态必须与 `nodes` 一致 |
| `keep_geom` | `bool` | `True` | 是否把几何列作为属性写进图节点 / 边 |
| `multigraph` | `bool` | `False` | `True` 时创建 `nx.MultiGraph` / `nx.MultiDiGraph` |
| `directed` | `bool` | `False` | `True` 时创建 `nx.DiGraph` / `nx.MultiDiGraph` |

两个参数都允许只给 `nodes` 不给 `edges`（得到无边图），但不允许两者都为 `None`：

```python
gdf_to_nx()
# ValueError: Either nodes or edges must be provided.
```

同构模式下还有一条额外约束：`edges` 不能是 `None`。

```python
gdf_to_nx(nodes=nodes_gdf)
# ValueError: Edges GeoDataFrame cannot be None
```

这条错误信息来自内部的 `_validate_homo_inputs`，初看有点反直觉——「我只想转节点」为什么不行？原因是同构图必须有边才有意义，而构造只有节点的图应使用 `networkx` 原生 API。异构模式没有这个限制，只传节点字典是允许的。

### 6.3.3 四象限返回类型

`multigraph` 与 `directed` 的组合决定返回的 NetworkX 类：

| `multigraph` | `directed` | 返回类型 | 连续边索引 | 平行边 |
| --- | --- | --- | --- | --- |
| `False` | `False` | `networkx.Graph` | 无 key | 不允许（后者覆盖前者） |
| `False` | `True` | `networkx.DiGraph` | 无 key | 同一对节点的重边会覆盖 |
| `True` | `False` | `networkx.MultiGraph` | 有 key | 允许 |
| `True` | `True` | `networkx.MultiDiGraph` | 有 key | 允许 |

判断方法很直接：

```python
G = gdf_to_nx(nodes, edges, directed=True, multigraph=True)
print(G.is_directed())     # True
print(G.is_multigraph())   # True
```

### 6.3.4 第一个完整例子：同构图

构造三个节点和两条边：

```python
import geopandas as gpd
import pandas as pd
from shapely.geometry import LineString, Point

from city2graph import gdf_to_nx

nodes = gpd.GeoDataFrame(
    {
        "population": [1200, 800, 500],
        "district": ["A", "B", "A"],
    },
    geometry=[Point(0.0, 0.0), Point(1.0, 0.0), Point(1.0, 1.0)],
    index=pd.Index([101, 102, 103], name="node_id"),
    crs="EPSG:3857",
)

edges = gpd.GeoDataFrame(
    {
        "length": [1.0, 1.0],
        "road_type": ["primary", "secondary"],
    },
    geometry=[
        LineString([(0.0, 0.0), (1.0, 0.0)]),
        LineString([(1.0, 0.0), (1.0, 1.0)]),
    ],
    index=pd.MultiIndex.from_tuples([(101, 102), (102, 103)], names=["src", "dst"]),
    crs="EPSG:3857",
)

G = gdf_to_nx(nodes=nodes, edges=edges, keep_geom=True, directed=True)
print(type(G).__name__)          # DiGraph
print(G.number_of_nodes())       # 3
print(G.number_of_edges())       # 2
print(list(G.nodes))             # [0, 1, 2]
print(G.nodes[0])
print(list(G.edges(data=True))[0])
```

输出（几何对象的文字形式随 Shapely 版本略有差异，但字段固定）：

```text
DiGraph
3
2
[0, 1, 2]
{'population': 1200, 'district': 'A', 'geometry': <POINT (0 0)>, '_original_index': 101, 'pos': (0.0, 0.0)}
(0, 1, {'length': 1.0, 'road_type': 'primary', 'geometry': <LINESTRING (0 0, 1 0)>, '_original_edge_index': (101, 102)})
```

这里出现三个必须记住的事实：

1. **节点 ID 被重新编号**。原索引 `101/102/103` 变成了 `0/1/2`，原值保存在 `_original_index`。
2. **位置属性 `pos` 是质心坐标的二元组**，与几何列的 CRS 无关，就是原始数值。如果节点是长条形或狭长多边形，`pos` 可能落在几何之外。
3. **边的原索引保存在 `_original_edge_index`**，且是 Python 元组而不是 pandas 的 MultiIndex 条目。这是往返能对齐的关键。

### 6.3.5 第二个完整例子：异构图

```python
import geopandas as gpd
import pandas as pd
from shapely.geometry import LineString, Point

from city2graph import gdf_to_nx

buildings = gpd.GeoDataFrame(
    {"height_m": [12.0, 9.0], "use": ["residential", "commercial"]},
    geometry=[Point(0.0, 0.0), Point(0.0, 2.0)],
    index=pd.Index(["b1", "b2"], name="building_id"),
    crs="EPSG:3857",
)

streets = gpd.GeoDataFrame(
    {"lanes": [2, 4]},
    geometry=[Point(1.0, 0.0), Point(1.0, 2.0)],
    index=pd.Index(["s1", "s2"], name="street_id"),
    crs="EPSG:3857",
)

adjacency = gpd.GeoDataFrame(
    {"access_m": [18.0, 25.0]},
    geometry=[
        LineString([(0.0, 0.0), (1.0, 0.0)]),
        LineString([(0.0, 2.0), (1.0, 2.0)]),
    ],
    index=pd.MultiIndex.from_tuples([("b1", "s1"), ("b2", "s2")]),
    crs="EPSG:3857",
)

H = gdf_to_nx(
    nodes={"building": buildings, "street": streets},
    edges={("building", "adjacent_to", "street"): adjacency},
)
print(type(H).__name__)                  # Graph
print(H.graph["is_hetero"])              # True
print(H.graph["node_types"])             # ['building', 'street']
print(H.graph["edge_types"])             # [('building', 'adjacent_to', 'street')]
print(list(H.nodes(data=True)))
print(list(H.edges(data=True)))
```

输出：

```text
Graph
True
['building', 'street']
[('building', 'adjacent_to', 'street')]
[(0, {'height_m': 12.0, 'use': 'residential', 'geometry': <POINT (0 0)>, 'node_type': 'building', '_original_index': 'b1', 'pos': (0.0, 0.0)}),
 (1, {'height_m': 9.0, 'use': 'commercial', 'geometry': <POINT (0 2)>, 'node_type': 'building', '_original_index': 'b2', 'pos': (0.0, 2.0)}),
 (2, {'lanes': 2, 'geometry': <POINT (1 0)>, 'node_type': 'street', '_original_index': 's1', 'pos': (1.0, 0.0)}),
 (3, {'lanes': 4, 'geometry': <POINT (1 2)>, 'node_type': 'street', '_original_index': 's2', 'pos': (1.0, 2.0)})]
[(0, 2, {'access_m': 18.0, 'geometry': <LINESTRING (0 0, 1 0)>, '_original_edge_index': ('b1', 's1'), 'edge_type': ('building', 'adjacent_to', 'street')})]
```

异构图的节点编号是**按类型分段偏移**的：`building` 占 0–1，`street` 从 2 开始。偏移量按节点字典的迭代顺序累加，所以字典的插入顺序会影响编号（但不会影响反转换的正确性，因为 `_original_index` 与 `node_type` 都记录了）。

---

## 6.4 图内部的属性约定

把 City2Graph 生成的图当成「普通 NetworkX 图」来用是安全的，但如果你要自己遍历、自己改属性、或者手工构图再交给 `nx_to_gdf`，就必须知道下面这张表。

### 6.4.1 节点属性

| 键 | 出现条件 | 值类型 | 用途 |
| --- | --- | --- | --- |
| `pos` | 总是 | `tuple[float, float]` | 反转换时构造 `Point` 几何的兜底来源 |
| `_original_index` | 总是 | 原表索引值（可能是 str / int / tuple） | 反转换时还原节点索引 |
| `node_type` | 仅异构图 | `str` | 反转换时按类型拆分节点表 |
| `geometry` | `keep_geom=True` | Shapely 几何对象 | 反转换时精确还原几何 |
| 其他列 | 原表所有列 | 原 dtype 的 Python 值 | 业务属性 |

### 6.4.2 边属性

| 键 | 出现条件 | 值类型 | 用途 |
| --- | --- | --- | --- |
| `_original_edge_index` | 总是 | 原表索引值（通常是 tuple） | 反转换时还原边索引，含多重边 key |
| `edge_type` | 仅异构图 | `tuple[str, str, str]` | 反转换时按类型拆分边表 |
| `geometry` | `keep_geom=True` | Shapely 几何对象 | 精确还原边几何 |
| 其他列 | 原表所有列 | 原 dtype 的 Python 值 | 权重、长度、通行时间等 |

### 6.4.3 图属性（graph.graph）

图级别的元数据是 `GraphMetadata` 序列化后的字典，`nx_to_gdf` 全靠它判断「这是同构还是异构、CRS 是什么、索引该怎么重建」。

| 键 | 类型 | 含义 |
| --- | --- | --- |
| `crs` | CRS 对象或 `None` | 坐标参考系 |
| `is_hetero` | `bool` | 是否异构图 |
| `node_types` | `list[str]` | 节点类型顺序 |
| `edge_types` | `list[tuple]` | 边类型顺序 |
| `node_index_names` | `list` 或 `dict` | 节点索引层级名 |
| `edge_index_names` | `list` 或 `dict` | 边索引层级名 |
| `node_geom_cols` | `list[str]` | 节点表中被识别为几何的列名 |
| `edge_geom_cols` | `list[str]` | 边表中被识别为几何的列名 |
| `node_mappings` | `dict` | PyG 用的 ID 映射（NetworkX 路径也会写入空结构） |
| `node_feature_cols` / `node_label_cols` / `edge_feature_cols` | `list` 或 `dict` | 特征列声明（NetworkX 转换不填内容） |
| `edge_index_values` / `edge_index_keys` | `dict` / `None` | 多重边索引的逐列取值 |
| `node_geometries` / `edge_geometries` | WKB hex 列表 | `keep_geom` 时的几何序列化缓存 |
| `is_directed` | `bool` 或 `dict` | 有向性记录 |
| `edge_was_symmetrized` | `bool` 或 `dict` | 是否做过反向边复制（PyG 路径使用） |
| `is_multigraph` | `bool` 或 `dict` | 是否多重图 |
| `reverse_edge_types` / `generated_reverse_edge_types` | `dict` | 异构反向边类型映射（PyG 路径使用） |
| `original_edge_types` | `list` | 用户提供的边类型（排除自动生成的反向类型） |

检查图元数据最省事的写法：

```python
import pprint
pprint.pprint({k: type(v).__name__ for k, v in G.graph.items()})
```
### 6.4.4 属性类型的搬运细节

NetworkX 节点属性是普通 Python 字典，因此表里的 pandas / numpy 类型会被**降级**成 Python 原生类型：

| 原 dtype | 图内类型 | 还原后 | 说明 |
| --- | --- | --- | --- |
| `int64` / `int32` | `int` | 通常回到 `int64` | 无损 |
| `float64` / `float32` | `float` | 回到 `float64` | `float32` 的精度差异可能丢失 |
| `bool` | `bool` | `bool` | 无损 |
| `object`（字符串） | `str` | `object` | 无损 |
| `category` | `str` | `object` | 类别信息丢失，需还原后手工 `astype` |
| `datetime64[ns]` | `pandas.Timestamp` | `datetime64[ns]` | 无损 |
| `Int64`（可空整型） | `int` 或 `pd.NA` | `object` 或 `Int64` | 含 `NA` 时类型退化 |
| `geometry` | Shapely 对象 | `geometry` | 由 `node_geom_cols` 记录，还原时重新登记为几何列 |

实践含义：如果你的下游依赖 `category`（例如 GNN 的类别编码），在图里做聚合前先手工转成整数编码，别指望还原时保留类别字典。

```python
nodes["district"] = nodes["district"].astype("category")
G = gdf_to_nx(nodes, edges)
print(type(G.nodes[0]["district"]).__name__)   # str

n_back, _ = nx_to_gdf(G)
print(n_back["district"].dtype)                # object
```

---


---

## 6.5 边是如何连到节点上的

这是 `gdf_to_nx` 内部最容易出错、也最值得单独讲的一段。`_add_homogeneous_edges` 里有这样一段分派逻辑：

```text
has_endpoint_ids = nodes_gdf is not None and edges.index 是 MultiIndex 且层数 >= 2
if has_endpoint_ids or 边表完全没有几何:
    按索引连边
else:
    按端点坐标连边
```

### 6.5.1 按索引连边（推荐路径）

条件：给了节点表，且边表索引是两级及以上 `MultiIndex`。

内部用 `_original_index` 建立「原节点 ID → 图节点 ID」的查找表，然后把边索引第 0 层映射成起点、第 1 层映射成终点：

```python
edges = gpd.GeoDataFrame(
    {"weight": [1.0]},
    geometry=[LineString([(0, 0), (1, 0)])],
    index=pd.MultiIndex.from_tuples([(101, 102)], names=["src", "dst"]),
    crs="EPSG:3857",
)
G = gdf_to_nx(nodes=nodes, edges=edges)
print(list(G.edges(data=True)))   # [(0, 1, {...})]：101→0，102→1
```

如果某个端点 ID 在节点表里不存在，这条边会被**丢弃**，并打一条 warning：

```text
Could not find nodes for 3 edges by endpoint ID
```

所以看到节点数对、边数偏少时，先查两端 ID 是否都能在节点索引里找到。

### 6.5.2 按坐标连边（兜底路径）

条件：节点表存在、边表没有 `MultiIndex` 索引、且边表有几何。

此时内部会建立 `pos → 节点 ID` 的字典，再用边的首尾坐标去查。注意是**精确的元组相等比较**，没有容差：

```python
coord_to_node = {node_data["pos"]: node_id for node_id, node_data in graph.nodes(data=True)}
```

这带来两个现实结论：

- 节点是 Point、边端点坐标与节点坐标完全一致时，这条路能正常工作；
- 节点是 Polygon / LineString 时，`pos` 是质心，几乎不可能等于边端点坐标，于是所有边都被过滤掉，得到一个「只有节点没有边」的图，而且**不会报错**。

这也解释了为什么官方文档中的所有例子都会先 `set_index(["source_id", "target_id"])`：这是唯一稳妥的写法。

### 6.5.3 不给节点表时（边端点即节点）

如果 `nodes=None`、只给边表，`gdf_to_nx` 会把边的首尾坐标当成节点，节点 ID 直接是坐标元组：

```python
edges_only = gpd.GeoDataFrame(
    {"weight": [1.0, 2.0]},
    geometry=[LineString([(0, 0), (1, 0)]), LineString([(1, 0), (1, 1)])],
    crs="EPSG:3857",
)
G = gdf_to_nx(edges=edges_only)
print(list(G.nodes))         # [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0)]
print(G.nodes[(0.0, 0.0)])   # {'pos': (0.0, 0.0)}
```

这种图的 `_original_index` 缺失，`nx_to_gdf` 反转换时只能退回 `nid` 本身，节点索引会变成坐标元组。一般不推荐，除非你只想要一个临时的可视化物件。

### 6.5.4 无几何边表

City2Graph 的部分上游函数支持 `compute_edge_geometry=False`，产出的边表几何列全是 `None`。`_edges_lack_geometry` 会识别这种情况，强制走「按索引连边」路径。这类边表在 `validate_gdf` 阶段也会跳过几何类型检查，否则会被几何类型过滤整表清空。

```python
edges_no_geom = gpd.GeoDataFrame(
    {"weight": [1.0]},
    geometry=[None],
    index=pd.MultiIndex.from_tuples([(101, 102)]),
    crs="EPSG:3857",
)
G = gdf_to_nx(nodes=nodes, edges=edges_no_geom)   # 正常连边
```
### 6.5.5 多级索引节点的往返

节点表带 `MultiIndex` 时，`_get_node_index_names` 会把它记录成多级名字列表，`_build_node_index` 在还原时用 `pd.MultiIndex.from_tuples` 重建。

```python
import geopandas as gpd
import pandas as pd
from shapely.geometry import LineString, Point

from city2graph import gdf_to_nx, nx_to_gdf

nodes_mi = gpd.GeoDataFrame(
    {"value": [1.0, 2.0]},
    geometry=[Point(0, 0), Point(1, 0)],
    index=pd.MultiIndex.from_tuples([("A", 1), ("A", 2)], names=["zone", "seq"]),
    crs="EPSG:3857",
)
edges_mi = gpd.GeoDataFrame(
    {"w": [3.0]},
    geometry=[LineString([(0, 0), (1, 0)])],
    index=pd.MultiIndex.from_tuples([(("A", 1), ("A", 2))], names=["u", "v"]),
    crs="EPSG:3857",
)

G_mi = gdf_to_nx(nodes_mi, edges_mi)
print(G_mi.graph["node_index_names"])    # ['zone', 'seq']
print(list(G_mi.nodes(data=True))[0])    # _original_index 是 ('A', 1)

n_mi, e_mi = nx_to_gdf(G_mi)
print(n_mi.index.names)                  # ['zone', 'seq']
print(n_mi.index.tolist())               # [('A', 1), ('A', 2)]
```

一个实际限制：`_original_index` 存的是**单个对象**，多级索引被压成元组。所以如果某一级本身是元组（例如 `((1, 2), 3)`），还原时会被 `_build_node_index` 的 `tuple(idx)` 逻辑扁平化一级。避免方式是让索引层级尽量使用标量。

---


---

## 6.6 方向与多重边

### 6.6.1 有向性的语义

`directed=True` 只是让 NetworkX 用 `DiGraph` / `MultiDiGraph` 存边，**不会**根据几何方向做任何判断。边的方向完全来自边表索引的顺序：`(u, v)` 就是 u→v。

```python
G_dir = gdf_to_nx(nodes, edges, directed=True)
G_und = gdf_to_nx(nodes, edges, directed=False)
print(list(G_dir.edges))   # [(0, 1), (1, 2)]
print(list(G_und.edges))   # [(0, 1), (1, 2)]（同一条表，方向被忽略）
```

如果你手上的边表是「物理路段 + 通行方向字段」（例如 Overture 的 `oneway` 列），不要指望 `gdf_to_nx` 帮你展开反向边——那是 `segments_to_graph(..., oneway_col=...)` 的职责，见第 10 章。

### 6.6.2 多重边

真实路网中同一对节点之间常有多条平行边（并行车道、上下层道路、不同线路的公交段）。`multigraph=True` 时，第三个索引层级会成为 NetworkX 的 edge key：

```python
edges_multi = gpd.GeoDataFrame(
    {"length": [100.0, 120.0], "name": ["A 路", "B 路"]},
    geometry=[LineString([(0, 0), (1, 0)]), LineString([(0, 0), (1, 0)])],
    index=pd.MultiIndex.from_tuples(
        [(101, 102, 0), (101, 102, 1)],
        names=["src", "dst", "edge_key"],
    ),
    crs="EPSG:3857",
)
M = gdf_to_nx(nodes=nodes, edges=edges_multi, multigraph=True)
print(M.number_of_edges())              # 2
print(list(M.edges(keys=True, data=True)))
```

只有两级索引时，key 由行号生成（`range(len(edges))`）：

```python
M2 = gdf_to_nx(nodes=nodes, edges=edges, multigraph=True)
print(list(M2.edges(keys=True)))   # [(0, 1, 0), (1, 2, 1)]
```

如果 `multigraph=False` 却喂了平行边，结果取决于图类型：

| 图类型 | 行为 |
| --- | --- |
| `Graph` | 无向边重复添加，属性被最后一次写入覆盖 |
| `DiGraph` | 同向重边覆盖；反向边被视为不同的有向边保留 |

这是「数据里明明有 1000 条边，图里只剩 800 条」的常见原因。判断方法：`edges.index.is_unique` 为 `False`，且前两级重复。
## 6.7 NxConverter：可复用的转换引擎

`gdf_to_nx` 是函数式外壳，真正的实现是 `NxConverter` 类：

```python
from city2graph.utils.conversion import NxConverter

converter = NxConverter(keep_geom=True, multigraph=False, directed=False)
G = converter.gdf_to_nx(nodes=nodes, edges=edges)
nodes_back, edges_back = converter.nx_to_gdf(G)
```

### 6.7.1 类关系

| 成员 | 来源 | 说明 |
| --- | --- | --- |
| `__init__(keep_geom, multigraph, directed)` | `BaseGraphConverter` | 保存转换选项并创建 `GeoDataProcessor` |
| `convert(nodes, edges)` | `BaseGraphConverter` | 类型检测后分派到同构 / 异构实现 |
| `reconstruct(graph, nodes, edges)` | `BaseGraphConverter` | 读取元数据后分派到同构 / 异构重建 |
| `gdf_to_nx(nodes, edges)` | `NxConverter` | 公开入口，等价于 `convert` |
| `nx_to_gdf(graph, nodes, edges)` | `NxConverter` | 公开入口，等价于 `reconstruct` |

`PyGConverter`（第 7 章）继承同一个基类，接口形状完全一致，因此「先写 NX 版本再换 PyG」的代码迁移成本很低。

### 6.7.2 内部方法地图

如果你需要读源码或者调试，下面这张表帮你定位：

| 方法 | 作用 |
| --- | --- |
| `_validate_homo_inputs` | 同构输入校验：edges 不能为 None，CRS 一致 |
| `_init_homo_graph` | 按 `multigraph` / `directed` 创建四类图之一，并初始化元数据 |
| `_init_hetero_graph` | 异构版本，额外记录 `node_types` / `edge_types` |
| `_add_homogeneous_nodes` | 节点重编号、写 `pos`、`_original_index` |
| `_add_homogeneous_edges` | 分派到「按索引」或「按坐标」两条连边路径 |
| `_add_homogeneous_edges_by_index` | 无几何边表专用，用 `_original_index` 反查 |
| `_add_heterogeneous_nodes` | 按类型分段偏移编号 |
| `_add_heterogeneous_edges` | 一次建立全类型节点查找表，再逐类型连边 |
| `_create_edge_list` | 组装边属性字典，区分简单图与多重图 |
| `_create_node_records` | 反转换：把节点属性拆成 records + 原索引 |
| `_create_edge_records` | 反转换：无几何时用两端 `pos` 连直线 |

### 6.7.3 什么时候用类而不是函数

| 场景 | 建议 |
| --- | --- |
| 一次性转换 | 用 `gdf_to_nx` / `nx_to_gdf` |
| 同一套参数反复转换多个数据集 | 用 `NxConverter`，避免重复传参 |
| 需要复用内部的 `GeoDataProcessor` | 用 `NxConverter` |
| 子类化扩展（自定义校验、自定义属性搬运） | 继承 `NxConverter` |

一个容易被忽略的差异：`gdf_to_nx` 会先调用模块级 `validate_gdf` 做一次校验，而 `NxConverter.gdf_to_nx` 直接进入 `convert`，校验发生在内部各分支里。两条路径最终都会做几何清理与 CRS 检查，但异常抛出的时机不同。

---

## 6.8 nx_to_gdf：把图还原成表

### 6.8.1 函数签名

```python
from city2graph import nx_to_gdf

result = nx_to_gdf(
    G,
    nodes=True,
    edges=True,
    set_missing_pos_from=("x", "y"),
)
```

### 6.8.2 参数表

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `G` | `nx.Graph` / `nx.MultiGraph` | 必填 | 待还原的图，元数据从 `G.graph` 读取 |
| `nodes` | `bool` | `True` | 是否重建节点表 |
| `edges` | `bool` | `True` | 是否重建边表 |
| `set_missing_pos_from` | `tuple[str, ...]` / `None` | `("x", "y")` | 当节点缺少 `pos` 时，从哪些属性推断位置 |

`nodes` 与 `edges` 不能同时为 `False`：

```python
nx_to_gdf(G, nodes=False, edges=False)
# ValueError: Must request at least one of nodes or edges
```

### 6.8.3 返回形态

| 输入图 | `nodes` | `edges` | 返回值 |
| --- | --- | --- | --- |
| 同构 | `True` | `True` | `(nodes_gdf, edges_gdf)` 二元组 |
| 同构 | `True` | `False` | `nodes_gdf` 单表 |
| 同构 | `False` | `True` | `edges_gdf` 单表 |
| 异构 | 任意组合 | 任意组合 | `(nodes_dict, edges_dict)`，未请求的一侧为空字典 |

异构图的返回**永远是二元组字典**，即使只要边，也要写 `_, edges_dict = nx_to_gdf(H, nodes=False)`。这是新手最容易踩的返回形态陷阱：同一个函数因输入不同而返回完全不同的结构。

### 6.8.4 同构还原示例

```python
nodes_back, edges_back = nx_to_gdf(G)
print(nodes_back.index.name)          # node_id
print(nodes_back.index.tolist())      # [101, 102, 103]
print(nodes_back.columns.tolist())    # ['population', 'district', 'geometry']
print(edges_back.index.names)         # ['src', 'dst']
print(edges_back.index.tolist())      # [(101, 102), (102, 103)]
print(edges_back.crs)                 # EPSG:3857
```

三个细节值得强调：

1. `index.name` 被还原成 `node_id`，不是默认的 `None`；
2. 边索引层级名 `src/dst` 也恢复了；
3. 节点表的列顺序是「属性列 + geometry」，几何永远是最后一列。

### 6.8.5 异构还原示例

```python
nodes_dict_back, edges_dict_back = nx_to_gdf(H)
print(sorted(nodes_dict_back))       # ['building', 'street']
print(list(edges_dict_back))         # [('building', 'adjacent_to', 'street')]
print(nodes_dict_back["building"].index.tolist())   # ['b1', 'b2']
print(nodes_dict_back["street"].index.tolist())     # ['s1', 's2']
```

`node_type` 列不会出现在还原后的节点表里——它被「提升」为字典的键，不再作为普通属性存在。

### 6.8.6 set_missing_pos_from 的用途

这个参数是为了兼容「不是 City2Graph 生成、但带坐标属性」的图，典型来源是 OSMnx：它的节点属性是 `x` / `y`，没有 `pos`。默认值 `("x", "y")` 会在检测到全图都没有 `pos` 时，用这两个属性拼出 `pos`：

```python
import networkx as nx
from shapely.geometry import LineString

G_osm = nx.Graph(crs="EPSG:4326")
G_osm.add_node(1, x=-2.98, y=53.40, highway="crossing")
G_osm.add_node(2, x=-2.97, y=53.41, highway="crossing")
G_osm.add_edge(1, 2, length=1200.0,
               geometry=LineString([(-2.98, 53.40), (-2.97, 53.41)]))

nodes_osm, edges_osm = nx_to_gdf(G_osm)
print(nodes_osm.geometry.tolist())   # [<POINT (-2.98 53.4)>, <POINT (-2.97 53.41)>]
```

如果要关闭这个推断，传 `None`：缺少 `pos` 的节点几何会是 `None`。

需要注意 `nx_to_gdf` 不会自动给图补 `crs`：`G_osm` 的 CRS 是构造时手写的。如果图里没有 `crs`，还原出的表 `crs` 就是 `None`，后续做距离计算会静默使用「无单位」坐标，这是很隐蔽的 bug 来源。

### 6.8.7 只还原一侧的用法

```python
only_nodes = nx_to_gdf(G, nodes=True, edges=False)
print(type(only_nodes).__name__)   # GeoDataFrame

only_edges = nx_to_gdf(G, nodes=False, edges=True)
print(type(only_edges).__name__)   # GeoDataFrame

nodes_d, edges_d = nx_to_gdf(H, nodes=False, edges=False)   # ValueError
```
### 6.8.8 还原多张同构表时的一个坑

如果一次转换里同时存在「节点表 + 边表 + 额外的面表」，请分别转换。`gdf_to_nx` 只认一个节点表和一个边表，多出来的表要么并进节点属性，要么单独建图：

```python
# 正确：把面属性并到节点上，而不是期望转换器帮你保留两张表
nodes_with_attrs = nodes.merge(
    parcels[["parcel_area"]],
    left_on="parcel_id",
    right_index=True,
    how="left",
)
G = gdf_to_nx(nodes_with_attrs, edges)
```

如果确实需要「一张图对应多套几何」，标准做法是异构模式：把额外面表当成一种节点类型，用边类型把它和主节点连起来。转换层不提供「多几何列」的捷径。

---


---

## 6.9 往返一致性与损失点

### 6.9.1 一次严格往返

```python
import geopandas as gpd
import pandas as pd
from shapely.geometry import LineString, Point

from city2graph import gdf_to_nx, nx_to_gdf

nodes = gpd.GeoDataFrame(
    {"value": [1.5, 2.5]},
    geometry=[Point(0, 0), Point(1, 1)],
    index=pd.Index(["n1", "n2"], name="node_id"),
    crs="EPSG:32633",
)
edges = gpd.GeoDataFrame(
    {"weight": [7.0]},
    geometry=[LineString([(0, 0), (1, 1)])],
    index=pd.MultiIndex.from_tuples([("n1", "n2")], names=["u", "v"]),
    crs="EPSG:32633",
)

G = gdf_to_nx(nodes, edges)
n2, e2 = nx_to_gdf(G)

assert n2.index.tolist() == nodes.index.tolist()
assert e2.index.tolist() == edges.index.tolist()
assert n2.crs == nodes.crs
assert e2.crs == edges.crs
assert n2.geometry.geom_equals(nodes.geometry).all()
assert e2.geometry.geom_equals(edges.geometry).all()
print("round trip OK")
```

`geom_equals` 比 `==` 更严格（它还比较顶点顺序），这里能通过说明几何是原样搬运而不是重建的。

### 6.9.2 能精确恢复与不能精确恢复的内容

| 内容 | `keep_geom=True` | `keep_geom=False` |
| --- | --- | --- |
| 节点索引 | 精确 | 精确 |
| 节点属性 | 精确（Python 值） | 精确 |
| 节点几何 | 精确 | 由 `pos` 重建的 `Point`，对非点几何失真 |
| 边索引（含 key） | 精确 | 精确 |
| 边属性 | 精确 | 精确 |
| 边几何 | 精确 | 由两端节点 `pos` 连成的**直线**，折线弯曲全部丢失 |
| CRS | 精确 | 精确 |
| 节点 / 边的行顺序 | 与图迭代顺序一致 | 同左 |
| 平行边（简单图） | 无法恢复（转换时已覆盖） | 同左 |
| 列 dtype 细节 | 多数保持，`category` 可能退化为 `object` | 同左 |

`keep_geom=False` 的边几何重建逻辑在 `_create_edge_records` 里：如果边属性没有 `geometry`，就用 `LineString([graph.nodes[u]["pos"], graph.nodes[v]["pos"]])` 兜底。这对「只需要拓扑、不在乎形状」的图分析（中心性、社区发现）足够用，对可视化和长度计算则不够。

### 6.9.3 多重边往返

```python
M = gdf_to_nx(nodes=nodes, edges=edges_multi, multigraph=True)
n3, e3 = nx_to_gdf(M)
print(e3.index.names)          # ['src', 'dst', 'edge_key']
print(e3.index.tolist())       # [(101, 102, 0), (101, 102, 1)]
```

三级索引会被完整保留，包括原 key 值。这也是为什么 `_original_edge_index` 要存整个元组而不是只存前两层。

### 6.9.4 往返后行序为什么变了

图的迭代顺序不保证等于表顺序：简单图里，若某个节点先被别的边访问，它的邻接顺序可能变化。若你依赖行序（例如和原始 GeoJSON 逐行对比），比较前先 `sort_index()`，不要假设顺序稳定。

```python
n_back, e_back = nx_to_gdf(G)
e_sorted = e_back.sort_index()
print(e_sorted.index.tolist())
```
### 6.9.5 异构往返的属性保真检查

异构图的往返检查要比同构多两层：类型字典的键是否齐、每张表是否只含本类型节点。

```python
import geopandas as gpd
import pandas as pd
from shapely.geometry import LineString, Point

from city2graph import gdf_to_nx, nx_to_gdf

buildings = gpd.GeoDataFrame(
    {"height_m": [12.0, 9.0]},
    geometry=[Point(0, 0), Point(0, 2)],
    index=pd.Index(["b1", "b2"], name="building_id"),
    crs="EPSG:3857",
)
streets = gpd.GeoDataFrame(
    {"lanes": [2, 4]},
    geometry=[Point(1, 0), Point(1, 2)],
    index=pd.Index(["s1", "s2"], name="street_id"),
    crs="EPSG:3857",
)
adj = gpd.GeoDataFrame(
    {"access_m": [18.0, 25.0]},
    geometry=[LineString([(0, 0), (1, 0)]), LineString([(0, 2), (1, 2)])],
    index=pd.MultiIndex.from_tuples([("b1", "s1"), ("b2", "s2")]),
    crs="EPSG:3857",
)

H = gdf_to_nx(
    nodes={"building": buildings, "street": streets},
    edges={("building", "adjacent_to", "street"): adj},
)
n_dict, e_dict = nx_to_gdf(H)

for t in ("building", "street"):
    print(t, n_dict[t].index.name, n_dict[t].columns.tolist())

e = e_dict[("building", "adjacent_to", "street")]
print(e.index.names)          # [None, None]：原边索引没有层级名
print(e["access_m"].tolist()) # [18.0, 25.0]
print(e.crs)                  # EPSG:3857
```

注意示例里边表索引没有命名，所以还原后 `index.names` 是 `[None, None]`。这不是 bug：元数据记录了「没有名字」这一事实。若下游代码依赖层级名，构图时就要给它们起名。

---


---

## 6.10 validate_gdf 与 validate_nx

两个校验函数的定位不同：`validate_gdf` 管输入表，`validate_nx` 管图对象。

### 6.10.1 validate_gdf

```python
from city2graph.utils import validate_gdf

nodes_ok, edges_ok, is_hetero = validate_gdf(
    nodes_gdf=nodes,
    edges_gdf=edges,
    allow_empty=True,
)
print(is_hetero)   # False
```

返回值是三元组 `(validated_nodes, validated_edges, is_hetero)`。注意 `is_hetero` 由输入形态决定（只要有一个是 dict 就是 `True`），而不是由内容决定。

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `nodes_gdf` | `None` | 节点表或节点字典 |
| `edges_gdf` | `None` | 边表或边字典 |
| `allow_empty` | `True` | 是否允许空表；`False` 时空表直接抛 `ValueError` |

### 6.10.2 validate_nx 的规则表

```python
from city2graph.utils import validate_nx
validate_nx(G)   # 通过则返回 None
```

| 检查项 | 不通过时的异常 |
| --- | --- |
| 类型必须是 `nx.Graph` / `nx.MultiGraph`（含子类） | `TypeError: Input must be a NetworkX Graph or MultiGraph` |
| 节点数不能为 0 | `ValueError: Graph has no nodes` |
| 边数不能为 0 | `ValueError: Graph has no edges` |
| `G.graph` 必须是 dict | `ValueError` |
| `G.graph` 必须含 `is_hetero` | `ValueError: Graph metadata is missing required key: 'is_hetero'` |
| `G.graph` 必须含 `crs` | `ValueError: Graph metadata is missing required key: 'crs'` |
| 每个节点必须有 `pos` 或 `geometry` | `ValueError: All nodes must have a 'pos' or 'geometry' attribute.` |
| 异构图节点必须有 `node_type` | `ValueError` |
| 异构图边必须有 `edge_type` | `ValueError` |

`validate_nx` 还有两个「自动修复」行为：`G.graph.setdefault("is_hetero", False)` 会在缺失时补上；如果节点有 `x` / `y` 但没有 `pos`，会批量补 `pos`。

注意 `validate_nx` 要求图**非空**。它主要服务于 `nx_to_pyg` 这类「输入必须完整」的路径；`nx_to_gdf` 本身不调用它，因此手构的空边图也能还原（得到空边表）。

---

## 6.11 与 rustworkx 的互操作

NetworkX 是纯 Python，接口友好但大图上慢；rustworkx 是 Rust 实现，适合在几十万节点的网络上跑最短路、连通分量。City2Graph 提供一对转换函数做桥接。

### 6.11.1 函数签名

```python
from city2graph.utils.conversion import nx_to_rx, rx_to_nx

rx_graph = nx_to_rx(G)      # nx.Graph -> rx.PyGraph / rx.PyDiGraph
nx_graph = rx_to_nx(rx_graph)
```

### 6.11.2 行为表

| 方面 | `nx_to_rx` | `rx_to_nx` |
| --- | --- | --- |
| 有向性 | `DiGraph` → `rx.PyDiGraph` | `PyDiGraph` → `nx.DiGraph` |
| 多重边 | `MultiGraph` → `multigraph=True` 的 rustworkx 图 | 按 `graph.multigraph` 决定是否 `MultiGraph` |
| 图属性 | 复制到 `out_graph.attrs` | 从 `graph.attrs` 读回 |
| 节点载荷 | 属性 dict + `__nx_node_id__` | 弹出 `__nx_node_id__` 作为 NetworkX 节点 ID |
| 边载荷 | 属性 dict；多重图加 `__nx_edge_key__` | 弹出 `__nx_edge_key__` 作为 edge key |
| 节点顺序 | 按原图迭代顺序 | 按 rustworkx 节点索引顺序 |

### 6.11.3 往返示例

```python
import networkx as nx

from city2graph.utils.conversion import nx_to_rx, rx_to_nx

G = nx.MultiDiGraph(crs="EPSG:3857")
G.add_node("a", pos=(0.0, 0.0), name="A")
G.add_node("b", pos=(1.0, 0.0), name="B")
G.add_edge("a", "b", key=0, weight=2.5)
G.add_edge("a", "b", key=1, weight=3.5)

rxg = nx_to_rx(G)
print(type(rxg).__name__)                 # PyDiGraph
print(rxg.num_nodes(), rxg.num_edges())   # 2 2
print(rxg.attrs["crs"])                   # EPSG:3857

back = rx_to_nx(rxg)
print(type(back).__name__)                # MultiDiGraph
print(back.nodes["a"])                    # {'pos': (0.0, 0.0), 'name': 'A'}
print(sorted(back.edges(keys=True)))      # [('a', 'b', 0), ('a', 'b', 1)]
```

几个实现细节值得知道：

- 节点 ID 可以是任意可哈希对象（字符串、整数、元组）。rustworkx 的节点索引只能是整数，所以原 ID 被塞进载荷的 `__nx_node_id__` 键里；反转换时取回来。
- 如果用户自己的属性里正好也有 `__nx_node_id__`，转换时不会丢：`nx_to_rx` 先把它备份到一个非字符串的枚举键里（`_ReservedPayloadKey.NODE_ID`），`rx_to_nx` 再换回来。
- 节点载荷不是 dict 时会退化成 `{"payload": 值}`；边同理。这保证了非结构化图对象的往返也不会抛异常。
- 图属性存在 `rxg.attrs` 上，可能被 rustworkx 算法覆盖，做长链路计算前建议先 `attrs.copy()`。

### 6.11.4 什么时候该换 rustworkx

| 场景 | 建议 |
| --- | --- |
| 交互式探索、需要 NetworkX 算法库 | 留在 NetworkX |
| 单源最短路、连通分量、K 短路，节点数 > 10 万 | 转到 rustworkx |
| 需要 PyG 训练 | 走 `nx_to_pyg` 或直接 `gdf_to_pyg`，不要经 rustworkx |
| 需要保留几何 | 转换前后都用 GeoDataFrame，只把 rustworkx 当计算器 |
### 6.11.5 一次 rustworkx 计算示例

把带权路网转成 rustworkx，跑单源最短路，再把结果写回节点表：

```python
import geopandas as gpd
import networkx as nx
import rustworkx as rx
from shapely.geometry import LineString, Point

from city2graph import gdf_to_nx
from city2graph.utils.conversion import nx_to_rx, rx_to_nx

nodes = gpd.GeoDataFrame(
    {"name": ["A", "B", "C", "D"]},
    geometry=[Point(0, 0), Point(1, 0), Point(2, 0), Point(1, 1)],
    index=pd.Index(["a", "b", "c", "d"], name="node_id"),
    crs="EPSG:3857",
)
edges = gpd.GeoDataFrame(
    {"length": [100.0, 120.0, 90.0, 60.0]},
    geometry=[
        LineString([(0, 0), (1, 0)]),
        LineString([(1, 0), (2, 0)]),
        LineString([(0, 0), (1, 1)]),
        LineString([(1, 1), (2, 0)]),
    ],
    index=pd.MultiIndex.from_tuples(
        [("a", "b"), ("b", "c"), ("a", "d"), ("d", "c")], names=["u", "v"]
    ),
    crs="EPSG:3857",
)

G = gdf_to_nx(nodes, edges, directed=False)
rxg = nx_to_rx(G)

# rustworkx 用边载荷里的权重做最短路；这里把 length 作为权重
# dijkstra_shortest_paths 返回 (costs, path_indices)，costs 按节点索引排列
costs, paths = rx.dijkstra_shortest_paths(rxg, source=0, weight_fn=lambda p: float(p["length"]))
print(costs)          # 到各节点的累计长度

back = rx_to_nx(rxg)
dist = {back.nodes[i]["_original_index"]: c for i, c in enumerate(costs)}
print(dist)           # {'a': 0.0, 'b': 100.0, 'c': 190.0, 'd': 60.0}
```

注意 `weight_fn` 的入参是**边载荷字典**，不是 NetworkX 的 `weight` 字符串约定。这是从 NetworkX 迁到 rustworkx 时最容易写错的地方。

---


---

## 6.12 as_nx 的历史与现状

早期版本里，城市建图函数（`morphological_graph`、`segments_to_graph`、`place_to_place_graph` 等）都有一个 `as_nx` 参数，设为 `True` 就直接返回 NetworkX 图。现在这个参数已被标记为弃用（deprecated），但仍然保留以维持向后兼容。

### 6.12.1 行为细节

| 函数 | `as_nx` 默认值 | 传值后的行为 |
| --- | --- | --- |
| `morphological_graph` | `None` | 触发 `DeprecationWarning`，然后按 `bool(as_nx)` 处理 |
| `morphological_graphs` | `False` | 同上 |
| `place_to_place_graph` | `None` | 同上 |
| `place_to_movement_graph` | `None` | 同上 |
| `movement_to_movement_graph` | `None` | 同上 |
| `segments_to_graph` | `None` | 同上 |

```python
import warnings
from city2graph import morphological_graph

with warnings.catch_warnings(record=True) as caught:
    warnings.simplefilter("always")
    nodes, edges = morphological_graph(buildings, segments, as_nx=True)
print(caught[0].category.__name__)   # DeprecationWarning
```

### 6.12.2 推荐的替代写法

```python
from city2graph import gdf_to_nx, morphological_graph

nodes, edges = morphological_graph(buildings, segments)
G = gdf_to_nx(nodes, edges)
```

等价而且多了一次「检查表」的机会——很多几何问题（空 cells、无 faced_to 边）在表阶段就能看出来，等到变成图对象反而难查。

### 6.12.3 as_nx 与 duplicate_edges 的冲突

`duplicate_edges=True` 会给同类型无向边补上反向行，让二跳查询在 MultiIndex 上完备。但 `nx.Graph` 是有向的容器，无法同时容纳 `(u, v)` 和 `(v, u)`，所以这两个参数被显式禁止同时使用：

```python
morphological_graph(buildings, segments, as_nx=True, duplicate_edges=True)
# ValueError: duplicate_edges=True is not supported with as_nx=True: an
# undirected nx.Graph cannot hold reciprocal (u, v) and (v, u) edges.
# Use as_nx=False to get a symmetrized edge GeoDataFrame.
```

如果确实需要「带反向边的 NetworkX 图」，正确姿势是先拿到带反向行的边表，再 `gdf_to_nx(..., directed=True, multigraph=True)`，让双向边成为两条有向边。

---

## 6.13 一个完整的端到端流程

把本章所有零件串起来：读 Overture 数据、处理路段、建形态学图层、转 NetworkX、算中心性、再转回表落盘。

```python
import geopandas as gpd
import networkx as nx

import city2graph as c2g

# 1. 下载并重投影到米制 CRS
c2g.load_overture_data(
    place_name="Liverpool, UK",
    types=["building", "segment", "connector"],
    output_dir="./data/overture",
    prefix="liverpool_",
)
buildings = gpd.read_file("./data/overture/liverpool_building.geojson").to_crs(27700)
segments = gpd.read_file("./data/overture/liverpool_segment.geojson").to_crs(27700)
connectors = gpd.read_file("./data/overture/liverpool_connector.geojson").to_crs(27700)

# 2. 切分路段、生成 barrier_geometry
segments_processed = c2g.process_overture_segments(
    segments_gdf=segments,
    connectors_gdf=connectors,
    get_barriers=True,
)

# 3. 建形态学图（返回表）
nodes, edges = c2g.morphological_graph(
    buildings_gdf=buildings,
    segments_gdf=segments_processed,
    extent_buffer=100.0,
)

# 4. 检查表，再转图
print({k: len(v) for k, v in nodes.items()})
print({k: len(v) for k, v in edges.items()})
G = c2g.gdf_to_nx(nodes, edges, keep_geom=True)

# 5. 用 NetworkX 算移动图层上的度中心性
movement = G.subgraph(
    n for n, d in G.nodes(data=True) if d.get("node_type") == "movement"
).copy()
centrality = nx.degree_centrality(movement)
top5 = sorted(centrality.items(), key=lambda kv: kv[1], reverse=True)[:5]
print(top5)

# 6. 转回表并落盘
nodes_back, edges_back = c2g.nx_to_gdf(G)
print(nodes_back["movement"].shape)
print(edges_back[("movement", "connected_to", "movement")].shape)
nodes_back["movement"].to_file("./movement_nodes.gpkg", driver="GPKG")
```

这个流程里最容易出错的是第 3 步和第 4 步之间的衔接：形态学图的节点几何是**质心 Point**，而 `segment_geometry` / `tessellation_geometry` 保留了原始几何。转图时两者都会进节点属性，所以图对象里既有可计算的点，也有可绘制的面/线。
### 6.13.1 从邻近图到 NetworkX：最短的第二条链路

形态学图不是唯一的来源。邻近图（`knn_graph`、`contiguity_graph` 等）同样返回表，也同样能一键转图：

```python
import geopandas as gpd
import networkx as nx
from shapely.geometry import Point

import city2graph as c2g

pois = gpd.GeoDataFrame(
    {"name": [f"poi_{i}" for i in range(8)]},
    geometry=[Point(i * 100, (i % 3) * 100) for i in range(8)],
    crs="EPSG:3857",
).set_index("name")

# k 近邻图：返回 (nodes, edges) 两张表
knn_nodes, knn_edges = c2g.knn_graph(pois, k=3)
print(knn_edges.index.names)      # ['source', 'target'] 之类的两级索引

G_knn = c2g.gdf_to_nx(knn_nodes, knn_edges, directed=True)
print(G_knn.number_of_nodes(), G_knn.number_of_edges())

# 弱连通分量
print(sorted(nx.weakly_connected_components(G_knn), key=len, reverse=True))
```

这条链路说明一件事：只要函数返回「节点表 + 边表」，转换方式就完全一致，不需要为每种图类型记一套 API。这也是 City2Graph 把建图和转换分成两层的原因。

### 6.13.2 手工构造图再交给 nx_to_gdf

如果你在 NetworkX 里做了拓扑操作（加节点、删边、重连），想把结果写回 GeoDataFrame，只要补齐三个属性即可：

```python
import networkx as nx
from shapely.geometry import LineString

from city2graph import nx_to_gdf

G_manual = nx.Graph(crs="EPSG:3857", is_hetero=False)
G_manual.add_node(0, pos=(0.0, 0.0), name="A")
G_manual.add_node(1, pos=(100.0, 0.0), name="B")
G_manual.add_node(2, pos=(200.0, 0.0), name="C")
G_manual.add_edge(0, 1, length=100.0,
                  geometry=LineString([(0, 0), (100, 0)]))
G_manual.add_edge(1, 2, length=100.0,
                  geometry=LineString([(100, 0), (200, 0)]))

nodes_gdf, edges_gdf = nx_to_gdf(G_manual)
print(nodes_gdf)
print(edges_gdf)
```

必须满足的条件只有三条：

1. `G.graph["crs"]` 存在（否则还原出的表没有 CRS）；
2. `G.graph["is_hetero"]` 存在（`nx_to_gdf` 用它来选择重建分支）；
3. 每个节点有 `pos` 或 `geometry`（否则几何为 `None`）。

边几何可以不提供：缺省时用两端 `pos` 连直线。这在「只关心拓扑」的场合完全够用。

### 6.13.3 把 NetworkX 分析结果写回表

更常见的需求是反向：分析完图，把结果作为新列写回节点表。

```python
import networkx as nx
import pandas as pd

import city2graph as c2g

nodes, edges = c2g.morphological_graph(buildings, segments_processed)
G = c2g.gdf_to_nx(nodes, edges)

# 计算度中心性，结果键是图节点 ID（0..n-1）
deg = dict(G.degree())
btw = nx.betweenness_centrality(G)

# 通过 _original_index 映射回表索引
id_to_orig = {n: d["_original_index"] for n, d in G.nodes(data=True)}
type_of = {n: d.get("node_type") for n, d in G.nodes(data=True)}

movement_ids = [id_to_orig[n] for n in G.nodes if type_of[n] == "movement"]
movement_nodes = nodes["movement"].copy()
movement_nodes["degree"] = [deg[n] for n in G.nodes if type_of[n] == "movement"]
movement_nodes["betweenness"] = [btw[n] for n in G.nodes if type_of[n] == "movement"]
print(movement_nodes[["degree", "betweenness"]].describe())
```

这段代码的模式值得记住：`id_to_orig` 是「图节点 ID → 原表索引」的桥，所有 NetworkX 计算结果都通过它回到 pandas 索引空间。不要用行号对齐，图里的节点编号与表行号在异构场景下必然不同。

---


---

## 6.14 性能、内存与大图实践

转换本身通常是整个流程里最便宜的一步，但当节点到百万级、边到千万级时，几个默认行为会变成瓶颈。

### 6.14.1 三个内存热点

| 热点 | 位置 | 影响 | 缓解 |
| --- | --- | --- | --- |
| 节点 / 边属性字典 | `frame_records` 把每行转成 dict | 内存约为原表的 2–4 倍（Python 对象开销） | 转换前先 `drop` 掉不需要的列 |
| 几何属性副本 | `keep_geom=True` 存几何对象 | 每个几何是一个 Python 对象 | 不需要可视化时设 `keep_geom=False` |
| 原索引副本 | `_original_index` / `_original_edge_index` | 少量，但元组索引开销明显 | 尽量用整数索引 |

### 6.14.2 分批转换的建议写法

`gdf_to_nx` 没有内建的批量参数，需要自己切分：

```python
import geopandas as gpd
import networkx as nx

from city2graph import gdf_to_nx

def to_nx_in_batches(nodes, edges, batch_size=200_000):
    graphs = []
    edge_index = edges.index
    for start in range(0, len(edges), batch_size):
        chunk = edges.iloc[start:start + batch_size]
        used_ids = set(chunk.index.get_level_values(0)) | set(chunk.index.get_level_values(1))
        sub_nodes = nodes.loc[nodes.index.intersection(list(used_ids))]
        graphs.append(gdf_to_nx(sub_nodes, chunk, multigraph=True))
    return graphs
```

注意分批会切断跨越批次边界的连通性判断（例如连通分量算法），这类全局算法必须先合并图再做，或者直接在完整图上跑而不分批。

### 6.14.3 何时用 rustworkx 而不是 NetworkX

| 数据规模 | NetworkX 表现 | 建议 |
| --- | --- | --- |
| < 1 万节点 | 完全够用，接口最省心 | NetworkX |
| 1 万 – 10 万 | 最短路开始变慢（秒级） | 两种都行，按团队熟悉度 |
| 10 万 – 100 万 | 单源最短路数十秒到分钟级 | 转 rustworkx 做计算，NetworkX 只做结果装配 |
| > 100 万 | 内存与耗时都吃紧 | 只保留 rustworkx，避免全量属性搬运 |

转换到 rustworkx 本身也要遍历全图，因此「转一次、算多次」才划算。

### 6.14.4 属性裁剪示例

```python
drop_cols = ["barrier_geometry", "tessellation_geometry", "segment_geometry"]
nodes_slim = {k: v.drop(columns=[c for c in drop_cols if c in v.columns]) for k, v in nodes.items()}
edges_slim = {k: v.drop(columns=[c for c in drop_cols if c in v.columns]) for k, v in edges.items()}
G_slim = gdf_to_nx(nodes_slim, edges_slim, keep_geom=False)
print(G_slim.number_of_nodes(), G_slim.number_of_edges())
```

形态学图默认会把 `tessellation_geometry` 和 `segment_geometry` 一起带进节点属性。这两个列对图算法毫无用处，却是内存占用的大头，做纯拓扑分析时应当先裁掉。
### 6.14.5 转换开销的粗略测量

```python
import time

import geopandas as gpd

from city2graph import gdf_to_nx, nx_to_gdf

for n in (1_000, 10_000, 100_000):
    sub_nodes = nodes.iloc[:n]
    sub_edges = edges.iloc[:n]
    t0 = time.perf_counter()
    G = gdf_to_nx(sub_nodes, sub_edges, multigraph=True)
    t1 = time.perf_counter()
    nx_to_gdf(G)
    t2 = time.perf_counter()
    print(f"{n:>7} nodes  gdf_to_nx={t1 - t0:.3f}s  nx_to_gdf={t2 - t1:.3f}s")
```

经验量级：十万节点、十万边时，单向转换在秒级；开销主要来自 Python 对象构造，而不是几何运算。若发现明显慢于这个量级，先检查是否在几何匹配回退路径上（见 6.5.2）。

### 6.14.6 序列化建议

图对象不适合直接落盘（pickle 版本敏感、几何对象不可跨语言）。推荐只落盘表，图随用随建：

| 需求 | 做法 |
| --- | --- |
| 长期存储 | 存 `nodes.gpkg` / `edges.gpkg`，用时再 `gdf_to_nx` |
| 临时缓存 | `pickle` 表对象即可，比图对象小且稳定 |
| 给前端 / 其他语言 | 导出节点 / 边为 GeoJSON 或 Parquet |
| 训练用 | 直接 `gdf_to_pyg` 并把 `data.pt` 存下来（第 7 章） |

---


---

## 6.15 常见错误速查表

| 现象 | 可能原因 | 排查方法 | 修复 |
| --- | --- | --- | --- |
| `TypeError: If nodes is a dict, edges must also be a dict or None.` | 一个字典一个单表 | 打印 `type(nodes)` / `type(edges)` | 统一形态 |
| `TypeError: Edge type keys must be tuples of (source_type, relation_type, target_type)` | 边键写成两元组或用了列表 | 检查 `edges.keys()` | 改成三元 tuple |
| `ValueError: All GeoDataFrames must have the same CRS` | 分层数据 CRS 不同 | `gdf.crs` 逐个看 | `to_crs` 统一后再转 |
| 边数明显少于边表行数 | 端点 ID 找不到 / 坐标回退匹配失败 | 看有没有 `Could not find nodes for N edges` 日志 | 用 `set_index([u, v])` |
| 只有节点没有边，且无报错 | 节点是多边形、边表无 MultiIndex，走坐标回退 | `edges.index` 是否是 MultiIndex | 显式设两级索引 |
| 平行边消失 | `multigraph=False` | `edges.index.duplicated().any()` | `multigraph=True` |
| `nx_to_gdf` 返回单表而非二元组 | 只请求了一侧 | — | 按 6.8.3 的返回形态表判断 |
| 异构还原报 `KeyError` / 返回空字典 | `G.graph` 缺 `node_types` | `G.graph.get("node_types")` | 用 City2Graph 生成图，或手工补元数据 |
| 还原后 `crs` 为 `None` | 图是在没有 CRS 的表上转的 | `G.graph["crs"]` | 给输入表设 CRS |
| `validate_nx` 报 `Graph has no edges` | 图只有节点 | `G.number_of_edges()` | 先补边，或改用 `nx_to_gdf` |
| `ImportError: rustworkx` | 依赖缺失 | `pip show rustworkx` | 重新安装 `city2graph` |
| 往返后行序与原始表不一致 | 图迭代顺序不稳定 | 对比前先 `sort_index()` | 用索引对齐而非行号 |

---

## 6.16 本章 API 速查

| 函数 / 类 | 模块 | 一句话用途 |
| --- | --- | --- |
| `gdf_to_nx` | `city2graph.utils.conversion` | 表 → NetworkX 图（同构或异构） |
| `nx_to_gdf` | `city2graph.utils.conversion` | NetworkX 图 → 表 |
| `NxConverter` | `city2graph.utils.conversion` | 可复用参数的转换引擎 |
| `validate_gdf` | `city2graph.utils.conversion` | 表校验 + 类型检测 |
| `validate_nx` | `city2graph.utils.conversion` | 图校验 |
| `nx_to_rx` | `city2graph.utils.conversion` | NetworkX → rustworkx |
| `rx_to_nx` | `city2graph.utils.conversion` | rustworkx → NetworkX |
| `GraphMetadata` | `city2graph.base` | 图元数据容器 |
| `BaseGraphConverter` | `city2graph.base` | 转换器抽象基类 |
| `GeoDataProcessor` | `city2graph.base` | 几何 / CRS 处理工具集 |
| `symmetrize_edges` | `city2graph.utils.topology` | 给无向边补反向行 |
| `canonicalize_edges` | `city2graph.utils.topology` | 折叠互为反向的重复边 |
| `dual_graph` | `city2graph.utils.topology` | 原图 → 对偶图 |
| `remove_isolated_components` | `city2graph.utils.topology` | 只保留最大连通分量 |

---

## 6.17 小结

- 转换层的输入契约是「节点表 + 边表」；表是唯一真相，图对象只是带元数据的视图。
- `gdf_to_nx` 的两个开关 `multigraph` 与 `directed` 决定返回四类 NetworkX 图，二者互不干扰。
- 节点 ID 会被重新编号为连续整数，原索引保存在 `_original_index`；异构图的编号按节点类型分段偏移。
- 边连接优先按索引（边表必须是两级以上 `MultiIndex`），坐标匹配只是兜底且是精确比较，对非点节点几乎必然失败。
- `nx_to_gdf` 依赖 `G.graph` 中的 `GraphMetadata`；同构返回二元组，异构返回二元组字典，返回形态由输入图类型决定。
- `keep_geom=False` 会让边几何退化为直线，往返不再几何精确。
- rustworkx 互操作通过 `__nx_node_id__` / `__nx_edge_key__` 保留非整数节点 ID 与多重边 key，可以做无损往返。
- `as_nx` 已弃用；新代码统一走「先建表、再 `gdf_to_nx`」，并且它与 `duplicate_edges` 互斥。

### 练习

1. 构造一个 5 节点、6 条边的有向路网表，分别用 `multigraph=False/True` 转换，比较边数与 `G.edges` 的长度。
2. 手写一个 `nx.Graph(crs="EPSG:4326")`，节点只有 `x/y` 属性和 `population` 列，用 `nx_to_gdf` 还原，再用 `nx_to_pyg`（需装 PyG）转成 `Data`，观察 `pos` 与 `x` 张量的来源差异。
3. 把一个带三级索引的异构边表转成 NetworkX 图，再用 `nx_to_gdf` 还原，验证 `edge_key` 层级是否保持。
4. 用 `nx_to_rx` 转到一个 10 万节点的图上跑 `rx.dijkstra_shortest_paths`，比较与 `nx.single_source_dijkstra` 的耗时。

---

> 下一章进入 PyTorch Geometric：同样是「表 → 图对象」，但节点索引会变成张量行号，边索引会变成 `edge_index`，异构图会拆成 `HeteroData` 的多组存储。本章的元数据约定（`_original_index`、`edge_type`、`GraphMetadata`）会在下一章以 `node_mappings`、`edge_index_values` 的形式再次出现。


---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第05章-数据获取与OvertureMaps/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第07章-PyTorchGeometric转换与异构图/" class="chapter-nav__next">下一章 →</a>
</div>
