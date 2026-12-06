---
layout: default
title: 第13章 邻近图基础KNN与Delaunay
---

# 第13章 邻近图基础KNN与Delaunay

邻近图（proximity graph）把"距离近"编码成图的边。它是空间分析里最通用的一类建图方式：POI、公交站、传感器、人口格网都可以是节点，边则由某种距离判定生成。City2Graph 的 `proximity` 模块实现了 7 种经典邻近图，全部共享同一套距离度量（欧氏、曼哈顿、网络）、同一套输出约定与同一套参数校验。本章聚焦其中四种基础构造：KNN、Delaunay、Gabriel 与相对邻域图（RNG），并拆解它们背后的 `DistanceMetric` 与 `GraphBuilder` 基础设施。

---

## 13.1 本章导读

### 13.1.1 邻近图的谱系

四种图在数学上有严格的包含关系：

```text
Delaunay 三角剖分
   ⊃ Gabriel 图
        ⊃ 相对邻域图（RNG）
             ⊃ 欧氏最小生成树（EMST）
```

边密度从左到右递减：Delaunay 最密（平均度约 6），EMST 最稀疏（n−1 条边）。KNN 不属于这个包含链，它是"每个点固定连 k 个最近邻"的参数化构造，k 越大越密。

| 图 | 判定 | 平均度 | 连通性 | 典型用途 |
|----|------|--------|--------|----------|
| KNN | 每点连 k 个最近邻 | k | 不一定连通 | 局部邻域、GNN 构图 |
| Delaunay | 空圆准则 | ≈6 | 连通（平面） | 三角网、空间插值 |
| Gabriel | 直径圆内无其它点 | 3–4 | 连通 | 稀疏骨架 |
| RNG | 双圆月牙内无其它点 | 2–3 | 连通 | 更稀疏骨架 |
| EMST | 最小总长连通 | ≈2 | 连通 | 最小连通网 |

### 13.1.2 三种距离度量

所有函数都接受 `distance_metric` 参数，取值三个：

| 取值 | 含义 | 边几何 | 计算方式 |
|------|------|--------|----------|
| `"euclidean"` | 直线距离（L2） | 两点直连 | cKDTree，p=2 |
| `"manhattan"` | 街区距离（L1） | L 形折线（两段） | cKDTree，p=1 |
| `"network"` | 沿网络的最短路 | 沿路径的折线 | Dijkstra |

三者的边权与边几何都不同，这一点常被忽略。欧氏距离的边权就是边长；曼哈顿距离的边权是 L 形路径长度，几何也是 L 形（三段折线，见源码）：

```python
geoms.append(
    LineString([(p1[i][0], p1[i][1]), (p2[i][0], p1[i][1]), (p2[i][0], p2[i][1])])
)
```

网络距离的边权是最短路径长度，几何是沿网络的实际路径。

### 13.1.3 本章的函数地图

```text
proximity.py
├── knn_graph()                    # k 近邻
├── delaunay_graph()               # 三角剖分
├── gabriel_graph()                # Gabriel 图
├── relative_neighborhood_graph()  # RNG
├── DistanceMetric                 # 距离度量（内部）
├── GraphBuilder                   # 图构建器（内部）
├── NetworkXSearch                 # 单源最短路（内部）
└── SparseNetwork / SparseSearch   # 稀疏批量搜索（内部）
```

理解后四个内部类是读懂前四个函数的前提，所以本章先讲基础设施，再讲具体构造。

---

## 13.2 基础设施：DistanceMetric 与 GraphBuilder

### 13.2.1 DistanceMetric 的职责

`DistanceMetric` 是一个内部类（不在 `__all__` 中），负责三件事：

1. **名字归一化**：`_normalize_metric` 把大小写、别名统一；非法值抛 `ValueError: Unknown distance metric`；
2. **资源校验**：`validate(crs)` 检查 network 度量是否给了 `network_gdf`，以及 CRS 是否一致；
3. **距离矩阵/行**：`matrix(coords)` 返回稠密矩阵，`_iter_network_rows` 按需产出每源距离行。

```python
class DistanceMetric:
    def __init__(self, metric, network_gdf=None, network_weight=None):
        self.name = self._normalize_metric(metric)
        if self.name not in {"euclidean", "manhattan", "network"}:
            raise ValueError(f"Unknown distance metric: {metric}")
        ...
```

`validate` 的实现很短但很关键：

```python
def validate(self, crs):
    if self.name == "network":
        if self.network_gdf is None:
            raise ValueError("network_gdf is required for network distance metric")
        if crs and self.network_gdf.crs != crs:
            raise ValueError(f"CRS mismatch between inputs and network: {crs} != {self.network_gdf.crs}")
```

**注意 CRS 比较是精确相等**，不是"投影后兼容"。EPSG:3857 与 EPSG:900913 会被判为不同，即使它们实际相同。传参前统一 `to_crs` 到同一 EPSG 可避免。

### 13.2.2 三种距离矩阵的实现

| 方法 | 实现 | 复杂度 | 内存 |
|------|------|--------|------|
| `_euclidean_dm` | `sdist.cdist(coords, coords, metric="euclidean")` | O(n²) | O(n²) |
| `_manhattan_dm` | `sdist.cdist(coords, coords, metric="cityblock")` | O(n²) | O(n²) |
| `_network_dm` | 逐源 Dijkstra | O(n·(m log n)) | O(n²) |

只有 `matrix()` 会真正生成稠密矩阵，而**公开函数大多不用它**——为了省内存，它们改用"逐源行"迭代：

```python
for indices, row in metric._iter_network_rows(builder.coords, cutoff=radius):
    ...
```

这个设计使得 network 度量在 10 万节点上仍可运行，而稠密矩阵在 1 万节点就会吃掉 800 MB。

### 13.2.3 网络度量的支撑设施

network 度量需要一张 NetworkX 图作为支撑：

```python
def _get_network_support(self):
    if self._network_cache is None:
        net_nx = gdf_to_nx(edges=self.network_gdf)
        pos = nx.get_node_attributes(net_nx, "pos")
        if not pos:
            raise ValueError("network_gdf must include geometries with valid node positions")
        ...
```

要点：

1. `network_gdf` 是**边表**，函数内部用 `gdf_to_nx(edges=...)` 转成图；
2. 节点必须有 `pos` 属性（来自线段的端点坐标）；
3. 权重属性名由 `_resolve_network_weight_attribute` 决定：优先用 `network_weight`，否则自动计算边长并写入内部属性 `__c2g_edge_length`。

自动计算的逻辑：

```python
for u, v, data in graph.edges(data=True):
    existing = data.get(AUTO_NETWORK_LENGTH_ATTR)
    if isinstance(existing, _REAL_NUMBER_TYPES):
        continue
    geom = data.get(geometry_column)
    if geom is not None and hasattr(geom, "length"):
        candidate = float(getattr(geom, "length", 0.0))
    elif u in pos and v in pos:
        ...
        candidate = math.hypot(vx - ux, vy - uy)
    else:
        candidate = 0.0
    data[AUTO_NETWORK_LENGTH_ATTR] = candidate
```

若有几何列则用几何长度；否则用端点坐标算直线距离；两者都没有则记 0。这解释了为什么"网络距离"有时会退化成直线距离——如果 `network_gdf` 没有几何列且节点没有 `pos`，所有边权都是 0。

### 13.2.4 点吸附到网络

样本点通常不在网络节点上，需要先吸附：

