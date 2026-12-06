---
layout: default
title: 第01章 City2Graph概述与入门
---

# 第01章 City2Graph概述与入门


> 本章导读：City2Graph 不是"再封装一层 GeoPandas"的库，它要解决的是一个很具体的工程问题——同一份城市矢量数据，在制图、网络分析、图神经网络三种工作流之间反复搬运时，会不断产生一次性胶水代码。本章先说明这个问题从何而来，再借助论文、版本历史与真实 API 建立全书的坐标系，最后给出可以直接运行的入门程序，以及一张贯穿 30 章的学习路线图。

---

## 1.1 城市数据的表示问题

### 1.1.1 同一份数据，三种表示

城市计算中几乎所有输入都是矢量要素（vector feature）：建筑是面（polygon）、街道是线（linestring）、兴趣点（point of interest，POI）是点、行政区划是面。这些要素在一条分析流水线里会以三种截然不同的形式出现。

| 表示形式 | 典型载体 | 擅长的事 | 不擅长的事 |
|---------|---------|---------|-----------|
| 几何表（geometry table） | GeoPandas 的 `GeoDataFrame` | 空间谓词、裁剪、重投影、制图、属性连接 | 路径搜索、中心性、连通性 |
| 拓扑图（topology graph） | NetworkX、rustworkx | 最短路、中心性、连通分量、等时圈 | 保留完整几何与属性、批量张量运算 |
| 张量图（tensor graph） | PyTorch Geometric 的 `Data` / `HeteroData` | 图卷积、图自编码器、节点分类 | 空间查询、人可读的属性表 |

一个典型的城市形态学（urban morphology）研究，往往要把同一批建筑和街道先画成地图，再算一遍街道中心性，最后喂给图神经网络做聚类。三种表示之间来回转换的成本，就是 City2Graph 想要吃掉的那部分。

### 1.1.2 被反复重写的四个环节

在没有统一库的情况下，把一个数据源变成三种表示，通常要重复实现四件事。

1. **解析数据源**。Overture Maps 的 `segment` 用线性参考（linear referencing）把限速、通行限制挂在线段的 `between` 区间上；GTFS 拆成 `stops.txt`、`stop_times.txt`、`calendar.txt` 等多张表；OSM 的道路则是带 `oneway` 标签的线串。每一种数据源都要写一套解析。
2. **决定"节点是什么"**。街道网络可以把交叉口当节点、路段当边，也可以把路段当节点、相邻路段当边（对偶图，dual graph）；建筑可以把轮廓中心当节点，也可以把地块（enclosed tessellation cell）当节点。这个决策决定了后续所有分析的含义。
3. **把几何压平成索引**。图算法只认整数索引与边表。几何、坐标参考系统（coordinate reference system，CRS）、原始 ID 必须在压平过程中保存下来，否则算完的结果再也画不回地图。
4. **换一种表示再写一遍**。从 NetworkX 转到 PyTorch Geometric 时，节点顺序、边的方向、特征列、异构图（heterogeneous graph）的类型三元组都要重新对齐。

City2Graph 的做法是把这四件事收进一套固定契约：所有建图函数返回一对 `(nodes_gdf, edges_gdf)`，所有转换函数围绕这对 GeoDataFrame 与 NetworkX、rustworkx、PyTorch Geometric 之间往返。

### 1.1.3 三种"图"在概念上的区别

初学者容易把"空间图""交通图""异构图"当成三种技术，实际上它们是同一套数据模型在不同粒度上的称呼。

| 概念 | 节点 | 边 | 典型问题 |
|------|------|----|---------|
| 空间图（spatial graph） | 任何带几何的实体 | 任何空间或拓扑关系 | 这片区域的 POI 如何聚集 |
| 网络图（network graph） | 交叉口、站点 | 有方向、有成本的连通 | 从 A 到 B 怎么走最快 |
| 异构图（heterogeneous graph） | 多种类型共存 | 多种关系类型共存 | 建筑、街道、站点之间如何相互影响 |

City2Graph 的形态学函数一次就产出第三种：节点字典里同时有 `place`（围合地块）与 `movement`（街道段），边字典里同时有 `touched_to`、`connected_to`、`faced_to` 三种关系。这种结构正是异构 GNN 期望的输入形态。

### 1.1.4 一句话定位

City2Graph 是一个 Python 库，把建筑、街道、公共交通、起讫矩阵（origin–destination matrix，OD 矩阵）、区块与兴趣点转成空间图与异构图，并在 GeoPandas、NetworkX、rustworkx、PyTorch Geometric 之间保持几何与属性的往返一致。

官方文档的表述更直接：它为空间网络分析、城市分析与 GeoAI 提供同一套接口，同一张图应当既能制图、又能做网络分析、还能训练 GNN。

---

## 1.2 论文背景与学术脉络

### 1.2.1 出处与引用要求

City2Graph 有正式发表的同行评议论文，作者为 Yuta Sato、Elisabetta Pietrostefani、Ron Mahabir 与 Daniel Arribas-Bel，发表于 *Computers, Environment and Urban Systems*（CEUS）第 130 卷，文章号 102492，2026 年。

