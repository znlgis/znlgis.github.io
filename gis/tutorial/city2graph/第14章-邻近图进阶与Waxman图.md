---
layout: default
title: 第14章 邻近图进阶与Waxman图
---

# 第14章 邻近图进阶与Waxman图

第 13 章讲的是"固定邻居数"（KNN）与"几何最优划分"（Delaunay/Gabriel/RNG）两类邻近图。它们要么由 k 控制密度，要么由空区准则唯一确定。现实建模中还有两类需求：**按绝对距离阈值连接**（半径 100 m 内都是邻居），以及**按概率衰减连接**（越近越可能连边，但远距离也可能连）。City2Graph 用 `fixed_radius_graph` 与 `waxman_graph` 覆盖这两种需求，另提供 `euclidean_minimum_spanning_tree` 作为"最小连通骨架"。本章逐个拆解它们的数学模型、参数语义、边界条件与调参方法。

---

## 14.1 本章导读

### 14.1.1 三种"距离变体"

| 函数 | 判定依据 | 确定性 | 参数 |
|------|----------|--------|------|
| `fixed_radius_graph` | 距离 ≤ r | 确定 | `radius` |
| `waxman_graph` | 概率 `β·exp(−d/r₀)` | 随机 | `beta`, `r0`, `seed` |
| `euclidean_minimum_spanning_tree` | 最小总长连通 | 确定 | 无（度量可选） |

三者的关系可以这样理解：固定半径图是"硬阈值"，Waxman 是"软阈值"，MST 是"最优连通"。

```text
半径 r 增大            → 边数单调增加，最终趋于完全图
β 增大 / r₀ 增大       → 边数期望增加，但每次运行结果不同
MST                   → 恰好 n−1 条边，总长最小，一定连通
```

### 14.1.2 为什么需要随机图

固定半径图有个致命问题：**对阈值敏感**。r 从 100 m 调到 101 m，可能突然加入大量边（如果点集在 100 m 附近有密集分布）。Waxman 模型用指数衰减平滑了这种突变：

```text
P(u, v) = β · exp(−d(u, v) / r₀)
```

- `β` 控制整体连接强度（类似"最大可能概率"）；
- `r₀` 控制衰减尺度（类似"特征距离"）；
- 距离为 0 时概率为 β，距离为 r₀ 时概率降到 β/e ≈ 0.37β。

这个模型的原始动机是模拟通信网络的物理连接概率，后来被广泛用于交通、社会网络的城市建模。

### 14.1.3 本章函数地图

```text
proximity.py
├── fixed_radius_graph()             # 硬阈值
├── waxman_graph()                   # 概率衰减
├── euclidean_minimum_spanning_tree()# 最小生成树
├── _validate_radius()               # 半径校验
├── _waxman_targets()                # 单源目标选择
└── _add_minimum_spanning_edges()    # Kruskal 选边
```

---

## 14.2 fixed_radius_graph：固定半径图

### 14.2.1 函数签名

```python
fixed_radius_graph(
    gdf: gpd.GeoDataFrame,
    radius: float,
    distance_metric: str = "euclidean",
    network_gdf: gpd.GeoDataFrame | None = None,
    network_weight: str | None = None,
    *,
    target_gdf: gpd.GeoDataFrame | None = None,
    as_nx: bool | None = None,
    duplicate_edges: bool = False,
) -> tuple[gpd.GeoDataFrame, gpd.GeoDataFrame] | nx.Graph
```

注意 `radius` 是**第二个位置参数**，紧跟 `gdf`，没有默认值。这意味着必须显式给出——设计上强调"阈值是这个模型的核心"。

### 14.2.2 参数详解

| 参数 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `gdf` | GeoDataFrame | 必填 | 节点集，索引即 ID |
| `radius` | float | 必填 | 连接阈值，必须**有限且非负**；0 允许（连接重合点） |
| `distance_metric` | str | `"euclidean"` | 三种度量 |
| `network_gdf` | GeoDataFrame | `None` | network 度量必填 |
| `network_weight` | str | `None` | 网络权重列 |
| `target_gdf` | GeoDataFrame | `None` | 有向模式：src → dst 中距离 ≤ r 的点 |
| `as_nx` | bool | `None` | 已废弃 |
| `duplicate_edges` | bool | `False` | 双向边表 |

### 14.2.3 半径校验

```python
def _validate_radius(radius):
    if not math.isfinite(radius) or radius < 0:
        raise ValueError("radius must be finite and non-negative")
```

四个要点：

1. **拒绝 `inf`**：与 `max_connection_distance` 不同，半径不允许无穷——若想要全连接，应显式用足够大的有限值或换算法；
2. **拒绝 `nan`**：`math.isfinite(nan)` 为 `False`；
3. **允许 0**：此时只连接坐标完全相同的不同节点（注释写明"0 connects distinct coincident points"）；
4. **必须显式传**：没有默认值，忘记传会 `TypeError`。

### 14.2.4 欧氏与曼哈顿的实现

```python
if metric.name == "network":
    ...
else:
    p_norm = 1 if metric.name == "manhattan" else 2
    tree = cKDTree(builder.coords)
    idxs = tree.query_ball_point(builder.coords, r=radius, p=p_norm)
    edges = [
        (builder.node_ids[i], builder.node_ids[j])
        for i, neigh in enumerate(idxs)
        for j in neigh
        if i < j
    ]
```

与 KNN 的对比：

| 方面 | KNN | 固定半径 |
|------|-----|----------|
| 查询方式 | `tree.query(k=n)` | `tree.query_ball_point(r)` |
| 度 | 固定 k | 变化（疏密不均） |
| 去重 | 按索引剔除自身 | `if i < j` 只保留一半 |
| 度量支持 | p=1/2 | p=1/2 |

`if i < j` 是无向图的经典去重：每个点查询到自己的邻居后，只保留编号更大的那个，避免 (u,v) 与 (v,u) 重复。这要求 `i` 与 `j` 是坐标数组的**位置**而非节点 ID。

### 14.2.5 网络模式

```python
if metric.name == "network":
    n = len(builder.coords)
    selections = [np.empty(0, dtype=np.intp)] * n
    for indices, row in metric._iter_network_rows(builder.coords, cutoff=radius):
        within = np.where(row <= radius)[0]
        for i in indices:
            selections[i] = within[within > i]
            metric._remember_targets(builder.coords[selections[i]])
    edges = [(builder.node_ids[i], builder.node_ids[j]) for i in range(n) for j in selections[i]]
```

关键差异：

1. **`cutoff=radius`**：Dijkstra 在达到半径后停止，节省大量计算；
2. **`within > i`**：同样做无向去重；
3. **`within <= radius`**：网络模式下"距离恰好等于半径"也算连接（边界包含），而欧氏模式下 `query_ball_point` 的边界行为是"包含"（scipy 文档：返回距离 ≤ r 的点）。

两个模式的边界语义一致（都包含），这点很重要——否则同一份数据换度量会得到不一致的边数。

### 14.2.6 输出与元数据

```python
builder.network_cutoff = radius
builder.add_edges(edges)
builder.G.graph["radius"] = radius
```

图对象上记录了半径：`G.graph["radius"]`。转成 GeoDataFrame 后这个信息会丢失，需要在外部自己保存。

输出结构与 KNN 一致：节点表 + MultiIndex 边表（`weight`、`geometry`）。

### 14.2.7 度数分布与阈值选择