```python
def _snap_to_network(self, coords):
    _net_nx, _pos, net_coords, net_ids, _weight_attr = self._get_network_support()
    if self._net_kdtree is None:
        self._net_kdtree = cKDTree(net_coords)
    _, idx = self._net_kdtree.query(coords)
    return [net_ids[int(i)] for i in np.atleast_1d(idx)]
```

用 cKDTree 找最近的网络节点。这意味着**精度受网络节点密度限制**：如果街道只有稀疏的端点节点，吸附误差可能达到半条街的长度。改善方式：

| 方式 | 做法 | 效果 |
|------|------|------|
| 加密网络节点 | 把长街道按 10 m 打断 | 吸附误差 < 10 m |
| 用边吸附 | City2Graph 的 `network_costs` 支持 `connect_to="edge"` | 精确到边上（见第 23 章） |
| 手动打断 | 在关键点位 `split` 街道 | 针对性强 |

### 13.2.5 GraphBuilder 的生命周期

`GraphBuilder` 是公开函数的公共骨架，典型用法：

```python
metric = DistanceMetric(distance_metric, network_gdf, network_weight)
builder = GraphBuilder(gdf, metric, directed=False)
builder.prepare_nodes()          # 抽质心、加节点、校验 CRS
# ... 计算边 ...
builder.add_edges(edges)         # 补权重与几何
return builder.to_output(as_nx, duplicate_edges=duplicate_edges)
```

`prepare_nodes` 做四件事：

```python
validated_nodes, _, _ = validate_gdf(nodes_gdf=self.gdf)
geom = geometry.loc[self.gdf.index] if geometry is not None else self.gdf.geometry
centroids = geom.centroid
self.coords = np.column_stack([centroids.x, centroids.y])
self.node_ids = list(self.gdf.index)
...
self.G.graph["crs"] = self.gdf.crs
self.G.graph["node_geom_cols"] = list(self.gdf.select_dtypes(include=["geometry"]).columns)
self.G.graph["node_index_names"] = list(self.gdf.index.names)
self.metric.validate(self.gdf.crs)
```

注意 `centroids`：**节点的位置是几何的质心**，不是原始点。对点数据无差别；对面数据（例如行政区）则是质心；对线数据（例如街道）也是质心。若想用其它位置，只能预先构造点几何。

### 13.2.6 边权与边几何的生成

`add_edges` 分成两步：先加边，再补属性：

```python
edge_list = list(edges)
self.G.add_edges_from(edge_list)
weights, geoms = self._compute_edge_data(edge_list)
for (u, v), (weight, geometry) in attributes.items():
    self.G[u][v].update(weight=weight, geometry=geometry)
```

`_compute_edge_data` 按度量分流：

| 度量 | 权重 | 几何 |
|------|------|------|
| euclidean | 距离矩阵取值，或 `np.hypot` | 两点直连线 |
| manhattan | `abs(dx) + abs(dy)` | L 形三段折线 |
| network | 最短路长度 | 沿网络路径 |

network 分支最复杂，因为它要把每条图边映射到网络路径上：

```python
snapped = self.metric._snap_to_network(self.coords)
nearest = {self.node_ids[i]: s for i, s in enumerate(snapped)}
edges_by_src_nn: dict[Any, list[int]] = {}
for i, (u, _v) in enumerate(edges):
    edges_by_src_nn.setdefault(nearest[u], []).append(i)
```

**为什么要按吸附节点分组？** 因为多个样本点可能吸附到同一个网络节点，它们共享一次 Dijkstra 搜索。这是 network 度量最重要的优化。

### 13.2.7 to_output 与 duplicate_edges

`to_output` 是统一的出口：

```python
if as_nx:
    return self.G
nodes, edges = nx_to_gdf(self.G, nodes=True, edges=True)
if duplicate_edges:
    edges = symmetrize_edges(edges)
return nodes, edges
```

三个细节：

1. `as_nx=True` 直接返回图，节点带 `pos`/原属性，边带 `weight`/`geometry`；
2. GeoDataFrame 输出经 `nx_to_gdf` 转换，节点取自图节点属性，边取自边属性；
3. `duplicate_edges` 只对 GeoDataFrame 输出生效，且必须在无向图上（对偶边会重复）。

---

## 13.3 knn_graph：k 近邻图

### 13.3.1 函数签名

```python
knn_graph(
    gdf: gpd.GeoDataFrame,
    k: int = 5,
    distance_metric: str = "euclidean",
    network_gdf: gpd.GeoDataFrame | None = None,
    network_weight: str | None = None,
    *,
    target_gdf: gpd.GeoDataFrame | None = None,
    as_nx: bool | None = None,
    duplicate_edges: bool = False,
) -> tuple[gpd.GeoDataFrame, gpd.GeoDataFrame] | nx.Graph
```

### 13.3.2 参数详解

| 参数 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `gdf` | GeoDataFrame | 必填 | 节点集，索引即节点 ID |
| `k` | int | `5` | 每个节点连的最近邻数量，必须为正 |
| `distance_metric` | str | `"euclidean"` | `"euclidean"` / `"manhattan"` / `"network"` |
| `network_gdf` | GeoDataFrame | `None` | network 度量必填 |
| `network_weight` | str | `None` | 网络权重列名；省略则用几何长度 |
| `target_gdf` | GeoDataFrame | `None` | 传入则有向：`gdf` → `target_gdf` 的 k 近邻 |
| `as_nx` | bool | `None` | 已废弃 |
| `duplicate_edges` | bool | `False` | 双向边表；与 `as_nx`/`target_gdf` 互斥 |

### 13.3.3 无向模式的实现

无向模式（`target_gdf=None`）走 cKDTree：

```python
p_norm = 1 if metric.name == "manhattan" else 2
n_neigh = min(k + 1, len(builder.coords))
tree = cKDTree(builder.coords)
_, idxs = tree.query(builder.coords, k=n_neigh, p=p_norm)
idxs = idxs.reshape(len(builder.coords), -1)
edges = [
    (builder.node_ids[i], builder.node_ids[j])
    for i, neigh in enumerate(idxs)
    for j in neigh[neigh != i][:k]
]
```

三个关键点：

1. **查询 k+1 个**：因为第一个通常是自身（距离 0）。多查一个才能保证剔除自身后仍有 k 个。
2. **按索引剔除自身**（`neigh != i`），不是按位置。注释解释了原因："Coincident points are all at distance 0, so a point is not necessarily its own first neighbour"——重合点会让自身不在第一个位置。
3. **用 PPT 范数**（`p=1` 或 `p=2`），cKDTree 原生支持，无需手工改度量。

k 的自适应裁剪：

```python
n_neigh = min(k + 1, len(builder.coords))
```

若 k ≥ n−1，查询退化为全排序，不会报错。这与文档中"k 必须小于节点数"的说法略有出入——实现上做了保护，但语义上 k 应 ≤ n−1。

### 13.3.4 网络模式的实现

网络模式不用稠密矩阵，而是逐源行：

```python
n = len(builder.coords)
selections = [np.empty(0, dtype=np.intp)] * n
for indices, row in metric._iter_network_rows(builder.coords):
    nearest = closest_positions(row, k + 1)
    for i in indices:
        neighbours = nearest[nearest != i][:k]
        selections[i] = neighbours[row[neighbours] < np.inf]
        metric._remember_targets(builder.coords[selections[i]])
edges = [(builder.node_ids[i], builder.node_ids[j]) for i in range(n) for j in selections[i]]
```

与欧氏模式的三处差异：