- DOI：[10.1016/j.compenvurbsys.2026.102492](https://doi.org/10.1016/j.compenvurbsys.2026.102492)
- 开放获取版本（CC BY 4.0）：[city2graph.net/latest/paper.html](https://city2graph.net/latest/paper.html)
- 仓库：[c2g-dev/city2graph](https://github.com/c2g-dev/city2graph)

文档明确要求：在研究中任何对 City2Graph 的使用都必须引用该论文。仓库根目录的 `CITATION.cff` 与 README 给出同一份 BibTeX 记录。

### 1.2.2 摘要中的六个判断

论文摘要不长，但把设计动机交代得很完整。逐条拆开看：

| 判断 | 含义 | 对应的库设计 |
|------|------|------------|
| 城市长期被建模为图 | 网络科学早已用图描述城市关系 | 库不必发明新理论，重点是工程化 |
| GNN 能捕捉非线性城市复杂性 | 图神经网络适合城市系统 | 需要把空间数据变成张量 |
| 异构图比同构图信息更丰富 | 多种节点/边类型共存 | 一等公民支持字典形式的类型化输入 |
| 建图流程碎片化是扩散瓶颈 | 每个数据域各写一套 | 统一 `(nodes_gdf, edges_gdf)` 契约 |
| 缺少统一的张量转换框架 | NetworkX 到 PyG 靠手写 | 内建 `gdf_to_pyg` / `pyg_to_gdf` |
| 元路径能表达高阶关系 | 例如"区域经多模式交通相连" | 提供 `add_metapaths` |

最后一点常被忽略。元路径（metapath）建图不是简单地"再加一种边"，而是把 `区域 → 步行可达 → 站点 → 公交可达 → 站点 → 步行可达 → 区域` 这类复合关系物化成一条新边，让 GNN 能直接在同构图上做消息传递。

### 1.2.3 案例研究

论文用利物浦（Liverpool, UK）案例验证设计：以人口普查单元为节点，构造三种关系（空间邻接、步行可达、多模式交通可达），用图自编码器（graph autoencoder）做城市功能聚类，再比较同构模型与异构模型的结果。结论是异构模型的聚类在空间上更连贯，也更贴近既有的可达性模式。

这个案例的结构本身值得记住，它是全书的原型：**多个数据域 → 多个关系类型 → 一张异构图 → 一个学习任务**。

### 1.2.4 关键词与覆盖面

论文关键词：geospatial artificial intelligence (GeoAI)、graph representation learning、urban morphology、multimodal transportation、15-minute accessibility、Overture Maps、open source software。

这组关键词基本划定了本教程的覆盖范围：城市形态、交通、可达性、开放数据、GNN。

---

## 1.3 核心能力矩阵

### 1.3.1 五个方法域

源码把公开 API 分成五个领域模块，另有两个支撑模块。按"手里的数据是什么"组织，比按模块名组织更接近实际使用。

| 方法域 | 输入 | 输出 | 主要公开 API | 源码位置 |
|--------|------|------|------------|---------|
| 形态学（morphology） | 建筑轮廓、街道段、地块镶嵌 | 异构形态图：`place` / `movement` 两类节点，三类边 | `morphological_graph`、`morphological_graphs`、`segments_to_graph`、`place_to_place_graph`、`place_to_movement_graph`、`movement_to_movement_graph` | `city2graph/morphology.py` |
| 交通（transportation） | GTFS 压缩包、OSM 公交关系、GBFS JSON | DuckDB 表、站点间出行时间图 | `load_gtfs`、`travel_summary_graph`、`get_od_pairs`、`create_gtfs`、`load_osm_transport`、`load_gbfs`、`save_gtfs`、`get_gtfs_summary` | `city2graph/transportation.py`、`city2graph/gtfs/` |
| 流动（mobility） | OD 矩阵、边列表、流量表 | 带权空间图 | `od_matrix_to_graph` | `city2graph/mobility.py` |
| 邻近与邻接（proximity and contiguity） | 点、面、任意图层 | KNN、Delaunay、Gabriel、Waxman、固定半径、queen/rook 邻接图 | `knn_graph`、`delaunay_graph`、`gabriel_graph`、`relative_neighborhood_graph`、`euclidean_minimum_spanning_tree`、`fixed_radius_graph`、`waxman_graph`、`contiguity_graph`、`bridge_nodes`、`group_nodes` | `city2graph/proximity.py` |
| 元路径（metapath） | 已建好的异构图 | 追加复合关系边的图 | `add_metapaths`、`add_metapaths_by_weight` | `city2graph/metapath.py` |

两个支撑模块：

- `city2graph/data.py`：从 Overture Maps 下载并预处理建筑、路段、点位、行政边界，核心是 `load_overture_data`、`get_boundaries`、`process_overture_segments`。
- `city2graph/utils/`：转换（`gdf_to_nx`、`nx_to_gdf`、`nx_to_rx`、`rx_to_nx`）、拓扑（`dual_graph`、`canonicalize_edges`、`symmetrize_edges`、`clip_graph`、`remove_isolated_components`）、距离（`network_costs`、`network_cost_matrix`、`filter_graph_by_distance`）、等时圈（`create_isochrone`）、镶嵌（`create_tessellation`）、可视化（`plot_graph`）。

### 1.3.2 表示转换矩阵

`city2graph/graph.py` 与 `city2graph/utils/conversion.py` 合起来覆盖四种表示之间的往返。下表列出公开函数，全部在顶层 `city2graph` 命名空间可直接调用。

| 从 \ 到 | GeoDataFrame | NetworkX | rustworkx | PyTorch Geometric |
|--------|-------------|----------|-----------|-------------------|
| GeoDataFrame | — | `gdf_to_nx` | 经 `gdf_to_nx` 换乘 | `gdf_to_pyg` |
| NetworkX | `nx_to_gdf` | — | `nx_to_rx` | `nx_to_pyg` |
| rustworkx | 经 `rx_to_nx` 换乘 | `rx_to_nx` | — | 经 `rx_to_nx` 换乘 |
| PyTorch Geometric | `pyg_to_gdf` | `pyg_to_nx` | 经 `pyg_to_nx` 换乘 | — |

"换乘"指先转回 NetworkX 再转目标格式，库不提供两两直连的转换函数。这一点在选型时很重要：rustworkx 适合当算法加速器，不适合当持久化格式。

### 1.3.3 支持的数据源

| 数据源 | 接入方式 | 说明 |
|--------|---------|------|
| Overture Maps | `load_overture_data` | 通过官方 `overturemaps` 命令行工具下载 GeoJSON，支持建筑、路段、连接点、POI、土地利用等类型 |
| OpenStreetMap | OSMnx 或 `load_osm_transport` | 街道网络推荐用 OSMnx 下载后转 GeoDataFrame；公交关系可由 `load_osm_transport` 直接读取 |
| GTFS | `load_gtfs` | 读入内存 DuckDB 连接，用 SQL 做后续聚合 |
| GBFS | `load_gbfs` | 共享单车与滑板车的 JSON 馈送，展平为表并生成点几何 |
| 任意矢量文件 | GeoPandas | Shapefile、GeoPackage、GeoParquet、GeoJSON 先由 GeoPandas 读入 |
| 表格式 OD 数据 | `od_matrix_to_graph` | 支持边列表、邻接矩阵、NumPy 数组 |

### 1.3.4 从任务反查 API

官方文档给过一张"任务 → 图 → API"对照表。这里按教程语境重排，并补上本教程的章节索引。

| 你要做的事 | 用哪个 API | 本教程章节 |
|-----------|-----------|-----------|
| 下载某城市的建筑与道路 | `load_overture_data` | 第 05 章 |
| 把物理路段展开成有向路网 | `process_overture_segments` + `segments_to_graph` | 第 05、10 章 |
| 建城市形态异构图 | `morphological_graph` | 第 08、09 章 |
| 建 GTFS 公交图 | `load_gtfs` + `travel_summary_graph` | 第 18、19 章 |
| 没有 GTFS，用 OSM 生成 | `load_osm_transport` | 第 20 章 |
| 把 OD 表变成流量图 | `od_matrix_to_graph` | 第 17 章 |
| POI 邻近图 | `knn_graph`、`waxman_graph` 等 | 第 13、14 章 |
| 计算等时圈 | `create_isochrone` | 第 24 章 |
| 转 PyG 张量训练 GNN | `gdf_to_pyg` | 第 07、27 章 |

---

### 1.3.5 模块规模与阅读优先级

源码仓库的体量分布很不均匀。把行数列出来，阅读计划就有依据了。

| 文件 | 约行数 | 是不是"该通读" |
|------|-------|--------------|
| `base.py` | 1519 | 是，全书基础 |
| `proximity.py` | 3867 | 选读，看 `knn_graph` 一个函数即可 |
| `morphology.py` | 3857 | 选读，先看 `morphological_graph` 与 `segments_to_graph` |
| `graph.py` | 3603 | 选读，重点 `gdf_to_pyg` / `pyg_to_gdf` 参数段 |
| `metapath.py` | 2079 | 选读，形态学与转换熟悉后再看 |
| `mobility.py` | 1536 | 是，只有一个公开函数 |
| `transportation.py` | 1447 | 是，GTFS 入口都在这里 |
| `data.py` | 约 1510 | 是，第 05 章逐段拆解 |
| `utils/conversion.py` | 约 2300 | 是，图对与 NetworkX 的映射 |
| `gtfs/` 子包 | 十余个文件 | 按需，第 18～20 章用到再看 |

规律很清楚：**公开函数越少的模块越值得通读**。`mobility.py` 只有 `od_matrix_to_graph` 一个入口，读完不会有遗漏；`morphology.py` 有六个公开函数加三十多个私有辅助函数，通读性价比很低。

---

## 1.4 周边生态与生态位

### 1.4.1 GeoPandas：数据底座

City2Graph 的输入输出都以 `GeoDataFrame` 为准。这不是随意的选择：GeoPandas 已经是 Python 矢量数据的通用交换格式，任何数据源最终都能落到它上面。因此 City2Graph 不需要自己实现读写器、重投影、空间索引，这些都交给 GeoPandas。

代价是版本耦合。`pyproject.toml` 要求 `geopandas >=1.1.1`、`shapely >=2.1.0`，并在 1.0.0 中显式声明了 `numpy`、`pandas`、`pyproj`，因为它们被直接 import，而不是只通过 GeoPandas 传递依赖。

### 1.4.2 NetworkX 与 rustworkx：两个分析引擎

NetworkX 是 Python 图算法的默认选择，API 友好、生态庞大，但纯 Python 实现在大图上偏慢。rustworkx 用 Rust 重写了核心数据结构与算法，速度更快，代价是 API 与 NetworkX 不同。

City2Graph 的做法是两者都支持，并给出 `nx_to_rx` / `rx_to_nx` 双向转换。典型用法是：用 NetworkX 探索与调试，确认算法正确后切到 rustworkx 跑全量数据。1.0.0 的变更日志提到，加权元路径、邻近图、距离搜索等路径大量改用 SciPy 稀疏矩阵与批量 Dijkstra，本质上是同一思路——把热点从纯 Python 图对象里挪出去。

### 1.4.3 OSMnx：互补而非替代

这是最容易被误解的一组关系。官方 FAQ 的表述值得原样转述：OSMnx 是一个专注于下载和分析 OpenStreetMap 街道网络的工具包；City2Graph 可以使用来自 OSMnx 的街道数据，并把它与建筑、Overture Maps、公交、流动性和邻近图工作流结合起来，两者是互补的。

| 维度 | OSMnx | City2Graph |
|------|-------|-----------|
| 数据源 | OpenStreetMap | Overture Maps、GTFS、GBFS、OD 表、任意 GeoDataFrame |
| 核心对象 | `MultiDiGraph` 街道网络 | `(nodes_gdf, edges_gdf)` 图对 |
| 强项 | OSM 下载、简化、投影、路由 | 多数据域建图、异构图、GNN 张量 |
| 输出到 GNN | 需自行转换 | `gdf_to_pyg` 直接转 |
| 建筑与地块 | 不涉及 | 形态学模块的核心输入 |

实际项目里两者经常一起用：OSMnx 取街道网络，City2Graph 取建筑与 Overture 数据，再用 `nx_to_gdf` 把 OSMnx 的图转成图对，喂给 `morphological_graph`。

### 1.4.4 PyTorch Geometric：进入 GNN

PyTorch Geometric（PyG）是图神经网络最主流的实现之一，核心对象是 `Data`（同构图）与 `HeteroData`（异构图）。City2Graph 的 `gdf_to_pyg` 负责把图对转成这两种对象，`pyg_to_gdf` 负责把预测结果还原成可制图的 GeoDataFrame。

需要注意 PyG 是可选依赖。核心安装（`pip install city2graph`）不装 PyTorch，只有装了 `cpu` 或 `cuXXX` extra 之后，PyG 相关函数才可用。可以用 `city2graph.graph.is_torch_available()` 在运行时探测。

### 1.4.5 生态位图

```text
                  ┌──────────────────────────────┐
                  │  PyTorch Geometric / GNN    │
                  │  Data、HeteroData、训练循环   │
                  └──────────────▲───────────────┘
                                 │ gdf_to_pyg / pyg_to_gdf
                  ┌──────────────┴───────────────┐
                  │        City2Graph            │
                  │  建图 + 表示转换 + 空间分析    │
                  └───▲──────────▲───────────▲───┘
         GeoDataFrame │          │ NetworkX  │ rustworkx
                  ┌───┴───┐  ┌───┴────┐  ┌───┴────┐
                  │GeoPandas│ │ OSMnx  │  │ 算法库 │
                  └───▲────┘  └───▲────┘  └────────┘
                      │           │
               Overture / GTFS / GBFS / Shapefile / GeoParquet
```

---

### 1.4.6 与其他空间分析库的分工

City2Graph 并不试图取代整个空间分析栈。它站在已有库的肩膀上，理解这层依赖关系可以避免"重复发明"。

| 库 | 负责什么 | 在 City2Graph 里的位置 |
|----|---------|---------------------|
| GeoPandas | 矢量数据读写、重投影、空间谓词 | 所有输入输出的载体 |
| Shapely | 单几何对象运算 | 几何构造与判断的底层 |
| libpysal | 空间权重矩阵（queen / rook） | `contiguity_graph` 的邻接判定 |
| momepy | 城市形态度量与围合镶嵌 | `morphological_graph` 的地块生成 |
| OSMnx | OSM 街道网络下载与简化 | 街道数据的来源之一，不强制 |
| DuckDB | 内存列式数据库 | GTFS 表的存储与 SQL 聚合 |
| rustworkx | Rust 实现的图算法 | 大规模图上的加速器 |
| PyTorch Geometric | 图神经网络框架 | GNN 训练的张量格式 |

这张表也解释了一个常见疑问：为什么装 City2Graph 会顺带装上 libpysal 和 momepy？因为前者提供邻接判定，后者提供镶嵌，二者是形态学与邻接建图的直接依赖，而不是可选项。

```python
# 依赖关系可以用一行命令验证：这些包会被核心安装带入
import geopandas, shapely, libpysal, momepy, networkx, rustworkx, duckdb
print("core stack ok")
```

---

### 1.4.7 什么时候不该用 City2Graph

一个库的适用范围，看它不做什么比看它做什么更清楚。

| 场景 | 更合适的选择 | 原因 |
|------|------------|------|
| 只要下载 OSM 街道并做最短路径 | OSMnx | 它更专注，API 更贴近 OSM 语义 |
| 纯栅格分析（DEM、遥感影像） | rasterio、xarray、WhiteboxTools | City2Graph 只处理矢量 |
| 大规模路网的单次最短路查询 | 专门的路径规划引擎（如 OSRM、pgRouting） | Python 层的预计算适合离线分析，不适合在线服务 |
| 只想用 GeoPandas 做空间连接 | GeoPandas | 不建图就不需要引入这层抽象 |
| 需要事务与并发写入的空间数据库 | PostGIS | City2Graph 是内存计算，不做持久化 |

换句话说，City2Graph 的甜区是**离线、中等规模、需要多种数据域联合建模、并且最终要进 GNN 或网络分析**的场景。利物浦案例（约 14 万建筑、4 万路段）就在这个范围内；如果你要处理全国尺度的路网，先读第 28 章的批处理与稀疏矩阵策略。

---

## 1.5 包结构与统一契约

### 1.5.1 模块清单

`city2graph/__init__.py` 只做一件事：把所有子模块的公开符号 re-export 到顶层，并用 `importlib.metadata` 读取版本号（读不到时静默跳过，不影响导入）。

| 文件 | 职责 | 公开符号（节选） |
|------|------|----------------|
| `city2graph/__init__.py` | 顶层聚合、版本号 | `__version__`、`__author__` |
| `city2graph/base.py` | 第 0 层基础设施：元数据、校验、转换基类、行批处理原语 | `GraphMetadata`、`BaseGraphConverter`、`GeoDataProcessor`、`row_batches` |
| `city2graph/data.py` | Overture Maps 下载与路段预处理 | `load_overture_data`、`get_boundaries`、`process_overture_segments` |
| `city2graph/graph.py` | PyG 转换 | `gdf_to_pyg`、`pyg_to_gdf`、`nx_to_pyg`、`pyg_to_nx`、`is_torch_available` |
| `city2graph/morphology.py` | 形态学建图 | `morphological_graph`、`segments_to_graph` 等 |
| `city2graph/proximity.py` | 邻近与邻接建图 | `knn_graph`、`contiguity_graph` 等 |
| `city2graph/mobility.py` | OD 建图 | `od_matrix_to_graph` |
| `city2graph/transportation.py` | GTFS / GBFS / OSM 公交 | `load_gtfs`、`travel_summary_graph` 等 |
| `city2graph/metapath.py` | 元路径 | `add_metapaths`、`add_metapaths_by_weight` |
| `city2graph/gtfs/` | GTFS 生成、校验、报表 | 生成选项、数据模型、警告类型 |
| `city2graph/utils/` | 转换、拓扑、距离、等时圈、镶嵌、绘图 | `gdf_to_nx`、`create_isochrone` 等 |

### 1.5.2 返回契约

除少数返回 DuckDB 连接或 NetworkX 对象的函数外，绝大多数建图函数返回两个位置参数：

```python
nodes_gdf, edges_gdf = c2g.knn_graph(poi_gdf, k=5)
```

- `nodes_gdf`：节点表，每行一个节点，至少含 `geometry` 列。
- `edges_gdf`：边表，每行一条边，含 `geometry` 列与端点标识。

边表的端点约定是两级 `MultiIndex`：第一级是起点 ID，第二级是终点 ID。这个约定贯穿转换、校验与重建全过程，第 04 章会逐列讲清楚。

极端情况下（例如没有找到任何邻居）`edges_gdf` 可以是空表，但列结构仍然存在。这个"空表也有形状"的约定由 `base.py` 里的 `create_empty_edges_gdf` 保证，下游代码不必到处判空。

### 1.5.3 as_nx 参数的历史

早期版本里，很多建图函数带一个 `as_nx` 参数，`True` 时直接返回 NetworkX 图。1.0.0 起这个参数被标记为弃用（deprecated）：显式传 `as_nx` 会触发 `DeprecationWarning`，并提示改用 `gdf_to_nx()`。官方给出的迁移方式是"去掉 `as_nx`，把返回的 GeoDataFrame 交给 `gdf_to_nx()`"。

本教程统一采用"先建图对、再显式转换"的写法。这种写法有两个好处：返回类型稳定；中间结果可复用——同一份图对既能转 NetworkX 也能转 PyG。

### 1.5.4 分层架构预告

1.2.0 把内部工具整理成分层架构，这是理解源码的钥匙：

| 层 | 模块 | 职责 | 依赖方向 |
|----|------|------|---------|
| 第 0 层 | `base.py` | 元数据、校验、转换基类、批处理原语 | 无内部依赖 |
| 第 1 层 | `utils/conversion.py`、`utils/distance.py`、`utils/topology.py` 等 | 通用转换与空间工具 | 依赖第 0 层 |
| 第 2 层 | `data.py`、`morphology.py`、`proximity.py`、`mobility.py`、`transportation.py`、`metapath.py`、`graph.py` | 领域建图与转换 | 依赖第 0、1 层 |
| 顶层 | `__init__.py` | 聚合导出 | 依赖所有层 |

第 03 章会把这张表展开成完整的类图与调用链。

---

### 1.5.5 命名与字段约定

跨模块的一致性靠命名约定维持。记住下面几条，读官方示例时就不会把字段名记混。

| 约定 | 具体形式 | 出现位置 |
|------|---------|---------|
| 节点类型名 | `"place"`、`"movement"` | 形态学图的节点字典键 |
| 边类型三元组 | `(源类型, 关系名, 目标类型)` | 形态学图的边字典键 |
| 形态学关系名 | `"touched_to"`、`"connected_to"`、`"faced_to"` | 三类空间关系 |
| 节点 ID 列 | `place_id`、`movement_id` | 形态学节点表 |
| 端点列 | `from_place_id` / `to_place_id`、`from_movement_id` / `to_movement_id` | 形态学边表 |
| 几何列 | `geometry` | 所有图对 |
| 边索引 | 两级 `MultiIndex`（起点、终点） | 所有边表 |
| 时间单位 | 秒 | `travel_time_sec` 等 |
| 距离单位 | 与 CRS 一致（米制 CRS 下为米） | `length`、`weight` 等 |

注意最后两条：库本身不强制单位，但所有官方示例都先在米制 CRS 下计算。**单位一致性由使用者负责**，这是 GIS 库的通行做法，也是新手最容易踩的坑。

---

## 1.6 版本演进

### 1.6.1 时间线

| 版本 | 日期 | 关键变化 |
|------|------|---------|
| 0.1.0 | 2025-07-10 | 首个发布：Overture 数据、PyG 转换、形态学、邻近、交通、工具六个模块 |
| 0.1.1 | 2025-07-12 | 支持 conda-forge |
| 0.1.4 | 2025-09-16 | 加入 `od_matrix_to_graph` |
| 0.1.5 | 2025-09-19 | 加入 `contiguity_graph`、`group_nodes` |
| 0.1.6 | 2025-09-22 | 加入元路径 `add_metapath` |
| 0.2.0 | 2025-12-10 | 引入 rustworkx；文档从 Sphinx 迁移到 MkDocs；核心类移入 `base.py` |
| 0.3.0 | 2026-03-15 | GTFS 改为 DuckDB 表驱动；`create_isochrone` 支持多中心点与多阈值 |
| 0.4.0 | 2026-06-11 | 术语由 private/public 改为 place/movement；`gdf_to_pyg` 默认无向并开始校验边表 |
| 1.0.0 | 2026-07-31 | 首个稳定版，承诺语义化版本；`as_nx` 弃用；最小 Python 提到 3.12 |
| 1.0.1 | 2026-10-22 | 新增 `cu132` extra |
| 1.1.0 | 2026-11-08 | 合成 GTFS：`TransportData`、`create_gtfs`、`load_osm_transport`、`get_gtfs_summary`、`save_gtfs` |
| 1.2.0 | 2026-11-29 | 有向 Overture 路网与限速、`network_costs`、等时圈填洞、内部分层重构 |

### 1.6.2 四次关键转折

**第一次：0.4.0 的术语重构。** 早期形态学把空间分成"私有"与"公有"，对应 `private_to_private_graph` 一类函数名。0.4.0 改成 `place`（围合的建筑地块）与 `movement`（街道段），边类型变为 `("place", "touched_to", "place")`、`("movement", "connected_to", "movement")`、`("place", "faced_to", "movement")`，标识列变为 `place_id`、`movement_id`。这一改动在 1.0.0 里删除了旧别名函数，属于破坏性变更。读到老教程里的 private/public，要知道它们说的是同一件事。

**第二次：1.0.0 的 API 冻结。** 从这一版起公共 API 遵循语义化版本，破坏性变更只留给未来的大版本。同时 `as_nx` 被弃用，最小 Python 版本提到 3.12，运行依赖里移除了 `osmnx`（库本身从不 import 它）。

**第三次：1.1.0 的 GTFS 生成能力。** 引入从表格或 OSM 关系合成 GTFS 馈送的能力，并配套 `GTFSGenerationWarning` 警告体系——合成数据带有估计与假设，必须让使用者看见这些条件。这是从"读数据"走向"造数据"的一步。

**第四次：1.2.0 的有向路网。** `process_overture_segments` 新增 `travel_mode` 与 `get_speed`，输出 `oneway` 与 `max_speed_kph`；`segments_to_graph` 新增 `oneway_col`，把物理路段展开成有向边并标记 `reversed`；`remove_isolated_components` 新增 `connectivity="weak"|"strong"`。同版还加入 `network_costs` 与 `network_cost_matrix`，补齐"按出行成本做网络距离"的接口。

### 1.6.3 运行时依赖

从 `pyproject.toml` 看，核心依赖共 15 项，可分成四类：

| 类别 | 依赖 |
|------|------|
| 地理空间 | `geopandas>=1.1.1`、`shapely>=2.1.0`、`pyproj>=3.5`、`geopy>=2.4.0` |
| 图 | `networkx>=2.8`、`rustworkx>=0.17.1` |
| 数据与计算 | `numpy>=1.24`、`pandas>=2.0`、`scipy>=1.10.0`、`duckdb>=1.1.0` |
| 城市分析专用 | `libpysal>=4.12.1`、`momepy>=1.0.0`、`overturemaps>=0.18.1`、`timezonefinder>=9.1`、`timezonefinder-data==4.2026.6` |

Python 版本约束是 `>=3.12,<3.15`。注意 `timezonefinder-data` 被精确锁定到某个日期版本，目的是让 GTFS 时区推断可复现。

---

### 1.6.4 兼容性与弃用策略

1.0.0 之后公共 API 遵循语义化版本（semantic versioning）。实践中有三条规则值得记住。

1. **弃用先于删除**。以 `as_nx` 为例：0.x 时代它是常用参数，1.0.0 起显式传入会触发 `DeprecationWarning`，但行为不变，函数的默认值从 `False` 改成 `None` 这个哨兵值，只为区分"没传"和"传了 `False`"。真正的删除留给未来的大版本。
2. **术语迁移有对照表**。0.4.0 的 private/public → place/movement 是破坏性变更，但变更日志写清了新旧名称的对应关系。遇到旧教程时按表替换即可。
3. **支持窗口写在 `SECURITY.md`**。1.2.0 把 `1.2.x` 系列加入安全支持表，意味着补丁只回移到当前系列。

```text
版本使用建议：
  新项目           → 锁当前次版本，如 city2graph>=1.2,<1.3
  复现论文         → 锁定确切版本，如 city2graph==1.2.0
  跟随开发         → 用 uv 装 git 主分支，并接受 API 波动
```

用 `uv` 做可复现环境时，依赖锁定在 `uv.lock` 里；用 pip 时建议写 `requirements.txt` 并固定版本号。第 02 章会给出三种安装路径的完整命令。

---

## 1.7 快速体验

### 1.7.1 先确认安装

第 02 章会详述安装，这里只做最小验证：

```bash
python -c "import city2graph as c2g; print(c2g.__version__)"
```

如果输出类似 `1.2.0`，说明核心包可用。若同时需要 GNN 能力，再验证：

```bash
python -c "import torch, torch_geometric; print(torch.__version__, torch_geometric.__version__)"
```

### 1.7.2 第一个图：不依赖任何下载

入门示例最怕卡在数据下载上。下面这段代码只用内建的几何对象构造若干建筑点，再跑 KNN 邻近图，全程离线。

```python
import geopandas as gpd
from shapely.geometry import Point

import city2graph as c2g

points = [
    Point(0, 0), Point(120, 40), Point(260, 10),
    Point(60, 210), Point(300, 240), Point(480, 120),
]
buildings = gpd.GeoDataFrame(
    {"building_id": [f"b{i}" for i in range(len(points))]},
    geometry=points,
    crs="EPSG:3857",
).set_index("building_id")

nodes, edges = c2g.knn_graph(buildings, k=3)

print(type(nodes).__name__, len(nodes))
print(type(edges).__name__, len(edges))
print(edges.head())
```

这段代码体现三个约定：

1. 输入是普通 `GeoDataFrame`，索引名自动成为节点 ID 的来源。
2. 返回值是 `(nodes, edges)` 二元组，两个都是 GeoDataFrame。
3. `k=3` 是"每个点找 3 个最近邻"，在有向语义下无向图会产生约 `n×k` 条边（KNN 天然不对称，A 的近邻里有 B 不代表 B 的近邻里有 A）。

`knn_graph` 的参数不多，但每个都影响结果：

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `gdf` | `GeoDataFrame` | 必填 | 点图层，索引即节点 ID |
| `k` | `int` | `5` | 邻居数，必须为正且小于节点总数 |
| `distance_metric` | `str` | `"euclidean"` | 可选 `"euclidean"`、`"manhattan"`、`"network"` |
| `network_gdf` | `GeoDataFrame` | `None` | 当度量是 `"network"` 时必填的路网 |
| `network_weight` | `str` | `None` | 网络权重列名，缺省用边长 |
| `target_gdf` | `GeoDataFrame` | `None` | 提供后变成"从 `gdf` 指向 `target_gdf`"的有向二部图 |
| `duplicate_edges` | `bool` | `False` | 是否为每条无向边同时输出正反两行 |

### 1.7.3 读懂输出

`edges` 至少有四类信息：

| 组成 | 含义 |
|------|------|
| 索引 | 两级 `MultiIndex`：起点 ID、终点 ID |
| `geometry` | 边的几何，KNN 下通常是连接两点的 LineString |
| 权重列 | 列名随函数而定，邻近图通常为 `weight` |
| 其余属性 | 视函数而定，例如形态学图的 `length`、`reversed` |

第 04 章会把这张表的完整契约讲清楚。现在只需要记住：**边表的索引就是拓扑**。

### 1.7.4 进入 NetworkX 做分析

```python
import networkx as nx

G = c2g.gdf_to_nx(nodes, edges)
print(G.number_of_nodes(), G.number_of_edges())
print(G.graph.get("crs"))

centrality = nx.degree_centrality(G)
top = sorted(centrality.items(), key=lambda kv: kv[1], reverse=True)[:3]
print(top)
```

`gdf_to_nx` 会把 CRS、是否为异构图、节点类型等元数据写进 `G.graph`，因此 `nx_to_gdf(G)` 能把图还原成带几何的 GeoDataFrame。这个往返是 City2Graph 与"直接用 NetworkX 建图"最实质的差别之一。

### 1.7.5 用真实数据跑一遍形态学

下面的写法来自官方形态学教程，是 Overture Maps + 有向路网 + 异构图的完整链路。它需要联网，首次运行会下载数十万条要素，建议先跑 1.7.2 的例子。

```python
import geopandas as gpd
import city2graph as c2g
from shapely import Point

c2g.load_overture_data(
    place_name="Liverpool, UK",
    types=["segment", "building", "connector"],
    output_dir="./data/overturemaps",
    prefix="liverpool_",
    save_to_file=True,
    return_data=False,
)

buildings = gpd.read_file("./data/overturemaps/liverpool_building.geojson").to_crs(epsg=27700)
segments = gpd.read_file("./data/overturemaps/liverpool_segment.geojson").to_crs(epsg=27700)
connectors = gpd.read_file("./data/overturemaps/liverpool_connector.geojson").to_crs(epsg=27700)

processed = c2g.process_overture_segments(
    segments_gdf=segments,
    connectors_gdf=connectors,
    get_barriers=True,
)

center = gpd.GeoSeries([Point(-2.9879, 53.4063)], crs="EPSG:4326").to_crs(27700).iloc[0]
nodes, edges = c2g.morphological_graph(
    buildings,
    processed,
    center,
    distance=500,
)

print({k: len(v) for k, v in nodes.items()})
print({k: len(v) for k, v in edges.items()})
```

1.3 节说过形态学图是异构的，这里能直接看到：`nodes` 与 `edges` 都是字典，键分别是节点类型名与边类型三元组。`morphological_graph` 的主要参数如下：

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `buildings_gdf` | `GeoDataFrame` | 必填 | 建筑面图层 |
| `segments_gdf` | `GeoDataFrame` | 必填 | 街道段线图层 |
| `center_point` | `GeoSeries` / `GeoDataFrame` | `None` | 中心点，配合 `distance` 做网络距离筛选 |
| `distance` | `float` | `None` | 从中心点出发的最短路径距离上限 |
| `clipping_buffer` | `float` | `math.inf` | 镶嵌所需的上下文缓冲，必须不小于 `extent_buffer` |
| `extent_buffer` | `float` | `100.0` | 街道到建筑/地块的最大垂直可达距离，也是 `faced_to` 边的最大长度 |
| `limit` | 几何 / `GeoDataFrame` | `None` | 传给镶嵌算法的围合边界 |
| `primary_barrier_col` | `str` | `"barrier_geometry"` | 主障碍几何列，常来自 `process_overture_segments` |
| `contiguity` | `str` | `"queen"` | 地块邻接规则，`"queen"` 或 `"rook"` |
| `keep_buildings` | `bool` | `False` | 是否把建筑作为独立节点类型保留 |
| `keep_segments` | `bool` | `True` | 是否把街道段作为节点类型保留 |
| `include_unenclosed_buildings` | `bool` | `False` | 是否保留未围合建筑 |
| `tessellation_fallback` | `bool` | `False` | 镶嵌失败时是否退化为建筑轮廓 |
| `duplicate_edges` | `bool` | `False` | 是否为无向边输出正反两行 |

### 1.7.6 其他四个官方入口

官方文档的快速上手还给了交通、流动、邻近、元路径四组示例，写法与本教程一致，都是"传数据、拿图对"。

**交通：GTFS 到站点图**

```python
gtfs = c2g.load_gtfs("itm_london_gtfs.zip")

nodes, edges = c2g.travel_summary_graph(
    gtfs, calendar_start="20250601", calendar_end="20250601"
)
```

`load_gtfs` 返回的是内存 DuckDB 连接，而不是字典；`travel_summary_graph` 的第一个参数就是这个连接。边表里的 `travel_time_sec` 是服务加权的平均出行时间（秒），`frequency` 是在日历窗口内的班次遍历次数。

**流动：OD 表到流量图**

```python
nodes, edges = c2g.od_matrix_to_graph(
    od_df,
    zones_gdf,
    source_col="origin",
    target_col="destination",
    weight_cols=["flow"],
    zone_id_col="zone_id",
)
```

注意 `od_matrix_to_graph` 的关键字参数默认值是 `source_col="source"`、`target_col="target"`，列名不同时必须显式传。

**邻近：POI 的多种邻接**

```python
knn_nodes, knn_edges = c2g.knn_graph(poi_gdf, k=5)
wax_nodes, wax_edges = c2g.waxman_graph(poi_gdf, r0=100, beta=0.5)
w_nodes, w_edges = c2g.contiguity_graph(wards_gdf, contiguity="queen")
```

`waxman_graph` 的连边概率服从 $P(u,v) = \beta \exp(-\mathrm{dist}(u,v)/r_0)$，因此 `r0` 控制衰减尺度、`beta` 控制整体连边密度。

**元路径：把复合关系物化**

```python
metapaths = [
    [
        ("amenity", "is_nearby", "segment"),
        ("segment", "connects", "segment"),
        ("segment", "is_nearby", "amenity"),
    ]
]

nodes, edges = c2g.add_metapaths(
    (nodes, edges), metapaths, edge_attr="distance_m", edge_attr_agg="sum"
)
```

`add_metapaths` 的第二个参数是路径序列的列表：外层列表表示要加多组元路径，内层列表是一条路径上的连续边类型。

### 1.7.7 转成 GNN 张量

```python
nodes_dict, edges_dict = c2g.morphological_graph(
    buildings, processed, center, distance=500
)
hetero = c2g.gdf_to_pyg(
    nodes_dict,
    edges_dict,
    node_feature_cols={"place": ["area"], "movement": ["length"]},
)
print(hetero)
```

`gdf_to_pyg` 的常用参数：

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `nodes` / `edges` | `GeoDataFrame` 或字典 | 必填 | 同构传单表，异构传类型化字典 |
| `node_feature_cols` | `list[str]` 或字典 | `None` | 用作节点特征的列 |
| `node_label_cols` | `list[str]` 或字典 | `None` | 监督学习用的标签列 |
| `edge_feature_cols` | `list[str]` 或字典 | `None` | 用作边特征的列 |
| `device` | `str` / `torch.device` | `None` | 缺省时自动选择 CUDA 或 CPU |
| `keep_geom` | `bool` | `True` | 是否把几何存进元数据，便于还原 |
| `directed` | `bool` 或字典 | `False` | 是否按有向处理；异构图可逐类型指定 |
| `reverse_edge_types` | `"auto"` / 字典 / `None` | `"auto"` | 跨类型无向边的反向边类型策略 |
| `multigraph` | `bool` | `False` | 是否保留平行边 |

1.0.0 之后 `gdf_to_pyg` 默认按无向处理：每条边 `(u, v)` 会补一条反向边 `(v, u)`，重建时自动去重。如果输入边表里本来就同时有 `(u, v)` 与 `(v, u)`，会直接报错并提示用 `canonicalize_edges()` 或 `directed=True`。这是从"能跑"到"能对上"的典型细节，第 07 章会展开。

### 1.7.8 逆操作与可视化

```python
nodes_back, edges_back = c2g.pyg_to_gdf(hetero)
G = c2g.gdf_to_nx(nodes_back, edges_back)
c2g.plot_graph(nodes_back, edges_back)
```

`pyg_to_gdf` 的 `keep_geom=True` 时会用元数据里保存的原始几何还原；设为 `False` 则按节点坐标重建直线边。`plot_graph` 在同构图与异构图上都能用，会按节点类型自动分色，但它依赖 `matplotlib`，核心安装不含绘图库。

---

### 1.7.9 一个端到端的离线脚本

把前面几段拼起来，就是一份不依赖网络、可以直接存成 `demo.py` 运行的完整脚本。它构造一个 5×5 的点阵当作 POI，建 KNN 图，转 NetworkX 算中心性，再转 PyG（如果装了 PyTorch），最后把结果写回 GeoJSON。

```python
import geopandas as gpd
import networkx as nx
from shapely.geometry import Point

import city2graph as c2g

# 1) 造数据：5x5 点阵，间距 100 米
points = [Point(x * 100, y * 100) for x in range(5) for y in range(5)]
pois = gpd.GeoDataFrame(
    {"poi_id": [f"p{x}{y}" for x in range(5) for y in range(5)]},
    geometry=points,
    crs="EPSG:3857",
).set_index("poi_id")

# 2) 建图：每个点连 4 个最近邻
nodes, edges = c2g.knn_graph(pois, k=4)
print(f"nodes={len(nodes)}, edges={len(edges)}")

# 3) 图对 -> NetworkX，算中心性
G = c2g.gdf_to_nx(nodes, edges)
centrality = nx.degree_centrality(G)
top3 = sorted(centrality.items(), key=lambda kv: kv[1], reverse=True)[:3]
print("top degree centrality:", top3)

# 4) 图对 -> PyG（可选依赖，缺失时跳过）
from city2graph.graph import is_torch_available

if is_torch_available():
    data = c2g.gdf_to_pyg(nodes, edges, node_feature_cols=[])
    print(data)
else:
    print("PyTorch Geometric 未安装，跳过张量转换")

# 5) 写回文件，检查往返是否保住几何
nodes.to_file("demo_nodes.geojson", driver="GeoJSON")
edges.to_file("demo_edges.geojson", driver="GeoJSON")
print("已写出 demo_nodes.geojson / demo_edges.geojson")
```

运行后应看到类似输出：

```text
nodes=25, edges=100
top degree centrality: [('p22', 0.3333...), ('p11', 0.3333...), ('p12', 0.3333...)]
```

四个点阵内部节点的度中心性相同，这是网格对称性造成的，不是错误。边数 `100` 等于 `25 × 4`，说明每个点都找满了 4 个邻居，且没有去重。

第 5 步的写回动作值得单独说一句：`to_file` 用的是 GeoPandas 的写入器，City2Graph 不接管持久化。选 `GeoJSON` 只是为了让结果肉眼可读；生产环境建议用 `GeoParquet`，列式存储更省空间，也保留几何类型信息。

```python
# 生产环境更推荐的写法
nodes.to_parquet("demo_nodes.parquet")
edges.to_parquet("demo_edges.parquet")
```

---

## 1.8 环境与数据准备清单

在写第一行业务代码之前，有三件事值得先确认：解释器版本、可选依赖、数据坐标系。它们对应三个最常见的"跑不起来"。

| 检查项 | 命令 | 期望结果 | 失败时的处理 |
|--------|------|---------|------------|
| Python 版本 | `python --version` | 3.12 / 3.13 / 3.14 | 升级解释器或新建 conda 环境 |
| 核心包 | `python -c "import city2graph as c2g; print(c2g.__version__)"` | 打印版本号 | 重装；确认 pip 与 python 指向同一环境 |
| PyG 可用性 | `python -c "from city2graph.graph import is_torch_available; print(is_torch_available())"` | `True` 或 `False` | `False` 时需安装 `city2graph[cpu]` 或 CUDA extra |
| 绘图库 | `python -c "from city2graph.utils import MATPLOTLIB_AVAILABLE; print(MATPLOTLIB_AVAILABLE)"` | `True` | `pip install matplotlib` |
| 工作目录 | `python -c "import os; print(os.getcwd())"` | 你预期的项目目录 | 避免在系统目录里下载数据 |

`is_torch_available()` 的设计很有意思：它返回布尔值而不是抛异常，因为 PyG 是可选依赖，库希望在缺少它时仍能完成建图与 NetworkX 分析。这个函数在 `pyproject.toml` 里没有额外的安装要求，只是探测 `TORCH_AVAILABLE` 常量。

数据侧要确认的只有一件：**坐标系单位**。

| 操作类型 | 推荐 CRS | 理由 |
|---------|---------|------|
| 长度、缓冲区、KNN 距离 | 米制投影坐标系，如 `EPSG:27700`（英国）或对应 UTM 带 | 单位是米，距离可直接比较 |
| 与 Overture 数据对接 | `EPSG:4326` | Overture 数据以 WGS84 经纬度下发 |
| 与 Web 底图叠加 | `EPSG:3857` | 在线瓦片使用 Web 墨卡托 |
| 面积统计 | 等面积投影，如 `EPSG:3035`（欧洲） | 避免高纬度畸变 |

一个常见的错误是把 `EPSG:4326` 的数据直接送进 `knn_graph(k=3, distance_metric="network")`，然后奇怪为什么距离是 `0.0001` 量级。原因不是 bug，而是单位从米变成了度。

```python
# 正确做法：先投影，再计算
buildings_metric = buildings.to_crs(epsg=27700)
nodes, edges = c2g.knn_graph(buildings_metric, k=3)
print(edges["weight"].describe())  # 单位：米
```

另外两个准备动作值得写进每个 notebook 的开头：

```python
import logging
import warnings

# 1) 让 city2graph 的 logger 有输出，便于观察批处理与降级警告
logging.getLogger("city2graph").setLevel(logging.INFO)

# 2) 显式捕获 UserWarning，避免把 CRS 提示当成错误
warnings.filterwarnings("default", category=UserWarning, module="city2graph")
```

第 03 章会说明为什么这个库大量使用 `warnings` 而不是抛异常：它把"数据有问题但仍可计算"的情况降级为警告，把"结构不合法"的情况留给异常。

---

## 1.9 常见误区

| 误区 | 事实 |
|------|------|
| "装了 city2graph 就能跑 GNN" | 核心安装不含 PyTorch/PyG，必须装 `cpu` 或 `cuXXX` extra |
| "所有函数都返回 NetworkX 图" | 1.0.0 起默认返回 GeoDataFrame 图对，`as_nx` 已弃用 |
| "city2graph 是 OSMnx 的替代品" | 两者互补：OSMnx 管 OSM 街道下载与简化，City2Graph 管多域建图与 GNN 转换 |
| "边表索引不重要" | 边表的两级 MultiIndex 就是拓扑，转换与重建都依赖它 |
| "形态学图的节点就是建筑" | 默认节点是围合地块（place），建筑只有在 `keep_buildings=True` 时才成为节点类型 |
| "用 4326 算距离没问题" | 经纬度单位是度；长度、缓冲区、KNN 阈值都应先投影到米制 CRS |
| "合成 GTFS 可以当真实数据用" | 合成馈送带 `GTFSGenerationWarning`，估计与假设必须随结果一起报告 |
| "PyG 转换是无损的" | 节点顺序会重排，原始 ID 存在元数据里；重建依赖 `keep_geom` 与元数据完整性 |

---

## 1.10 源码阅读顺序

本教程会不断引用源码。对初学者来说，直接打开 `morphology.py`（近 3900 行）会迷路。建议按下面的顺序读，每一步都只读一个文件。

| 顺序 | 文件 | 读什么 | 目标 |
|------|------|--------|------|
| 1 | `city2graph/base.py` | 文件头 docstring、`GraphMetadata`、`GeoDataProcessor.validate_gdf` | 理解元数据与校验契约 |
| 2 | `city2graph/utils/conversion.py` | `gdf_to_nx`、`nx_to_gdf` 的 docstring 与 `__all__` | 理解图对与 NetworkX 的映射 |
| 3 | `city2graph/data.py` | `load_overture_data`、`process_overture_segments` 的参数段 | 理解数据入口 |
| 4 | `city2graph/proximity.py` | `knn_graph` 一个函数的完整实现 | 理解"建图函数"的标准写法 |
| 5 | `city2graph/graph.py` | `gdf_to_pyg` 的参数段与 `GraphMetadata` 的使用 | 理解张量转换 |

读源码时可以用下面这种小脚本快速列出公开接口，比在文件里搜索更可靠：

```python
import inspect
import city2graph as c2g

for name in c2g.utils.__all__:
    obj = getattr(c2g, name)
    kind = "class" if inspect.isclass(obj) else "function"
    sig = str(inspect.signature(obj))
    print(f"{kind:8s} {name}{sig}")
```

`inspect.signature` 输出的是真实签名，比文档更可信；如果签名与文档不一致，以源码为准。这也是本教程写作时遵循的规则。

---

## 1.11 术语速查

| 中文 | 英文 | 在本库中的含义 |
|------|------|--------------|
| 图对 | graph pair | `(nodes_gdf, edges_gdf)` 的合称 |
| 几何表 | geometry table | 带 `geometry` 列的 GeoDataFrame |
| 空间图 | spatial graph | 边表示空间关系的图 |
| 异构图 | heterogeneous graph | 多种节点/边类型的图，用字典表示 |
| 边类型三元组 | edge type tuple | `(源类型, 关系名, 目标类型)` |
| 对偶图 | dual graph | 以路段为节点、以相邻关系为边的图 |
| 围合镶嵌 | enclosed tessellation | 由建筑与街道围合成的地块划分 |
| 形态学图 | morphological graph | place / movement 两类节点的异构图 |
| 元路径 | metapath | 跨多种边类型的复合路径 |
| 等时圈 | isochrone | 在给定时间或距离内可达的范围 |
| 邻近图 | proximity graph | 按距离规则连边的图 |
| 邻接图 | contiguity graph | 按共享边界连边的图 |
| 起讫矩阵 | OD matrix | 起点到终点的流量表 |
| 强连通分量 | strongly connected component | 任意两点双向可达的最大节点集 |
| 空间权重 | spatial weights | libpysal 用邻接矩阵表示的面要素相邻关系 |
| 语料化 | materialisation | 把复合路径"物化"成一条实体边 |
| 反向边 | reverse edge | 为消息传递补出的 `(v, u)` 边 |
| 漫步 | walk | 图上的连续边序列，元路径是受约束的漫步 |

---

## 1.12 30 章学习路线

全书 30 章按"基础 → 建图 → 分析 → 实战"四段组织。

| 阶段 | 章节 | 主题 | 读完能做什么 |
|------|------|------|------------|
| 基础 | 01–05 | 概述、安装、架构、数据模型、Overture 数据 | 跑通环境，理解图对的字段契约 |
| 基础 | 06–07 | NetworkX 互操作、PyG 转换 | 在四种表示之间自由往返 |
| 建图 | 08–12 | 形态学（基础、进阶、街道、场所与移动、镶嵌） | 从建筑与街道造出形态学图 |
| 建图 | 13–16 | 邻近图（KNN/Delaunay、Waxman、桥接、邻接） | 为点与面构造空间关系 |
| 建图 | 17–22 | 流动、GTFS、出行时间、合成 GTFS、GBFS、元路径 | 把公交与 OD 数据变成图 |
| 分析 | 23–26 | 网络距离、等时圈、拓扑操作、可视化 | 做可达性与网络结构分析 |
| 实战 | 27–30 | GNN、性能、开发指南、综合案例 | 训练模型并把结果讲清楚 |

阅读建议：

- **只想用不想改**：01–05 打底，然后按任务跳到 08、18、17 中对应的一章。
- **要做研究复现**：06–07 必须读，否则无法解释 GNN 输入是怎么来的。
- **要改源码**：03、04、29 是必读三章，它们解释了内部契约。
- **要处理大规模数据**：28 章与 23 章的稀疏矩阵路径优先。

---

## 1.13 本章小结

- City2Graph 的立论是"建图这件事不该每换一种工具就重写一遍"，手段是统一的 `(nodes_gdf, edges_gdf)` 契约加四种表示之间的往返转换。
- 五个方法域覆盖形态学、交通、流动、邻近与元路径；两个支撑模块负责数据获取与通用工具。
- 论文把异构图与元路径当作主要贡献，并用利物浦案例验证；引用要求写在 README 与 `CITATION.cff` 里。
- 版本上，0.4.0 改术语、1.0.0 冻结 API、1.1.0 加 GTFS 生成、1.2.0 加有向路网与网络成本，是本教程需要对齐的四个节点。
- 入门写法只有一句：先拿到图对，再显式转换。`as_nx` 属于历史包袱。
- 术语表与路线图建议先扫一遍，后面 29 章会反复用到这些词。

---

## 1.14 延伸阅读

- 下一章：[第02章 安装与环境配置](https://znlgis.github.io/gis/tutorial/city2graph/第02章-安装与环境配置/)，讲清楚 pip / conda / uv 三条安装路径与 CUDA extra 的匹配矩阵。
- 官方文档：[city2graph.net](https://city2graph.net/latest/)
- 论文：[DOI 10.1016/j.compenvurbsys.2026.102492](https://doi.org/10.1016/j.compenvurbsys.2026.102492)
- 源码仓库：[c2g-dev/city2graph](https://github.com/c2g-dev/city2graph)
- 案例研究：[city2graph-case-study](https://github.com/c2g-dev/city2graph-case-study)
- 邻近图教程（官方）：[Spatial Proximity Graphs](https://city2graph.net/latest/examples/generating_graphs_by_proximity.html)
- 形态学教程（官方）：[Morphological Graphs from Overture Maps & OpenStreetMap](https://city2graph.net/latest/examples/morphological_graph_from_overturemaps.html)
- 站内相关教程：[GeoPandas 教程](https://znlgis.github.io/gis/tutorial/geopandas/) 与 [Shapely 教程](https://znlgis.github.io/gis/tutorial/shapely/) 是本书的两个前置依赖。

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第02章-安装与环境配置/" class="chapter-nav__next">下一章 →</a>
</div>