固定半径图的度分布高度依赖点密度。均匀分布下，平均度约为：

```text
E[degree] ≈ density × π × r²
```

| 点密度 | r=50 m | r=100 m | r=200 m |
|--------|--------|---------|---------|
| 10 点/km² | 0.08 | 0.31 | 1.26 |
| 100 点/km² | 0.79 | 3.14 | 12.6 |
| 1000 点/km² | 7.85 | 31.4 | 126 |

实践建议：先算平均度目标（例如希望 4–8），反推半径：

```python
# 反推：r = sqrt(target_degree / (pi * density))
import math
area_km2 = 25.0
n = len(points)
density = n / area_km2
target = 6
r_m = math.sqrt(target / (math.pi * density)) * 1000  # 转为米
print(f"建议半径: {r_m:.1f} m")
```

### 14.2.8 示例

```python
import geopandas as gpd
from shapely.geometry import Point
import city2graph as c2g

points = gpd.GeoDataFrame(
    {"id": [f"p{i}" for i in range(30)]},
    geometry=[
        Point(x * 50, y * 50)
        for x in range(6) for y in range(5)
    ],
    crs="EPSG:3857",
).set_index("id")

# 50 m 间隔的规则网格，半径 60 m 时每个点连 4 个邻居
nodes, edges = c2g.fixed_radius_graph(points, radius=60)

import pandas as pd
deg = pd.concat([
    edges.index.get_level_values(0).to_series(),
    edges.index.get_level_values(1).to_series(),
]).value_counts()
print(deg.value_counts().sort_index())
# 度数分布：大部分节点度为 4，边界节点较少
```

---

## 14.3 waxman_graph：概率邻近图

### 14.3.1 数学模型

Waxman 模型定义边存在的概率：

```text
P(u, v) = β · exp(−d(u, v) / r₀)      (β ∈ (0, 1], r₀ > 0)
```

性质：

| 性质 | 说明 |
|------|------|
| 单调递减 | 距离越大，连接概率越低 |
| d → 0 时 | P → β（不是 1，除非 β=1） |
| d = r₀ 时 | P = β/e ≈ 0.368β |
| d → ∞ 时 | P → 0（但永不为 0） |
| 无硬截断 | 原则上任意远的两点都可能连边 |

最后一条是关键区别：**Waxman 没有半径**。远距离连接概率虽小，但在 n 很大时仍会出现长边，这是该模型的特征（模拟"长程连接"），也是它的噪声来源。

### 14.3.2 函数签名

```python
waxman_graph(
    gdf: gpd.GeoDataFrame,
    beta: float,
    r0: float,
    seed: int | None = None,
    distance_metric: Literal["euclidean", "manhattan", "network"] = "euclidean",
    network_gdf: gpd.GeoDataFrame | None = None,
    network_weight: str | None = None,
    *,
    as_nx: bool | None = None,
    duplicate_edges: bool = False,
) -> tuple[gpd.GeoDataFrame, gpd.GeoDataFrame] | nx.Graph
```

三个必填位置参数（`gdf`、`beta`、`r0`）之后是 `seed`。这个顺序反映了 API 的意图：**参数必须显式给，随机性必须可复现**。

### 14.3.3 参数详解

| 参数 | 类型 | 默认 | 约束 | 说明 |
|------|------|------|------|------|
| `gdf` | GeoDataFrame | 必填 | — | 节点集 |
| `beta` | float | 必填 | 文档写 (0, 1] | 整体连接概率上限 |
| `r0` | float | 必填 | > 0 | 距离衰减尺度 |
| `seed` | int 或 None | `None` | — | 随机种子，`None` 表示每次不同 |
| `distance_metric` | str | `"euclidean"` | 三选一 | 度量 |
| `network_gdf` | GeoDataFrame | `None` | network 必填 | 网络 |
| `network_weight` | str | `None` | — | 权重列 |
| `as_nx` | bool | `None` | 废弃 | 输出模式 |
| `duplicate_edges` | bool | `False` | — | 双向边表 |

### 14.3.4 文档与实现的差异

文档声明：

> Must be between 0 and 1. (for beta)
> Must be positive. (for r0)

但源码里**没有对 beta/r0 做显式校验**——没有 `if beta <= 0: raise` 这类检查。实际行为：

| 输入 | 表现 |
|------|------|
| `beta = 0` | 概率恒为 0，无任何边 |
| `beta > 1` | 概率可能 > 1，随机数 ≤ 1 恒成立，边大幅增多（近似全连接） |
| `beta < 0` | 概率为负，无任何边 |
| `r0 = 0` | `exp(-d/0)` 除零；`np.errstate(divide="ignore")` 抑制警告，距离 0 时概率为 1，距离 > 0 时为 0 |
| `r0 < 0` | 概率随距离**递增**（反向衰减），语义错误 |

所以**参数合法性要自己保证**。写个校验包装：

```python
def safe_waxman(gdf, beta, r0, **kwargs):
    if not (0 < beta <= 1):
        raise ValueError(f"beta 必须在 (0, 1] 内，收到 {beta}")
    if not (r0 > 0):
        raise ValueError(f"r0 必须为正，收到 {r0}")
    return c2g.waxman_graph(gdf, beta=beta, r0=r0, **kwargs)
```

### 14.3.5 实现：分段处理随机流

```python
rng = np.random.default_rng(seed)
...
if metric.name == "network":
    snapped = metric._snap_to_network(builder.coords)
    searches = metric._network_searches(snapped, snapped, None)
    for i, (search, distances) in enumerate(searches):
        metric._active_search = search
        targets = _waxman_targets(distances, rng.random(n), i, beta, r0)
        metric._remember_targets(builder.coords[targets])
        edges.extend((builder.node_ids[i], builder.node_ids[j]) for j in targets)
        selected_weights.extend(distances[targets])
    metric._active_search = None
else:
    metric_name = "cityblock" if metric.name == "manhattan" else "euclidean"
    for batch in row_batches(n, n):
        distances = sdist.cdist(builder.coords[batch], builder.coords, metric=metric_name)
        random_values = rng.random(distances.shape)
        for offset, row in enumerate(distances):
            i = batch.start + offset
            targets = _waxman_targets(row, random_values[offset], i, beta, r0)
            ...
```

三个设计点：

1. **`rng.random(n)` 按行生成**：每个源点消费 n 个随机数，顺序固定，保证 `seed` 可复现；
2. **`row_batches(n, n)` 分批**：避免一次分配 n×n 距离矩阵与 n×n 随机数矩阵；
3. **网络模式复用 `_network_searches`**：与 KNN/半径图共享搜索基础设施。

**随机流顺序为什么重要？** 因为 `_waxman_targets` 消费整行随机数（包括对角线以下与自身位置），即使那些位置不会被选为目标。源码注释明确说明："All n-by-n random draws are consumed in their original order to preserve seeded results"。

### 14.3.6 _waxman_targets 的判定

```python
def _waxman_targets(distances, random_values, source, beta, r0):
    with np.errstate(divide="ignore"):
        probabilities = beta * np.exp(-distances / r0)
    probabilities[distances == np.inf] = 0
    return np.flatnonzero(random_values[source + 1:] <= probabilities[source + 1:]) + source + 1
```

逐项解释：