| 差异 | 欧氏 | 网络 |
|------|------|------|
| 候选来源 | cKDTree 查询 | 逐源 Dijkstra 行 |
| 不可达处理 | 不存在 | `row[...] < np.inf` 过滤 |
| 几何缓存 | 不需要 | `_remember_targets` 按需记录路径 |

`closest_positions` 是 `base.py` 的工具函数，返回距离最小的 k+1 个位置（按距离排序）。它内部用 `np.argpartition` 做部分排序，复杂度 O(n)。

**不可达节点会被静默丢弃**：如果两个点之间没有网络路径，它们不会连边。这意味着 network 模式的边数可能显著少于 k·n。

### 13.3.5 有向模式与 target_gdf

传 `target_gdf` 时走 `_directed_graph`：

```python
if target_gdf is not None:
    return _directed_graph(
        src_gdf=gdf, dst_gdf=target_gdf,
        distance_metric=distance_metric, method="knn", param=k,
        as_nx=as_nx, network_gdf=network_gdf, network_weight=network_weight,
    )
```

有向模式的特点：

| 方面 | 无向 | 有向（target_gdf） |
|------|------|--------------------|
| 节点 ID | 原索引 | 加命名空间 `("src", id)` / `("dst", id)` |
| 边方向 | 无 | src → dst |
| 节点表 | 单层 | 两层拼接，带 `node_type` 列 |
| k 含义 | 每点 k 个邻居 | 每个 src 点连 k 个 dst 点 |

命名空间的实现：

```python
unique_src_ids = GeoDataProcessor.wrap_layer_ids(src_ids, "src")
unique_dst_ids = GeoDataProcessor.wrap_layer_ids(dst_ids, "dst")
```

这保证即使 src 与 dst 索引值相同，节点也不会冲突。输出的节点表带 `_original_index` 列，记录原始索引。

### 13.3.6 输出结构

| 输出 | 列 / 属性 | 说明 |
|------|-----------|------|
| 节点表 | 原列 + `geometry` | 几何为质心（Point） |
| 边表 | `weight`, `geometry` | MultiIndex，名为 `source`/`target`（无向）或不变 |
| nx 图 | 节点带 `pos` + 原属性，边带 `weight`/`geometry` | `G.graph["crs"]` 有 CRS |

### 13.3.7 示例

```python
import geopandas as gpd
from shapely.geometry import Point
import city2graph as c2g

points = gpd.GeoDataFrame(
    {"name": [f"p{i}" for i in range(20)]},
    geometry=[Point(x, y) for x, y in [(0,0),(1,0),(2,0),(0,1),(1,1),(2,1),
                                        (0,2),(1,2),(2,2),(3,3),(4,3),(5,3),
                                        (3,4),(4,4),(5,4),(3,5),(4,5),(5,5),
                                        (10,10),(11,10)]],
    crs="EPSG:3857",
).set_index("name")

nodes, edges = c2g.knn_graph(points, k=3)
print(len(nodes), len(edges))

# 查看某个点的邻居
sub = edges.xs("p0", level=0)
print(sub.index.tolist()[:5])
```

### 13.3.8 k 的选择

| k 值 | 效果 | 适用 |
|------|------|------|
| 1 | 单向最近邻，图可能不连通 | 极端稀疏骨架 |
| 3–5 | 局部邻域，通常连通 | GNN 构图、聚类 |
| 8–15 | 邻域较宽，边数多 | 密度估计、可视化 |
| ≥ n | 退化为全连接（但受 `n_neigh` 限制） | 不推荐 |

经验规则：k 取 `sqrt(n)` 的整数部分，或按"希望平均度"设定（无向 KNN 的平均度约 k，因为每条边被两端各记一次后再去重）。

---

## 13.4 delaunay_graph：Delaunay 三角剖分

### 13.4.1 函数签名

```python
delaunay_graph(
    gdf: gpd.GeoDataFrame,
    distance_metric: str = "euclidean",
    network_gdf: gpd.GeoDataFrame | None = None,
    network_weight: str | None = None,
    *,
    as_nx: bool | None = None,
    duplicate_edges: bool = False,
) -> tuple[gpd.GeoDataFrame, gpd.GeoDataFrame] | nx.Graph
```

### 13.4.2 参数

| 参数 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `gdf` | GeoDataFrame | 必填 | 节点集，索引即 ID |
| `distance_metric` | str | `"euclidean"` | 只影响边权与几何，不影响拓扑 |
| `network_gdf` | GeoDataFrame | `None` | network 度量必填 |
| `network_weight` | str | `None` | 网络权重列 |
| `as_nx` | bool | `None` | 已废弃 |
| `duplicate_edges` | bool | `False` | 双向边表 |

**关键概念**：`distance_metric` 在 Delaunay 里**不改变拓扑**——三角剖分永远基于平面欧氏几何，度量只用来计算边权和边几何。这与 KNN 完全不同（KNN 的邻居集随度量变化）。

### 13.4.3 实现

```python
if len(builder.coords) < 3:
    return builder.to_output(as_nx, duplicate_edges=duplicate_edges)

tri = Delaunay(builder.coords)
edges = {
    (builder.node_ids[i], builder.node_ids[j])
    for simplex in tri.simplices
    for i, j in combinations(simplex, 2)
}
```

三步：

1. **少于 3 点直接返回空图**：Delaunay 至少需要 3 个不共线点；
2. **scipy.spatial.Delaunay** 求单纯形（三角形）；
3. **每个三角形的三条边**转成节点对，用 `set` 去重（相邻三角形共享边）。

复杂度 O(n log n)（scipy 用 Qhull）。

### 13.4.4 退化情况

| 输入 | 行为 |
|------|------|
| 0–2 个点 | 返回空图（无异常） |
| 3 个共线点 | scipy 抛 `QhullError`（未捕获） |
| 大量重合点 | Qhull 可能抛错或产生退化单纯形 |
| 数据量极大（> 10⁶） | 内存与时间显著上升 |

共线点是常见陷阱：例如所有点都在同一条道路上。

```python
# 检测共线风险
coords = np.column_stack([points.geometry.x, points.geometry.y])
if len(coords) >= 3:
    centered = coords - coords.mean(axis=0)
    _, s, _ = np.linalg.svd(centered, full_matrices=False)
    if s[1] < 1e-9:
        print("所有点近似共线，Delaunay 会失败")
```

### 13.4.5 示例

```python
nodes, edges = c2g.delaunay_graph(points)
print(f"节点 {len(nodes)}，边 {len(edges)}")
# 平面 Delaunay 的边数约为 3n - 3 - h（h 为凸包点数）
```

---

## 13.5 gabriel_graph：直径空圆

### 13.5.1 判定条件

Gabriel 图的边 `(u, v)` 满足：以 `uv` 为直径的**开圆盘内没有其它节点**。等价判定：

```text
d(u,w)² + d(v,w)² < d(u,v)²  对任意 w 都不成立
```

它的几何意义是：`w` 落在以 `uv` 为直径的圆内，当且仅当 `uv` 在 `w` 处的张角为钝角。

### 13.5.2 函数签名与参数

```python
gabriel_graph(
    gdf: gpd.GeoDataFrame,
    distance_metric: str = "euclidean",
    network_gdf: gpd.GeoDataFrame | None = None,
    network_weight: str | None = None,
    *,
    as_nx: bool | None = None,
    duplicate_edges: bool = False,
) -> tuple[gpd.GeoDataFrame, gpd.GeoDataFrame] | nx.Graph
```

参数与 Delaunay 完全一致。

### 13.5.3 实现：先 Delaunay 再过滤

Gabriel 图是 Delaunay 的子图，所以实现只需求出 Delaunay 边，再逐条检验：

```python
delaunay_edges = {
    tuple(sorted((i, j)))
    for simplex in Delaunay(builder.coords).simplices
    for i, j in combinations(simplex, 2)
}

kept_edges = set()
tree = cKDTree(coords)
for i, j in delaunay_edges:
    candidates = _nearby_edge_points(tree, coords, i, j)
    dots = np.einsum("ij,ij->i", coords[i] - candidates, coords[j] - candidates)
    if not np.any(dots < 0.0):
        kept_edges.add((builder.node_ids[i], builder.node_ids[j]))
```

判定用的是点积而非平方距离：`(u−w)·(v−w) < 0` 等价于 `w` 在直径圆内。用向量化 `einsum` 一次算出所有候选的判定值。

### 13.5.4 候选剪枝：_nearby_edge_points

朴素做法是对每条边检查全部 n 个点，复杂度 O(n·m)。实现用了一个保守的包围盒剪枝：

```python
def _nearby_edge_points(tree, coords, i, j):
    radius = np.linalg.norm(coords[i] - coords[j])
    padding = np.finfo(float).eps * max(float(np.max(np.abs(coords[[i, j]]))), radius, 1.0) * 64
    return coords[tree.query_ball_point(coords[i], radius + padding, p=np.inf)]
```

逻辑：

1. 任何见证点 `w` 必须比 `j` 更接近 `i`（因为它在以 `ij` 为直径的圆内），所以 `|w − i| < |i − j|`；
2. 用 `query_ball_point` 的 **L∞ 范数**（`p=np.inf`）查询半径 `|i−j|` 的方形邻域，它是内切圆的超集，保证不漏；
3. 加一个与坐标量级相关的 `padding` 防止浮点舍入把边界点漏掉（`eps * max(|coord|, radius, 1) * 64`）。

这是一个"保守剪枝 + 精确判定"的范式：剪枝只影响性能，不影响正确性。

### 13.5.5 边界情况

| 情况 | 行为 |
|------|------|
| 0–1 个点 | 返回空图 |
| 恰好 2 个点 | 返回唯一一条边 |
| 共线点 | Delaunay 抛错 |
| 重合点 | 点积判定为 0，不满足 `< 0`，重合点之间可能连边 |

### 13.5.6 复杂度

文档给的是 O(n log n + m·k)：`m` 是 Delaunay 边数，`k` 是平均候选数。由于剪枝后候选集很小，实际接近 O(n log n)。

### 13.5.7 示例

```python
g_nodes, g_edges = c2g.gabriel_graph(points)
d_nodes, d_edges = c2g.delaunay_graph(points)
print(f"Delaunay {len(d_edges)} 条，Gabriel {len(g_edges)} 条")
print(f"保留比例: {len(g_edges)/len(d_edges):.1%}")
```

平面点集的经验比例是 40%–60%。

## 13.6 relative_neighborhood_graph：月牙空区

### 13.6.1 判定条件

相对邻域图（Relative Neighborhood Graph, RNG）的边 `(u, v)` 满足：不存在第三个点 `w` 同时满足 `d(u,w) < d(u,v)` 与 `d(v,w) < d(u,v)`。几何上，以 `u`、`v` 为圆心、`d(u,v)` 为半径的两个开圆盘的**交集（月牙形）**内没有其它点。

### 13.6.2 与 Gabriel 的关系

```text
RNG ⊆ Gabriel ⊆ Delaunay
```

两者的判定差异：

| 图 | 判定区域 | 条件 |
|----|----------|------|
| Gabriel | 以 `uv` 为直径的圆 | `(u−w)·(v−w) < 0` |
| RNG | 两个半径 `d(u,v)` 的圆之交 | `d(u,w) < d(u,v)` 且 `d(v,w) < d(u,v)` |

Gabriel 的判定区域更小（直径圆 ⊂ 月牙），所以 Gabriel 的边更多。

### 13.6.3 函数签名

```python
relative_neighborhood_graph(
    gdf: gpd.GeoDataFrame,
    distance_metric: str = "euclidean",
    network_gdf: gpd.GeoDataFrame | None = None,
    network_weight: str | None = None,
    *,
    as_nx: bool | None = None,
    duplicate_edges: bool = False,
) -> tuple[gpd.GeoDataFrame, gpd.GeoDataFrame] | nx.Graph
```

参数与 Delaunay/Gabriel 一致。

### 13.6.4 实现

```python
for i, j in cand_edges:
    candidates = _nearby_edge_points(tree, coords, i, j)
    dots = np.einsum("ij,ij->i", coords[i] - candidates, coords[j] - candidates)
    if np.any(dots < 0.0):
        continue
    dij2 = np.dot(coords[i] - coords[j], coords[i] - coords[j])
    threshold = dij2 - np.finfo(float).eps * max(dij2, 1.0) * 64.0
    di2 = np.sum((candidates - coords[i]) ** 2, axis=1) < threshold
    dj2 = np.sum((candidates - coords[j]) ** 2, axis=1) < threshold
    closer_both = np.where(di2 & dj2)[0]
    if len(closer_both) == 0:
        kept_edges.add((builder.node_ids[i], builder.node_ids[j]))
```

三段逻辑值得细看：

1. **`dots < 0.0` 的提前跳过**：点积为负意味着候选点在直径圆内，但直径圆内 ⇒ 必然在月牙内（月牙包含直径圆）吗？实际上直径圆是月牙的内切圆，直径圆内一定在月牙内。所以这一步是快速否定——有点积为负的见证者，直接排除。
2. **平方距离比较**：避免开方，用 `d²` 比较。`threshold = dij2 − ε`，减去一个与量级相关的容差，把"严格小于"的边界情况（浮点相等）排除在"更近"之外。
3. **`di2 & dj2`**：同时比 `u` 和 `v` 都近，才是月牙内的见证点。

这个实现比 Gabriel 多一次平方距离计算，但候选集相同，因为 RNG ⊆ Delaunay 且 RNG ⊆ Gabriel（月牙内的点一定在直径圆内）。用 `_nearby_edge_points` 的 L∞ 包围盒足以覆盖两类见证点。

### 13.6.5 边界情况

| 情况 | 行为 |
|------|------|
| 0–1 个点 | 空图 |
| 恰好 2 个点 | 唯一一条边 |
| 3 个共线点 | Delaunay 抛错 |
| 完全重合的点 | 距离 0，判定退化 |

### 13.6.6 示例：三种稀疏骨架对比

```python
d_nodes, d_edges = c2g.delaunay_graph(points)
g_nodes, g_edges = c2g.gabriel_graph(points)
r_nodes, r_edges = c2g.relative_neighborhood_graph(points)

import pandas as pd
print(pd.DataFrame([
    {"graph": "Delaunay", "edges": len(d_edges)},
    {"graph": "Gabriel", "edges": len(g_edges)},
    {"graph": "RNG", "edges": len(r_edges)},
]))
```

在均匀分布的点集上，典型比例是 100 : 45 : 30。

---

## 13.7 三种距离度量的深入对比

### 13.7.1 拓扑是否改变

这是最容易混淆的一点：

| 函数 | euclidean | manhattan | network |
|------|-----------|-----------|---------|
| `knn_graph` | 邻域按 L2 | 邻域按 L1（**拓扑改变**） | 邻域按最短路（**拓扑改变**） |
| `delaunay_graph` | 拓扑固定 | 拓扑固定 | 拓扑固定 |
| `gabriel_graph` | 拓扑固定 | 拓扑固定 | 拓扑固定 |
| `relative_neighborhood_graph` | 拓扑固定 | 拓扑固定 | 拓扑固定 |