| 步骤 | 作用 |
|------|------|
| `beta * np.exp(-distances / r0)` | 算概率；`errstate` 抑制 d/0 的警告 |
| `probabilities[distances == inf] = 0` | 网络不可达的点概率设 0（否则 `exp(-inf)=0` 本来也对，但显式处理更清晰） |
| `random_values[source + 1:]` | **只取上三角**，避免重复与自连 |
| `<= probabilities` | 均匀随机数落在概率区间内则连边 |
| `+ source + 1` | 把相对位置还原成绝对索引 |

**为什么从 `source + 1` 开始？** 这是无向图的对称化技巧：只考虑编号大于源点的目标，每对只判定一次。这也意味着随机数序列必须按"每行 n 个"消费，才能保证不同源点用到的随机数不重叠。

### 14.3.7 输出与图属性

```python
builder.add_edges(edges)
if builder.gdf.index.is_unique:
    for (u, v), selected_weight in zip(edges, selected_weights, strict=True):
        builder.G[u][v]["weight"] = selected_weight
builder.G.graph.update({"beta": beta, "r0": r0})
```

两个细节：

1. **只在索引唯一时覆盖权重**：若索引重复，`builder.G[u][v]` 的映射会错乱，所以干脆保留 `_compute_edge_data` 算出的默认权重；
2. **`G.graph["beta"]` / `r0`**：参数被记录在图上，便于事后追溯。但注意 `seed` 没有被记录——复现实验要自己保存。

### 14.3.8 示例

```python
import numpy as np
import matplotlib.pyplot as plt
import city2graph as c2g

rng = np.random.default_rng(42)
pts = gpd.GeoDataFrame(
    geometry=gpd.points_from_xy(
        rng.uniform(0, 1000, 80),
        rng.uniform(0, 1000, 80),
    ),
    crs="EPSG:3857",
)

fig, axes = plt.subplots(1, 3, figsize=(18, 6))
for ax, (beta, r0) in zip(axes, [(0.2, 100), (0.5, 100), (0.5, 300)]):
    _, e = c2g.waxman_graph(pts, beta=beta, r0=r0, seed=7)
    pts.plot(ax=ax, color="#333333", markersize=8)
    e.plot(ax=ax, color="#d62728", linewidth=0.5, alpha=0.6)
    ax.set_title(f"beta={beta}, r0={r0}  ({len(e)} 条边)")
    ax.set_axis_off()
plt.tight_layout()
plt.show()
```

三张图对比可见：`beta` 控制整体密度，`r0` 控制边的长度分布。`r0` 较小（100 m）时长边几乎消失，图退化成类似半径图的形态；`r0` 较大（300 m）时出现跨区域的长程边。

## 14.4 euclidean_minimum_spanning_tree：最小生成树

### 14.4.1 定义与推广

经典欧氏最小生成树（Euclidean Minimum Spanning Tree, EMST）是连接全部点的树中总长最小者。严格定义要求所有边权为欧氏距离；City2Graph 做了推广——**允许曼哈顿与网络度量**，这时它不再是"欧氏 MST"，而是"给定度量下的最小生成树"。

文档字符串写得很明确：

> The classical Euclidean Minimum Spanning Tree (EMST) is the minimum-total-length tree that connects a set of points when edge weights are the straight-line (L₂) distances. For consistency with the other generators this implementation also supports manhattan and network metrics - it simply computes the minimum-weight spanning tree under the chosen metric.

### 14.4.2 函数签名

```python
euclidean_minimum_spanning_tree(
    gdf: gpd.GeoDataFrame,
    distance_metric: str = "euclidean",
    network_gdf: gpd.GeoDataFrame | None = None,
    network_weight: str | None = None,
    *,
    as_nx: bool | None = None,
    duplicate_edges: bool = False,
) -> tuple[gpd.GeoDataFrame, gpd.GeoDataFrame] | nx.Graph
```

### 14.4.3 参数

| 参数 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `gdf` | GeoDataFrame | 必填 | 节点集 |
| `distance_metric` | str | `"euclidean"` | 边权度量 |
| `network_gdf` | GeoDataFrame | `None` | network 必填 |
| `network_weight` | str | `None` | 网络权重列 |
| `as_nx` | bool | `None` | 已废弃 |
| `duplicate_edges` | bool | `False` | 双向边表（对树而言意义有限） |

### 14.4.4 候选集策略

MST 的关键是"不需要检查所有边"。实现按度量分两路：

```python
if metric.name == "euclidean" and n_points >= 3:
    tri = Delaunay(builder.coords)
    cand_edges = {
        tuple(sorted((i, j))) for simplex in tri.simplices for i, j in combinations(simplex, 2)
    }
else:
    cand_edges = {(i, j) for i in range(n_points) for j in range(i + 1, n_points)}
```

| 度量 | 候选集 | 复杂度 |
|------|--------|--------|
| euclidean | Delaunay 边集（EMST ⊆ Delaunay） | O(n log n) |
| manhattan | 完全图 | O(n²) |
| network | 完全图 | O(n²) + 网络搜索 |

**为什么 EMST ⊆ Delaunay 成立？** 这是计算几何的经典结论：MST 的每条边一定是某对点的"最近连接"，而 Delaunay 三角剖分包含所有空圆边。所以只需在 Delaunay 边上跑 Kruskal 即可得到 EMST，把候选从 n²/2 降到约 3n。

曼哈顿与网络度量没有这个性质，只能退化为完全图候选，代价大得多。这也是为什么大规模数据应优先用欧氏度量。

### 14.4.5 Kruskal 的稳定实现

`_add_minimum_spanning_edges` 没有直接调 `nx.minimum_spanning_tree`，而是自己实现了 Kruskal：

```python
edges = list(candidates)
index = {node: i for i, node in enumerate(builder.node_ids)}
sources = np.asarray([index[u] for u, _v in edges])
targets = np.asarray([index[v] for _u, v in edges])
weights = np.empty(len(edges))
...
order = np.lexsort((np.arange(len(edges)), sources, weights))
components = nx.utils.UnionFind()
selected = []
for position in order:
    u, v = edges[position]
    if components[u] != components[v]:
        components.union(u, v)
        selected.append((u, v))
```

值得注意的设计：

| 设计 | 目的 |
|------|------|
| `np.lexsort((arange, sources, weights))` | 按权重排序，权重相同按源索引，再按插入顺序——保证结果确定 |
| `UnionFind` | 并查集，接近 O(1) 的连通性判定 |
| 手工算 weights | 避免构造完整图再查属性，省内存 |
| 逐批计算 `row_batches(len(edges), 2)` | 分块算距离，控制峰值内存 |

**为什么不用 NetworkX？** 注释给出了答案："Preserve the legacy set iteration and NetworkX adjacency order for ties"。等权边的选择顺序会影响最终的树形，为了与旧版本行为完全一致，只能用固定排序复现。

### 14.4.6 两条回退路径

```python
if not builder.gdf.index.is_unique or not np.isfinite(builder.coords).all():
    builder.add_edges(candidates)
    builder.G = nx.minimum_spanning_tree(builder.G, weight="weight", algorithm="kruskal")
    return
...
if np.isnan(weights).any():
    builder.add_edges(edges)
    builder.G = nx.minimum_spanning_tree(builder.G, weight="weight", algorithm="kruskal")
    return
```

两种情况会退回 NetworkX：

1. **索引不唯一或坐标含非有限值**：手工 Kruskal 依赖"节点 ID → 位置"的唯一映射；
2. **权重含 NaN**：`lexsort` 对 NaN 的排序行为不稳定。

退回路径的代价是构造完整属性图（内存翻倍），但只在异常数据上触发。