原因：Delaunay/Gabriel/RNG 的拓扑由**平面欧氏几何**定义（空圆、空月牙是欧氏概念），度量参数只影响后续的边权与边几何计算。KNN 的"邻居"直接依赖距离，所以度量一变，邻居集就变。

这个差异很重要：如果你用 `delaunay_graph` + `distance_metric="network"`，得到的是"欧氏三角网 + 网络路径权重"的混合体。它是否有意义，取决于你的建模意图。

### 13.7.2 曼哈顿几何的真实形态

曼哈顿距离的边几何不是两点连线，而是 L 形三段折线：

```python
LineString([
    (x1, y1),
    (x2, y1),   # 先水平走到目标 x
    (x2, y2),   # 再垂直走到目标 y
])
```

源码里写作 `[(p1[0], p1[1]), (p2[0], p1[1]), (p2[0], p2[1])]`，即"先 x 后 y"。这个约定影响可视化：所有曼哈顿边都先横后竖，形成规律的城市街区感。

若希望"先竖后横"，没有参数可调，只能自己重算几何。

### 13.7.3 网络距离的无解与丢弃

network 度量有两类边界：

| 情况 | 表现 |
|------|------|
| 两站不连通 | KNN 中该邻居被丢弃（`row[neighbours] < np.inf`）；Delaunay 中边保留但权重为 `inf` |
| 网络不完整 | 吸附点可能落在网络的非连通分量上 |

**Delaunay 不会因网络不连通而删边**——拓扑是欧氏的，网络只负责权重。因此可能出现权重为 `inf` 的边：

```python
_, dn_edges = c2g.delaunay_graph(points, distance_metric="network", network_gdf=streets)
print((dn_edges["weight"] == float("inf")).sum())
```

这类边在下游算法（最短路、中心性）中通常会被忽略，但最好显式过滤：

```python
dn_edges = dn_edges[np.isfinite(dn_edges["weight"])]
```

### 13.7.4 network_weight 的选择

`network_weight` 允许用街道属性当权重，常见选择：

| 列 | 语义 | 适用 |
|----|------|------|
| 几何长度（默认） | 物理距离 | 通用 |
| `travel_time_sec` | 通行时间 | 可达性分析 |
| `max_speed_kph` 的倒数 | 通行时间近似 | 缺少时间字段时 |
| `cost` | 自定义成本 | 带坡度的步行、带收费的车行 |

传入后必须先校验：所有权重非负、非 NaN（正无穷允许，表示不可通行）：

```python
def _validate_preferred_network_weight(graph, preferred_attr):
    ...
    if missing:
        raise ValueError(f"Edges missing numeric '{preferred_attr}' attribute required for network weights; examples: {sample}")
    if invalid:
        raise ValueError(f"Network weights in '{preferred_attr}' must be non-negative and not NaN; examples: {sample}")
```

典型报错与修复：

| 报错 | 原因 | 修复 |
|------|------|------|
| `Edges missing numeric 'weight' attribute` | 该列有 NaN 或非数值 | `fillna` 或换列 |
| `must be non-negative and not NaN` | 存在负值 | 清洗负值；不可通行用 `inf` |

---

## 13.8 性能特征与规模上限

### 13.8.1 复杂度对照

| 函数 | 欧氏 | 曼哈顿 | 网络 |
|------|------|--------|------|
| `knn_graph` | O(n log n) | O(n log n) | O(n·(m log n)) |
| `delaunay_graph` | O(n log n) | O(n log n)（拓扑同） | 同左 + 网络搜索 |
| `gabriel_graph` | O(n log n + m·k) | 同左 | 同左 + 路径计算 |
| `relative_neighborhood_graph` | O(n log n + m·k) | 同左 | 同左 |
| `euclidean_minimum_spanning_tree` | O(n log n) | O(n²)（候选为完全图） | O(n²) |

网络度量的瓶颈是 Dijkstra：每个吸附点一次，O((m log n))。若有 n 个样本点，总代价 O(n·m log n)。

### 13.8.2 实测规模建议

| 节点数 | 推荐做法 |
|--------|----------|
| < 10,000 | 任何函数、任何度量都可直接跑 |
| 1 万–10 万 | 欧氏/曼哈顿直接跑；网络度量先评估连通分量数 |
| 10 万–100 万 | 欧氏可用；网络度量考虑先按可达性分组、分批 |
| > 100 万 | 用 `knn_graph` 且 `distance_metric="euclidean"`；其它需分块 |

### 13.8.3 内存陷阱

| 操作 | 内存 |
|------|------|
| `DistanceMetric.matrix()`（稠密） | 8·n² 字节 |
| `_iter_network_rows`（逐源行） | O(m) |
| Delaunay 单纯形 | O(n) |
| Gabril/RNG 候选剪枝 | O(n) 每次查询 |

`matrix()` 在公开函数里很少被调用，但如果你自己写扩展代码时调了它，10 万节点就是 80 GB——必然 OOM。

### 13.8.4 并行化

City2Graph 的邻近函数本身不并行。外部并行有两个层次：

| 层次 | 做法 | 注意事项 |
|------|------|----------|
| 数据分块 | 按行政区/网格切开，分别建图 | 块边界会丢失跨块边，需重叠区 |
| 任务并行 | `joblib` 跑多个 `knn_graph` | 每个进程独立内存，注意 OOM |

分块后拼接时要处理边界边缺失。常用做法是块外扩一个半径（≥ 最大边长），建完图再裁剪：

```python
expanded = buildings[buildings.intersects(tile.buffer(max_edge_len))]
nodes, edges = c2g.knn_graph(expanded, k=5)
edges = edges[edges.index.get_level_values(0).isin(tile.index)]
```

---

## 13.9 常见错误与排错

### 13.9.1 错误速查表

| 报错 / 现象 | 原因 | 修复 |
|-------------|------|------|
| `ValueError: network_gdf is required` | 用了 network 但没传网络 | 传 `network_gdf` |
| `CRS mismatch between inputs and network` | 点与网络的 CRS 不同 | 统一 `to_crs` |
| `ValueError: Unknown distance metric` | 拼写错误 | 只用三个合法值 |
| `QhullError` | 点共线或退化 | 加抖动或换 KNN |
| 边数为 0 | 点数 < 3（Delaunay/Gabriel/RNG）或 k=0 | 检查数据量 |
| 大量权重为 `inf` | 网络不连通 | 过滤或补全网络 |
| `duplicate_edges=True` 报错 | 同时 `as_nx=True` 或给了 `target_gdf` | 二选一 |
| 节点几何不是原点 | 输入是点但被当质心 | 点几何的质心就是自身，无问题 |

### 13.9.2 坐标重合的处理

多个点完全重合时，KNN 的 `neigh != i` 按索引剔除自身，不会误删；但 Delaunay 可能产生退化单纯形。建议先去重：

```python
dup = points.geometry.duplicated(keep=False)
print(f"重合几何: {dup.sum()}")
points = points[~points.geometry.duplicated(keep="first")]
```

去重会丢失属性差异。如果重合点有不同属性（例如同一栋楼里的多个 POI），应保留并接受几何退化，或加微小抖动：

```python
points["geometry"] = points.geometry.apply(
    lambda g: Point(g.x + np.random.uniform(-0.01, 0.01), g.y + np.random.uniform(-0.01, 0.01))
)
```

抖动必须远小于分析尺度（0.01 m 对城市尺度无影响）。

### 13.9.3 边表索引的使用

无向输出（`as_nx=False`、`duplicate_edges=False`）的边表是 MultiIndex，每对只出现一次。查询某节点的邻居必须用 `duplicate_edges=True`：

```python
_, e = c2g.knn_graph(points, k=3, duplicate_edges=True)
neighbors = e.xs("p0", level=0)
```

否则只能查到该节点作为 `source` 的那些边。

### 13.9.4 GraphBuilder 的隐藏行为

| 行为 | 影响 |
|------|------|
| 节点几何取质心 | 面/线数据的坐标不是原始点 |
| `validate_gdf` 可能修改 gdf | 返回的节点表是校验后的副本 |
| `G.graph` 存 crs/node_geom_cols | 转 nx 后可读取 |
| 边属性用 `update` | 重复边后者覆盖前者 |

若你的输入 gdf 有多列几何，`prepare_nodes` 会把它们都记进 `node_geom_cols`，但只用活动几何列算质心。

---

## 13.10 综合示例：POI 邻近图与网络度量

### 13.10.1 数据准备

```python
import warnings
warnings.filterwarnings("ignore")

import geopandas as gpd
import networkx as nx
import numpy as np
import osmnx as ox
import matplotlib.pyplot as plt

import city2graph as c2g

poi = ox.features_from_point(
    (35.658514, 139.70133),
    tags={"amenity": ["restaurant"]},
    dist=1000,
)
poi = poi[poi.index.get_level_values("element") == "node"].to_crs(epsg=6677)

G_streets = ox.graph_from_point((35.658514, 139.70133), dist=1000)
streets = c2g.nx_to_gdf(G_streets, nodes=False, edges=True).to_crs(epsg=6677)

print(len(poi), len(streets))
```

### 13.10.2 三种度量对比

```python
graphs = {}
for metric in ("euclidean", "manhattan"):
    _, e = c2g.knn_graph(poi, k=5, distance_metric=metric)
    graphs[metric] = e

_, e_net = c2g.knn_graph(
    poi, k=5, distance_metric="network", network_gdf=streets
)
graphs["network"] = e_net

for name, e in graphs.items():
    print(f"{name}: {len(e)} 边，平均权重 {e['weight'].mean():.1f}")
```

### 13.10.3 可视化对比

```python
fig, axes = plt.subplots(1, 3, figsize=(18, 6))
for ax, (name, e) in zip(axes, graphs.items()):
    poi.plot(ax=ax, color="#333333", markersize=6)
    e.plot(ax=ax, color="#1f77b4", linewidth=0.6, alpha=0.7)
    ax.set_title(f"KNN (k=5) — {name}")
    ax.set_axis_off()
plt.tight_layout()
plt.show()
```

观察差异：欧氏与曼哈顿的边几乎重合（只在小尺度上有别），网络度量的边会沿街道走，出现明显的"绕行"。

### 13.10.4 中心性分析

```python
G = c2g.knn_graph(poi, k=5, as_nx=True)
degree = nx.degree_centrality(G)
betweenness = nx.betweenness_centrality(G, weight="weight")

poi_result = poi.copy()
poi_result["degree"] = poi_result.index.map(degree)
poi_result["betweenness"] = poi_result.index.map(betweenness)
print(poi_result[["degree", "betweenness"]].describe())
```

`as_nx=True` 会触发废弃警告，但为了演示图分析很直观。生产代码应改为：

```python
nodes, edges = c2g.knn_graph(poi, k=5)
G = c2g.gdf_to_nx(nodes=nodes, edges=edges)
```

### 13.10.5 稀疏骨架

```python
# 用 RNG 得到强骨架，再用 EMST 得到最小连通网
_, rng_edges = c2g.relative_neighborhood_graph(poi)
_, emst_edges = c2g.euclidean_minimum_spanning_tree(poi)
print(len(rng_edges), len(emst_edges))
```

EMST 的 `n−1` 条边保证连通且总长最小，适合做"最小连接方案"；RNG 的边保证了局部邻域关系完整，适合做骨架可视化。

---

## 13.11 与其他邻近函数的关系

| 函数 | 与本章四种图的关系 |
|------|--------------------|
| `fixed_radius_graph` | 绝对阈值版邻近图，见第 14 章 |
| `waxman_graph` | 概率版邻近图，见第 14 章 |
| `euclidean_minimum_spanning_tree` | RNG 的子图，见第 14 章 |
| `contiguity_graph` | 面邻接，见第 16 章 |
| `bridge_nodes` | 跨层 KNN/半径，见第 15 章 |
| `group_nodes` | 面-点包含关系，见第 15 章 |

---

## 13.12 参数速查表

### 13.12.1 四个函数的参数对照

| 参数 | KNN | Delaunay | Gabriel | RNG |
|------|-----|----------|---------|-----|
| `gdf` | 必填 | 必填 | 必填 | 必填 |
| `k` | 可选（默认 5） | — | — | — |
| `distance_metric` | 可选 | 可选 | 可选 | 可选 |
| `network_gdf` | network 时必填 | 同左 | 同左 | 同左 |
| `network_weight` | 可选 | 可选 | 可选 | 可选 |
| `target_gdf` | 可选（有向） | — | — | — |
| `as_nx` | 可选（废弃） | 同左 | 同左 | 同左 |
| `duplicate_edges` | 可选 | 可选 | 可选 | 可选 |

### 13.12.2 度量选择建议

| 场景 | 推荐度量 | 理由 |
|------|----------|------|
| 一般空间聚类 | euclidean | 最快，语义直观 |
| 城市街区、路网近似 | manhattan | 贴合方格路网 |
| 可达性、通勤 | network | 真实路径 |
| 无路网数据 | euclidean | 网络度量需要网络 |

---

## 13.13 深入：为什么这些图适合做 GNN 的邻接

### 13.13.1 图神经网络需要什么样的邻接

图神经网络（graph neural network, GNN）的消息传递（message passing）要求邻接矩阵稀疏且局部。全连接图在 n 较大时无法训练，因为每层的计算量是 O(n²)。邻近图恰好提供了稀疏的局部邻接：

| 图 | 平均度 | 适合层数 | 备注 |
|----|--------|----------|------|
| KNN（k=5） | ≈5 | 2–4 层 | 层数过多会过度平滑 |
| Delaunay | ≈6 | 2–3 层 | 密度固定，不随尺度变 |
| Gabriel | 3–4 | 3–5 层 | 更稀疏，感受野增长慢 |
| RNG | 2–3 | 4–6 层 | 最稀疏，适合深层网络 |
| EMST | ≈2 | 不推荐 | 边太少，信息传播受阻 |

选择依据是"感受野"：k 层 GNN 的感受野约覆盖 k 跳邻居。若希望一个节点能看到半径 r 内的所有节点，所需层数与图的平均度相关。

### 13.13.2 与空间卷积的关系

邻近图 + GNN 等价于在离散点集上做空间卷积。与规则网格上的 CNN 相比，它的优势是：

- 不要求数据落格，天然支持不规则分布；
- 邻接由几何决定（距离、连通），比固定窗口更贴合城市结构；
- 可直接叠加属性特征（人口、POI 类型、建筑高度）。

代价是邻接构造本身需要计算，且不同尺度要用不同的图（KNN 的 k 与半径都随尺度变）。

### 13.13.3 导出到 PyTorch Geometric

```python
import city2graph as c2g

nodes, edges = c2g.knn_graph(poi, k=8)

data = c2g.gdf_to_pyg(
    nodes=nodes,
    edges=edges,
    node_feature_cols=["population"],
    edge_feature_cols=["weight"],
)
print(data)
```