### 14.4.7 网络模式的权重计算

```python
if builder.metric.name == "network":
    by_source: dict[int, list[int]] = {}
    for position, source_index in enumerate(sources):
        by_source.setdefault(int(source_index), []).append(position)
    for indices, distances in builder.metric._iter_network_rows(builder.coords):
        for source in indices:
            positions = by_source.get(source, [])
            weights[positions] = distances[targets[positions]]
```

按源分组，把每条候选边的权重从对应距离行里取出。注意 `distances[targets[positions]]` 是花式索引——一次取出一组目标的距离。

若某个目标不可达，其权重为 `inf`。`inf` 参与排序不会有问题（排在最后），但可能产生"不连通的树"——某些节点永远无法连上。

### 14.4.8 边数与连通性保证

| 输入 | 边数 |
|------|------|
| 0 点 | 0 |
| 1 点 | 0 |
| n ≥ 2 点（欧氏） | 恰好 n−1 |
| n ≥ 2 点（含不可达节点） | < n−1 |

欧氏度量下结果一定是**连通树**，边数恒等于 n−1。若拿到的边数少于 n−1，说明进入了回退路径且数据有问题，或用的是 network 度量且有不可达点。

### 14.4.9 示例

```python
import numpy as np
import matplotlib.pyplot as plt
import city2graph as c2g

rng = np.random.default_rng(0)
pts = gpd.GeoDataFrame(
    geometry=gpd.points_from_xy(rng.uniform(0, 1000, 50), rng.uniform(0, 1000, 50)),
    crs="EPSG:3857",
)

_, mst_edges = c2g.euclidean_minimum_spanning_tree(pts)
_, rng_edges = c2g.relative_neighborhood_graph(pts)
_, del_edges = c2g.delaunay_graph(pts)

print(f"EMST {len(mst_edges)}，RNG {len(rng_edges)}，Delaunay {len(del_edges)}")
# EMST 49，RNG 约 75，Delaunay 约 140

fig, axes = plt.subplots(1, 3, figsize=(18, 6))
for ax, (title, e, color) in zip(axes, [
    ("Delaunay", del_edges, "#cccccc"),
    ("RNG", rng_edges, "#1f77b4"),
    ("EMST", mst_edges, "#d62728"),
]):
    pts.plot(ax=ax, color="#222222", markersize=10)
    e.plot(ax=ax, color=color, linewidth=1.2)
    ax.set_title(f"{title} ({len(e)} 条边)")
    ax.set_axis_off()
plt.tight_layout()
plt.show()
```

---

## 14.5 三种构造的对比实验

### 14.5.1 同一份点的四种图

```python
import pandas as pd

rows = []
_, knn5 = c2g.knn_graph(pts, k=5)
_, rad = c2g.fixed_radius_graph(pts, radius=150)
_, wax = c2g.waxman_graph(pts, beta=0.5, r0=150, seed=42)
_, mst = c2g.euclidean_minimum_spanning_tree(pts)

for name, e in [("KNN k=5", knn5), ("radius=150", rad), ("Waxman", wax), ("EMST", mst)]:
    w = e["weight"]
    rows.append({
        "graph": name,
        "edges": len(e),
        "mean_w": round(float(w.mean()), 1),
        "max_w": round(float(w.max()), 1),
        "min_w": round(float(w.min()), 1),
    })
print(pd.DataFrame(rows))
```

### 14.5.2 从统计特征看差异

| 指标 | 固定半径 | Waxman | EMST | KNN |
|------|----------|--------|------|-----|
| 边数 | 随密度剧烈变化 | 期望可控，方差大 | 恒为 n−1 | 约 k·n/2 |
| 度分布 | 泊松式 | 偏斜 | 大量度 1 | 接近常数 |
| 长边 | 无（硬截断） | 有（概率小） | 少数（连接分支） | 有 |
| 连通性 | 半径够大时连通 | 概率性 | 必连通 | 不保证 |

### 14.5.3 可视化对比

```python
fig, axes = plt.subplots(2, 2, figsize=(14, 14))
configs = [
    ("Fixed radius (150 m)", rad, "#1f77b4"),
    ("Waxman (beta=0.5, r0=150)", wax, "#d62728"),
    ("EMST", mst, "#2ca02c"),
    ("KNN (k=5)", knn5, "#9467bd"),
]
for ax, (title, e, color) in zip(axes.flatten(), configs):
    pts.plot(ax=ax, color="#333333", markersize=8)
    e.plot(ax=ax, color=color, linewidth=0.6, alpha=0.7)
    ax.set_title(title)
    ax.set_axis_off()
plt.tight_layout()
plt.show()
```

四张图放在一起看，能直观感受到"硬阈值、软概率、最优树、固定度"四种建模哲学的差异。

---

## 14.6 调参建议

### 14.6.1 固定半径：如何定 r

| 目标 | 方法 |
|------|------|
| 平均度约 d | `r ≈ sqrt(d / (π·密度))` |
| 保证连通 | 取"使图连通的最小 r"，用二分搜索 |
| 模拟步行 5 分钟 | r ≈ 375 m（4.5 km/h × 5 min） |
| 模拟社区尺度 | r ≈ 400–800 m |

二分搜索连通半径：

```python
import networkx as nx

def min_connected_radius(gdf, lo=1.0, hi=5000.0, tol=1.0):
    while hi - lo > tol:
        mid = (lo + hi) / 2
        _, e = c2g.fixed_radius_graph(gdf, radius=mid)
        G = nx.Graph()
        G.add_nodes_from(gdf.index)
        G.add_edges_from(e.index)
        if nx.is_connected(G):
            hi = mid
        else:
            lo = mid
    return hi

r = min_connected_radius(points)
print(f"最小连通半径约 {r:.0f} m")
```

### 14.6.2 Waxman：β 与 r₀ 的解耦

两个参数容易混淆，其实分工明确：

| 参数 | 作用 | 调节方向 |
|------|------|----------|
| `beta` | 整体密度（乘性系数） | 想要更多边就调大 |
| `r0` | 长度尺度（指数衰减率） | 想要更长的边就调大 |

调参流程建议：

```python
# 第一步：固定 r0，扫描 beta，看边数
for beta in (0.05, 0.1, 0.2, 0.4, 0.8):
    _, e = c2g.waxman_graph(pts, beta=beta, r0=150, seed=42)
    print(f"beta={beta}: {len(e)} 边")

# 第二步：固定 beta，扫描 r0，看平均边长
for r0 in (50, 100, 200, 400):
    _, e = c2g.waxman_graph(pts, beta=0.3, r0=r0, seed=42)
    print(f"r0={r0}: 平均边长 {e['weight'].mean():.1f}")
```

经验值（城市 POI 尺度，单位米）：

| 场景 | beta | r0 |
|------|------|-----|
| 强局部、少长边 | 0.1–0.2 | 50–100 |
| 均衡 | 0.3–0.5 | 150–300 |
| 弱局部、多长边 | 0.6–0.9 | 400–800 |

### 14.6.3 随机性控制

`seed` 决定结果可复现性。三个层次的建议：

| 用途 | seed 设置 |
|------|-----------|
| 论文复现 | 固定整数，写进论文脚注 |
| 超参搜索 | 每个配置跑 5–10 个 seed 取平均，报告方差 |
| 生产环境 | 固定 seed（保证可复现），或按日期生成（保证多样性） |

多次采样评估稳定性：