同构图（homogeneous）下 `gdf_to_pyg` 直接返回 `torch_geometric.data.Data`；异构图返回 `HeteroData`。细节见第 7 章与第 27 章。

### 13.13.4 邻接矩阵的构造

如果你需要 SciPy 稀疏矩阵而非 PyG 对象：

```python
import scipy.sparse as sp
from city2graph.base import adjacency

src = edges.index.get_level_values(0)
dst = edges.index.get_level_values(1)
w = edges["weight"].to_numpy()

n = len(nodes)
A = adjacency(src.codes if hasattr(src, "codes") else src, dst, w, n)
print(A.shape, A.nnz)
```

`base.adjacency` 会处理重复项合并与 CSR 构造。注意节点索引必须是 0..n−1 的整数，若用字符串 ID 需先编码。

---

## 13.14 延伸练习

### 13.14.1 练习一：k 与平均度的关系

```python
import pandas as pd

rows = []
for k in (1, 3, 5, 8, 12, 20):
    _, e = c2g.knn_graph(points, k=k)
    deg = pd.concat([
        e.index.get_level_values(0).to_series(),
        e.index.get_level_values(1).to_series(),
    ]).value_counts()
    rows.append({
        "k": k,
        "edges": len(e),
        "mean_degree": deg.mean(),
        "isolated": (deg.reindex(points.index).fillna(0) == 0).sum(),
    })
print(pd.DataFrame(rows))
```

观察：k=1 时大量节点孤立（因为每条边只被一个方向记录）；k≥3 后图通常连通。无向 KNN 的边数不是 k·n，因为去重后重复边只计一次。

### 13.14.2 练习二：Delaunay 与 Gabriel 的边集包含关系

```python
_, d = c2g.delaunay_graph(points)
_, g = c2g.gabriel_graph(points)

d_set = set(map(tuple, np.sort(np.column_stack([
    d.index.get_level_values(0), d.index.get_level_values(1)
]).astype(str), axis=1)))
g_set = set(map(tuple, np.sort(np.column_stack([
    g.index.get_level_values(0), g.index.get_level_values(1)
]).astype(str), axis=1)))

print("Gabriel 边是否都在 Delaunay 中:", g_set.issubset(d_set))
print(f"Delaunay {len(d_set)}，Gabriel {len(g_set)}")
```

结果应为 `True`。若不是，说明数据有重合点导致去重逻辑不一致。

### 13.14.3 练习三：网络度量的边权分布

```python
_, e_net = c2g.knn_graph(poi, k=5, distance_metric="network", network_gdf=streets)

import numpy as np
ratio = e_net["weight"] / e_net.geometry.length.replace(0, np.nan)
print(ratio.describe())
```

比值接近 1 说明网络路径近乎直线（点与点之间沿直街相连）；比值远大于 1 说明绕行严重，常见于被河流、铁路分割的区域。这是发现"断头路"或"绕行瓶颈"的快速诊断方法。

### 13.14.4 练习四：从图到空间权重

邻近图可以转成空间权重矩阵，供空间统计使用：

```python
import libpysal
from libpysal.weights import W

_, e = c2g.knn_graph(points, k=5, duplicate_edges=True)
src = e.index.get_level_values(0).tolist()
dst = e.index.get_level_values(1).tolist()
neighbors = {}
for s, d in zip(src, dst):
    neighbors.setdefault(s, []).append(d)

w = W(neighbors, silence_warnings=True)
print("连通分量数:", w.n_components)
```

注意 libpysal 的 `W` 要求键覆盖所有观测单位，缺失的要以空列表补齐，否则 `n` 不一致。

### 13.14.5 与后续章节的衔接

| 想知道 | 去看 |
|--------|------|
| 固定半径图与 Waxman | 第 14 章 |
| 多层图桥接与节点分组 | 第 15 章 |
| 面邻接与空间权重 | 第 16 章 |
| 导出到 PyG | 第 7 章 |
| GNN 实战 | 第 27 章 |

---

## 13.15 深入理解：邻近图的统计性质

### 13.15.1 度分布与空间密度

四种基础邻近图的度分布差异，本质上反映了它们对"局部密度"的敏感程度。

Delaunay 三角剖分的平均度是一个常数，接近六，与点的数量无关。这是三角剖分的拓扑性质决定的：平面三角网中每条边恰好属于两个三角形，顶点度数的平均值由欧拉公式固定。因此 Delaunay 图不会因为点变密而变密，它只是把三角形变小。这一点对构建跨尺度可比的图特征非常重要——用 Delaunay 构图，不同区域的度中心性可以直接比较。

Gabriel 图与 RNG 的平均度也近似常数，分别约为四与三，但它们更依赖点的分布形态。在高度聚集的点集上，簇内点的度会明显升高，簇间连接稀疏，形成"核心—边缘"结构。这种结构与城市空间的实际组织方式吻合，因此 Gabriel 与 RNG 常被用于识别空间簇。

KNN 的平均度由 k 决定，与密度无关，但度分布的形状随密度变化。在均匀分布上度接近常数 k；在聚集分布上，簇边缘的点会把邻居指向簇内，形成入度高度集中的"枢纽"，而簇心的点反而可能有大量入边。这种不对称性在无向化之后会表现为度的长尾。

### 13.15.2 连通性

连通性是选择算法时最容易被忽略的指标。

Delaunay 图在平面欧氏点集上总是连通的，这是三角剖分的基本性质。Gabriel 图与 RNG 同样是连通的，因为它们的判定条件比 Delaunay 更严格，但保留的边仍足以维持连通——这是计算几何中的经典结论：RNG 包含欧氏最小生成树，而最小生成树必然连通。

EMST 当然连通，它本身就是最小连通图。

KNN 是唯一不保证连通的。当 k 较小时，边是单向的（每个点只指向自己最近的几个邻居），无向化之后可能仍然碎裂成多个分量。经验上 k 取三以上时，均匀分布的点集通常连通；聚集分布则需要更大的 k 或额外的连接策略。

如果分析需要保证连通，最稳妥的做法是先构造 KNN，再检查连通分量，对孤立的小分量补一条到主分量的最近边。这个修补逻辑可以用 NetworkX 的分量检测加 KD 树查询实现，代价很低。

### 13.15.3 与随机几何图的关系

Delaunay、Gabriel、RNG 都可以视为"确定性的随机几何图"。在点过程为泊松过程时，它们的统计性质有解析结果：平均度是常数，度分布集中在均值附近，平均路径长度与点数成对数关系。这些结果的价值在于提供基准：如果你在真实城市数据上得到的度分布远离这些解析值，说明点位分布不是随机的，聚集结构显著。

KNN 图在泊松点过程下的平均度略低于 k，因为存在重复的邻居关系。这个偏差随 k 增大而减小。做跨数据集比较时应当注意这一点，不要直接用 k 当作平均度。

### 13.15.4 选择准则

面对一份点数据，可以按下面的顺序判断用哪种图。

第一步看是否已有网络。有街道网络且距离语义重要，优先考虑网络度量，此时只有 KNN 的邻居集随度量改变，Delaunay 类图的拓扑不变，需要明确自己要的是"几何三角网"还是"网络邻域"。

第二步看是否需要固定度。图神经网络、固定感受野的卷积、需要批量处理的场景，KNN 最方便；统计分析与骨架提取则不必固定度。

第三步看稀疏程度。希望得到最稀疏的连通骨架用 EMST；希望保留局部邻域结构用 RNG 或 Gabriel；需要覆盖整个平面的三角网用 Delaunay。