```python
import numpy as np
counts = []
for seed in range(20):
    _, e = c2g.waxman_graph(pts, beta=0.3, r0=200, seed=seed)
    counts.append(len(e))
print(f"边数均值 {np.mean(counts):.1f}，标准差 {np.std(counts):.1f}")
```

标准差与均值的比值（变异系数）通常 3%–8%，若超过 15%，说明 β 太小、图处在"临界稀疏"状态，结果不稳定。

### 14.6.4 EMST 的唯一性

欧氏 MST 一般**不唯一**（等权边可以有多种选择）。若你的分析对树形敏感（例如做网络骨架分析），要确保可复现。City2Graph 通过固定排序保证了同一份数据的结果一致：

| 措施 | 效果 |
|------|------|
| `np.lexsort((arange, sources, weights))` | 权重相同时按源索引、插入顺序稳定排序 |
| 不用 NetworkX 默认算法 | 避免 NetworkX 版本间行为差异 |

所以只要输入顺序不变，输出就稳定。但输入顺序一变（例如重新读文件导致行序不同），树形可能变化。

---

## 14.7 边界条件与异常处理

### 14.7.1 三个函数的退化输入

| 输入 | fixed_radius | waxman | EMST |
|------|--------------|--------|------|
| 空表 | 返回空图 | 返回空图 | 返回空图 |
| 1 个点 | 返回空图 | 返回空图 | 返回空图（0 边） |
| 2 个点 | 若距离 ≤ r 则 1 条边 | 概率性 | 1 条边 |
| radius < 0 / inf | `ValueError` | — | — |
| beta/r0 非法 | — | **不校验**（见 14.3.4） | — |
| 共线点 | 正常 | 正常 | 欧氏下 Delaunay 抛 `QhullError` |
| 重合点 | radius=0 时连边 | 距离 0 → 概率 β | 距离 0 的边权重 0 |

值得注意：`waxman_graph` 与 `euclidean_minimum_spanning_tree` 在 0–1 个点时都直接返回空结果，不抛异常：

```python
if len(builder.coords) < 2:
    return builder.to_output(as_nx, duplicate_edges=duplicate_edges)
```

### 14.7.2 重合点的特殊行为

固定半径图允许 `radius=0`，此时只连接坐标完全相同的节点：

```python
import geopandas as gpd
from shapely.geometry import Point
import city2graph as c2g

# 两个不同 ID 的点坐标完全相同
p = gpd.GeoDataFrame(
    {"id": ["a", "b", "c"]},
    geometry=[Point(0, 0), Point(0, 0), Point(10, 10)],
    crs="EPSG:3857",
).set_index("id")

nodes, edges = c2g.fixed_radius_graph(p, radius=0)
print(len(edges), edges.index.tolist())
# 1 [('a', 'b')]
```

Waxman 在距离 0 时概率为 β，因此同一位置的两点**有 β 的概率连边**——这听起来奇怪，但数学上一致。若你的数据有大量重合点，应先去重，否则会得到不确定的边集。

### 14.7.3 网络度量的不可达问题

用 `distance_metric="network"` 时，不可达的点之间距离为 `inf`：

| 函数 | 不可达的处理 |
|------|--------------|
| fixed_radius | `inf > radius`，不连边（自然排除） |
| waxman | `probabilities[distances == inf] = 0`，概率 0 |
| EMST | 权重 `inf`，仍在候选集中，可能产生不连通的"树" |

EMST 是唯一需要警惕的：理论上它应返回生成树，但实际上不可达节点无法连入。检查方法：

```python
_, e = c2g.euclidean_minimum_spanning_tree(pts, distance_metric="network", network_gdf=streets)
print(f"边数 {len(e)}，节点数 {len(pts)}，期望边数 {len(pts) - 1}")
if len(e) < len(pts) - 1:
    print("存在不可达节点，结果不是生成树")
```

### 14.7.4 as_nx 与 duplicate_edges 的组合

三个函数的校验逻辑一致：

| 组合 | 结果 |
|------|------|
| `as_nx=False`, `duplicate_edges=False` | 正常 GeoDataFrame |
| `as_nx=False`, `duplicate_edges=True` | 双向边表 |
| `as_nx=True`, `duplicate_edges=False` | NetworkX 图 |
| `as_nx=True`, `duplicate_edges=True` | `ValueError` |
| `target_gdf=...`, `duplicate_edges=True` | `ValueError`（有向图不双向） |

错误信息很直白：

```text
duplicate_edges=True is not supported with as_nx=True: an undirected nx.Graph
cannot hold reciprocal (u, v) and (v, u) edges. Use as_nx=False to get a
symmetrized edge GeoDataFrame.
```

---

## 14.8 常见问题（FAQ）

### 14.8.1 为什么固定半径图的边数随半径剧烈跳变？

因为点的空间分布不是均匀的。当 r 接近某个"特征间距"（例如街区尺度或 POI 平均间距）时，大量点对同时进入阈值内。这是固定半径模型的固有性质，不是 bug。

缓解方式：

| 方式 | 说明 |
|------|------|
| 改用 Waxman | 概率平滑，无突变 |
| 用 KNN 替代 | 密度自适应 |
| 分段设半径 | 不同区域用不同 r（需自己实现） |

### 14.8.2 Waxman 的结果能复现吗？

能，只要 `seed` 与其它参数一致，且**输入顺序一致**。随机数按行消费，行顺序由 gdf 的行序决定。若两次读取文件的行序不同，结果会不同。

固定输入顺序：

```python
pts = pts.sort_index()
_, e1 = c2g.waxman_graph(pts, beta=0.3, r0=200, seed=42)
pts_shuffled = pts.sample(frac=1, random_state=1)
_, e2 = c2g.waxman_graph(pts_shuffled, beta=0.3, r0=200, seed=42)
print(len(e1), len(e2))   # 通常不同
```

### 14.8.3 beta 应该设多大？

从"目标边数"反推更实际。Waxman 的期望边数近似为：

```text
E[edges] ≈ (β/2) · Σ_{i<j} exp(−d_ij / r₀)
```

可以先算右侧的衰减和 S，再取 `β = 2·target_edges / S`（截断到 (0,1]）：

```python
import numpy as np
from scipy.spatial import distance as sdist

coords = np.column_stack([pts.geometry.x, pts.geometry.y])
d = sdist.squareform(sdist.pdist(coords))
r0 = 200.0
S = np.exp(-d / r0).sum() / 2   # 上三角
target = 400
beta = min(1.0, 2 * target / S)
print(f"建议 beta = {beta:.3f}")
```

### 14.8.4 EMST 的边为什么看起来"绕开"了密集区？

MST 只保证总长最小，不保证视觉美观。密集区内部的连接本来就短，MST 会用最少的短边把它们串起来，然后从边缘伸出一条长边连到下一个簇。这些"簇间长边"正是 MST 的结构特征。

若想避免长边，可以：

- 先用固定半径图建立局部连接，再对整体取 MST；
- 对长边设上限（过滤后可能不连通）；
- 改用 RNG（更局部化）。

### 14.8.5 能否把三种图组合使用？

可以，而且很常见：

```python
import pandas as pd

# 局部连接：半径图（确定性）
_, local = c2g.fixed_radius_graph(pts, radius=200)
# 长程连接：Waxman 的尾部
_, long_range = c2g.waxman_graph(pts, beta=0.05, r0=800, seed=42)

# 合并：去重后取并集
merged = pd.concat([local, long_range])
merged = merged[~merged.index.duplicated(keep="first")]
```

这种"局部确定 + 全局随机"的组合能同时刻画簇内结构与跨簇联系，是复杂网络建模的常用手法。

### 14.8.6 节点几何是质心，点数据会变吗？

点几何的质心就是自身，所以点数据不受影响。但如果你传的是缓冲后的面（例如 POI 的 40 m 缓冲区），节点位置就变成了缓冲区中心——通常仍等于原点，但边界情况（不规则缓冲区）可能略偏。

---

## 14.9 注意事项

### 14.9.1 单位一致性

`radius`、`r0` 的单位都是 CRS 单位。经纬度下 `radius=100` 意味着 100 度——完全无意义。入口处检查：

```python
assert gdf.crs is not None, "缺少 CRS"
assert gdf.crs.is_projected, "请先投影到米制 CRS"
```

### 14.9.2 参数校验缺失的补偿

如 14.3.4 所述，Waxman 的 β/r₀ 没有实现层校验。建议封装：

```python
def build_waxman(gdf, beta, r0, seed=None, **kw):
    if not (0 < beta <= 1.0):
        raise ValueError("beta 必须在 (0, 1]")
    if not (r0 > 0 and np.isfinite(r0)):
        raise ValueError("r0 必须为有限正数")
    return c2g.waxman_graph(gdf, beta=beta, r0=r0, seed=seed, **kw)
```

### 14.9.3 固定半径图的孤立点

半径过小时大量节点度为 0。这些孤立点在后续分析里可能引发问题：

| 下游 | 影响 | 处理 |
|------|------|------|
| 连通分量分析 | 分量数暴增 | 过滤孤立点或增大半径 |
| GNN | 孤立点无消息传递 | 保留但标记，或加自环 |
| 中心性 | 度中心性为 0 | 正常，但解释时要说明 |

统计孤立点：

```python
import pandas as pd
deg = pd.concat([
    edges.index.get_level_values(0).to_series(),
    edges.index.get_level_values(1).to_series(),
]).value_counts()
isolated = len(points) - len(deg)
print(f"孤立点 {isolated} / {len(points)}")
```

### 14.9.4 EMST 与最小生成森林

EMST 在不可达数据上会变成"最小生成森林"（多个连通分量各自成树）。取名仍叫 tree，但实际是 forest。使用前确认连通性：

```python
import networkx as nx
G = nx.Graph()
G.add_nodes_from(nodes.index)
G.add_edges_from(mst_edges.index)
print("连通分量数:", nx.number_connected_components(G))
```

### 14.9.5 内存与分块

Waxman 是 O(n²) 的（每个源点要对所有点算距离），n=100 万时理论上需要 10¹² 次运算，不可行。分块策略：

| n | 建议 |
|---|------|
| < 1 万 | 直接跑 |
| 1 万–10 万 | 直接跑（几分钟），注意内存 |
| > 10 万 | 分块 + 块间单独处理，或用 KNN/半径图替代 |

固定半径图用 cKDTree，复杂度 O(n log n + 边数)，10 万级没问题。EMST 欧氏模式也是 O(n log n)，同样可扩展。

---

## 14.10 参数速查表

### 14.10.1 三个函数对照

| 参数 | fixed_radius | waxman | EMST |
|------|--------------|--------|------|
| `gdf` | 必填 | 必填 | 必填 |
| `radius` | 必填（位置 2） | — | — |
| `beta` | — | 必填（位置 2） | — |
| `r0` | — | 必填（位置 3） | — |
| `seed` | — | 可选（位置 4） | — |
| `distance_metric` | 可选 | 可选 | 可选 |
| `network_gdf` | network 必填 | 同左 | 同左 |
| `network_weight` | 可选 | 可选 | 可选 |
| `target_gdf` | 可选（有向） | — | — |
| `as_nx` | 可选（废弃） | 同左 | 同左 |
| `duplicate_edges` | 可选 | 可选 | 可选 |

### 14.10.2 推荐取值

| 场景 | fixed_radius | waxman | EMST |
|------|--------------|--------|------|
| POI 邻域分析 | r=200–500 m | β=0.3, r₀=200 | 不需要 |
| 步行可达 | r=375 m（5 min） | β=0.5, r₀=300 | 骨架分析 |
| 通信/设施覆盖 | r=覆盖半径 | β=0.6, r₀=r/2 | 骨干网 |
| 城市骨架 | 不用 | 不用 | 推荐 |
| GNN 图 | 不推荐（度不均） | 可用（需固定 seed） | 不推荐（度过低） |

### 14.10.3 输出与图属性

| 函数 | G.graph 记录 | 边列 |
|------|--------------|------|
| fixed_radius | `radius` | `weight`, `geometry` |
| waxman | `beta`, `r0` | `weight`, `geometry` |
| EMST | — | `weight`, `geometry` |

---

## 14.11 综合示例：东京 POI 的三种邻近图

```python
import warnings
warnings.filterwarnings("ignore")

import geopandas as gpd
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

fig, axes = plt.subplots(1, 4, figsize=(22, 6))

# 1) 固定半径
_, rad = c2g.fixed_radius_graph(poi, radius=150)
poi.plot(ax=axes[0], color="#333", markersize=4)
rad.plot(ax=axes[0], color="#1f77b4", linewidth=0.5, alpha=0.6)
axes[0].set_title(f"Fixed radius 150 m ({len(rad)} edges)")

# 2) Waxman 欧氏
_, wax_e = c2g.waxman_graph(poi, beta=0.2, r0=200, seed=42)
poi.plot(ax=axes[1], color="#333", markersize=4)
wax_e.plot(ax=axes[1], color="#d62728", linewidth=0.5, alpha=0.6)
axes[1].set_title(f"Waxman euclidean ({len(wax_e)} edges)")

# 3) Waxman 网络
_, wax_n = c2g.waxman_graph(
    poi, beta=0.2, r0=200, seed=42,
    distance_metric="network", network_gdf=streets,
)
poi.plot(ax=axes[2], color="#333", markersize=4)
wax_n.plot(ax=axes[2], color="#2ca02c", linewidth=0.5, alpha=0.6)
axes[2].set_title(f"Waxman network ({len(wax_n)} edges)")

# 4) EMST
_, mst = c2g.euclidean_minimum_spanning_tree(poi)
poi.plot(ax=axes[3], color="#333", markersize=4)
mst.plot(ax=axes[3], color="#9467bd", linewidth=0.8)
axes[3].set_title(f"EMST ({len(mst)} edges)")

for a in axes:
    a.set_axis_off()
plt.tight_layout()
plt.show()
```

四张图并置能看出：固定半径图的度分布最不均匀（密集区一片边、稀疏区孤立点）；Waxman 更平滑；网络版本沿街道走；EMST 是最小骨架。

---

## 14.12 延伸练习

### 14.12.1 练习一：半径与连通性的关系

```python
import networkx as nx
import pandas as pd

rows = []
for r in (50, 100, 150, 200, 300, 500):
    _, e = c2g.fixed_radius_graph(poi, radius=r)
    G = nx.Graph()
    G.add_nodes_from(poi.index)
    G.add_edges_from(e.index)
    largest = max(nx.connected_components(G), key=len) if len(G) else set()
    rows.append({
        "radius": r,
        "edges": len(e),
        "components": nx.number_connected_components(G),
        "largest_frac": len(largest) / len(poi),
    })
print(pd.DataFrame(rows))
```