第四步看退化风险。点高度共线时 Delaunay 会失败，Gabriel 与 RNG 也会因依赖三角剖分而失败，此时只能用 KNN 或半径图。

### 13.15.5 数据规模与近似

四种图的复杂度都在可控范围内，但有细节差异。

Delaunay 依赖 Qhull，复杂度 O(n log n)，百万级点数会占用大量内存且可能因数值问题失败。Gabriel 与 RNG 在 Delaunay 之上逐边检验，候选剪枝用的是 KD 树球查询，总代价在千万级边时开始显著。KNN 用 KD 树，O(n log n)，是大规模数据的首选。

当点数超过 KD 树的实用上限时，可以先用网格分块，块内建图，块间只保留边界节点的邻接。这种"分块加缝合"的策略会损失少量跨块边，但对密度估计与局部邻域分析影响很小。

---

## 13.16 工程实践补充

### 13.16.1 邻近图作为特征工程的一环

在把邻近图交给下游模型之前，有几类派生特征几乎总是有用的，而它们的计算都依赖图的正确性。

第一类是度特征。节点的度、加权度、度中心性，反映它在局部网络中的连接强度。度为零的孤立节点要特别标记，因为它们在下游聚合中会产生全零向量，可能被误判为异常值。

第二类是局部聚集特征。聚类系数衡量邻居之间的互连程度，在空间网络中它近似反映"这一带的点是否成团"。对 POI 数据，聚集系数高的区域往往对应商业中心；对建筑数据，聚集系数高意味着布局规整。

第三类是最短路径特征。平均可达跳数、到最近枢纽的距离，都需要跑最短路。这类特征在邻近图上比在完整网络上快得多，因为边数少一个量级。

### 13.16.2 边权的量纲问题

不同度量给出的边权量纲不同：欧氏与曼哈顿是长度，网络是路径长度，若用 network_weight 指定时间列，则变成时间。把不同量纲的边权混在同一张图里，会让加权最短路、加权中心性等指标失去意义。

解决方案只有两个：统一量纲，或者分层建图。统一量纲的做法是把所有权重换算成同一物理量（例如全部换算成"步行秒"）；分层建图的做法是不同量纲的边放在不同的边类型里，分析时按需取用。

在实际项目中，第二种更常见，因为它保留了原始信息的语义。第 15 章的多层图结构正是为此设计的：层内边用一种量纲，跨层边用另一种，各自可解释。

### 13.16.3 结果的可复现性

四种基础邻近图都是确定性的，只要输入顺序固定，输出就稳定。但有三处细节会破坏可复现性。

第一处是索引顺序。cKDTree 的结果依赖坐标数组的顺序，而坐标数组的顺序依赖 GeoDataFrame 的行序。若两次读文件的行序不同，即使数据完全相同，得到的邻居顺序也可能不同。解决方法是在建模前排序。

第二处是浮点相等。重合点、共线点、恰好位于阈值的点，判定结果可能在不同的机器架构上不一致。对精度敏感的分析应当加容差，而不是依赖精确相等。

第三处是随机性来源。KNN 与 Delaunay 类图本身无随机性，但若输入来自抽样（例如对百万点抽样十万），抽样过程必须固定种子。

---

## 13.17 常见问题补充

### 13.17.1 为什么同一份数据在不同度量下边数差异很大

边数差异的来源可以分三层理解。

第一层是邻居集合不同。欧氏度量下最近邻可能都在某个方向上，曼哈顿度量下斜向的邻居距离变大，原本排在前面的斜向点会掉出前 k 名，而水平或垂直方向更远的点会升上来。这种替换不改变边数，只改变边的走向。

第二层是不可达节点的存在。网络度量下若两个点之间没有路径，它们的距离是无穷，永远不会被选为邻居。因此网络度量的边数通常少于欧氏与曼哈顿，缺口大小等于不可达点对的数量。连通性差的网络（例如被河流分割的区域）缺口会非常明显。

第三层是重合与近似重合点。距离为零的点对有多个，它们的排序不稳定，不同的度量可能给出不同的排序结果，从而影响谁进入前 k 名。这在数据清洗不充分时会造成边数波动。

### 13.17.2 为什么 Delaunay 在面数据上会失败

Delaunay 的起点是点集。若传入的 GeoDataFrame 是面数据，函数会先取质心，然后对质心做三角剖分。问题在于面数据的质心可能高度退化。

狭长的地块、环形街区、凹形空地，其质心常常落在几何外部，甚至多个相邻地块的质心几乎共线。共线点会让 Qhull 判定退化并抛异常。数量足够多时，即使不抛异常，三角网的形状也会严重扭曲，出现细长三角形，边权失去意义。

因此面数据上构造邻近图，通常应当用 contiguity_graph 或 place_to_place_graph，而不是 Delaunay。前者基于面邻接，不需要质心；后者专为场所设计，正确处理分组与边界。

### 13.17.3 索引类型不一致会怎样

若节点索引是整数，而网络数据的节点索引是字符串，网络度量在吸附环节会失败，因为匹配不上。报错信息通常不直观，只提示节点不存在或距离为无穷。

预防方式是在进入函数之前统一索引类型：

```python
points.index = points.index.astype(str)
network.index = network.index.astype(str)
```

对于 MultiIndex 的情况更复杂，因为网络图的节点来自线段端点，是元组形式的坐标或哈希。此时建议先用 network_costs 或类似的边吸附接口，它们内部处理了索引映射，比直接传 network_gdf 更稳。

---
## 13.18 小结

本章拆解了 City2Graph 邻近图的四种基础构造与它们共享的基础设施：

- **基础设施**：`DistanceMetric` 负责度量归一化、资源校验与距离计算；`GraphBuilder` 负责节点准备、边权/几何计算与输出转换。二者是所有邻近函数的公共骨架。
- **三种度量**：欧氏（L2，直连）、曼哈顿（L1，L 形折线）、网络（Dijkstra，沿路折线）。只有 KNN 的**拓扑**随度量改变，Delaunay/Gabriel/RNG 的拓扑由欧氏几何固定，度量只影响权重。
- **KNN**：cKDTree 查询 k+1 个最近邻再按索引剔除自身（重合点会打乱位置假设）；network 模式改用逐源 Dijkstra 行，不可达邻居被丢弃；`target_gdf` 触发有向模式并给节点加 `src`/`dst` 命名空间。
- **Delaunay**：scipy Qhull，O(n log n)，少于 3 点返回空图，共线点会抛 `QhullError`。
- **Gabriel**：Delaunay 子图，用"直径圆内无点"（点积判定）过滤；候选剪枝用 L∞ 包围盒 + 与量级相关的浮点 padding。
- **RNG**：Gabriel 的进一步稀疏化，用"月牙内无点"判定；实现里先用点积快速否定，再用平方距离严格比较并留浮点容差。
- **输出约定**：统一返回 `(nodes_gdf, edges_gdf)`，边表是 MultiIndex，列含 `weight` 与 `geometry`；`as_nx` 已废弃，改用 `gdf_to_nx`。
- **性能**：欧氏 O(n log n)，网络 O(n·m log n)；稠密矩阵只在内部少数路径使用，公开函数走逐源行以省内存。

下一章继续邻近图的进阶构造：固定半径图、Waxman 概率图与最小生成树，它们把"距离"换成"阈值""概率"与"最优连通"。

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第12章-镶嵌与建筑空间单元/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第14章-邻近图进阶与Waxman图/" class="chapter-nav__next">下一章 →</a>
</div>