largest_frac 达到 0.95 以上的半径，就是"使图基本连通"的阈值。

### 14.12.2 练习二：Waxman 的稳定性评估

```python
import numpy as np
counts, means = [], []
for seed in range(30):
    _, e = c2g.waxman_graph(poi, beta=0.1, r0=200, seed=seed)
    counts.append(len(e))
    means.append(float(e["weight"].mean()) if len(e) else 0.0)

print(f"边数 {np.mean(counts):.0f} ± {np.std(counts):.0f}")
print(f"平均边长 {np.mean(means):.0f} ± {np.std(means):.0f} m")
```

### 14.12.3 练习三：EMST 作为骨架叠加到密集图上

```python
fig, ax = plt.subplots(figsize=(12, 12))
poi.plot(ax=ax, color="#333", markersize=4)
rad.plot(ax=ax, color="#cccccc", linewidth=0.4, alpha=0.6, label="r=150")
mst.plot(ax=ax, color="#d62728", linewidth=1.5, label="EMST")
ax.legend()
ax.set_axis_off()
plt.show()
```

EMST 会覆盖半径图的一部分边，其余长边连接不同的簇。这种"骨架 + 局部网"的叠加图适合展示城市结构。

### 14.12.4 与后续章节的衔接

| 想知道 | 去看 |
|--------|------|
| 多层图桥接与节点分组 | 第 15 章 |
| 邻接图与空间权重 | 第 16 章 |
| 网络距离与成本 | 第 23 章 |
| 图可视化 | 第 26 章 |
| GNN 构图 | 第 27 章 |

---

## 14.13 深入理解：随机几何图的统计性质

### 14.13.1 度分布的形状

三种模型给出的度分布形态截然不同，而度分布又直接决定了后续图分析的可解释性。

固定半径图的度分布在点过程为泊松过程时近似泊松分布：期望值等于"点位密度乘以圆面积"，方差与期望同阶。这意味着大部分节点的度集中在平均值附近，极少数节点度很高。当点位聚集时（城市 POI 几乎总是聚集的），分布会明显偏离泊松，出现"长尾"——商业中心区的站点度远高于郊区。这种长尾不是模型缺陷，而是空间集聚的真实反映，但会让"平均度"这个指标失去代表性，此时应报告中位数或分位数。

Waxman 图的度分布由两层随机性叠加而成：一层是点位的空间分布，另一层是每条候选边的独立伯努利抽样。当衰减尺度 r₀ 远小于研究区尺度时，远处点对几乎不可能连边，图形状接近固定半径图，度分布也接近泊松。当 r₀ 与研究区尺度相当时，长程连接开始出现，度分布右偏加剧，方差显著增大。这正是小世界网络的特征来源：少数长程边把原本分离的局部簇连接起来，使平均路径长度骤降。

最小生成树的度分布最为特殊：它是一棵树上所有可能的度分布中"最均匀"的一类，大部分节点的度为 1 或 2，少数节点（分支点）的度为 3 以上，几乎不存在高度节点。对于 n 个均匀分布的点，度为 1 的叶节点占比通常在三分之一到二分之一之间。这个特征使它非常适合做骨架提取，却不适合做社交网络式的度中心性分析——在树上，度中心性高的节点只说明它是分叉点，不说明它重要。

### 14.13.2 连通性与相变

固定半径图存在一个明确的连通相变点：当半径从零开始增大时，图先是大量孤立点与小块，然后在某个临界半径附近突然连通成一个大分量。这个现象与渗流理论（percolation theory）中的连续相变同构，临界半径与点位密度的平方根成反比。工程上的意义是：不要指望"稍微调大一点半径"就能让图连通，相变区间的宽度很窄，跨过去之后边数会爆炸式增长。

Waxman 图没有这样的硬相变，因为长程连接的概率永远大于零。但它在 β 与 r₀ 构成的参数平面上有类似的分界：当 β 足够小时图碎裂成很多小分量，β 增大到某个阈值后出现巨型分量。由于随机性，同一条参数边界在多次抽样中会抖动，所以判断"是否连通"必须基于多次抽样而非单次结果。

最小生成树在欧氏度量下必然连通（只要点集有限且坐标有限），不涉及相变。但一旦引入网络度量并出现不可达点，它会退化为森林，此时"树"这个名称只是习惯说法。

### 14.13.3 平均路径长度与网络效率

平均路径长度衡量"从任一节点到另一节点平均要经过几条边"。在空间网络中，它与平均边长强烈相关：平均边长越短，同样的地理范围内需要越多的跳数才能横穿。

固定半径图的平均路径长度随半径增大而迅速下降，近似与半径成反比。Waxman 图因为存在长程边，其平均路径长度比同密度的半径图更短，这是"软阈值"的核心优势。最小生成树的平均路径长度最长，因为它必须在没有任何冗余边的情况下连通全部点，任意两点的路径是唯一的。

如果用网络效率（平均路径长度的倒数）作为指标，排序通常是：Waxman 优于 Delaunay 优于 Gabriel 优于 RNG 优于 EMST。这与边密度排序一致，因为稀疏图必然牺牲效率换取最小代价。

### 14.13.4 聚类系数

聚类系数衡量"邻居之间是否也互为邻居"，反映局部团簇程度。三种模型的聚类系数差异很大：

| 模型 | 聚类系数 | 解释 |
|------|----------|------|
| 固定半径 | 中等，随半径增大而升高 | 空间上三点互相接近时自然形成三角形 |
| Waxman | 较低 | 长程边破坏了三角形闭合 |
| EMST | 恒为 0 | 树上不存在三角形 |

最后一条是重要的结构性事实：树上不可能有环，因此聚类系数必然为零。若你的分析需要聚类系数，EMST 不是合适的输入，应当使用 Delaunay 或半径图。

---

## 14.14 模型选择指南

### 14.14.1 四个判断问题

选择哪种邻近图，可以先回答四个问题。

第一个问题：连接强度由距离决定，还是由距离之外的因素决定。如果只由距离决定，半径图或 Waxman 都可以；如果还要考虑容量、等级、行政层级，就需要在生成图之后按属性加权或过滤。

第二个问题：是否需要固定的邻居数量。如果下游算法要求每个节点都有固定度（例如某些图卷积实现），只能选 KNN；如果度可以变化，其它三种都可行。

第三个问题：是否允许随机性。需要完全可复现、可通过审计的成果，选半径图或 EMST；需要模拟"多种可能连接"、做鲁棒性分析，选 Waxman 并跑多次。

第四个问题：图的稀疏程度目标是什么。想要最稀疏的连通骨架，选 EMST；想要适度稀疏且保留局部结构，选 RNG 或 Gabriel；想要较密的三角网，选 Delaunay。

### 14.14.2 组合建模的三条经验

第一条经验：局部用确定性、全局用随机性。城市的局部邻接关系通常是确定的（同一栋楼里的商户必然相邻），而跨区域的长程联系往往不确定。可以用半径图刻画局部，用低 β 的 Waxman 补充长程边，两者取并集。

第二条经验：核心骨架用 EMST 保证连通，外围用半径图保证覆盖。EMST 保证任意两点可达，但会遗漏大量局部关系；半径图覆盖局部但可能不连通。二者叠加得到的图既连通又完整。

第三条经验：用 Delaunay 做插值或面化，用 KNN 做邻域统计。Delaunay 的三角形是空间插值的自然单元，KNN 的邻域是密度估计的自然单元，二者服务的目标不同，不要混用。

### 14.14.3 常见误用模式

第一种误用：把 Waxman 当作"更真实的半径图"。Waxman 的价值在于引入不确定性，如果每次运行都固定种子且只跑一次，它退化为一张任意的随机图，既不比半径图真实也不比它稳定。

第二种误用：用 EMST 的边权做距离分析。EMST 的边权是欧氏距离，但路径距离远大于直线距离，两者不可混用。要做距离分析，应当在完整网络上跑最短路，而不是在树上。

第三种误用：把半径参数当作"数据范围"。半径应当由业务含义决定（步行五分钟、服务半径），而不是由"让图连通"这个技术指标反推。后者会掩盖数据本身的空洞——如果某区域没有点，增大半径只会制造虚假连接。

第四种误用：忽略重合点。大量重合点会让半径图产生自环式的零长边，让 Waxman 的概率计算失去意义，让 EMST 的树形退化。建模前必须去重或抖动。

---

## 14.15 工程实践补充

### 14.15.1 阈值型模型的审计要求

半径图与 Waxman 都含有"人为设定的尺度"，这类尺度在成果交付时必须可审计。审计要求通常包括三项：参数值、参数来源、参数敏感性。

参数值容易记录。参数来源常被忽略：半径是三百米，依据是什么？是步行五分钟的规范，还是数据分布的自然断点，还是上级文件的规定？没有依据的参数在后评估中无法辩护。

参数敏感性是最容易被跳过的一环。做法是把核心指标（例如边数、平均度、连通分量数、平均路径长度）作为半径或 β 的函数画出来，观察曲线是否存在平台区。平台区内的结论对参数不敏感，可信度高；陡变区内的结论高度依赖参数，需要谨慎表述。

一个实用的敏感性检查是：把半径上下浮动百分之二十，看主要结论是否改变。若改变，说明结论依赖参数设定而非数据本身，应当在报告中说明。

### 14.15.2 随机模型的重复采样

Waxman 的结果是随机的，单次运行的结论不可靠。规范做法是重复采样并报告分布。

重复次数的选择取决于目标精度。若只关心平均边数的量级，十次足够；若要比较两组数据的差异，需要检验统计显著性，通常三十次以上。报告时应给出均值与标准差，而不是只给一个数。

更严谨的做法是报告关键指标在不同种子下的取值范围，让读者知道结论的稳定区间。如果一个结论在百分之八十的种子下成立，在百分之二十的种子下不成立，它的可信度就远低于一个在全部种子下都成立的结论。

### 14.15.3 最小生成树的使用边界

最小生成树适合做骨架提取、网络连通性保证、聚类树的近似。它不适合做距离分析、冗余度分析、社区发现。

原因在于树的极端稀疏性。树上任意两点之间只有一条路径，任何一条边断裂都会导致图不连通。这与真实城市网络的冗余特性完全相反：真实路网中两点之间通常有多条路径，这种冗余正是可靠性的来源。

若分析目标是"最小代价连通"，用最小生成树；若目标是"理解网络结构"，用 Delaunay 或半径图。把最小生成树当作城市网络的近似模型，会系统性低估网络的鲁棒性。

### 14.15.4 与图神经网络管道的衔接

把半径图或 Waxman 图送入图神经网络之前，要检查两件事：度分布是否过于不均，孤立节点有多少。

度分布极度不均会导致聚合时高度节点主导，模型难以学习。缓解方式是限制最大度（截断超过阈值的边）或改用 KNN 保证度均匀。

孤立节点在消息传递中不参与任何聚合，其表征始终是初始特征。若孤立节点占比高，模型的有效训练样本会显著减少。处理方式有两种：把孤立节点从训练集中剔除，或在图中加入虚拟连接（例如连接到最近的节点或超级节点）。

Waxman 图的随机性还会带来另一类问题：不同批次的图结构不同，模型难以收敛。解决方法是固定种子，或在训练时把图结构作为数据增强的一部分并显式建模其不确定性。

---

## 14.16 小结

本章拆解了三种"距离变体"邻近图：

- **fixed_radius_graph**：距离不超过 r 即连边。radius 必须显式、有限、非负；零允许连接重合点。欧氏与曼哈顿用 KD 树球查询，网络模式用带 cutoff 的 Dijkstra。边数对几何密度极敏感，平均度可按圆周率乘密度乘半径平方估算。
- **waxman_graph**：边存在概率为 β 乘 exp(-d/r₀)。β 控制整体密度，r₀ 控制长度尺度；无硬截断，理论上任意远都可能连边。seed 必须在输入顺序固定时才能复现。实现按行消费全部随机数、分批算距离，网络模式复用共享搜索。实现层不校验 β 与 r₀，需调用方自己保证。
- **euclidean_minimum_spanning_tree**：欧氏度量下候选集限定在 Delaunay 边，复杂度降为 O(n log n)；其它度量退化为完全图。用自实现的 Kruskal 加稳定排序保证可复现；索引重复或权重含 NaN 时退回 NetworkX。连通时边数恒为 n 减一。
- **统计性质**：半径图近似泊松度分布且有连通相变；Waxman 度分布右偏、平均路径更短；EMST 聚类系数恒为零、平均路径最长。
- **调参思路**：半径由目标平均度反推；Waxman 先固定 r₀ 扫 β 定密度，再固定 β 扫 r₀ 定长度尺度；EMST 无参数但要注意唯一性与连通性。
- **模型选择**：局部确定加全局随机、骨架加覆盖、插值用 Delaunay 邻域统计用 KNN，是三条可靠的组合经验。

下一章进入多层图的构建：如何用 bridge_nodes 在层间建立邻近边，用 group_nodes 把点归入面。

---


本章拆解了三种"距离变体"邻近图：

- **fixed_radius_graph**：距离 ≤ r 即连边。`radius` 必须显式、有限、非负；0 允许连接重合点。欧氏/曼哈顿用 `cKDTree.query_ball_point`，网络模式用带 `cutoff` 的 Dijkstra。边数对几何密度极敏感，平均度可按 π·密度·r² 估算。
- **waxman_graph**：边存在概率为 β·exp(−d/r₀)。β 控制整体密度，r₀ 控制长度尺度；无硬截断，理论上任意远都可能连边。`seed` 必须在输入顺序固定时才能复现。实现上按行消费 n×n 随机数、分批算距离，网络模式复用 `_network_searches`。**实现层不校验 β/r₀**，需调用方自己保证。
- **euclidean_minimum_spanning_tree**：欧氏度量下候选集限定在 Delaunay 边（EMST ⊆ Delaunay），复杂度 O(n log n)；其它度量退化为完全图。用自实现的 Kruskal + 稳定排序保证可复现；索引重复或权重含 NaN 时退回 NetworkX。边数恒为 n−1（连通时）。
- **共同约定**：输出 `(nodes_gdf, edges_gdf)` 或 nx 图；边带 weight/geometry；图属性记录关键参数（半径、β、r₀）；`as_nx` 已废弃。
- **调参思路**：半径由目标平均度反推；Waxman 先固定 r₀ 扫 β 定密度，再固定 β 扫 r₀ 定长度尺度；EMST 无参数但要注意唯一性与连通性。

下一章进入多层图的构建：如何用 `bridge_nodes` 在层间建立邻近边，用 `group_nodes` 把点归入面。

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第13章-邻近图基础KNN与Delaunay/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第15章-桥接节点与节点分组/" class="chapter-nav__next">下一章 →</a>
</div>

